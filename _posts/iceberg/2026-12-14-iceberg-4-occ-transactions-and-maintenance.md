---
layout: post
title: "Apache Iceberg 内核剖析（四）：乐观并发控制（OCC）、隔离级别与表维护工程（Compaction 与孤儿清理）"
description: "深度拆解 Apache Iceberg 乐观并发控制（OCC）提交重试循环、Serializable 与 Snapshot Isolation 冲突校验矩阵、Branch/Tag WAP 数据质量门禁，以及 Compaction、快照过期与孤儿文件清理的生产红线。"
permalink: "/2026/12/14/iceberg-4-occ-transactions-and-maintenance/"
keywords: Apache Iceberg, OCC, Snapshot Isolation, Serializable, WAP, Branch, Compaction, Z-Order, Orphan Files
categories: [Iceberg]
tags: [Iceberg, Lakehouse, 湖仓一体, Paimon, 并发控制, 表维护]
mermaid: true
math: true
last_modified_at: 2026-12-14
---

生产环境里的湖仓表从来不是“单写单读”的温室。一个典型的中大型数据湖核心订单表，在同一分钟内可能同时承受五类并发流量：
1. Flink 实时入湖作业每 60 秒向最新分区追加一批数据文件（`FastAppend`）或写入流式行级删除（`RowDelta`）；
2. Spark 批处理作业正在对过去 7 天的迟到订单执行 `MERGE INTO` 修正；
3. 后台运维引擎正在对历史分区跑 `rewrite_data_files`（Compaction）压实小文件并消化 Delete Files；
4. 定时清理任务准备触发 `expire_snapshots` 回收过期快照，甚至执行 `remove_orphan_files` 扫盘清理孤儿文件；
5. 数十个 Trino / StarRocks / Spark BI 查询正挂载在几分钟乃至一小时前的历史快照上做大宽表扫描。

对象存储（S3 / OSS / GCS）既没有分布式行锁，也不支持 POSIX 目录级原子 `rename`。如果没有一套严密的**乐观并发冲突仲裁协议**与**生命周期防误删红线**，轻则作业频繁冲突重试拖垮 SLA，重则出现“写偏斜（Write Skew）漏改数据”、“Compaction 误让已删除记录复活（幽灵行）”，乃至线上慢查询大面积 `404 NoSuchKey`、活跃写入文件被当成孤儿物理抹除等 P0 级数据损坏事故。

在前三篇中，我们分别拆解了 Iceberg 的[四层不可变元数据树与 Catalog CAS 指针](/2026/12/08/iceberg-1-metadata-tree-and-catalog/)、[隐藏分区与 Field ID 安全演进](/2026/12/10/iceberg-2-hidden-partitioning-and-schema-evolution/)以及[CoW / MoR 与 V3 Deletion Vectors 行级更新内核](/2026/12/12/iceberg-3-cow-mor-and-deletion-vectors/)。本篇将深入 `iceberg-core` 事务与运维源码，全面剖析 **OCC 提交重试主循环、隔离级别与 6×6 并发冲突矩阵、`RewriteFiles` 序列号防复活机制、Branch/Tag WAP 数据门禁，以及四大表维护手术的底层算法与防事故红线**。

---

## 1 乐观并发控制（OCC）：`SnapshotProducer` 源码主循环深度剖析

传统关系型数据库习惯用悲观两阶段锁（2PL）协调并发写，但在湖仓一体架构中，悲观锁在物理上根本不可行：
- **写入周期极长且跨引擎**：一个 Spark `MERGE INTO` 可能运行 20 分钟、由 500 个 Executor 并行往 S3 写出 200GB Parquet；在对象存储上维持长达 20 分钟的分布式排他锁，会瞬间把并发吞吐压成单线程，且一旦 Driver 发生 OOM 崩溃，僵尸锁会直接卡死整张表。
- **对象存储原生支持并发写不同路径**：每个写入任务都通过 UUID 生成全局唯一的数据文件名，只要最终元数据指针切换是原子的，数据文件落盘阶段天然完全无锁。

因此，Apache Iceberg 采用 **乐观并发控制（Optimistic Concurrency Control, OCC）**：写者在读取表快照 $S_{\text{base}}$ 后，乐观地假设在自己计算和写出数据文件的漫长过程中，不会发生无法调和的语义冲突；待所有 Data Files 与 Delete Files 落盘完毕后，仅在最终提交 `Snapshot` 的瞬间拉取最新元数据 $S_{\text{latest}}$，执行增量冲突校验、元数据重基（Rebase），再向 Catalog 发起一次毫秒级的 **CAS（Compare-And-Swap）原子指针交换**。

### 1.1 事务操作类继承体系

在 `iceberg-core` 中，所有产生新快照的表变更操作都继承自同一个抽象骨架 `SnapshotProducer<ThisT>`（实现 `SnapshotUpdate<ThisT>` 接口）：

```text
SnapshotUpdate<ThisT>
 └── SnapshotProducer<ThisT>                         <-- 统一封装 OCC 重试循环、ManifestList 写出与失败清理
      ├── FastAppend                                 <-- 纯追加：只写新 Manifest，绝不合并旧 Manifest（O(1) 延迟）
      └── MergingSnapshotProducer<ThisT>             <-- 支持 Manifest 合并、删除条目过滤与冲突校验原语
           ├── MergeAppend                           <-- 批处理默认追加：按阈值自动合并小 Manifest
           ├── BaseOverwriteFiles                    <-- 动态/静态分区覆写、CoW UPDATE/DELETE/MERGE
           ├── BaseRowDelta                          <-- MoR 增量更新（同时提交 DataFile + Pos/Eq Delete + V3 DV）
           ├── BaseRewriteFiles                      <-- Compaction 数据文件/删除文件等价替换
           └── BaseReplacePartitions                 <-- Hive 风格动态覆盖分区
```

这套分层设计极其优雅：**并发控制与 CAS 重试协议完全下沉在 `SnapshotProducer.commit()` 中复用**，而不同业务语义的子类（`FastAppend`、`BaseRowDelta`、`BaseRewriteFiles` 等）只需覆写两个钩子方法：
- `validate(TableMetadata currentMetadata, Snapshot parentSnapshot)`：检查从基线快照 `startingSnapshotId` 到当前最新快照 `currentMetadata` 之间，是否发生了与本事务语义不兼容的并发变更；
- `apply(TableMetadata base, Snapshot snapshot)`：基于最新的 `base` 元数据，生成本次快照需要挂载的最终 `List<ManifestFile>`。

### 1.2 `SnapshotProducer.commit()` 完整状态机与源码逻辑

下面给出 `SnapshotProducer.commit()`（结合 `BaseMetastoreTableOperations.commit()`）的完整状态机流转图与核心源码逻辑拆解：

```mermaid
flowchart TD
    START["1. 写端基于基线快照 S_base 完成所有<br/>Parquet Data/Delete Files 落盘（无锁）"] --> LOOP["2. 进入 Tasks.foreach(ops).retry(...) OCC 主循环"]
    LOOP --> REFRESH["3. ops.refresh() 拉取 Catalog 最新元数据 S_latest"]
    REFRESH --> VALIDATE["4. 子类 validate(S_latest, parentSnapshot)<br/>按隔离级别校验 (S_base, S_latest] 区间变更"]
    VALIDATE -->|"命中语义冲突"| VFAIL["抛出 ValidationException<br/>（不可重试！触发 cleanUncommitted 清理临时清单）"]
    VALIDATE -->|"无语义冲突"| APPLY["5. 子类 apply(S_latest) 生成/复用 Manifests<br/>并写出新的 Manifest List (snap-xxx.avro)"]
    APPLY --> CAS["6. ops.commit(S_latest, updatedMetadata)<br/>写出新 v(N+1).metadata.json 并向 Catalog 发起 CAS 交换"]
    CAS -->|"CAS 成功 (200 OK)"| OK["提交成功！更新元数据指针并按需清理旧 metadata.json"]
    CAS -->|"CAS 失败：CommitFailedException (409 Conflict)"| RETRY{"重试次数 < commit.retry.num-retries<br/>且未超总超时?"}
    RETRY -->|"是：清理本次新写 Manifest List，指数退避后重入"| REFRESH
    RETRY -->|"否：重试耗尽"| CFAIL["抛出 CommitFailedException 中止事务"]
    CAS -->|"网络超时：CommitStateUnknownException"| UNKNOWN["严禁清理数据文件与清单！<br/>直接向上抛错交由调度层人工/幂等核查"]
```

深入看 `org.apache.iceberg.SnapshotProducer#commit` 的核心实现骨架（对应 Apache Iceberg `1.6+ / 1.7+` 源码脉络）：

```java
// org.apache.iceberg.SnapshotProducer (核心提交流程提炼)
@Override
public void commit() {
  Snapshot newSnapshot;
  long startTimeMillis = System.currentTimeMillis();
  try {
    Tasks.foreach(ops)
        .retry(base.propertyAsInt(COMMIT_NUM_RETRIES, COMMIT_NUM_RETRIES_DEFAULT)) // 默认 4 次
        .exponentialBackoff(
            base.propertyAsInt(COMMIT_MIN_RETRY_WAIT_MS, COMMIT_MIN_RETRY_WAIT_MS_DEFAULT),     // 默认 100ms
            base.propertyAsInt(COMMIT_MAX_RETRY_WAIT_MS, COMMIT_MAX_RETRY_WAIT_MS_DEFAULT),     // 默认 60,000ms
            base.propertyAsInt(COMMIT_TOTAL_RETRY_TIME_MS, COMMIT_TOTAL_RETRY_TIME_MS_DEFAULT), // 默认 30min
            2.0 /* 指数退避因子 */)
        .onlyRetryOn(CommitFailedException.class) // 注意：ValidationException 绝不重试！
        .countAttempts(commitMetrics().attempts())
        .run(
            taskOps -> {
              // Step 1: 强制刷新最新 TableMetadata（首轮可复用或二次确认，冲突重试必刷）
              Snapshot newSnapshotAttempt = apply();
              newSnapshotRef.set(newSnapshotAttempt);

              // Step 2: 构造新 TableMetadata（推进 targetBranch 指针、分配新 sequenceNumber）
              TableMetadata.Builder update = TableMetadata.buildFrom(base);
              if (base.snapshot(newSnapshotAttempt.snapshotId()) != null) {
                // 幂等兜底：若该 snapshotId 已被之前的未知状态提交写入，直接短路成功
                return;
              }
              update.setBranchSnapshot(newSnapshotAttempt, targetBranch);

              // Step 3: Catalog CAS 原子提交（HMS/JDBC/REST/DynamoDB）
              taskOps.commit(base, update.build());
            });
  } catch (CommitStateUnknownException commitStateUnknownException) {
    // 致命红线：服务端可能已经 CAS 成功但回包丢了！绝不能调用 cleanAll() 删文件！
    throw commitStateUnknownException;
  } catch (RuntimeException e) {
    // 明确知道提交未生效（ValidationException 或 CommitFailedException 耗尽）
    // 清理本次事务新写出的临时 Manifest List 和临时 Manifests
    cleanAll();
    throw e;
  }
}
```

这段不到 40 行的核心主循环里，藏着 **4 个极关键的工程内幕**：

1. **只重算轻量级元数据，绝不重算 TB 级数据文件**：当两个并发写者同时向 Catalog 发起 CAS 撞车抛出 `CommitFailedException` 时，重试循环回到 `apply()`：
   - 已经写入 S3 的 Parquet Data/Delete Files **纹丝不动**；
   - `SnapshotProducer` 内部维护了 `manifestCache`（以及 `newManifests` 追踪器），只要已写出的新增 Data Manifest 里的 `sequence_number` 标记为未分配（`UNASSIGNED_SEQ`，交由 Manifest List 继承）且无需与别人合并，**甚至连新写的 Manifest File 都可以直接复用**，只需要重新拉取 `S_latest` 的 Manifest List、把自己的新 Manifest 追加进去、写出一个新的几十 KB 的 `snap-*.avro` 文件即可！
   - 一次完整的 OCC 重试耗时通常在 **100ms–500ms** 级别，彻底消除了计算重跑的成本。
2. **`onlyRetryOn(CommitFailedException.class)` 的精准分层**：
   - `CommitFailedException` 表示“物理 CAS 抢号失败”（例如 `REST Catalog` 返回 `409 Conflict`，`JdbcCatalog` 的 `UPDATE iceberg_tables SET metadata_location = ? WHERE table_name = ? AND metadata_location = ?` 影响行数为 `0`，或 HMS 乐观锁版本不匹配），此时业务语义可能完全不冲突，理应刷新最新快照后重试；
   - `ValidationException` 表示“逻辑冲突校验未通过”（例如在 `Serializable` 隔离下检测到对手盘往同一过滤区间写入了新数据），再怎么重算元数据都无法消除业务语义冲突，必须立刻失败向上抛给引擎（Spark/Flink）决定是否整作业重跑。
3. **`CommitStateUnknownException` 绝对不能清理文件**：假设写者向 REST Catalog 发送了 `POST /tables/orders`，Catalog 服务端其实已经完成了数据库 CAS 切换，但在返回 HTTP 200 响应的瞬间网络闪断导致客户端触发 `SocketTimeoutException`。此时 Iceberg 会将其包装为 `CommitStateUnknownException`（区别于明确的 `409`）。如果客户端误以为提交失败而调用 `cleanAll()` 删除了刚写的 Manifest 甚至数据文件，就会瞬间把刚刚生效的最新快照变成**指向 404 空悬文件的损坏表**！因此 Iceberg 在源码中硬性规定：遇到 `CommitStateUnknownException` **严禁清理任何已落盘文件**，宁可留下少量孤儿文件留给 3 天后的 `remove_orphan_files` 兜底。
4. **`FastAppend` vs `MergeAppend` 的重试代价差异**：
   - Flink 实时流默认使用 `FastAppend`：每次提交只生成 1 个独立的 Delta Manifest 追加到 Manifest List 尾部，**不合并历史 Manifest**，也不读取旧 Manifest 内容，单次提交与重试均为 $O(1)$ 延迟，最适合每秒/每分钟级高频提交；
   - Spark 批写入默认使用 `MergeAppend`：当旧的细碎 Manifest 数量达到 `commit.manifest.min-count-to-merge`（默认 `100`）时，会在提交阶段把多个小 Manifest 归并成不超过 `commit.manifest.target-size-bytes`（默认 `8MB`）的大 Manifest；若此时高频发生 OCC 冲突，合并计算会略微拉长重试耗时，因此流写场景应坚持 `FastAppend` + 后台异步 `rewrite_manifests`。

### 1.3 Catalog 层 CAS 提交的四种物理实现

`BaseMetastoreTableOperations.commit(base, metadata)` 的工作分为两步：先在无锁状态下将新的 `v(N+1).metadata.json` 完整写到对象存储，再调用子类 `doCommit(base, metadata)` 完成原子指针切换：

| Catalog 类型 | 原子 CAS 物理原语 | 失败信号 | 生产并发承载力 |
| --- | --- | --- | --- |
| **REST Catalog**（Polaris / Gravitino / Unity / S3 Tables） | 客户端发送 `Requirements`（如 `AssertRefSnapshotId`、`AssertTableUUID`）+ `Updates`，服务端在后端事务库/状态机中原子校验并更新 | HTTP `409 Conflict` → `CommitFailedException` | **最高**（支持服务端轻量化重试与权限解耦） |
| **JDBC Catalog** | `UPDATE iceberg_tables SET metadata_location = :new, previous_metadata_location = :old WHERE catalog_name = :c AND table_namespace = :ns AND table_name = :t AND metadata_location = :old` | `updatedRows == 0` → `CommitFailedException` | 高（受限于单表行锁 QPS，百级并发提交无压力） |
| **Hive Metastore (HMS)** | 申请 HMS 表级排他锁（`acquireLock`）→ 再次拉取 `Table.parameters["metadata_location"]` 比对是否等于 `base.location` → `alter_table` → 释放锁 | 锁超时或 `metadata_location` 已漂移 → `CommitFailedException` | 中（HMS Thrift 锁易成高频流写瓶颈） |
| **AWS Glue / DynamoDB** | Glue `UpdateTable` 携带 `VersionId` 乐观锁；DynamoDB 使用 `ConditionExpression: metadata_location = :expected` | `ConcurrentModificationException` / `ConditionalCheckFailedException` | 高（全托管无锁服务） |

> **关键生产参数调优**：当同一张核心表同时存在 10+ 个并发流写或 Spark 分区回刷任务时，默认的 `commit.retry.num-retries = 4` 往往偏小，很容易在高峰期抖动报错。生产建议将其上调至 `10–20`，同时配置合理的 `commit.retry.min-wait-ms = 200` 与 `commit.retry.max-wait-ms = 10000`，让指数退避配合随机抖动（Jitter）把尖峰冲突平滑错开。

---

## 2 隔离级别与 6×6 并发冲突矩阵深度推导

光靠 Catalog 的 CAS 指针交换只能保证**元数据文件不互相覆盖（物理原子性）**，并不能保证**行级语义正确（逻辑隔离性）**。要理解 Iceberg 的事务隔离设计，必须先看清分布式湖仓中最经典的并发异常——**写偏斜（Write Skew）**。

### 2.1 什么是湖仓里的写偏斜（Write Skew）？

设表 `orders` 在基线快照 $S_{10}$ 中包含分区 `dt = '2026-12-15'` 的 100 条状态为 `'NEW'` 的美国区订单。现在有两个事务并发启动，均以 $S_{10}$ 为基线：
- **事务 $T_1$（Spark 批更新）**：执行 `UPDATE orders SET discount = 0.2 WHERE dt = '2026-12-15' AND region = 'US' AND status = 'NEW'`。$T_1$ 扫描了 $S_{10}$ 中的 100 条订单，花 3 分钟写好了修改后的新文件，准备提交。
- **事务 $T_2$（Flink 实时流追加）**：在 $T_1$ 跑了 1 分钟时，向 `dt = '2026-12-15'` 追加了一条新的美国区 `'NEW'` 订单 `order_id = 99999`，抢先提交成了快照 $S_{11}$。

现在 $T_1$ 准备提交成 $S_{12}$：
- 如果系统允许 $T_1$ 直接 Rebase 到 $S_{11}$ 上提交，最终快照 $S_{12}$ 里就会出现一条**既属于 `'2026-12-15'`、又是 `'US'` 和 `'NEW'`、但 `discount` 却没有变成 `0.2` 的漏网订单 `99999`**！
- 无论按串行顺序 $T_1 \to T_2$（先打折旧单再进新单，合理吗？若业务视角认为 $T_1$ 提交时间晚于 $T_2$，全局历史却无法解释）还是 $T_2 \to T_1$（新单也必须被打折），在严格的 **可串行化（Serializable）** 语义下，这都是典型的**幻读 / 写偏斜违例**！

### 2.2 源码中的四大冲突校验原语

为了在毫秒级元数据层面精确拦截冲突而不去扫 Parquet 数据内容，`MergingSnapshotProducer`（被 `BaseOverwriteFiles`、`BaseRowDelta`、`BaseRewriteFiles` 继承）基于两个关键参数——**起始快照 `startingSnapshotId`（$S_{\text{base}}$）** 与 **冲突检测谓词 `conflictDetectionFilter`（$P_{\text{filter}}$，即 SQL 的 `WHERE` 条件或 `MERGE ON` 匹配范围）**——遍历区间 $(S_{\text{base}}, S_{\text{latest}}]$ 内的所有增量快照（`SnapshotUtil.ancestorsBetween`），提供了四把精密的校验手术刀：

1. **`validateAddedDataFiles(base, startingSnapshotId, conflictDetectionFilter, caseSensitive)`**（常称 `validateNoConflictingDataFiles`）：
   - **算法**：扫描 $(S_{\text{base}}, S_{\text{latest}}]$ 中所有状态为 `ADDED` 的 Data Files，利用 Manifest 里保存的分区值与列级 Min/Max 统计信息，通过 `InclusiveMetricsEvaluator(schema, conflictDetectionFilter)` 判断该新增文件**是否可能包含满足 $P_{\text{filter}}$ 的行**。
   - **数学不变量**：
     $$\forall f \in \text{AddedDataFiles}(S_{\text{base}}, S_{\text{latest}}], \quad \text{MetricsMayMatch}(f, P_{\text{filter}}) = \text{false}$$
   - **触发失败**：一旦有任何一个新增数据文件的分区或 Min/Max 区间与 $P_{\text{filter}}$ 相交，立刻抛出 `ValidationException: Found conflicting files that can contain records matching <filter>`！
2. **`validateNoNewDeleteFiles(base, startingSnapshotId, conflictDetectionFilter, caseSensitive)`**（常称 `validateNoConflictingDeleteFiles`）：
   - **算法**：扫描 $(S_{\text{base}}, S_{\text{latest}}]$ 中新增的 Position Delete / Equality Delete / V3 DV 文件。若新增删除文件覆盖的分区或指标区间与当前事务的 $P_{\text{filter}}$（或当前事务读取的数据文件集）相交，则拒绝提交，防止当前事务基于过期的行状态算出错误更新值（Lost Update）。
3. **`validateDeletedDataFiles(base, startingSnapshotId, ...)`**（等价于不重复删除校验）：
   - **算法**：对于 CoW 覆写或 Compaction 要移除的旧数据文件集合 $\Delta^-_{\text{data}}$，校验它们在 $(S_{\text{base}}, S_{\text{latest}}]$ 中未被其他并发事务提前 `DELETED`。
   - **数学不变量**（与我们在[Paimon 第四篇](/2026/12/05/paimon-storage-4-occ-conflict-matrix/)中剖析的 `FileStoreCommitImpl.noConflictsOrFail` 不变量一完全同构！）：
     $$\Delta^-_{\text{data}} \cap \text{DeletedDataFiles}(S_{\text{base}}, S_{\text{latest}}] = \emptyset$$
4. **`validateDataFilesExist(base, startingSnapshotId, referencedDataFiles, skipResolvingDeletes)`**：
   - **算法**：专用于 MoR `BaseRowDelta` 提交 Position Delete 或 V3 Deletion Vectors。因为 Position Delete / DV 内部通过 `(referenced_data_file_path, row_pos)` 硬指向具体基线数据文件，如果 $(S_{\text{base}}, S_{\text{latest}}]$ 期间有并发 CoW 更新或 Compaction 把某个被引用基线文件 `D_k` 删掉了，再提交指向 `D_k` 的删除文件要么失效、要么变成无主垃圾。因此强制校验：
     $$\forall d \in \text{ReferencedDataFiles}(\Delta^+_{\text{pos\_del}}), \quad d \in \text{LiveDataFiles}(S_{\text{latest}})$$

### 2.3 `Serializable` vs `Snapshot Isolation` 的精确映射

Iceberg 允许通过三个表级属性分别为三类 DML 单独设定隔离级别（默认均为最严格的 `serializable`）：

```sql
ALTER TABLE catalog.dw.orders SET TBLPROPERTIES (
    'write.delete.isolation-level' = 'serializable', -- 默认 serializable，可选 snapshot
    'write.update.isolation-level' = 'snapshot',     -- 按业务需求放宽至 snapshot
    'write.merge.isolation-level'  = 'snapshot'      -- 极大降低流批混写 MERGE 冲突率
);
```

两种隔离级别在底层调用校验原语的**精确区别**只有一条，但影响巨大：

| 校验维度 | `Serializable`（默认，可串行化） | `Snapshot Isolation`（快照隔离） |
| --- | --- | --- |
| **防并发修改同一批旧文件**（`validateDeletedDataFiles` / `validateDataFilesExist`） | **强制校验**（拒绝双删 / 引用丢失） | **强制校验**（拒绝双删 / 引用丢失） |
| **防并发新增 Delete Files 影响已读行**（`validateNoNewDeleteFiles`） | **强制校验**（按 `conflictDetectionFilter` 拦截） | 仅校验是否影响到**本事务实际修改的文件**（`validateNoNewDeletesForDataFiles`） |
| **防并发新追加 Data Files（幻读 / Write Skew）**（`validateAddedDataFiles`） | **强制校验**（同过滤条件内任何新 Append 均导致失败） | **跳过校验！（允许并发 Append 正常共存）** |
| **流批混写场景提交冲突率** | 高（只要 Flink 每分钟往当天分区 Append，Spark 跑 10 分钟的当天分区 `MERGE` 必然失败） | **极低**（只要 Flink 是纯追加不改旧文件，Spark `MERGE` 可直接安全 Rebase 提交） |

> **架构师选型准则**：如果业务执行的是**全局不变式强一致更新**（例如“把当前所有未锁定余额扣减并校验总账不为负”），必须保留 `serializable`；如果业务执行的是**按主键回刷历史订单 / 维表 CDC 同步**（Flink 实时流持续追加新订单，Spark 夜间 `MERGE INTO` 修正 T-1 订单或按上游增量批次更新），且业务允许本次 `MERGE` 只作用于它启动快照 $S_{\text{base}}$ 时已存在的记录，则将 `write.merge.isolation-level` 调为 `snapshot` 往往能将作业冲突失败率从 50%+ 直接压降到接近 0%。

### 2.4 完整 6×6 并发操作冲突矩阵

设事务 A 正在尝试提交（横行），而在 A 读取基线快照 $S_{\text{base}}$ 之后、提交之前，事务 B 已经抢先提交成了 $S_{\text{latest}}$（纵列）。下表逐格推导 Iceberg V2/V3 引擎的精确冲突仲裁结果（建议对照[Paimon 第四篇 OCC 冲突矩阵](/2026/12/05/paimon-storage-4-occ-conflict-matrix/)体会两套存储内核的差异）：

| 正在提交 (A) \ 并发已提交 (B) | `FastAppend`（纯追加） | `MergeAppend`（合并清单追加） | `Overwrite`（CoW 覆写 / 删除） | `RowDelta`（MoR 增删 / DV） | `RewriteFiles`（Compaction） | `ExpireSnapshots`（快照过期） |
| --- | --- | --- | --- | --- | --- | --- |
| **`FastAppend`** | **成功**（自动 Rebase，零数据冲突） | **成功**（自动 Rebase） | **成功**（自动 Rebase） | **成功**（自动 Rebase） | **成功**（自动 Rebase） | **成功**（不改变存活数据面） |
| **`MergeAppend`** | **成功**（自动 Rebase，按需重合并清单） | **成功**（自动 Rebase） | **成功**（自动 Rebase） | **成功**（自动 Rebase） | **成功**（自动 Rebase） | **成功**（CAS 重试一次元数据即可） |
| **`Overwrite` (CoW)** | `Serializable` 且新文件命中 filter → **失败**；`Snapshot` 或跨分区 → **成功** | 同左（`MergeAppend` 与 `FastAppend` 数据语义等价） | 删除文件有交集或同 filter 碰撞 → **失败**；互不相交 → **成功** | B 的 Delete 命中 A 要删的文件或 filter → **失败**；不相交 → **成功** | B 替换了 A 要删的旧文件 → **失败**；跨文件组 → **成功** | 若 $S_{\text{base}}$ 已被过期清理 → **失败**（无法追溯祖先链校验）；否则 **成功** |
| **`RowDelta` (MoR)** | `Serializable` 且新文件命中 filter → **失败**；`Snapshot` 或跨分区 → **成功** | 同左 | B 删掉了 A 的 PosDel/DV 引用的基线文件 → **失败**；不相交 → **成功** | 同 filter 或改同批基线文件（如双写 V3 DV 同一文件）→ **失败**；不相交 → **成功** | B 压实移除了 A 的 PosDel/DV 引用的基线文件 → **失败**；跨文件组 → **成功** | 若 $S_{\text{base}}$ 已被过期清理 → **失败**；否则 **成功** |
| **`RewriteFiles` (Compaction)** | **成功**（纯追加不影响待压实输入文件，零冲突！） | **成功**（自动 Rebase） | B 删除了 A 的任一输入数据文件 → **失败**（No Double-Delete） | B 提交 **PosDel/DV** 指向 A 的输入文件 → **失败**；B 仅提交 **EqDel** → **成功！（靠 `starting-sequence-number` 保驾，见下节！）** | 两个 Compaction 选中重叠文件 → **失败**；文件组无交集 → **成功** | 若 $S_{\text{base}}$ 已过期 → **失败**；否则 **成功** |
| **`ExpireSnapshots`** | **成功**（CAS 重试基于最新快照重算） | **成功** | **成功** | **成功** | **成功** | 并发双跑 `ExpireSnapshots` → CAS 重试后一般 **成功**，但工程上严禁并发双跑以防重复 S3 Delete 浪费配额 |

注意矩阵最后一列的隐藏边界：**如果 `ExpireSnapshots` 在一个运行长达数小时的 Spark `MERGE` 或 `Compaction` 期间，把该作业依赖的 `startingSnapshotId`（$S_{\text{base}}$）给过期清除了**，那么当作业准备提交调用 `validate()` 沿快照链表回溯 `ancestorsBetween(S_latest, S_base)` 时，会因为找不到 $S_{\text{base}}$ 节点而直接抛出 `ValidationException: Cannot determine history between starting snapshot ... and current snapshot`！这再次印证了后文将强调的快照保留窗口安全边界。

### 2.5 源码级深挖：`RewriteFiles` 如何借助 `starting-sequence-number` 防幽灵行复活？

这是 Apache Iceberg V2/V3 并发协议中最精妙、也最容易在自研维护工具中踩坑的一段逻辑。设想以下极为常见的生产并发时序：

1. **$t_0$（`seq = 10`，快照 $S_{10}$）**：分区内有两个小文件 `D1`（含 `(id=42, status='OLD')`）和 `D2`。后台 Compaction 作业基于 `startingSnapshotId = S10`（对应序列号 `startingSeq = 10`）启动，读取 `D1` 和 `D2`，准备把它们合并压实成一个大文件 `D_new`。
2. **$t_1$（`seq = 11`，快照 $S_{11}$）**：Compaction 还在辛勤合并数据时，Flink 流式 CDC 收到一条 `DELETE(id=42)`，快速向同一分区提交了一个 **Equality Delete 文件 `EqDel_11`**（`data_sequence_number = 11`，删除条件 `id = 42`）。
3. **$t_2$（`seq = 12`，快照 $S_{12}$）**：Compaction 合并完成，提交 `RewriteFiles`：逻辑删除 `{D1, D2}`，逻辑新增 `{D_new}`（注意：`D_new` 是基于 $S_{10}$ 合并出来的，里面**依然包含 `(id=42, status='OLD')`**）。

现在停下来想一个致命问题：我们在[第三篇](/2026/12/12/iceberg-3-cow-mor-and-deletion-vectors/)学过 Iceberg V2 的序列号可见性铁律——**一个序列号为 $seq_{\text{del}}$ 的 Equality Delete 文件，只对满足 $seq_{\text{data}} < seq_{\text{del}}$ 的数据文件生效**（防止误杀未来重新插入的同主键新行）。

- **灾难场景（如果 `D_new` 像普通追加文件一样拿到提交时的 `data_sequence_number = 12`）**：
  下游读端读取 $S_{12}$ 时，看到 `D_new` 的 `data_sequence_number = 12`，而 `EqDel_11` 的 `data_sequence_number = 11`。因为 $12 \not< 11$，引擎会误以为 `D_new` 是“删除之后才新插入的数据”，于是**跳过 `EqDel_11` 不再过滤 `D_new`**——本该在 $S_{11}$ 被彻底删除的 `(id=42, status='OLD')` 瞬间**起死回生（幽灵行复活 / Zombie Row Resurrection）**！

```mermaid
sequenceDiagram
    participant C as Compactor (RewriteFiles)
    participant Cat as Iceberg Catalog
    participant F as Flink CDC Stream
    participant R as Query Engine (Reader)

    Note over Cat: S10 (seq=10): 存活文件 D1(id=42,'OLD'), D2
    C->>Cat: 读取 S10 (记录 startingSeq = 10)，开始合并 D1+D2 -> D_new
    F->>Cat: 提交 S11 (seq=11): 新增 EqDel_11 (DELETE id=42)
    Note over Cat: S11 (seq=11): D1(seq=10) 被 EqDel_11(seq=11) 正确屏蔽
    C->>Cat: 提交 S12 (seq=12): 删除 {D1,D2}，新增 D_new<br/>显式指定 data_sequence_number = 10, file_sequence_number = 12!
    R->>Cat: 查询 S12
    Note over R: 检查可见性：D_new.data_seq(10) < EqDel_11.data_seq(11)<br/>EqDel_11 继续生效，id=42 依然保持被删除状态！
```

Iceberg V2 规范通过在 `ManifestEntry` 中拆出**两个独立的序列号字段**彻底根治了这个问题：
- **`data_sequence_number`（数据逻辑序列号）**：代表文件中数据内容**在逻辑时间轴上的诞生时刻**，用于参与所有 Delete File 的可见性比较；
- **`file_sequence_number`（文件物理提交序列号）**：代表这个物理文件**实际被写入元数据快照的时刻**，用于增量扫描和审计。

在 `BaseRewriteFiles` API 中，Compaction 引擎必须显式传入基线快照的序列号：

```java
// org.apache.iceberg.RewriteFiles 生产级安全提交范式
table.newRewrite()
    .validateFromSnapshot(startingSnapshot.snapshotId()) // 校验 (S10, S_latest] 是否被删或加了 Position Delete
    .dataSequenceNumber(startingSnapshot.sequenceNumber()) // 关键！将 D_new 的逻辑序号钉死在 10，而非 12！
    .rewriteFiles(
        filesToDelete,       // {D1, D2}
        deleteFilesToDelete, // 本次已应用消除的旧 Delete Files
        filesToAdd,          // {D_new} -> ManifestEntry.data_sequence_number = 10, file_sequence_number = 12
        deleteFilesToAdd)
    .commit();
```

同时，你也能瞬间明白为什么在上面的 6×6 冲突矩阵里，`RewriteFiles` 对并发的 **Equality Delete** 和 **Position Delete** 态度截然不同：
- **遇到并发 `Equality Delete`（$S_{11}$）**：Equality Delete 是按**列值**（`id = 42`）匹配的，与物理文件路径和行号无关！只要把 `D_new` 的 `data_sequence_number` 钉回 `startingSeq = 10`，`EqDel_11` 就能毫无损耗地继续作用于 `D_new`，因此 **Compaction 与流式 Equality Delete 可以高并发无冲突共生**！
- **遇到并发 `Position Delete` / V3 `DV`（$S_{11}$）**：Position Delete 和 DV 是按**物理坐标 `(file_path = 'D1', pos = 5)`** 匹配的！一旦 `D1` 被重写合并成了 `D_new`，原行号 `pos = 5` 已经面目全非，新生成的 `PosDel_11` 会彻底失效。因此 `BaseRewriteFiles` 在 `validate()` 阶段一旦检测到 $(S_{10}, S_{\text{latest}}]$ 期间有新 Position Delete 指向了 `{D1, D2}`，**必须果断拒绝本次 Compaction 提交**（抛出 `ValidationException`），让下轮压实把 `PosDel_11` 一并读入并物理消化！

---

## 3 Branch & Tag：零拷贝的 WAP（Write-Audit-Publish）数据质量门禁

在传统的 Hive / 离线数仓工程里，为了防止上游脏数据（主键重复、核心金额字段全 NULL、上游接口截断导致行数暴跌 50%）直接污染线上核心表，数据研发不得不维持一套沉重的“Staging 临时表模式”：
1. 先把 T+1 批次数据写进一张独立临时表 `dw.orders_staging_20261215`；
2. 跑数据质量（DQ）探针校验临时表；
3. 校验通过后，再执行一次全量 `INSERT OVERWRITE TABLE dw.orders PARTITION (dt='2026-12-15') SELECT * FROM dw.orders_staging_20261215`。

这套老办法有两个硬伤：**存储写入 I/O 翻倍（同一份数据写两遍）**，且第 3 步的 `INSERT OVERWRITE` 在 Hive 语义下往往伴随非原子空窗期或漫长的二次 Shuffle。

Apache Iceberg 在 `metadata.json` 的顶级字段 `refs` 中，原生引入了类似 Git 的 **Branch（可变分支指针）** 与 **Tag（不可变历史标签）**，将 **WAP（Write-Audit-Publish，写入-审计-发布）** 做成了**零数据拷贝、$O(1)$ 元数据切换**的一等公民能力。

### 3.1 `metadata.json` 中的 `refs` 数据结构

打开一份启用了分支与标签的 `metadata.json`，可以看到 `refs` 只是一个几十字节的轻量级指针映射表：

```json
{
  "current-snapshot-id": 8912045120001,
  "refs": {
    "main": {
      "snapshot-id": 8912045120001,
      "type": "branch",
      "min-snapshots-to-keep": 10,
      "max-snapshot-age-ms": 259200000
    },
    "audit_20261215": {
      "snapshot-id": 8912045998877,
      "type": "branch",
      "max-ref-age-ms": 259200000,
      "min-snapshots-to-keep": 5
    },
    "release_2026_12_eom": {
      "snapshot-id": 8912045120001,
      "type": "tag",
      "max-ref-age-ms": 31536000000
    }
  }
}
```

- **Branch（分支）**：独立演进的快照链表头指针。默认主干名为 `main`。每个分支可单独配置三条保留策略：`max-ref-age-ms`（分支本身无更新多久后自动过期）、`min-snapshots-to-keep`（分支至少保留几个快照）与 `max-snapshot-age-ms`（分支快照保留时长）；
- **Tag（标签）**：钉死在某个特定 `snapshot-id` 上的不可变命名锚点，可独立设置 `max-ref-age-ms`（例如财报合规要求保留 365 天，即便 `main` 主干每天滚动过期 3 天前的快照，被 Tag 锚定的数据文件也绝对不会被 `expire_snapshots` 物理删掉）。

### 3.2 两种 WAP 演进模式对比

Iceberg 历史上提供过两代 WAP 机制，生产新架构**强烈建议采用第二代 Branch-based WAP**：
- **第一代（Legacy `spark.wap.id` Staged Snapshot）**：写入作业设置 `spark.wap.id = <uuid>` 后，会提交一个**游离快照**（不推进 `main` 指针），审计通过后调用 `cherrypick_snapshot(snapshot_id)` 合入 `main`。局限在于**难以支持多条 SQL / 多个作业连续写入同一审计批次**，且无法通过标准表名语义直接路由写流量。
- **第二代（Modern Branch-based WAP）**：基于 `main` 拉出隔离分支 `audit_20261215`，整个 ETL DAG（包括多段 `INSERT`、`UPDATE`、`MERGE`）全部面向该分支提交；下游 BI/分析用户查 `main` 丝毫不受影响；审计通过后执行 `fast_forward('main', 'audit_20261215')`，只需把 `main` 的 `snapshot-id` 指针原位拨到分支头即可发布！

```mermaid
flowchart LR
    M1(("S100<br/>main")) -->|"1. CREATE BRANCH<br/>audit_20261215"| B1(("S101<br/>Write 批次1"))
    B1 --> B2(("S102<br/>MERGE 修正"))
    B2 --> DQ{"2. 数据质量门禁审计<br/>(行数 / 空值 / 主键唯一 / 对账)"}
    DQ -->|"通过 (PASS)"| FF["3a. CALL fast_forward('main', 'audit_20261215')<br/>O(1) 原子推进 main 指向 S102，零数据拷贝！"]
    DQ -->|"拦截 (FAIL)"| DROP["3b. DROP BRANCH audit_20261215<br/>丢弃脏分支，线上 main 仍停留在 S100 毫发无损"]
    FF --> TAG["4. 可选：CREATE TAG release_20261215<br/>固化月末/日终不可变审计快照"]
```

### 3.3 生产级 Spark SQL WAP 完整流水线实战

下面是一套可直接嵌入 Airflow / DolphinScheduler 的完整 WAP 生产 SQL 模板：

```sql
-- =========================================================================
-- Stage 0: 建表/一次性开启表的 WAP 能力
-- =========================================================================
ALTER TABLE iceberg_cat.dw.orders SET TBLPROPERTIES (
    'write.wap.enabled' = 'true'
);

-- =========================================================================
-- Stage 1 (Write): 拉出带 3 天自动过期兜底的隔离审计分支，写入当日批次
-- =========================================================================
ALTER TABLE iceberg_cat.dw.orders
CREATE OR REPLACE BRANCH audit_20261215
RETAIN 3 DAYS
WITH SNAPSHOT RETENTION 5 SNAPSHOTS;

-- 方式 A：会话级绑定（适合已有复杂 ETL 脚本零代码改造）
SET spark.wap.branch = audit_20261215;

INSERT INTO iceberg_cat.dw.orders
SELECT * FROM iceberg_cat.ods.orders_daily_clean
WHERE order_ts >= TIMESTAMP '2026-12-15 00:00:00'
  AND order_ts <  TIMESTAMP '2026-12-16 00:00:00';

-- 同一审计分支内可以继续执行修正性 MERGE / DELETE，全部对 main 不可见！
MERGE INTO iceberg_cat.dw.orders t
USING iceberg_cat.ods.orders_refund_patch s
ON t.order_id = s.order_id AND t.order_ts >= TIMESTAMP '2026-12-14 00:00:00'
WHEN MATCHED THEN UPDATE SET t.status = s.status, t.refund_amt = s.refund_amt;

-- 方式 B：显式分支标识符语法（无需修改 Session 配置，适合跨分支联合 SQL）
-- INSERT INTO iceberg_cat.dw.orders.branch_audit_20261215 SELECT ...;

-- =========================================================================
-- Stage 2 (Audit): 对比 main 与 audit_20261215 执行多维 DQ 质量门禁
-- =========================================================================
WITH main_stats AS (
    SELECT COUNT(*) AS cnt, COALESCE(SUM(pay_amount), 0) AS gmv
    FROM iceberg_cat.dw.orders VERSION AS OF 'main'
    WHERE order_ts >= TIMESTAMP '2026-12-14 00:00:00'
),
audit_stats AS (
    SELECT
        COUNT(*) AS cnt,
        COUNT(DISTINCT order_id) AS distinct_cnt,
        SUM(CASE WHEN user_id IS NULL OR pay_amount < 0 THEN 1 ELSE 0 END) AS bad_rows,
        COALESCE(SUM(pay_amount), 0) AS gmv
    FROM iceberg_cat.dw.orders VERSION AS OF 'audit_20261215'
    WHERE order_ts >= TIMESTAMP '2026-12-14 00:00:00'
)
SELECT
    a.cnt - m.cnt                         AS delta_rows,
    a.cnt - a.distinct_cnt                AS duplicate_pk_cnt,
    a.bad_rows                            AS invalid_row_cnt,
    ROUND((a.gmv - m.gmv) / NULLIF(m.gmv, 0), 4) AS gmv_growth_rate
FROM audit_stats a CROSS JOIN main_stats m;

-- 调度器断言：delta_rows > 0 AND duplicate_pk_cnt = 0 AND invalid_row_cnt = 0

-- =========================================================================
-- Stage 3 (Publish / Abort): 原子发布或丢弃，外加合规打标与应急回滚
-- =========================================================================
-- [分支 3a：DQ 通过] 原子 Fast-Forward 推送到 main（耗时 < 100ms，零文件重写）
CALL iceberg_cat.system.fast_forward('dw.orders', 'main', 'audit_20261215');
ALTER TABLE iceberg_cat.dw.orders DROP BRANCH audit_20261215;

-- 为月末财务封账快照打上 1 年不可变合规 Tag
ALTER TABLE iceberg_cat.dw.orders
CREATE TAG release_2026_12 RETAIN 365 DAYS;

-- [分支 3b：DQ 失败] 直接丢弃脏分支，线上 main 完全零感知
-- ALTER TABLE iceberg_cat.dw.orders DROP BRANCH audit_20261215;

-- [应急预案：发布后发现业务逻辑缺陷] 一键毫秒级回滚到指定快照或历史 Tag
-- CALL iceberg_cat.system.rollback_to_snapshot('dw.orders', 8912045120001);
-- CALL iceberg_cat.system.set_current_snapshot(table => 'dw.orders', ref => 'release_2026_12');
```

> **工程踩坑提醒——`fast_forward` 的前提条件**：`fast_forward(table, 'main', 'audit_branch')` 要求 **`main` 当前指向的快照必须是 `audit_branch` 的严格祖先节点**！如果在 `audit_branch` 运行 DQ 的 10 分钟里，另一个流写或后台任务已经把 `main` 往前推进了新的快照，那么 `main` 和 `audit_branch` 就会分叉，`fast_forward` 会报 `Cannot fast-forward: main is not an ancestor of audit_20261215`！
> 应对策略有二：① 对纯 Append 类审计分支改用 `CALL system.cherrypick_snapshot('dw.orders', <audit_snapshot_id>)` 把新增提交摘取并 Rebase 到最新 `main`；② 若表存在持续实时流写入且包含行级变更，应避免长耗时离线分支直接 `fast_forward`，而应在低峰维护窗口内执行，或将分支 WAP 用于日终批处理表 / 离线数仓层。

---

## 4 生产级表维护工程四大手术与防误删红线

与 Apache Paimon 可以在 Flink 流写算子内部自动内嵌 Compaction 不同，**Apache Iceberg 本身是一套纯表格式规范，没有内置常驻的后台守护进程**。一张高吞吐 Iceberg 表如果只管写不管维护，只需运行 7 天就会出现四大经典劣化症状：
1. 小文件爆炸（数万个几百 KB 的 Parquet）+ MoR Delete Files 堆积，导致 Trino/Spark 读查询延迟飙升 10 倍甚至 OOM；
2. Manifest Files 碎片化（上万个 10KB 的小 Manifest），导致 Query Planning 单规划阶段就要吃掉 20 秒和数 GB Driver 内存；
3. 历史快照与废弃数据文件无限累积，对象存储月账单翻 5–10 倍；
4. 作业 OOM 崩溃与 OCC 重试残留的孤儿文件永远占用存储空间。

因此，生产落地 Iceberg 必须建立周期性的**四大维护手术**调度体系（可通过 Spark Procedures、Flink `TableMaintenance` Actions 或 Apache Amoro / Snowflake Managed Maintenance 编排），并且**死守每一把手术刀的安全红线**。

### 4.1 手术一：`rewrite_data_files`（数据文件压实与多维空间聚簇）

`rewrite_data_files` 是 Iceberg 性能调优的绝对核心，它同时承担三项职责：**合并小文件（消小）**、**切分超大文件（防倾斜）**、以及**物理应用并消除 MoR Position/Equality Delete 与 V3 DV（消删）**。

#### 三大重写策略深度对比

| 策略 | 底层排序原理 | CPU / Shuffle 开销 | 适用查询模式与剪枝收益 |
| --- | --- | --- | --- |
| **`binpack`**（默认） | 贪心装箱算法：仅按文件大小组合读写，不重新排序记录 | **最低**（无全局 Shuffle，纯 Map 端合并） | 适合刚入湖的热分区高频小文件快速压实、紧急消除堆积的 Delete Files |
| **`sort`** | 按指定列（如 `order_id` 或 `tenant_id, event_ts`）字典序排序 | 中（需按排序键全局/分区内 Range Partition Shuffle） | 对**第一排序列**的范围/等值过滤剪枝率高达 95%+；但对第二、第三列单独过滤基本无加速效果 |
| **`zorder`** | **Z-Order 空间填充曲线（Morton Code）**：将多个维度列的二进制位交错拼接成一个一维键再排序，把多维空间中邻近的点映射到相邻的数据文件中 | 中高（位交错编码 + Range Shuffle） | 当查询条件经常**任意组合 2–4 个高基数过滤列**（如 `WHERE tenant_id = ?`、`WHERE region = ?`、`WHERE user_id = ?` 交替出现）时，可让每个维度都实现 80%–95% 的 Min/Max 文件级跳过！ |

> **Z-Order 维度诅咒提示**：Z-Order 的空间局部性收益会随着维度数量增加呈指数衰减。工程最佳实践是 **Z-Order 列数严格控制在 2–4 列**，且不要把本身已经是分区键的列放进 `zorder(...)` 里白白浪费位宽！

#### 执行引擎与“防长作业白干”的救命参数

`rewrite_data_files` 在底层会把符合条件的待重写文件按分区切分成若干个 **File Group**（每组上限由 `max-file-group-size-bytes` 控制，默认 `100GB`），并发数由 `max-concurrent-file-group-rewrites` 控制（默认 `5`）。

这里有四个生产**必须显式配置**的关键参数：
1. **`partial-progress.enabled = 'true'` + `partial-progress.max-commits = '10'`**：
   - **默认是 `false`！** 在默认模式下，哪怕压实了 20 个分区、跑了 1 个小时，所有 File Group 也要等到最后一秒打包成 **1 个巨型 `RewriteFiles` 快照**一次性提交。一旦第 59 分钟有某个分区发生了并发 Delete 冲突，**整整 1 小时的计算全部报废回滚**！
   - 开启 `partial-progress.enabled = true` 后，每完成一批 File Group 就提交一次增量 `RewriteFiles` 快照（最多拆成 `max-commits` 笔提交），即使个别热分区冲突失败，其余 95% 分区的压实成果全部落袋为安！
2. **`delete-file-threshold = '2'`（MoR 表救命参数！）**：
   - 默认值竟然是 `Integer.MAX_VALUE`！这意味着如果你的分区里只有 2 个 256MB 的大文件（不触发小文件合并条件 `min-input-files = 5`），哪怕它头上已经挂了 50 个 Delete Files，默认配置的 `rewrite_data_files` 也**根本不会去动它**！
   - 只要是 MoR 表，务必显式设置 `'delete-file-threshold' = '2'`（关联删除文件数 $\ge 2$ 即强制压实）以及 `'delete-ratio-threshold' = '0.2'`（某数据文件被删除行数占比超过 20% 即重写，回收物理空间并提速扫描）。
3. **`min-file-size-bytes` / `max-file-size-bytes` / `target-file-size-bytes`**：
   - `target-file-size-bytes` 建议设为 `268435456`（256MB）或 `536870912`（512MB）；
   - `min-file-size-bytes` 默认 `0.75 * target`，`max-file-size-bytes` 默认 `1.80 * target`，落在此健康区间内且未触发删除阈值的文件会被自动跳过，避免对已健康的大文件做无意义的重复写放大。
4. **`rewrite-job-order = 'bytes-asc'`**（或 `files-desc`）：优先压实碎片化最严重的小文件分区，在有限维护窗口内最大化查询加速 ROI。

```sql
-- 生产级分层压实范式：
-- 1) 对近 2 小时热分区高频跑轻量 binpack（每 15 分钟一次，快速消小文件与 Delete Files）
CALL iceberg_cat.system.rewrite_data_files(
    table    => 'dw.orders',
    strategy => 'binpack',
    where    => 'order_ts >= current_timestamp() - INTERVAL 2 HOURS',
    options  => map(
        'target-file-size-bytes',             '268435456',
        'min-input-files',                    '5',
        'delete-file-threshold',              '2',
        'delete-ratio-threshold',             '0.2',
        'max-concurrent-file-group-rewrites', '10',
        'partial-progress.enabled',           'true',
        'partial-progress.max-commits',       '10'
    )
);

-- 2) 对昨日已封口冷分区低峰跑一次 Z-Order 深度聚簇（每天凌晨一次）
CALL iceberg_cat.system.rewrite_data_files(
    table      => 'dw.orders',
    strategy   => 'sort',
    sort_order => 'zorder(tenant_id, region, user_id)',
    where      => 'order_ts >= TIMESTAMP "2026-12-14 00:00:00" AND order_ts < TIMESTAMP "2026-12-15 00:00:00"',
    options    => map(
        'target-file-size-bytes',             '536870912',
        'rewrite-all',                        'true',
        'max-file-group-size-bytes',          '107374182400',
        'max-concurrent-file-group-rewrites', '5',
        'partial-progress.enabled',           'true',
        'partial-progress.max-commits',       '20'
    )
);
```

### 4.2 手术二：`rewrite_manifests`（元数据清单重组加速 Planning）

很多团队只盯着数据文件压实，却忽略了元数据清单的碎片化。假设 Flink 流写作业每 1 分钟执行一次 `FastAppend`，一天就会往 Manifest List 里追加 `1,440` 个仅有 10KB 的小 Manifest File；一周下来就是 10,000+ 个小 Manifest。

当 Trino 或 Spark 收到一条只查昨天某 1 小时数据的 SQL 时，虽然这些小 Manifest 里的分区范围跨度混乱交错，规划器（Planner）依然不得不向 S3 发起数千次并发 `GET` 把它们全部拉进 Driver 内存反序列化。结果就是**实际扫描 Parquet 只花 0.8 秒，Query Planning 却卡了 15 秒！**

`rewrite_manifests` 的核心原理是：
1. 读取当前快照中所有存活的 Data Manifests（按 `partition-spec-id` 分组，兼容分区演进后的多 Spec 表）；
2. 将所有 `DataFile` 条目按**分区元组（Partition Tuple）聚类排序**；
3. 按 `commit.manifest.target-size-bytes`（默认 `8MB`）切分写出全新的大 Manifest Files，使每个 Manifest 的 `lower_bounds / upper_bounds` 分区范围紧密连续、互不交错；
4. 原子提交一个 `replace` 类型的新快照。

```sql
-- 将碎清单按分区聚簇重组为 ~8MB 的规整大 Manifest（默认使用 Spark 缓存加速，大表可设 use_caching => false 防 Executor 内存紧张）
CALL iceberg_cat.system.rewrite_manifests(
    table       => 'dw.orders',
    use_caching => true
);
```

重组之后，10,000 个零碎 Manifest 往往直接缩减为 15–30 个边界清晰的 8MB Manifest，Query Planning 耗时立竿见影地从十几秒回落至 **100ms–300ms**，且同时大幅削减 S3 LIST/GET API 费用。

### 4.3 手术三：`expire_snapshots`（快照过期与引用闭包回收）

执行完 `rewrite_data_files` 和 `rewrite_manifests` 后，你会发现一个反直觉的现象：**对象存储的已用空间不仅没变小，反而瞬间变大了将近一倍！**

原因非常简单：Iceberg 的不可变模型决定了压实生成的 `D_new` 只是挂进了新快照 $S_{N+1}$，而被替换掉的旧小文件 `{D1..D100}` 依然被历史快照 $S_N, S_{N-1}, \dots$ 引用着以支持 Time Travel 和正在执行的慢查询。**只有执行 `expire_snapshots` 把老快照从元数据中淘汰，旧数据文件才会被真正物理删除！**

#### 底层可达性垃圾回收（GC）算法

Iceberg 提供两种物理文件清理策略（由系统自动根据是否存在分支/多父链选择）：
1. **`IncrementalFileCleanup`**（无复杂分支时的快速路径）：沿着被过期的快照链，只扫描那些在过期快照中被标记为 `DELETED`、且未被后续任何存活快照重新引用的文件进行精准清理，避免扫描全表历史清单；
2. **`ReachableFileCleanup`**（存在多 Branch / Tag 时的完备图可达性分析）：从所有存活 `refs`（`main` + 全部 Branch + 全部 Tag）和存活快照出发，遍历构建全量可达文件集合 $R_{\text{live}}$（含 Manifest Lists、Manifests、Data Files、Delete Files、Puffin Stats Files），再与过期快照集合引用的文件求差集 $R_{\text{expired}} \setminus R_{\text{live}}$ 执行物理删除。

```sql
CALL iceberg_cat.system.expire_snapshots(
    table                  => 'dw.orders',
    older_than             => TIMESTAMP '2026-12-12 00:00:00', -- 严格保留 72 小时安全窗
    retain_last            => 20,                              -- 至少保留最近 20 个快照
    max_concurrent_deletes => 16,                              -- 并发批量删除线程数
    stream_results         => true,                            -- 必须开启！防止百万级待删路径撑爆 Driver OOM
    clean_expired_metadata => true                             -- 同步清理不再被任何快照引用的废弃旧 Schema / Spec
);
```

#### `expire_snapshots` 三条生产安全红线

1. **红线一：`older_than` 必须严格大于「最长运行查询 + 流消费延迟 + 长事务写入时间」**：
   - 正如我们在[Paimon 第五篇](/2026/12/05/paimon-storage-5-lifecycle-orphan-clean/)中实机复现的慢查询竞态：查询引擎在规划期绑定了旧快照 $S_k$ 并拿到了 Split 列表，若执行期 `expire_snapshots` 抢先把 $S_k$ 和它的旧基线 Parquet 删掉了，读端延迟打开 Split 时会立刻抛出 S3 `404 NoSuchKey`（`FileNotFoundException`）！
   - 更要注意与 Paimon 的一个重要机制差异：Paimon 内置了 `ConsumerManager`（通过 `consumer/consumer-<id>` 租约文件主动卡住过期水位），而 **Apache Iceberg 目前并没有原生的运行时 Consumer 租约机制**！因此 Iceberg 生产环境**绝对不能把 `older_than` 设成几十分钟**，常规推荐保留 **24–72 小时**（若涉及 6 小时级大作业或需支持 T-1 误操作回滚，直接设为 3–5 天，并在表属性固化默认值 `'history.expire.max-snapshot-age-ms' = '259200000'`）。
2. **红线二：别忘了清理膨胀的 `v*.metadata.json` 文件本身！**
   - `expire_snapshots` 只清理快照指向的 Avro/Parquet 文件，**默认并不会删除历史遗留的 `metadata/00001-xxx.metadata.json`**！高频流写表跑一个月会堆积 4 万多个上 MB 的 `metadata.json`，每次清理或查目录都要拖慢系统，建表时务必开启 `write.metadata.delete-after-commit.enabled`（见下方配置）。
3. **红线三：大表务必设置 `stream_results => true`**：否则 Spark Procedure 会把所有待删文件路径收集到一个 `List` 里回传给 Driver，一次清理 500 万个历史小文件直接打爆 Driver 堆内存。

```sql
-- 防止历史 v*.metadata.json 无限膨胀的必配表属性
ALTER TABLE iceberg_cat.dw.orders SET TBLPROPERTIES (
    'write.metadata.delete-after-commit.enabled' = 'true',
    'write.metadata.previous-versions-max'       = '100'
);
```

### 4.4 手术四：`remove_orphan_files`（孤儿文件清理与防灾难性误删铁律）

前面提到的三类异常会在对象存储上留下“幽灵垃圾”——**孤儿文件（Orphan Files）**：
- 写入任务把 50GB Parquet 写到 S3 后 Executor/Driver OOM 崩溃，从未向 Catalog 提交；
- OCC 重试耗尽或发生 `CommitStateUnknownException` 后残留的未引用文件；
- 手动 `spark.wap.id` 废弃批次未清理的游离数据。

由于这些文件从未进入过任何存活或已过期的 `Snapshot`，`expire_snapshots` 对它们完全视而不见，只能依靠 `remove_orphan_files` 执行“全盘扫目录 + 与全部存活元数据求差集”的重量级 GC：

$$\text{OrphanSet} = \{ f \in \text{ListFiles}(\text{table\_location}) \mid f \notin R_{\text{all\_metadata}} \;\land\; \text{mtime}(f) < T_{\text{olderThan}} \}$$

**但请把下面这句话刻在运维手册的第一页：`remove_orphan_files` 是整个 Iceberg 生态中破坏力最大、最容易引发不可逆全表删库事故的高危操作！** 生产中必须铁血遵守以下**四条防灾难误删红线**：

```mermaid
flowchart TD
    SCAN["1. 分布式列举 table_location 下全部物理文件"] --> META["2. 解析全部存活 metadata.json / Snapshots / Refs<br/>构建全局可达引用闭包 R_all"]
    META --> NORM["3. 严格校验 URI Scheme 与 Authority 一致性<br/>(防 s3:// vs s3a:// 误判全表为孤儿！)"]
    NORM -->|"发现 Scheme/Prefix 不一致"| ABORT["prefix_mismatch_mode = ERROR<br/>立即熔断中止！绝不执行删除"]
    NORM -->|"校验一致"| DIFF["4. 求差集 (Listed - R_all) 且 mtime < older_than (必须 >= 72h)"]
    DIFF --> DRY{"5. 是否先执行 dry_run = true<br/>并人工/脚本核验待删比例 < 阈值?"}
    DRY -->|"首次/大批量变更"| AUDIT["输出待删清单供审计，不执行物理删除"]
    DRY -->|"审计通过"| DEL["6. 执行受控并发物理删除"]
```

#### 四条血泪级防误删铁律

1. **铁律一：`older_than` 严禁小于 3 天（72 小时，官方强制默认值）！**
   - 刚刚启动 20 分钟的 Spark `MERGE` 或 Flink 写入作业，其已经落盘到 S3 但尚未 `commit()` 到 Catalog 的**在途文件（In-flight Files）**，此刻同样满足 $f \notin R_{\text{all\_metadata}}$！
   - 如果有人为了急着省磁盘把 `older_than` 设成“10 分钟前”，`remove_orphan_files` 会把正在跑的活跃任务刚写好的 Parquet 直接删光；5 分钟后该任务成功提交 Catalog，整张表的最新快照立刻变成指向 404 不存在文件的 **Corrupted Snapshot**（与[Paimon 第五篇 EXP-5B](/2026/12/05/paimon-storage-5-lifecycle-orphan-clean/) 揭示的物理机理完全一致！）。
2. **铁律二：严禁对「共享目录表」或使用 `add_files` / `snapshot` 跨表引用的父目录执行无隔离扫描！**
   - 假如两张表 `table_a` 和 `table_b` 因为历史迁移配置了相同的 `write.data.path` 根目录，或者表 B 通过 `CALL system.snapshot` / `add_files` 零拷贝挂载了表 A 目录下的文件；此时一旦在表 A 上执行 `remove_orphan_files`，表 A 的元数据里根本没有表 B 独有文件的记录，清理器会把表 B 的所有存活生产数据当成“孤儿”瞬间清空！
   - 同样，如果人为把自定义日志、外部检查点目录放在了 Iceberg 表的 `location` 子目录下，也必须通过 `location` 参数仅限定扫描 `table_location/data` 与 `table_location/metadata`，严禁扫表外共享根路径。
3. **铁律三：警惕 `s3://` vs `s3a://` / HDFS NameService URI 前缀不一致陷阱！**
   - 这是社区真实发生过多次的“一键删光全表”惨案：假设当年 Spark 用 Hadoop FileIO 写表时，元数据里记录的路径是 `s3a://prod-lake/dw/orders/data/001.parquet`；后来运维换用 AWS `S3FileIO` 跑清理任务，`LIST` 出来的路径变成了 `s3://prod-lake/dw/orders/data/001.parquet`。
   - 如果做字符串差集时不统一 Scheme，系统会判定 `s3://...` **100% 不在 `metadata.json` 引用集合里**，直接把全表 50TB 存活数据当成孤儿删得干干净净！
   - **保命配置**：永远保留默认的 `prefix_mismatch_mode => 'ERROR'`（发现 Scheme/Authority 差异直接报错中止，**严禁设为 `DELETE`**），并在跨 FileIO 场景下显式声明 `equal_schemes => map('s3a,s3n', 's3')` 与 `equal_authorities`。
4. **铁律四：上线前强制 `dry_run => true` + 自动化占比熔断阈值**：
   - 在生产定时调度中，先跑一遍 `dry_run => true` 统计待删文件数；若待删文件数超过当前表存活文件总数的 20% 或超过安全阈值，自动触发告警人工复核，切勿盲目自动放行物理删除！

```sql
-- Step 1: 永远先跑 dry_run 核对清单（注意 older_than 严格留足 >= 3 天！）
CALL iceberg_cat.system.remove_orphan_files(
    table                => 'dw.orders',
    older_than           => TIMESTAMP '2026-12-12 00:00:00',
    dry_run              => true,
    equal_schemes        => map('s3a,s3n', 's3'),
    prefix_mismatch_mode => 'ERROR'
);

-- Step 2: 核对无误后关闭 dry_run 执行清理，控制并发删除速率避免打满 S3 限流
CALL iceberg_cat.system.remove_orphan_files(
    table                  => 'dw.orders',
    older_than             => TIMESTAMP '2026-12-12 00:00:00',
    max_concurrent_deletes => 16,
    dry_run                => false,
    equal_schemes          => map('s3a,s3n', 's3'),
    prefix_mismatch_mode   => 'ERROR'
);
```

### 4.5 四大表维护手术生产排班总览表

| 维护手术 | 推荐调度频率 | 核心资源消耗 | 必配关键参数 | 头号生产红线 |
| --- | --- | --- | --- | --- |
| **`rewrite_data_files`** | 热分区 `binpack` 每 15–60 分钟；冷分区 `zorder` 每日低峰 1 次 | 高（Executor CPU + 磁盘 Shuffle + 对象存储带宽） | `partial-progress.enabled=true`、`delete-file-threshold=2`、`target-file-size-bytes=256MB~512MB` | 漏配 `delete-file-threshold` 导致 MoR Delete 堆积；未开 `partial-progress` 导致长作业一撞就白干 |
| **`rewrite_manifests`** | 流写表每 2–6 小时 1 次；批表每日 1 次 | 低（轻量级 Avro 元数据读写） | `use_caching=true`（超大表可关） | 流写表长期不跑导致数万碎清单拖爆 Query Planning |
| **`expire_snapshots`** | 每日 1–4 次（必须在压实之后触发才能释放空间） | 低–中（元数据遍历 + S3 批量 Delete） | `older_than >= 72h`、`retain_last >= 20`、`stream_results=true` + 开启 `write.metadata.delete-after-commit.enabled` | `older_than` 短于线上慢查询或长事务周期，引发 `404 NoSuchKey` 或提交祖先链断裂 |
| **`remove_orphan_files`** | 每周 1 次（低峰窗口） | 中（全目录 `LIST` 扫描开销大） | `older_than >= 72h`、`prefix_mismatch_mode='ERROR'`、`equal_schemes`、先 `dry_run=true` | **`older_than` 过短误删在途写入文件**；跨共享目录扫描误删邻表；`s3://` vs `s3a://` 误判删库 |

---

## 小结

本篇彻底打通了 Apache Iceberg 生产稳定性的两大核心命脉：
1. **并发事务内核**：`SnapshotProducer.commit()` 将沉重的数据文件落盘留在锁外，仅在提交末段通过 Catalog CAS 原子切换，并在遇到 `CommitFailedException` 时靠轻量级元数据 Rebase 指数退避重试；借助 `startingSnapshotId` + 四大校验原语精确区分 `Serializable` 与 `Snapshot Isolation`；而 `RewriteFiles` 通过将新文件的 `data_sequence_number` 钉回 `startingSequenceNumber`，优雅解决了后台压实与并发流式 Equality Delete 交错时的“幽灵行复活”难题。
2. **治理与表维护工程**：Branch & Tag 让 WAP 数据质量门禁实现了零数据拷贝与毫秒级发布/回滚；而 `rewrite_data_files`、`rewrite_manifests`、`expire_snapshots`、`remove_orphan_files` 四大手术与严格的安全红线，决定了生产湖仓的查询延迟、存储成本与零数据损坏底线。

至此，我们已经从底到顶完整剖开了 Apache Iceberg 的四大内核支柱。最后一篇，我们将把 **Apache Iceberg** 与本站另一套实机源码验证过的硬核专栏主角 **Apache Paimon** 拉上同一张架构终极对决台，从第一性原理给出不和稀泥的底层取舍剖析与企业级混合湖仓落地方案——见[第五篇：湖仓双雄架构对决——Apache Iceberg vs Apache Paimon 底层取舍与选型指南](/2026/12/15/iceberg-5-iceberg-vs-paimon-architecture/)。
