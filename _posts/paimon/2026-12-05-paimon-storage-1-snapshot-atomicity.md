---
layout: post
title: "Paimon 存储内核（一）：对象存储没有原子 rename，如何发布不可变 Snapshot？"
description: "基于 Apache Paimon 1.2.0 源码与 RustFS + MySQL JdbcCatalog + Pekko Query Server 实机对照实验，拆解自底向上的文件发布顺序、无锁 S3 静默丢数反例与表级分布式锁契约。"
permalink: /2026/12/05/paimon-storage-1-snapshot-atomicity/
keywords: Apache Paimon, 对象存储, S3, RustFS, Snapshot, RenamingSnapshotCommit, JdbcCatalogLock, Pekko
categories: [Paimon]
tags: [Paimon, 对象存储, RustFS, JdbcCatalog, 源码分析]
mermaid: true
math: true
last_modified_at: 2026-12-05
---

在本地 POSIX 文件系统或 HDFS 上，湖仓格式发布一个新快照并不难：先把临时文件写到 `.snapshot-1.tmp`，再调用一次原子且不覆盖已有目标的 `rename`，两个并发提交者中必然只有一个能抢到 `snapshot-1`，输家收到失败信号后重新读取最新快照重试。

一旦底层换成 S3 协议对象存储（例如本文实验集群运行的 `RustFS 1.0.0`），这套假设立刻失效：**标准 S3 接口既没有目录级原子 `rename`（本质是 `HEAD + COPY + DELETE` 多步 HTTP 请求），早期通用 `S3AFileSystem` 写入路径默认也是无条件覆盖的 `PUT`。[RenamingSnapshotCommit](https://github.com/apache/paimon/blob/release-1.2.0/paimon-core/src/main/java/org/apache/paimon/catalog/RenamingSnapshotCommit.java) 如果没有外部锁配合，会发生什么？未提交完的数据文件已经躺在桶里，在线查询引擎为什么不会读到脏数据？**

作为《Apache Paimon 存储内核解析》系列的第一篇，我们固定 **Apache Paimon `1.2.0`** 源码基线，在 `bigdata-lab` 集群的 `RustFS 1.0.0 + MySQL 8.4` 上对 `orders` 表跑两组实机实验，并用自研查询网关 `pekko-query-server` 做读侧核验，把 Snapshot 原子发布的充要条件拆清楚。

## 1. 先区分两件事：「防脏读」与「防并发覆盖」

很多讨论把“读者会不会读到半成品快照”与“两个写者会不会互相覆盖”混为一谈。在 Paimon 内核中，这两件事由两套完全正交的机制分别保证：

1. **未提交数据隔离（防脏读）**：由**自底向上的不可变对象写入顺序（Bottom-Up Immutable Publication）**保证，不需要任何读锁；
2. **快照序号单调唯一（防并发覆盖）**：由 **`SnapshotCommit` + 外部互斥锁（如 `JdbcCatalogLock`）或 Catalog 原子 CAS** 保证。

用数学集合表达快照 `S_n` 的可达边界会非常清晰。在任意时刻 `t`，对象存储桶内物理存在的文件全集记为 `O(t)`，而查询引擎在快照 `n` 下可见的数据文件集合记为 `V(S_n)`：

$$
V(S_n) = \bigcup_{m \in \text{ManifestList}(S_n)} \text{LiveEntries}(m) \subseteq O(t)
$$

只要遵循**“先写完子节点并持久化关闭，最后才落盘根指针 `snapshot-n`”**的拓扑序，任何属于在途提交 `n + 1` 的 Parquet 数据文件或 Manifest 文件虽然已经进入 `O(t)`，但只要 `snapshot-(n+1)` 尚未生成，它们就不属于任何 `V(S_k)`（`k <= n`）的引用闭包。读端从不执行 `LIST bucket-0/*.parquet` 盲扫目录，而是严格从 `snapshot-n` 顺藤摸瓜解析 Manifest，因此天然免疫脏读。

```mermaid
flowchart BT
    D0["1. 数据文件落盘 (bucket-0/data-*.parquet)"] --> M1["2. 增量元数据落盘 (manifest/manifest-*)"]
    D1["1. 数据文件落盘 (bucket-1/data-*.parquet)"] --> M1
    M1 --> ML["3. 清单列表落盘 (manifest/manifest-list-*-0, 1)"]
    ML --> SN["4. 唯一可见性切换点 (snapshot/snapshot-1)"]
    SN -.->|"异步最佳努力更新提示"| LT["5. 提示文件 (snapshot/LATEST)"]
```

这里有一个常被误解的细节：**`snapshot/LATEST` 并不是事务提交点，它只是一个加速定位的 Hint 文件。** 在 `SnapshotManager.latestSnapshotId()` 中，即使写者在步骤 4 写完 `snapshot-10` 后、步骤 5 更新 `LATEST` 前崩溃，读端发现 `LATEST` 指向 `9` 时仍会向后探测 `snapshot-10` 是否存在，以真实存在的最高编号 `snapshot-N` JSON 文件为准。

## 2. 实机验证 EXP-1A：`prepareCommit` 与 `commit` 之间的 RustFS 现场

我们在 `bigdata-lab` 隔离仓库 `s3://warehouse/paimon-storage-kernel/lab_storage_kernel.db/orders_visibility` 上建立一张主键为 `(dt, order_id)`、`bucket = 2` 的表，把一次写入拆成两个观测切点：

- **切点 A**：`BatchTableWrite` 写入 10 条订单并调用 `write.prepareCommit()`（刷盘关闭全部 Parquet Writer，生成内存态 `CommitMessage`），但**尚未调用 `commit.commit()`**；
- **切点 B**：调用 `BatchTableCommit.commit(msgs)` 完成快照发布。

在两个切点上，我们同时遍历 `RustFS` 上的真实对象树，并通过 `pekko-query-server` 执行 `SELECT order_id, amount, status FROM orders_visibility LIMIT 100`（完整探针见 [`LabPart1And2.java`](/assets/paimon-storage-series/probes/LabPart1And2.java)，原始输出归档于 [`part1-2-evidence.txt`](/assets/paimon-storage-series/part1-2-evidence.txt)）：

```text
[EXP-1A] Uncommitted vs Committed Visibility on RustFS:
  Objects BEFORE commit (3):
    - dt=2026-12-05/bucket-0/data-dd3399f6-de28-46b8-b1f9-2ab898c89f78-0.parquet (2144B)
    - dt=2026-12-05/bucket-1/data-a4904eaf-f34f-43c0-a769-c7a397b299cb-0.parquet (2087B)
    - schema/schema-0 (561B)
  Pekko Query Server rows BEFORE commit: 0

  Objects AFTER commit (9):
    - dt=2026-12-05/bucket-0/data-dd3399f6-de28-46b8-b1f9-2ab898c89f78-0.parquet (2144B)
    - dt=2026-12-05/bucket-1/data-a4904eaf-f34f-43c0-a769-c7a397b299cb-0.parquet (2087B)
    - manifest/manifest-da27857e-b4e9-4c8b-afaf-abecdbe9858e-0 (2069B)
    - manifest/manifest-list-9e533a89-3033-44b7-87c5-6ee2710a38ae-0 (884B)
    - manifest/manifest-list-9e533a89-3033-44b7-87c5-6ee2710a38ae-1 (1005B)
    - schema/schema-0 (561B)
    - snapshot/EARLIEST (1B)
    - snapshot/LATEST (1B)
    - snapshot/snapshot-1 (574B)
  Pekko Query Server rows AFTER commit: 10
```

可以看到：
1. 在切点 A，两个分桶的 Parquet 数据文件（`2144B` 与 `2087B`）已经完整落入 `RustFS`，如果此时 Writer Pod 被 `SIGKILL`，这两个文件就会变成没有任何 Manifest 引用的**孤儿文件（Orphan Files）**（我们在第 5 篇专门处理它的安全回收）；
2. 此时 `pekko-query-server` 读到的是严格的 `0` 行，因为 `snapshot/` 目录尚不存在；
3. 在切点 B，`FileStoreCommitImpl` 依次写出增量 `manifest-*`（`2069B`，记录本次新增的 2 个数据文件元数据）、基线与增量两份 `manifest-list-*`（`884B` 与 `1005B`），最后写出 `574B` 的 `snapshot/snapshot-1` JSON，`pekko-query-server` 立即精确读回全部 `10` 行。

## 3. 源码拆解：为什么 S3 会击穿无锁 `RenamingSnapshotCommit`？

既然自底向上写文件已经防住了脏读，为什么在 S3 上还会丢数据？我们直接看 Paimon `1.2.0` 中 [`RenamingSnapshotCommit.java`](https://github.com/apache/paimon/blob/release-1.2.0/paimon-core/src/main/java/org/apache/paimon/catalog/RenamingSnapshotCommit.java)（行号 52–74，与 `paimon-bundle-1.2.0.jar` 字节码一致）的核心实现：

```java
// org.apache.paimon.catalog.RenamingSnapshotCommit#commit (Paimon 1.2.0)
@Override
public boolean commit(Snapshot snapshot, String branch, List<PartitionStatistics> statistics)
        throws Exception {
    Path newSnapshotPath =
             branch.equals(DEFAULT_MAIN_BRANCH)
                    ? snapshotManager.snapshotPath(snapshot.id())
                    : snapshotManager.copyWithBranch(branch).snapshotPath(snapshot.id());

    Callable<Boolean> callable =
            () -> {
                boolean committed = fileIO.exists(newSnapshotPath);
                if (!committed) {
                    return fileIO.tryToWriteAtomic(newSnapshotPath, snapshot.toJson());
                }
                return false;
            };
    return lock.runWithLock(callable);
}
```

注意这段代码的隐含前提：
- 当你配置 `metastore = filesystem` 时，`FileSystemCatalog` 构造的 `lock` 是 **`Lock.empty()`**——即 `lock.runWithLock(callable)` 直接裸调 `callable.call()`，没有任何跨线程或跨进程互斥。
- 在本地文件系统或 HDFS 上，`fileIO.tryToWriteAtomic` 底层依赖临时文件加原子不覆盖 `rename`；即便两个进程同时通过了 `!fileIO.exists(snapshot-1)` 检查，操作系统内核或 NameNode 也会保证只有一个 `rename` 返回 `true`。
- 但在 S3（`S3FileIO` / `HadoopFileIO` 走 `S3AFileSystem`）上，`exists(snapshot-1)` 是一次 `HEAD` 请求，`tryToWriteAtomic` 最终退化为向目标键写入或 `COPY + DELETE`。当 Writer A 和 Writer B 同时基于 `snapshot-0` 规划出 `newSnapshotId = 1` 时：

```mermaid
sequenceDiagram
    participant WA as Writer A (Lock.empty)
    participant WB as Writer B (Lock.empty)
    participant S3 as RustFS (S3 Object Store)
    WA->>S3: HEAD snapshot/snapshot-1 (404 Not Found)
    WB->>S3: HEAD snapshot/snapshot-1 (404 Not Found)
    WA->>S3: PUT snapshot/snapshot-1 (指向 A 的 ManifestList)
    S3-->>WA: 200 OK (返回 true，认为提交成功)
    WB->>S3: PUT snapshot/snapshot-1 (无条件覆盖为 B 的 ManifestList!)
    S3-->>WB: 200 OK (也返回 true，认为提交成功!)
```

这是最危险的一类分布式故障——**静默写丢失（Silent Lost Update）**：Writer A 没有收到任何异常，Checkpoint 显示圆满成功，A 写出的 Parquet 文件甚至还完好无损地躺在 `RustFS` 的 `bucket-0/` 里，但 `snapshot-1` 的 JSON 内容已经被 Writer B 彻底覆盖，后续所有 `snapshot-2, 3...` 都将沿着 B 的 `baseManifestList` 演进，A 这一批已确认提交的数据在逻辑视图中人间蒸发！

### `JdbcCatalogLock` 如何补齐这块拼图？

切换到 `metastore = jdbc` 后，`CatalogFactory` 创建 [`JdbcCatalog`](https://github.com/apache/paimon/blob/release-1.2.0/paimon-core/src/main/java/org/apache/paimon/jdbc/JdbcCatalog.java)，并注入 [`JdbcCatalogLock`](https://github.com/apache/paimon/blob/release-1.2.0/paimon-core/src/main/java/org/apache/paimon/jdbc/JdbcCatalogLock.java)（行号 53–59）：

```java
// org.apache.paimon.jdbc.JdbcCatalogLock#runWithLock (Paimon 1.2.0)
@Override
public <T> T runWithLock(String database, String table, Callable<T> callable) throws Exception {
    String lockUniqueName = String.format("%s.%s.%s", catalogKey, database, table);
    return Lock.fromCatalog(this, Identifier.create(database, table)) ...
    // 底层通过 MySQL paimon_distributed_locks 主键唯一约束抢锁，失败则从 50ms 指数退避重试直至 acquireTimeout
}
```

在 `bigdata-lab` 的 MySQL `paimon_catalog` 库中，`paimon_distributed_locks` 以 `lock_id`（例如 `lab-storage-kernel.lab_storage_kernel.orders_s3_jdbclock`）为主键。把 `callable` 包进 `JdbcCatalogLock` 临界区后，时序彻底改变：
1. Writer A 抢到行锁，确认 `snapshot-1` 不存在，写入 `snapshot-1` 并释放 MySQL 锁；
2. Writer B 随后抢到同一把表锁，进入临界区执行 `fileIO.exists(snapshot-1)`，立刻看到 `true`！
3. `RenamingSnapshotCommit.commit()` 向 Writer B 返回 `false`（注意：不是抛异常挂掉，而是返回布尔值 `false`）；
4. 外层 [`FileStoreCommitImpl.tryCommit`](https://github.com/apache/paimon/blob/release-1.2.0/paimon-core/src/main/java/org/apache/paimon/operation/FileStoreCommitImpl.java) 收到 `false` 后进入下一轮循环，重新读取刚才 A 发布的 `snapshot-1`，执行冲突检测（OCC），把 B 的增量 Manifest 嫁接到 `snapshot-1` 之上，生成并提交 **`snapshot-2`**。

## 4. 实机反例与修复对照 EXP-1B：25 行静默蒸发 vs 50 行零丢失

为了证明上述源码推导不是纸上谈兵，我们在同一台 `RustFS 1.0.0` 上建立两张结构完全一致的表：
- 对照组 `orders_s3_nolock`：使用 `metastore = filesystem` 直连 `s3://warehouse/paimon-storage-kernel-nolock`；
- 实验组 `orders_s3_jdbclock`：使用 `metastore = jdbc` 连接 `MySQL 8.4 + s3://warehouse/paimon-storage-kernel`。

两组都执行 **5 轮 × 2 个并发写线程 × 每次写入 5 行新主键 = 预期 50 行、10 个快照**。每一轮中，两个写者各自完成 `prepareCommit` 后在 `CyclicBarrier` 处对齐，同一毫秒发起 `commit.commit()`。实机运行结果如下：

| 对比维度 | 无锁 `filesystem` Catalog (`Lock.empty()`) | `JdbcCatalog` (`JdbcCatalogLock` on MySQL 8.4) |
|---|---|---|
| **抛出的异常数** | **`0`（全部返回成功！）** | **`0`** |
| **最终 `latestSnapshotId`** | **`5`**（每轮两个写者都写同一个 `snapshot-k`） | **`10`**（后进锁者每次自动 rebase 为 `k+1`） |
| **表内实际存活行数** | **`25 / 50`（静默丢失 25 行已提交数据）** | **`50 / 50`** |
| **`pekko-query-server` 核验行数** | `25`（与受损快照一致） | **`50`（完整无损）** |

这组对照数据给出了一条在生产环境绝不能妥协的铁律：**只要底层是未显式启用条件写（Conditional PUT `If-None-Match: *`）的对象存储，Paimon 表就绝对不能用裸 `filesystem` Catalog 承载多写者（哪怕只是“一个流写作业 + 一个外部定时 Compaction/Expire 维护作业”，它们也是两个并发提交者！）。** 必须挂载 `JdbcCatalog`、`HiveCatalog`（带 Metastore 锁）或支持原子提交协议的 `RESTCatalog`。

## 5. 读侧闭环：`pekko-query-server` 如何在网关层固定快照视图？

打通了写侧的不可变快照发布后，我们再看查询网关侧如何消费这一契约。在本地项目 `paimon-gateway-mvp` 的 `pekko-query-server` 模块中，查询被严格拆成**元数据规划（`PaimonScanPlanner`）**与**异步分片流式读取（`PaimonSplitSource`）**两步：

```scala
// pekko-query-server: PaimonScanPlanner.scala (行 71-92, 117-143)
private def selectSnapshot(table: Table, requested: Option[Long]): Either[EngineError, Option[Long]] =
  requested match {
    case Some(snapshotId) =>
      val snapshot = table.snapshot(snapshotId) // 显式 Time-Travel 到指定快照
      if (snapshot == null || snapshot.id() != snapshotId) Left(EngineError.snapshotNotFound)
      else Right(Some(snapshotId))
    case None =>
      val latest = table.latestSnapshot()       // 空表返回 None -> 映射为空流 (EXP-1A 切点 A)
      if (latest.isEmpty) Right(None)
      else Right(Some(latest.get().id()))
  }

private def buildScan(table: Table, snapshotId: Long, ...): Either[EngineError, PlannedScan] = {
  val pinnedTable = table.copy(Map(
    "scan.mode" -> "from-snapshot-full",
    "scan.snapshot-id" -> snapshotId.toString).asJava)
  var readBuilder = pinnedTable.newReadBuilder().withProjection(query.requiredSourceFields.toArray)
  ...
  val splits = readBuilder.newScan().plan().splits().asScala.toVector
  Right(PlannedScan(Some(snapshotId), readType, Some(readBuilder), splits, ...))
}
```

注意 `PaimonScanPlanner` 的两个关键设计：
1. **规划期一次性锚定 `snapshotId`**：不管用户是否传入显式快照号，规划器都会先调 `selectSnapshot` 拿到一个确定的 `Long` 型编号（例如 `snapshot-10`），再通过 `table.copy("scan.snapshot-id" -> "10")` 构造不可变的 `pinnedTable` 生成全部 `DataSplit`。即使 10 毫秒后流写作业提交了 `snapshot-11` 和 `snapshot-12`，`PlannedScan` 手里握住的 `DataSplit` 仍然精确指向 `snapshot-10` 的那批不可变 Parquet 文件，整条 SQL 查询具备严格的快照隔离（Snapshot Isolation）。
2. **那如果查询执行得特别慢，在 `PaimonSplitSource` 逐个打开 Split 期间，后台维护任务把 `snapshot-10` 过期物理删除了呢？** 这正是快照不可变模型唯一的生命周期缺口——我们将在系列第 5 篇实机复现这个故障并给出 `Consumer` 租约保护方案。

## 6. 本篇小结与验证边界

1. **防脏读靠拓扑序，防丢数靠互斥锁/CAS**：Paimon 通过 `DataFile -> Manifest -> Manifest-List -> Snapshot` 的自底向上写入保证未提交文件对读者完全透明；但在缺乏原子不覆盖 `rename` 的 S3/RustFS 上，无锁 `filesystem` Catalog 会在零报错下静默覆盖同号快照（实测 50 行丢 25 行），生产环境必须配合 `JdbcCatalogLock` 等外部互斥锁使并发提交串行 rebase。
2. **本文实验边界说明**：EXP-1A 与 EXP-1B 均在 `bigdata-lab` 单实例 `RustFS 1.0.0` + `MySQL 8.4` 隔离库上基于 Paimon `1.2.0` 验证；实验证明的是协议正确性与并发竞态机理，未测试百写者争抢同一把 MySQL 表锁时的尾延迟上限，也未覆盖对象存储服务端原生 `If-None-Match` 条件写插件的专有实现。

下一篇，我们将进入 `bucket-0` 内部：看看高频流式写入产生的多个 LSM Sorted Run 为什么会在 `RustFS` 上触发密集的 `S3AInputStream - Switching to Random IO seek policy`，以及开启 **Deletion Vectors（删除向量）** 究竟改写了磁盘上的哪些字节。
