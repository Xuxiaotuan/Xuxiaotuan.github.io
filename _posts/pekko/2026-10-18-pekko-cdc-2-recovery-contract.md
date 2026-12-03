---
layout: post
title: "Pekko CDC（二）：一条 UPDATE 如何获得可恢复身份"
description: "沿 orders_06.id=4 的一条 UPDATE，深入源码追踪 GROUP 确定性身份哈希、MySQL 同事务幂等 Ledger 与 TableCdcGraph 严格偏序管线。"
permalink: /2026/10/18/pekko-cdc-2-recovery-contract/
keywords: Pekko, CDC, SourceRecord, Journal, ACK, T/J/D, Ledger, Idempotency
categories: [Pekko]
tags: [CDC, Pekko, MySQL, 源码分析]
mermaid: true
math: true
last_modified_at: 2026-12-03
---

> **Pekko CDC 深度源码系列导航**（源码基线：[`e8c674d`](https://github.com/Xuxiaotuan/pekko-reference/tree/e8c674d) · 历史全量 Fence 归档：[`v1-full-fence`](https://github.com/Xuxiaotuan/pekko-reference/tree/v1-full-fence)）
> [（一）Shared Reader 与 Cluster Sharding](/2026/10/18/pekko-cdc-1-resident-tasks/) · **（二）确定性身份与同事务 Ledger（本篇）** · [（三）6 崩溃切点与在线物理回收](/2026/10/18/pekko-cdc-3-mysql-journal-experiment/) · [（四）无锁批转流与在线 DDL](/2026/10/18/pekko-cdc-4-protocol-design/) · [（五）源码对照 Flink CDC 3.6.0](/2026/10/18/pekko-cdc-5-flink-comparison/)

`orders_06.id=4` 在全量初始化期间发生了一次 UPDATE。Reader 收到了 Debezium 的 `SourceRecord`，目标库最终也出现了新值。但在分布式故障恢复语境下，**“目标库里看到了新值”远远不足以说明事件已被 CDC 正确接受**。

如果在目标提交后、位点更新前进程崩溃，重启后重放同一批数据，系统必须能在不依赖“上次应该成功了”的猜测前提下，用确定性证据回答五个问题：
1. 这条事件在跨回调拆批/合批后是否仍拥有完全一致的身份？
2. 它是否已不可变地落盘到 Capture 日志 `L`？
3. 目标库是否已经提交过同一批业务写入？如果提交过，内容摘要是否一致？
4. 表级 `BootstrapJournal` 是否接受过这次执行推进？
5. `L` 的 ACK 前缀是否已有完整的祖先链可以证明 `D` 安全前移？

本文沿着 `orders_06.id=4` 这条 UPDATE，逐层拆解 **确定性身份 `I_g` → 持久化日志 `L` → 同事务幂等 Ledger `T` → Journal `J` → 前缀 ACK `D`** 的源码级实现。

## 1. 为什么 binlog offset 不能直接当作事件身份？

最容易想到的做法是用 `(binlog_file, binlog_pos)` 标识一条变更，但这在 MySQL ROW 模式下至少有三个致命漏洞：
- **单条 `UpdateRowsEvent` 包含多行**：同一个 `(file, pos)` 下可能包含几十行变更，仅靠文件位移无法区分第 1 行和第 17 行；
- **主键修改拆分为双事件**：MySQL 修改主键在 Debezium 中表现为同一事务内的 `DELETE(old_pk)` + `CREATE(new_pk)`，位移重叠但语义严格有序；
- **回调拆批/合批抖动**：Debezium Embedded 重启后，批边界（batch size / flush 时机）可能与崩溃前不同，如果以“批次号”为幂等键，重启重放必然产生重复写入。

因此，在 `MySQLCdcGroup.scala` 与 `MySQLCdcEnvelope.scala` 中，事件被组装为不可变的 **GROUP**，其确定性身份 `I_g` 由来源谱系、事务边界、表结构与规范化 JSON 负载共同做 SHA-256 计算：

$$
I_g = \text{SHA256}\Big(\text{canonicalJson}(\text{lineage}, \text{connectorId}, \text{db}, \text{table}, \text{txId}, \text{eventSeq}, \text{op}, \text{pk}, \text{before/after})\Big)
$$

其中 `MySQLCdcGroup.canonical(jsValue)` 会递归按字典序对所有 JSON key 排序，确保无论 JVM HashMap 遍历顺序或重启后的批切分如何变化，同一个逻辑变更集合算出的 `I_g` 与 `payloadDigest` **字节级恒等**。

## 2. 从 Debezium 回调到不可变日志 `L`

`SharedMySQLCapture` 收到 Debezium `ChangeEvent` 后，绝不直接调用下游 Sink，而是严格经过以下四步：

1. **Pending 队列缓冲**：原始回调与 `CdcBatchCommitHandle` 按到达顺序进入有界 pending 队列（预算上限 8 批 / 16 MiB，防止大事务 OOM）；
2. **有序事务组装（`MySQLCdcGroupAssembler`）**：保留同事务多行更新的精确源顺序（绝不能用 `Map[PK, Row]` 合并覆盖，否则会丢失同一主键在单事务内先改后删或改主键的中间态）；
3. **落盘持久日志 `L`（`MySQLCaptureStore`）**：将不可变 GROUP、Schema 版本引用与控制 marker 顺序追加到 `pekko_capture_log`，分配全局单调递增的 `sequence`；
4. **前缀覆盖 ACK**：只有 `L` 事务提交成功、且持久化前缀严格覆盖当前回调时，才调用原始 `handle.markBatchFinished()` 推进 Debezium offset `D`。

```mermaid
sequenceDiagram
    participant D as Debezium Engine
    participant R as SharedMySQLCapture
    participant A as MySQLCdcGroupAssembler
    participant L as Capture Log L (MySQL)
    D->>R: SourceRecord batch + CommitHandle
    R->>A: preserve tx order & split PK update
    A->>L: append immutable GROUP(I_g) -> seq N
    L-->>R: commit confirmed (durable prefix <= N)
    R-->>D: markBatchFinished() on covered prefix only
```

## 3. T、J、D 是三份正交证据，不是三个可比较的数字

在 `TableCdcGraph` 中，每批数据进入目标端都必须严格遵守 `T → J → ACK(L)` 顺序。很多人直觉上以为恢复只需比较三个游标大小（`T >= J >= D`），但实际上三者回答的是完全正交的三个问题：

| 证据层 | 载体 | 能证明什么 | 绝对不能证明什么 |
| :--- | :--- | :--- | :--- |
| **T（Target Ledger）** | 目标库 `pekko_sync_cdc_group_ledger` | 目标库业务表已与账本同事务提交了 `I_g` | Journal 是否已记录该批次 |
| **J（Journal Receipt）** | `BootstrapJournal`（Event Sourcing） | 某次 `executionId` 已合法推进到 `deltaAfter` | 源端 `L` 前缀是否已安全 ACK |
| **D（ACK Ancestry）** | `MySQLCaptureStore` 分页 ACK 链 | `L` 中 `[1..seq]` 前缀已被下游消费并封口 | 目标库业务写入是否真正提交 |

恢复成立的充要条件不是数字比大小，而是三条契约同时闭合：
- 目标 Ledger 能用 `I_g` 识别出 `AlreadyCommitted` 且内容摘要一致；
- Journal receipt 绑定相同的 `executionId` 与 `generation` 且 `deltaAfter` 单调不回退；
- `D` 能通过分页 ACK ancestry 证明覆盖了该 GROUP 的 `sequence`。

## 4. 源码深潜：目标库同事务幂等 Ledger 如何做到“重放零副作用”

在 `MySQLCdcApplyEngine.scala` 中，目标写入的核心设计是**把业务 DML 与幂等账本写入放进同一个 MySQL 本地事务**（无需脆弱的 2PC/XA）：

```sql
-- 1. 开启目标库单一本地事务 (autoCommit = false)
BEGIN;

-- 2. 先查幂等账本，检查同一 (workflow_id, group_id = I_g) 是否已提交
SELECT payload_digest
  FROM pekko_sync_cdc_group_ledger
 WHERE workflow_id = ? AND group_id = ?
   FOR UPDATE;

-- 分支 A：已存在且 payload_digest == 当前批次摘要 -> 直接 ROLLBACK 并返回 AlreadyCommitted（零业务副作用）
-- 分支 B：已存在但 payload_digest != 当前批次摘要 -> 抛出 ProtocolConflict（Fail-Closed 拦截篡改/错乱）
-- 分支 C：不存在 -> 执行业务 DML（INSERT/UPDATE/DELETE），并插入账本行后统一 COMMIT：
INSERT INTO pekko_sync_cdc_group_ledger (workflow_id, group_id, execution_id, payload_digest, committed_at)
VALUES (?, ?, ?, ?, ?);
COMMIT;
```

假设进程在 `COMMIT` 成功返回后、写入 `BootstrapJournal` 之前被 `SIGKILL` 杀掉：
1. 重启后 `TableActor` 收到 `StartRecovered`，从 `BootstrapJournal` 读出崩溃前的旧游标 `deltaAfter`；
2. `TableCdcGraph` 从 `L` 重新拉取包含 `I_g` 的同一批次；
3. `MySQLCdcApplyEngine` 命中**分支 A**，立刻返回 `AlreadyCommitted`，**绝不执行第二次业务 DML**；
4. 管线继续向下推进，把这条合法的 receipt 补写进 `BootstrapJournal`，再推进 `L` 的 ACK 游标。

## 5. 为什么 `TableCdcGraph` 必须用 `mapAsync(1)` 串行推进？

在 `TableCdcGraph.scala` 中，单表的实时流拓扑是一条极度克制的声明式 Pekko Streams 管线：

```scala
Source.unfoldAsync(cursor)(pullNextBatchFromL)
  .via(killSwitch.flow)
  .mapAsync(1) { batch =>
    // 严格单表串行偏序：DDL 演进 -> 目标同事务提交(T) -> Journal 落盘(J) -> 确认日志前缀(L)
    for {
      _        <- schemaEvolver.ensureCompatible(batch)
      committed <- sink.commit(subscriptionId, executionId, batch)
      revision  <- journal.persist(committed)
      _        <- capture.acknowledgeTableBatch(subscriptionId, sourceNodeId, consumerId, batch, revision)
      _        <- journal.afterAck(committed.checkpoint, revision)
    } yield committed
  }
```

为什么这里必须写 `mapAsync(1)` 而不是 `mapAsync(8)`？
- **因果序与主键依赖**：同一张表内，批次 `k+1` 可能更新批次 `k` 刚刚插入的主键；
- **前缀 ACK 语义**：如果允许乱序确认 `L`，批次 `k+1` 先 ACK 而批次 `k` 崩溃，重启时游标越过 `k` 就会永久丢数。
- **吞吐怎么扩展？** 跨表并行靠 `TableCdcSharding` 把不同表的 `TableActor` 打散到多个 Worker Pod 上，单表内的批处理靠批量 DML（`batchSize = 128`）摊薄网络 RTT。实测本地内存基准（`CdcThroughputBenchmarkSpec`）中，500 批共 25,000 行穿过整条 `mapAsync(1)` 管线仅耗时 **`11ms`**（`> 2M rows/s`），证明 Pekko Streams 串行调度本身完全不构成瓶颈。

### 真实排雷复盘：为什么绝对不能用 `Map[PK, Row]` 合并同事务多行变更？

做 CDC 批处理优化时，一个非常诱人的“小聪明”是把同一批次里针对同一个主键的多条变更用 `Map[PK, Row]` 合并成最后一条再写库。但在真实 MySQL 事务中，这种合并会直接破坏两个语义：
1. **主键修改（`UPDATE orders SET id = 40 WHERE id = 4`）**：Debezium 会发射 `DELETE(id=4)` + `CREATE(id=40)` 两条有序事件；如果按主键哈希无序重排，下游可能先插入 `40` 再删 `4`，遇到唯一索引直接报错；
2. **先 `UPDATE` 再 `DELETE` 紧接着 `INSERT` 复用主键**：合并后丢失中间 `DELETE` 的语义边界，若恰好命中 Ledger 摘要校验，重启重放会产生不一致的 `payloadDigest`。因此 `MySQLCdcGroupAssembler` 强制以 `Vector[MySQLCdcEnvelope]` 保留原始事件序列，只做顺序追加，不做破坏性折叠。

## 6. 实证边界

真实测试已覆盖同事务多行、同主键多次更新、主键 `DELETE/CREATE`、回调拆批/合批以及 `T` 已提交但 `J` 滞后的固定崩溃窗口逐字段对账。需要明确的是，该机制依赖目标 Sink 支持与业务写入同事务的幂等账本（如 MySQL/PG 等关系型数据库）；对于无事务能力的外部 Sink（如对象存储或普通 KV），需要额外设计基于外部去重键的幂等协议。

下一篇我们直接把进程停在 `T`、`J`、`D` 之间的 6 个精确崩溃切点，拆解 Commit-Unknown 时的 Fail-Closed 恢复证明、分页 ACK Ancestry Proof 与 InnoDB 在线物理空间回收。

## 源码入口

- [`MySQLCdcEnvelope.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/model/MySQLCdcEnvelope.scala)
- [`MySQLCdcGroup.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/model/MySQLCdcGroup.scala)
- [`SharedMySQLCapture.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/capture/SharedMySQLCapture.scala)
- [`MySQLCdcGroupAssembler.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/capture/MySQLCdcGroupAssembler.scala)
- [`MySQLCaptureStore.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/capture/MySQLCaptureStore.scala)
- [`MySQLCdcApplyEngine.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/sink/MySQLCdcApplyEngine.scala)
- [`BootstrapJournal.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/bootstrap/BootstrapJournal.scala)
- [`TableCdcGraph.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/stream/TableCdcGraph.scala)
- [`UnifiedTableCdcStream.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/stream/UnifiedTableCdcStream.scala)
