---
layout: post
title: "Pekko CDC（二）：一条 UPDATE 如何获得可恢复身份"
description: "沿 orders_06.id=4 的一条 UPDATE，追踪 SourceRecord、L、目标事务、Journal 和 ACK 的交接。"
permalink: /2026/10/18/pekko-cdc-2-recovery-contract/
keywords: Pekko, CDC, SourceRecord, Journal, ACK, T/J/D
categories: [Pekko]
tags: [CDC, Pekko, MySQL, 源码分析]
mermaid: true
math: true
last_modified_at: 2026-12-03
---

`orders_06.id=4` 在全量初始化期间发生了一次 UPDATE。Reader 收到了 SourceRecord，目标库最终也出现了新值。这个结果仍然不足以说明事件已经被 CDC 安全接受。

要支持重放，系统必须回答：这条事件是谁，属于哪个事务，是否已经写入 `L`，目标是否提交过，Journal 是否推进过，源 offset 是否可以向前确认。

本文只回答一个问题：**一条 UPDATE 的稳定身份如何穿过 SourceRecord、L、T、J、D，并让重复执行变成幂等重放。**

## 1. 一个事件至少需要四层身份

当前实现不会把 binlog offset 单独当作事件身份。一个 GROUP 的身份由来源、事务、表、行和顺序共同决定。

```text
source lineage
+ connector / database / table
+ transaction identity
+ row key and operation
+ source position and group sequence
```

可以抽象成：

$$
I_g = H(lineage, transaction, table, key, operation, position, sequence)
$$

同一 GROUP 重放时，`I_g` 必须保持不变。相同身份可以返回 `AlreadyCommitted`，不同内容却复用相同身份必须拒绝为 `ProtocolConflict`。

## 2. 从回调到 L

`SharedMySQLCapture` 接收 Debezium 回调后，先把原始回调放入 pending 队列，再由 `MySQLCdcGroupAssembler` 组装普通事件、同事务多行事件以及主键 DELETE/CREATE。

```text
SourceRecord
  -> callback prefix
  -> transaction assembler
  -> immutable GROUP
  -> CaptureLog L
  -> ACK proof
```

`L` 中保存的不只是最后一个 offset，还保存 GROUP、Schema、marker 和 ACK 的引用关系。原始 ACK 只允许覆盖已经持久化的回调前缀。

```mermaid
sequenceDiagram
    participant D as Debezium
    participant R as Shared Reader
    participant A as Group Assembler
    participant L as Capture Log
    D->>R: SourceRecord callback
    R->>A: append record to pending prefix
    A->>L: write immutable GROUP
    L-->>R: durable coverage
    R-->>D: acknowledge covered prefix
```

因此，回调返回只能说明 `L` 已经覆盖这一段回调。它不能说明目标事务和 Journal 已经完成。

## 3. T、J、D 不是三个可以直接比较的数字

对 `orders_06.id=4`，处理顺序是：

```text
T 目标事务提交 GROUP I_g
J Journal 接受执行 receipt
D Source offset / ACK ancestry 覆盖前缀
```

三者分别回答不同问题。

| 证据 | 可以证明 | 不能证明 |
|---|---|---|
| T ledger | 目标是否已经处理过 `I_g` | Journal 是否推进 |
| J receipt | 某次执行是否被 Journal 接受 | Source 前缀是否安全 ACK |
| D / ACK ancestry | L 的哪个前缀已经被确认 | 目标是否已经提交 |

恢复条件不是 `T >= J >= D`，而是三条关系同时成立：

```text
目标 ledger 能识别 I_g
Journal receipt 绑定同一 execution / generation
D 能通过 ACK ancestry 覆盖该 GROUP
```

## 4. 重放为什么不会产生第二次业务效果

假设目标事务已经提交，进程在 Journal 写入之前退出。新进程从同一 `deltaAfter` 读取 GROUP `I_g`。

```text
目标 ledger 查到 I_g
        ↓
返回 AlreadyCommitted
        ↓
Journal 重新接受同一 execution 的合法推进
        ↓
D 只在 ACK ancestry 成立后前移
```

如果新批次内容与同一个 `I_g` 不一致，目标层应该返回冲突，而不是覆盖已有业务结果。

这个顺序使重放具有幂等性：重复执行可以重新确认状态，但不能产生第二次业务写入。

## 5. 主键修改为什么必须拆成两个事件

主键修改通常表示为：

```text
DELETE old key
CREATE new key
```

如果把它当成一次普通 UPDATE，重启时可能只重放一半。当前组装器会保留两个事件的顺序和事务身份，目标 ledger 也按事件顺序应用。

同事务多行 UPDATE 也不能用“最后一行覆盖前一行”的 Map 结构代替。GROUP 必须保留源顺序，因为两次更新可能作用于同一个主键。

## 6. 什么时候才算被 CDC 接受

本文使用“接受”表示下面四件事都成立：

```text
GROUP 身份稳定
GROUP 已写入 L
目标事务可由 ledger 幂等识别
ACK ancestry 可以证明 D 覆盖该 GROUP
```

这四件事都成立后，Reader 才可以确认原始 callback 前缀。Journal 的推进仍然需要单独验证，它不能被 Source ACK 代替。在 `TableCdcGraph` 的实时流管道中，每个批次严格按 `ensureSchema → sink.commit(T) → journal.persist(J) → acknowledgeTableBatch(L) → afterAck` 串行推进；本地内存基准（`CdcThroughputBenchmarkSpec`）下，500 批共 25,000 行穿过整条有序管线仅耗时 `11ms`，说明瓶颈始终在真实数据库 IO 而非 Actor/Stream 调度层。

## 7. 真实实验和边界

Reader 身份实验覆盖了同事务多行、同一行多次更新、主键 DELETE/CREATE 和拆批/合批。T/J/D 恢复实验覆盖了目标提交后 Journal 滞后的固定重启窗口。

这些实验支持以下结论：

- GROUP 身份可以跨回调稳定重建。
- 目标 ledger 可以识别精确重放。
- Source ACK 可以保持前缀顺序。
- 指定故障窗口可以逐字段对账。

这些实验没有证明所有外部 Sink 都有相同的 ledger 能力，也没有证明任意隔离级别下游标都可以跨重启续扫。跨重启读视图反例和所有实验版本见[独立验证页](/pekko-cdc-series/verification/)。

下一篇把进程停在 T、J、D 之间，说明提交结果未知时为什么必须暂停或等待证明。

## 源码入口

- [`SharedMySQLCapture.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/d3d07fd/common/src/main/scala/cn/xuyinyin/magic/connectors/mysql/source/capture/SharedMySQLCapture.scala)
- [`MySQLCdcGroupAssembler.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/d3d07fd/common/src/main/scala/cn/xuyinyin/magic/connectors/mysql/source/MySQLCdcGroupAssembler.scala)
- [`MySQLCaptureStore.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/d3d07fd/common/src/main/scala/cn/xuyinyin/magic/connectors/mysql/source/capture/MySQLCaptureStore.scala)
- [`MySQLCdcApplyEngine.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/d3d07fd/common/src/main/scala/cn/xuyinyin/magic/connectors/mysql/sink/MySQLCdcApplyEngine.scala)
- [`BootstrapJournal.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/d3d07fd/common/src/main/scala/cn/xuyinyin/magic/cdc/bootstrap/BootstrapJournal.scala)
- [`TableCdcGraph.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/d3d07fd/common/src/main/scala/cn/xuyinyin/magic/cdc/stream/TableCdcGraph.scala)
- [`UnifiedTableCdcStream.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/d3d07fd/common/src/main/scala/cn/xuyinyin/magic/cdc/stream/UnifiedTableCdcStream.scala)
