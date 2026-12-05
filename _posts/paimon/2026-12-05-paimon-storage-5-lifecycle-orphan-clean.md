---
layout: post
title: "Paimon 存储内核（五）：慢查询读到一半快照被 Expire 了怎么办？生命周期安全门与孤儿清理"
description: "收束全系列与 paimon-gateway：实机复现 Pekko 慢查询遭遇 expire_snapshots 的异常链路，验证 Consumer 租约与 Tag 保护，以及 LocalOrphanFilesClean 安全时间窗。"
permalink: /2026/12/05/paimon-storage-5-lifecycle-orphan-clean/
keywords: Apache Paimon, expire_snapshots, Consumer, Tag, OrphanFilesClean, pekko-query-server, 生命周期管理
categories: [Paimon]
tags: [Paimon, 快照过期, OrphanFilesClean, Pekko, 生产运维]
mermaid: true
math: true
last_modified_at: 2026-12-05
---

在前四篇文章中，我们见证了不可变文件模型带来的巨大好处：读端无需加锁即可获得严格的快照隔离，并发提交冲突也能安全回退。但不可变模型有一个必然的副产物——**磁盘与对象存储空间会无限膨胀**：
1. 每分钟一次流式提交 + 独立 Compaction，一天就会产生数千个历史 `snapshot-N`、数千份 Manifest 以及大量已被高层替代的旧 L0 Parquet 文件；
2. 第 1 篇的 **EXP-1A**（写完 Parquet 后 Pod 崩溃）与第 4 篇的 **EXP-4C**（OCC 冲突放弃提交），都会在 `RustFS` 桶里留下没有任何快照引用的**孤儿文件（Orphan Files）**。

因此在 `bigdata-lab` 集群里，运维 CronJob 会定期执行两把清理手术刀：`expire_snapshots`（过期历史快照并物理删除失效数据文件）与 `remove_orphan_files`（扫描桶目录清理未引用孤儿文件）。

一旦这两把手术刀遇上在线运行的查询网关 `pekko-query-server` 与活跃流写作业，两条生死攸关的边界问题立刻浮出水面：
1. **规划与读取的时间差竞态**：`PaimonScanPlanner` 在 `t_0` 时刻锁定了 `snapshot-1` 并生成了 16 个 `DataSplit`，交给 Pekko Streams 限流异步读取；`t_1` 时刻后台 `expire_snapshots` 把 `snapshot-1` 及其引用的旧文件从 `RustFS` 删掉了，`t_2` 时刻 `PaimonSplitSource` 打开第 2 个 Split 时会发生什么？怎样在内核层锁住正在被读取的快照？
2. **孤儿文件 vs 在途未提交文件**：第 1 篇已经证明，正常活跃写者在 `prepareCommit()` 之后、`commit()` 之前，写出的新 Parquet 文件**同样没有任何快照引用**！`OrphanFilesClean` 凭什么只删崩溃残留的真孤儿文件，而不把活跃写者刚刚上传、下一秒就要写进 `snapshot-(N+1)` 的在途文件误删掉？

作为本系列的收官篇，我们结合 `pekko-query-server` 与 **Apache Paimon `1.2.0`** 源码，在 `RustFS 1.0.0 + MySQL JdbcCatalog` 上用 **EXP-5A** 与 **EXP-5B** 给出完整验证与生产参数手册。

## 1. 拆解 `pekko-query-server` 的慢查询时间窗竞态

打开本地网关项目的 [`PaimonScanPlanner.scala`](https://github.com/apache/paimon/tree/release-1.2.0) 与 `PaimonSplitSource.scala`，可以看到一条标准的流式背压查询管线是如何工作的：

1. **规划期（Eager Metadata Planning）**：`PaimonScanPlanner.buildScan` 将表固定在某个 `snapshotId`，一次性拉取 Manifest 规划出 `splits: Vector[Split]`，封装进不可变的 `PlannedScan`；
2. **执行期（Lazy Split Opening）**：`PaimonSplitSource.readSplits` 用 `Source(scan.splits).flatMapMerge(parallelism, ...)` 控制最大并发打开的读取器数量（例如 `parallelism = 2`，`inputBuffer = 1`）。只有当下游 HTTP 客户端消费完前一批数据拉取背压信号时，`ReaderAcquisition.open` 才会真正调用 Paimon Core 打开下一个 Split 的 `S3AInputStream`：

```scala
// pekko-query-server: PaimonSplitSource.scala (行 74, 84-118)
private val OpenFailure = EngineError.internal("Paimon split reader could not be opened")

def open(split: Split, rowType: RowType): SplitResource = {
  ...
  try {
    builderLock.synchronized {
      reader = builder.newRead().createReader(split) // <-- 真正向 RustFS 发起 HEAD/GET 打开 Parquet 文件的时刻！
    }
    new SplitResource(reader, rowType, lease)
  } catch {
    case failure: EngineExecutionException => throw failure
    case NonFatal(_) =>
      val failure = wrapped(OpenFailure)             // <-- S3 FileNotFoundException (404 NoSuchKey) 在此被捕获转化
      lease.fail(failure)
      throw failure
  }
}
```

看清这个时间差了吗？如果一条大查询包含 50 个 Split，客户端网络消费较慢持续了 15 分钟，而表上配置的快照保留时间或保留个数过小，后台 `ExpireSnapshotsImpl` 就会在查询中途把早期快照淘汰，并通过 `SnapshotDeletion` 将该快照独占的旧基线 Parquet 文件从 `RustFS` 彻底删除！

```mermaid
sequenceDiagram
    participant P as PaimonScanPlanner
    participant M as Maintenance (expireSnapshots)
    participant S3 as RustFS (S3)
    participant R as PaimonSplitSource (Lazy Open)
    P->>S3: 读取 snapshot-1 元数据，规划出 Split 列表
    Note over P,R: 查询进入流式背压拉取阶段...
    M->>S3: expireSnapshots(retainMax=1) -> 删除 snapshot-1..9 及旧 Parquet!
    R->>S3: builder.newRead().createReader(split) -> GET data-old.parquet
    S3-->>R: 404 NoSuchKey (FileNotFoundException)
    R-->>R: 抛出 EngineExecutionException: Paimon split reader could not be opened
```

## 2. 实机实验 EXP-5A：复现慢查询断流，并用 `Consumer` 租约与 `Tag` 构建安全门

怎么在不阻塞写入和压缩的前提下，让 `expire_snapshots` 知道“某个历史快照仍在使用中”？Paimon 内核在 `ExpireSnapshotsImpl` 中内置了两道互补的引用水位门禁：

1. **`ConsumerManager`（面向在线流读与慢查询的滑动租约水位）**：
   每个消费者 ID 对应对象存储 `consumer/consumer-<id>` 下的一个轻量 JSON 文件，记录 `nextSnapshot: K`。`ExpireSnapshotsImpl` 计算可删除快照上界时，会读取所有未过期的 Consumer，强制满足：
   $$\text{exclusiveUpperBound} \le \min_{c \in \text{Consumers}} c.\text{nextSnapshot}$$
   只要 `pekko-gateway-lease` 声明盯住 `snapshot-1`，哪怕 `retainMax = 1` 且 `timeRetain = 0s`，`snapshot-1` 及其之后的所有快照也**一个都不允许过期**！查询结束后调用 `deleteConsumer`（并配合表参数 `'consumer.expiration-time'` 兜底网关进程崩溃），即可平滑放行清理。
2. **`TagManager`（面向离线审计与版本回溯的静态快照锚点）**：
   调用 `table.createTag("audit-tag-s2", 2L)` 会把 `snapshot-2` 复制固化到 `tag/tag-audit-tag-s2`。与 Consumer 不同，**Tag 不会阻止后续 `snapshot-1, 2, 3...` 主干快照号本身的过期推进**，但 `SnapshotDeletion` 在物理删除底层 Parquet 和 Manifest 文件前，会先求所有存活 Tag 的文件引用集合，跳过仍被 `audit-tag-s2` 引用的数据文件！

我们在 `bigdata-lab` 上建立未保护表 `orders_expire_unprot` 与受保护表 `orders_expire_protected`（每张表先经过 5 轮写入+全量重压缩，演进出 `snapshot-1 .. snapshot-10`，使得早期 `snapshot-1` 引用的旧 Parquet 文件在 `snapshot-10` 中已被新文件彻底替换）。实机对比结果如下（见 [`part3-5-evidence.txt`](/assets/paimon-storage-series/part3-5-evidence.txt)）：

| 测试组 | `PaimonScanPlanner` 规划快照 | 触发 `expireSnapshots(retainMax=1, timeRetain=0)` | `pekko-query-server` 延迟读取结果 | 释放 `Consumer` 后再次执行 `expire` |
|---|---|---|---|---|
| **未保护组** (`orders_expire_unprot`) | `snapshot-1` | 立即删除 **`9` 个快照**（`snap-1..9` 全部消失） | **失败**：精确抛出 `EngineExecutionException: Paimon split reader could not be opened` | — |
| **受保护组** (`orders_expire_protected`，绑定 `Consumer=1L` + `Tag=2L`) | `snapshot-1` | **过期数量 = `0`**（被 Consumer 水位完整拦截） | **成功**：正常从 `RustFS` 流式读回 **`2` 行**历史快照数据 | 正常回收 **`9` 个快照**，且 `audit-tag-s2` 完好保留（`tagExists = true`） |

这为 `paimon-gateway` 给出了极其清晰的演进路线：
- **常规短查询（秒级～分钟级）**：无需每次写 S3 Consumer 文件，只需保证表级参数 `'snapshot.time-retained'`（默认 `1h`）严格大于网关的全局最大查询超时 `QueryLimits.timeoutMs`（例如网关硬超时 `5min`，快照至少保留 `1h`），即可在时间维度上消除竞态；
- **超大导出流或跨小时联邦分析**：由网关 Coordinator 注册带自动过期时间（`'consumer.expiration-time' = '2h'`）的临时 Consumer 租约，流关闭时主动释放。

## 3. 源码与实机实验 EXP-5B：`OrphanFilesClean` 如何避免误杀在途提交？

最后解决那批“从诞生起就没进过任何 Snapshot”的孤儿文件。我们来看 Paimon `1.2.0` 中 [`OrphanFilesClean`](https://github.com/apache/paimon/blob/release-1.2.0/paimon-core/src/main/java/org/apache/paimon/operation/OrphanFilesClean.java)（及其单机执行子类 `LocalOrphanFilesClean`）的判定算法。

对于表根目录下扫描到的任意数据或元数据文件 $f$，设当前所有存活 `Snapshot`、所有存活 `Tag` 以及衍生 `Changelog` 引用的文件闭包全集为 $R$，清理器执行物理删除的充要条件是**引用不可达且最后修改时间早于安全水位 $T_{\text{olderThan}}$**：

$$
\text{Delete}(f) \iff (f \notin R) \;\land\; (\text{mtime}(f) < T_{\text{olderThan}})
$$

为什么第二项 $\text{mtime}(f) < T_{\text{olderThan}}$ 是绝对不能省掉的保命符？看下面这张时间轴：

```mermaid
flowchart LR
    T1["t = 0.0s: 崩溃 Pod 上传 data-6f2a...parquet (1908B) 后死机"] --> T2["t = 1.5s: 安全水位线 olderThanMillis"]
    T2 --> T3["t = 2.2s: 活跃 Pod 刚完成 prepareCommit 上传在途 Parquet (尚未 commit!)"]
    T3 --> T4["t = 2.3s: 执行 LocalOrphanFilesClean(olderThanMillis)"]
    T4 --> T5["t = 2.5s: 活跃 Pod 正常发布 snapshot-1"]
```

在 $t = 2.3\text{s}$ 清理器运行的那一刻，无论是崩溃 Pod 留下的 `data-6f2a...parquet`，还是活跃 Pod 刚刚刷上 `RustFS` 的新 Parquet 文件，**它们都不在引用闭包 $R$ 中（$f \notin R$）**！如果没有 `olderThanMillis` 水位线（或者有人在运维脚本里错误地传入 `older_than => 当前时间`），活跃 Pod 还没来得及写进 `snapshot-1` 的新数据文件就会被当场删光，紧接着 `snapshot-1` 一旦发布，整张表立刻变成指向 404 空悬指针的损坏表（Corrupted Table）！

我们在 `bigdata-lab` 上用 **EXP-5B** 精确构造了这幕惊险同框：
1. 先用 `crashed-pod` 写入一条 `(order_id=901, 'ORPHAN')`，调用 `prepareCommit()` 将 `1908` 字节的 Parquet 文件刷入 `RustFS`，随即直接关闭写器放弃提交；
2. 等待 `2.2s`，取安全水位时间戳 `cutoff` 落在两者之间；
3. 启动 `active-pod` 写入 `(order_id=101, 'LIVE_IN_FLIGHT')`，调用 `prepareCommit()` 将在途文件刷入 `RustFS`，**暂停在 `commit()` 之前**；
4. 立即运行 `new LocalOrphanFilesClean(tblO, cutoff, false).clean()`；
5. 清理完成后，令 `active-pod` 继续执行 `commit(1L, inFlightMsgs)`，最后用 `pekko-query-server` 查询全表验证是否损坏。

实机输出结果干净利落：

```text
[EXP-5B] Crash Orphan Files vs In-Flight Uncommitted Files (LocalOrphanFilesClean Safety Window):
  * Orphan clean deletedFileCount=1, deletedBytes=1908,
    deletedPaths=[s3://warehouse/paimon-storage-kernel/lab_storage_kernel_p35.db/orders_orphan_clean/dt=2026-12-05/bucket-0/data-6f2a5d99-9732-4dfd-baa5-bef61bc8a353-0.parquet]
  * In-flight writer commit after clean: SUCCESS, Pekko verified rows=[Vector(101, LIVE_IN_FLIGHT)]
```

崩溃遗留的 `1908B` 孤儿文件被精准狙击删除，而正在提交途中的 `active-pod` 文件毫发无损，随后顺利发布 `snapshot-1` 并由 `pekko-query-server` 完整读回 `(101, LIVE_IN_FLIGHT)`！

## 4. 全系列收束：一套可直接落地的生产存储治理清单

走完五篇源码与十组 `RustFS + MySQL + Pekko` 实机实验，我们可以把 Apache Paimon 存储内核的运维参数收束成一份零玄学的核对表：

| 治理维度 | 推荐配置 / 架构约束 | 对应的内核根因（关联篇目） |
|---|---|---|
| **Catalog 与锁后端** | S3/RustFS 环境强制使用 `metastore = jdbc / hive / rest`，禁用裸 `filesystem` 多写 | 弥补 S3 非原子 `rename`，防止无锁 `RenamingSnapshotCommit` 静默覆盖同号快照丢数（第 1 篇） |
| **交互式主键表加速** | 开启 `'deletion-vectors.enabled' = 'true'`，并确保 Compaction 节点挂载充足本地 SSD 临时盘（`IOManager`） | 将 $K$ 路 `SortMergeReader` 转化为单基线文件 + 紧凑 RoaringBitmap `ApplyDeletionVectorReader`（第 2 篇） |
| **流批一体变更流** | 非 CDC 上游配 `'changelog-producer' = 'lookup'` + `'changelog-producer.row-deduplicate' = 'true'`；局部更新必配 `sequence.field` 或 `sequence-group` | 合成完整 `-U / +U`、抑制幂等重发引发的无效撤回风暴、阻断乱序重放回退旧值（第 3 篇） |
| **流写与压缩拓扑** | 所有流写端配 `'write-only' = 'true'`，每张表仅允许**唯一**外部 Compaction 实例（K8s CronJob `concurrencyPolicy: Forbid`） | 使流写与压缩落入 100% 自动 rebase 象限，规避双压缩删除冲突与桶级 DV 索引互相覆盖（第 4 篇） |
| **快照过期与孤儿清理** | `snapshot.time-retained >= max(2 * queryTimeout, 1h)`；长流读配 `'consumer.expiration-time'`；`remove_orphan_files` 的 `older_than` 严禁小于 **`24h`**（默认 `1d`） | 防止慢查询中途 `NoSuchKey` 断流；确保 `older_than` 远大于最长慢 Checkpoint / 大批次写入耗时与节点时钟漂移之和（第 5 篇） |

## 延伸实战：把 5 篇存储内核落地到 Paimon Gateway

如果你希望在自己的 K8s + RustFS 环境里亲手观察本系列讨论的 Snapshot、L0 堆积、Deletion Vectors、Consumer 租约与 Time-Travel，可以参考配套开源项目 [**Xuxiaotuan/paimon-gateway**](https://github.com/Xuxiaotuan/paimon-gateway)：

- **脱离 Flink/Spark 的轻量双服务架构**：`gateway-api`（Spring Boot 控制面 + 内嵌 Vue 3 + CodeMirror 6 SQL 工作台）与 `pekko-query-server`（Scala + Pekko + Calcite + Paimon Java SDK 原生数据面）。
- **内核机制的工程闭环**：
  - 原生直读 `$snapshots` / `$files` / `$schemas` / `$partitions` / `$options` 与 L0/`rawConvertible` 存储体检；
  - 将 `SnapshotNotExistException` / `NoSuchKey` / `FileNotFoundException` 统一分级为 `SNAPSHOT_EXPIRED`（HTTP `410`），并支持可选 `Consumer` 租约锁定快照水位；
  - 针对不可变快照实现 Split 计划缓存 + 多线程局部哈希聚合 + `rawConvertible` 元数据 O(1) `COUNT(*)` 快速路径（`okx_candles` 53.1 万行 `GROUP BY` 实测从 `7.3s` 降至 `3.7s`）。

---

> 全系列实验摘要、原始输出与未验证边界已统一归档至[《Apache Paimon 存储内核系列：独立验证档案》](/paimon-storage-series/verification/)，可随时按实验编号交叉复核。
