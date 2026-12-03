---
layout: post
title: "Pekko CDC（四）：LOW、HIGH、F 如何把一张新表接入实时流"
description: "用 orders_06 的数值时间线推导分页快照、窗口回填和全量转流。"
permalink: /2026/10/18/pekko-cdc-4-protocol-design/
keywords: Pekko, CDC, LOW, HIGH, F, snapshot, streaming
categories: [Pekko]
tags: [CDC, Pekko, MySQL, 批转流]
mermaid: true
math: true
last_modified_at: 2026-12-03
---

`orders_06` 在 10:00 开始初始化。它已经有旧数据，初始化期间还会继续发生 INSERT、UPDATE 和 DELETE。系统必须先同步已有数据，再把初始化期间发生的变化补回去，最后才允许持续消费。

本文只回答一个问题：**LOW、HIGH 和 F 如何定义一个可恢复的批转流窗口。**

## 1. 一条固定时间线

设共享 Reader 的源序列如下：

```text
控制面受理   订阅意图写入 CdcTaskStore
B = 1012    订阅绑定到 capture（开始捕获边界）
LOW = 1018  快照读视图建立
HIGH = 1048 快照扫描结束
F = 1061    增量回放追平
```

含义是：

- `LOW` 之前的事件不属于本次初始化窗口。
- 快照读取发生在 `LOW` 对应的读视图中。
- `HIGH` 是本次快照范围结束时的事件边界。
- `(LOW, HIGH]` 必须回放到目标。
- `F` 是回放追平后可以发布持续同步的边界。

```mermaid
sequenceDiagram
    participant C as Control
    participant R as Shared Reader
    participant S as Snapshot
    participant L as Log L
    participant T as Target
    C->>R: 订阅受理 / 绑定 B=1012
    R->>L: LOW=1018
    S->>S: RR 分页扫描 orders_06
    R->>L: 写入 1024, 1030, 1048
    S->>R: 扫描结束
    R->>L: HIGH=1048
    L->>T: 回放 (LOW,HIGH]
    L->>T: 继续追到 F=1061
    T-->>C: T/J/D 与 Schema 验证
    C->>C: publish STREAMING
```

## 2. 为什么 LOW 必须在快照之前

如果先扫描表、之后才记录 LOW，扫描期间发生的变化没有明确归属。它可能已经出现在快照结果里，也可能只出现在 L 中，系统无法判断是否需要回放。

因此初始化顺序必须是：

```text
准备 Schema
→ 写 LOW
→ 建立读视图
→ 分页扫描
→ 写 HIGH
→ 回放窗口
```

## 3. 多 Chunk 分页如何保持连续

将主键范围拆成相邻窗口：

```text
Chunk 0: (-∞, 100]
Chunk 1: (100, 200]
Chunk 2: (200, 300]
```

每个 Chunk 保存自己的：

```text
lower key
upper key
LOW / HIGH
raw page digest
completion root
applied page
```

全量完成的证明不是“最后一个 page 读完”，而是：

$$
completionRoot_{i+1} = H(completionRoot_i, chunk_i)
$$

这样重启后可以判断已完成的 Chunk 是否属于同一份初始化定义。对于单张大表，`ParallelChunkSnapshotExecutor` 支持在有界并发许可内并行扫描多个不重叠主键 Chunk（每个 Chunk 仍保持各自独立的 RR 读视图与 `LOW/HIGH` 围栏），最终严格按序号 `0 → n-1` 折叠 `completionRoot`；在 20,000 行 / 20 Chunk 的本地 H2 基准中，4 路并行将快照耗时从串行 `363ms` 压缩至 `66ms`（**5.5x 加速**），且产出的 Merkle `completionRoot` 与串行结果字节级完全一致。

## 4. 跨重启为什么不能只保存游标

假设一次读视图读到主键 `b`，进程退出。另一连接随后提交了排序更靠前的 `a`。新连接从 `b` 继续读取，可能只看到 `d`，从而漏掉 `a`。

持久化游标只证明“上次读到哪里”，不证明新连接看到的范围和旧读视图相同。

因此，读视图丢失时，当前恢复策略是放弃旧的 pre-F 基线，重新建立快照范围，而不是直接从游标续扫。

## 5. HIGH 和回填

`HIGH=1048` 把快照和增量分开：

```text
快照结果       读取表在 LOW 读视图中的状态
回填区间       L 中 (LOW, HIGH] 的 GROUP
持续区间       F 之后的 GROUP
```

如果 `orders_06.id=4` 在快照期间更新两次，回填必须按 GROUP 顺序应用，不能只保留最后一条 UPDATE。目标 ledger 和 Journal 共同记录应用结果。

## 6. F 不是最后一个 offset

F 是一个经过验证的切换边界，不是“当前看见的最大 offset”。进入 `STREAMING` 前至少要满足：

```text
所有 Chunk 有 completion proof
所有 snapshot page 有 receipt
(LOW,HIGH] 已回放
F 之前的 L 前缀有 ACK proof
目标 ledger 可幂等重放
Journal 和 D 的关系可重读
Schema 与目标结构一致
```

任何一项是 UNKNOWN，任务进入暂停。在 Pekko Streams 原生实现中，`UnifiedTableCdcStream` 将上述三个阶段统一表达为一条声明式背压流：`ParallelSnapshotSource(U) ++ FiniteReplaySource(B..F) ++ LiveTailSource(F..) → KillSwitches.single → OnlineDdlTableGraphEvolver → Sink(T) → Journal(J) → ACK(L)`，整张表的批转流与异常 Fail-Closed 暂停可在单一拓扑中完整阅读。

```mermaid
stateDiagram-v2
    [*] --> INITIALIZING
    INITIALIZING --> CATCHING_UP: all chunks sealed
    CATCHING_UP --> STREAMING: F and T/J/D verified
    CATCHING_UP --> PAUSED: proof missing or conflict
    STREAMING --> STOPPING: cancel
    STOPPING --> RELEASED: K and resources drained
    STOPPING --> PAUSED: release unknown
```

## 7. 动态取消和 Schema 边界

初始化期间取消 `orders_06` 时，系统不能只删除任务行。它需要停止该表的快照、回填和目标发布，保留已经写入的证据，并确认该表不会继续被 L dispatcher 唤醒。

Schema 变化也不能只看当前表结构。快照 page、L GROUP 和目标 writer 可能处于不同时间点。当前协议把 Schema identity 绑定到窗口和 GROUP，并通过接入 `TableCdcGraph` 实时流的 `OnlineDdlTableGraphEvolver`（底层由 `CdcSchemaEvolution` 与 `CdcSchemaEvolutionExecutor` 驱动）提供 Fail-Closed 在线 DDL 演进：在每批 `sink.commit` 前检测 Schema 变更，只对无损增量变更（新增可空/默认值列、安全类型拓宽、`NOT NULL → NULL` 放宽）幂等执行在线 `ALTER TABLE` 并写入 `pekko_cdc_schema_evolutions_v1` 审计表；主键变更、类型缩窄、字符集变更、无默认值 `NOT NULL` 列以及默认关闭的 `DROP COLUMN` 一律抛出 `CdcSchemaEvolutionException` 安全暂停。旧 Schema 数据仍在 writer 缓冲时发生并发 DDL 的真实 MySQL 端到端窗口仍需单独验证。

## 8. 真实验证范围

真实材料覆盖了固定 LOW/HIGH/F 窗口、多 Chunk、跨重启 full rescan、目标逐字段对账和少量表共享 Reader。它们支持本篇的状态机和恢复边界。

这些材料没有证明 70 万张真实物理表长期容量，也没有证明所有 DDL、所有 Sink 和所有跨进程 GC 删除窗口。完整矩阵、失败证据和版本范围见[独立验证页](/pekko-cdc-series/verification/)。

下一篇把同一个 `orders_06` 放入 Flink CDC 3.6.0 的 Split、Checkpoint 和 Savepoint，比较两套运行时分别承载哪些状态。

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
