---
layout: post
title: "Pekko CDC（四）：全量快照如何无缝转实时（LOW / HIGH / F 与在线 DDL）"
description: "深入拆解无锁批转流协议、UnifiedTableCdcStream 声明式拓扑、4 路并行 Chunk 快照的 Merkle 确定性证明与 Fail-Closed 在线 DDL 演进。"
permalink: /2026/10/18/pekko-cdc-4-protocol-design/
keywords: Pekko, CDC, Snapshot, Watermark, ParallelChunk, UnifiedTableCdcStream, OnlineDDL
categories: [Pekko]
tags: [CDC, Pekko, MySQL, 协议设计]
mermaid: true
math: true
last_modified_at: 2026-12-03
---

> **Pekko CDC 深度源码系列导航**（源码基线：[`e8c674d`](https://github.com/Xuxiaotuan/pekko-reference/tree/e8c674d) · 历史全量 Fence 归档：[`v1-full-fence`](https://github.com/Xuxiaotuan/pekko-reference/tree/v1-full-fence)）
> [（一）Shared Reader 与 Cluster Sharding](/2026/10/18/pekko-cdc-1-resident-tasks/) · [（二）确定性身份与同事务 Ledger](/2026/10/18/pekko-cdc-2-recovery-contract/) · [（三）6 崩溃切点与在线物理回收](/2026/10/18/pekko-cdc-3-mysql-journal-experiment/) · **（四）无锁批转流与在线 DDL（本篇）** · [（五）源码对照 Flink CDC 3.6.0](/2026/10/18/pekko-cdc-5-flink-comparison/)

在不锁源表（绝不使用 `FLUSH TABLES WITH READ LOCK`）的前提下，把一张正在持续被线上写入的大表 `orders_06` 从零同步到目标库，并在全量完成后无缝切换到实时 binlog 流，是所有 CDC 引擎最核心的协议难题。

如果先扫全量再开 binlog，扫描期间的变更会丢失；如果先开 binlog 再扫全量，快照读出的可能是未来的值，与旧 binlog 交错产生脏覆盖。

本文深入源码，完整拆解 Pekko CDC v2 如何用 **无锁三边界协议（`LOW / HIGH / F`）+ `UnifiedTableCdcStream` 声明式流 + 4 路并行 Chunk 快照 + Fail-Closed 在线 DDL 演进** 解决这个问题。

## 1. 为什么必须有 `B`、`LOW`、`HIGH`、`F` 四个严格边界？

在无锁快照期间，`orders_06` 不断有新事务提交。为了既不丢数据、又不被并发写入污染，协议把整张表的历史时间线切分为三个首尾相接的区间：

```text
binlog 时间线 ──────────────────────────────────────────────────────────────▶
              │            │                    │            │
              B (marker)  LOW                  HIGH          F (verified cutover)
              │            ├──── 快照扫描 U ────┤            │
              │            │ (并行 Chunk 读取)  │            │
              ├────────────┴─── 有限回放 (B..F] ─────────────┼─── 实时流 LiveTail (F..) ──▶
```

四个边界各自承担不可替代的职责：
1. **`B`（Subscription Marker）**：写入 `pekko_capture_control` 并在 `L` 中捕获到的订阅起点，确保此后该表的所有 binlog 变更均已被 `SharedMySQLCapture` 落盘到 `L`，绝不会被 GC 提前清理；
2. **`LOW`（低水位）**：开始切分并扫描快照前记录的 binlog 位点；
3. **`HIGH`（高水位）**：所有快照 Chunk 扫描完成并封口后记录的 binlog 位点。快照读到的任意一行，其真实版本一定落在 `[LOW, HIGH]` 区间内；
4. **`F`（Cutover Fence）**：回放完 `(LOW, HIGH]` 修正窗口后，经过完整 `T / J / D` 证据链验证的正式切流边界。**`F` 不是“当前看到的最大 offset”，而是“经过验证的可切流边界”**。

用集合论可以简洁证明其正确性：设快照扫描结果集为 $U$，区间 $(LOW, HIGH]$ 内的 binlog 变更序列为 $\Delta_{(LOW, HIGH]}$。由于对目标库执行幂等 `UPSERT / DELETE` 满足覆盖律，先应用快照 $U$ 再按序重放 $\Delta_{(LOW, HIGH]}$，目标表在逻辑上**严格等价于源表在 `HIGH` 时刻的一致性快照**：

$$
\text{Apply}\Big(\text{Apply}(\emptyset, U), \; \Delta_{(LOW, HIGH]}\Big) \equiv \text{State}_{\text{source}}(HIGH)
$$

## 2. 源码深潜：`UnifiedTableCdcStream` 用一条声明式流统一批转流

传统 CDC 实现往往把全量快照、增量追平和实时消费写成三段割裂的命令式循环与几百行手工状态机，阅读和维护极其痛苦。

在 Pekko CDC v2 中，[UnifiedTableCdcStream.scala](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/stream/UnifiedTableCdcStream.scala) 直接利用 Pekko Streams 的 `Source.concat`（`++`）与统一背压模型，把整张表的生命周期表达为**一条一目了然的声明式流水线**：

```scala
val unifiedStream: Source[TableStreamEvent, NotUsed] =
  ParallelSnapshotSource(U)           // 阶段 1: Initializing (4 路并行 Chunk 快照)
    .concat(FiniteReplaySource(B..F)) // 阶段 2: CatchingUp   (有限窗口回放 B..F)
    .concat(LiveTailSource(F..))      // 阶段 3: Streaming    (无限实时追平 F..)
    .via(killSwitch.flow)             // 统一优雅停流与 Passivation 闸门
    .mapAsync(1) { batch =>
      // 统一偏序提交：在线 DDL 演进 -> 目标同事务(T) -> Journal(J) -> 确认日志(L)
      for {
        _         <- schemaEvolver.ensureCompatible(batch)
        committed <- sink.commit(batch)
        revision  <- journal.persist(committed)
        _         <- capture.acknowledgeTableBatch(batch, revision)
      } yield committed
    }
```

这条拓扑同时解决了三个工程痛点：
- **零阶段切换竞态**：`concat` 保证只有上游 `ParallelSnapshotSource` 完全排空并封口后，下游 `FiniteReplaySource` 才会拉取第一批回放数据，随后无缝接管 `LiveTailSource`；
- **端到端背压贯穿三阶段**：无论处于全量还是实时，目标 MySQL 变慢时背压信号沿同一条 Stream 自动回传至源端，绝不会在内存里积压 OOM；
- **统一停流语义**：无论是主动 `cancel` 还是空闲 30 分钟触发 `TableActor.Passivate`，只需触发同一个 `UniqueKillSwitch.shutdown()`，三个阶段都能干净排空退出。

## 3. `ParallelChunkSnapshotExecutor`：并行扫描如何保证 Merkle Root 字节级一致？

单线程顺序扫表在大表初始化时太慢，但简单开启多线程 `mapAsyncUnordered(4)` 并行扫 Chunk 会带来一个隐蔽问题：**Chunk 完成顺序是不确定的**，如果按完成顺序哈希，重启后校验 `completionRoot` 就会误报篡改！

[ParallelChunkSnapshotExecutor.scala](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/bootstrap/ParallelChunkSnapshotExecutor.scala) 通过“**并行执行 + 有序归约**”完美兼顾了速度与确定性：

1. **按主键范围预切分 Chunk**：将表 `[minPK, maxPK]` 切分为互不重叠的静态区间 `Chunk(index = 0..M-1)`；
2. **有界并发扫描**：用 Pekko Streams `Source(chunks).mapAsyncUnordered(parallelism = 4)` 并发拉取各 Chunk 数据，每个 Chunk 独立计算确定性 `chunkDigest = SHA256(index, lowKey, highKey, rowCount, rowsHash)`；
3. **按 `chunkIndex` 排序封口**：全部 Chunk 完成后，在内存中按 `chunkIndex` 升序排列，再逐一折叠计算表级 `completionRoot`：

$$
\text{completionRoot} = \text{SHA256}\Big(\text{chunkDigest}_0 \;\|\; \text{chunkDigest}_1 \;\|\; \cdots \;\|\; \text{chunkDigest}_{M-1}\Big)
$$

核心归约代码非常紧凑：

```scala
Source(chunks)
  .mapAsyncUnordered(parallelism)(chunk => Future(scanChunk(chunk))(blockingEc))
  .runWith(Sink.seq)
  .map { results =>
    val ordered = results.sortBy(_.chunkIndex) // 消除并发完成乱序
    val root = ordered.foldLeft(initialDigest) { (acc, c) =>
      sha256(s"$acc|${c.chunkIndex}|${c.rowCount}|${c.chunkDigest}")
    }
    ParallelSnapshotSummary(ordered.map(_.rowCount).sum, ordered.size, root)
  }
```

本地基准（`PekkoCdcE2EComparisonSpec`）实测：20,000 行 / 20 个 Chunk，1 路串行耗时 `363ms`，4 路并行耗时 **`66ms`（5.5x 加速）**，且两种模式产出的 `completionRoot` **64 位十六进制哈希完全一致**。

## 4. 在线 DDL 演进：为什么必须是 Fail-Closed 决策矩阵？

真实业务表随时可能执行 `ALTER TABLE`。如果 CDC 遇到任何 DDL 就直接报错停机，运维会崩溃；但如果对所有 DDL 都盲目透传执行，一旦遇到删列、改主键或类型缩窄，就会造成不可逆的数据截断或主从结构漂移。

[CdcSchemaEvolution.scala](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/bootstrap/CdcSchemaEvolution.scala) 与接入实时流的 [OnlineDdlTableGraphEvolver.scala](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/bootstrap/OnlineDdlTableGraphEvolver.scala) 采用严格的 **Fail-Closed 兼容性矩阵**：

| DDL 变更类型 | 示例 | 判定结果 | 执行行为 |
| :--- | :--- | :--- | :--- |
| 新增可空列或带默认值列 | `ADD COLUMN remark VARCHAR(128) NULL` | **允许在线演进** | 幂等执行目标 `ALTER TABLE`，写入 `pekko_cdc_schema_evolutions_v1` 审计表后继续流式写入 |
| 整数 / 浮点安全拓宽 | `INT → BIGINT`、`FLOAT → DOUBLE` | **允许在线演进** | 无损在线 `ALTER TABLE MODIFY COLUMN`，零停流 |
| 字符串长度安全拓宽 | `VARCHAR(32) → VARCHAR(128)` | **允许在线演进** | 无损在线 `ALTER TABLE MODIFY COLUMN`，零停流 |
| 非空约束放宽 | `NOT NULL → NULL` | **允许在线演进** | 幂等放宽目标列约束 |
| 新增无默认值 `NOT NULL` 列 | `ADD COLUMN tenant_id BIGINT NOT NULL` | **Fail-Closed 拒绝** | 抛出 `CdcSchemaEvolutionException`，`TableActor` 安全转入 `Paused` |
| 类型缩窄 / 精度丢失 | `BIGINT → INT`、`VARCHAR(128) → VARCHAR(32)` | **Fail-Closed 拒绝** | 阻断并暂停，防止目标库静默截断数据 |
| 主键变更 / 字符集变更 | `DROP PRIMARY KEY` / `utf8mb4 → latin1` | **Fail-Closed 拒绝** | 阻断并暂停，保护幂等键与编码一致性 |
| 删除列（默认关闭） | `DROP COLUMN legacy_col` | **默认 Fail-Closed** | 需显式开启 `allowDropColumn = true` 才放行，否则暂停保护下游宽表 |

每一次在线演进都以 `(table, fromSchemaHash, toSchemaHash)` 为幂等键记录在 `pekko_cdc_schema_evolutions_v1` 中：即便在 `ALTER TABLE` 完成后进程崩溃重启，重放时也能准确识别已演进状态而不会重复报 `Duplicate column name`。

## 5. 进入 `STREAMING` 前的 7 项准入核对

进入实时流前，系统逐项核对：
1. 所有 Chunk 拥有 `completionProof` 且 `completionRoot` 闭合；
2. 所有 snapshot page 拥有持久化 receipt；
3. `(LOW, HIGH]` 修正窗口已完整回放；
4. `F` 之前的 `L` 前缀具备完整分页 ACK Proof；
5. 目标 Ledger 支持确定性幂等重放；
6. `BootstrapJournal` 与 `D` 的因果关系可重读验证；
7. 目标 Schema 与源端当前 Schema 版本兼容。

```mermaid
stateDiagram-v2
    [*] --> INITIALIZING
    INITIALIZING --> CATCHING_UP: all chunks sealed + completionRoot verified
    CATCHING_UP --> STREAMING: F and T/J/D verified
    CATCHING_UP --> PAUSED: proof missing or unsafe DDL
    STREAMING --> PAUSED: unsafe DDL or CommitUnknown
    STREAMING --> STOPPING: cancel / Passivate
    STOPPING --> RELEASED: KillSwitch drained
```

下一篇，我们将把这套 Pekko CDC v2 架构放到放大镜下，与 **Flink CDC 3.6.0** 的源码核心（`MySqlSourceEnumerator`、`MySqlHybridSplitAssigner`、Chandy-Lamport Checkpoint）做一次彻底的源码级对照。

## 源码入口

- [`UnifiedTableCdcStream.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/stream/UnifiedTableCdcStream.scala)
- [`BootstrapRunner.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/bootstrap/BootstrapRunner.scala)
- [`ParallelChunkSnapshotExecutor.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/bootstrap/ParallelChunkSnapshotExecutor.scala)
- [`BootstrapAuditor.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/bootstrap/BootstrapAuditor.scala)
- [`BootstrapSnapshot.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/bootstrap/BootstrapSnapshot.scala)
- [`CdcSchemaEvolution.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/bootstrap/CdcSchemaEvolution.scala)
- [`OnlineDdlTableGraphEvolver.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/bootstrap/OnlineDdlTableGraphEvolver.scala)
- [`SnapshotSplitState.scala` (`v1-full-fence` 归档)](https://github.com/Xuxiaotuan/pekko-reference/blob/v1-full-fence/common/src/main/scala/cn/xuyinyin/magic/cdc/snapshot/SnapshotSplitState.scala)
- [`BootstrapProtocol.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/bootstrap/BootstrapProtocol.scala)
