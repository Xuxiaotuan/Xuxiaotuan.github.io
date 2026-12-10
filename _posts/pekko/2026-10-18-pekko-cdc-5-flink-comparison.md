---
layout: post
title: "Pekko CDC 内核剖析（五）：同一张新表，对照 Flink CDC 与 Pekko CDC"
description: "用同一个已有存量的表对照 Flink CDC 3.6 与 Pekko CDC 的在线加表、快照、接管和部署成本。"
permalink: "/2026/10/18/pekko-cdc-5-flink-comparison/"
categories: [Pekko]
tags: [CDC, Pekko, MySQL, 源码分析]
mermaid: true
math: true
last_modified_at: 2026-12-10
---

[系列导读](/pekko-cdc-series/) · [源码 @16701a4](https://github.com/Xuxiaotuan/pekko-reference/tree/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60) · [验证档案](/pekko-cdc-series/verification/)

五张旧表持续写入。现在把已有 2 万行的 `orders_06` 纳入同步。对于操作者，这次变更有两个时钟：新表什么时候追平，旧表在这期间最长多久没有新数据出现。两套系统如何安排这两个时钟，取决于它们在哪里保存选表和恢复状态。

## 新表是如何加入的

Flink CDC 3.6 的 MySQL Pipeline 已有两种选项。`scan.binlog.newly-added-table.enabled` 可以在 binlog 阶段捕获符合条件的新表的后续变更。将一张**已有历史数据**的表纳入已有作业，官方路径用 `scan.newly-added-table.enabled` 在从 Checkpoint 或 Savepoint 恢复时安排新增表快照。Pekko 的运行期任务接口则为新表建立 `B` 并唤醒它的执行实体。共享捕获域内，旧表继续按自己的游标消费。 [Flink CDC 3.6 选表配置](https://nightlies.apache.org/flink/flink-cdc-docs-release-3.6/docs/connectors/pipeline-connectors/mysql/#connector-options) · [Pekko 任务入口](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/capture/src/main/scala/cn/xuyinyin/magic/cdc/capture/api/CdcCaptureControlService.scala#L260-L268)

同台实验中，Pekko 原地注册 `orders_06`，首行可见中位 `4.98 s`，达到预置行数中位 `5.02 s`。Flink 对照采用取消并重提包含六条 pipeline 的 SQL 作业，对应 `16.85 s` 和 `18.96 s`。以 2 秒周期采样旧表目标**合计行数**，Pekko 没有出现完整静默样本窗口，Flink 这一操作的最长静默区间中位 `14.2 s`。这个结果包含重提作业的运维成本。官方 Savepoint 加表流程的时长、每张旧表各自的延迟，要用各自的测法回答。 [加表实验步骤与样本](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/docs/zh/research/2026-12-10-p9-dynamic-add.md)

## 快照结果在哪里合并

Flink 的 `MySqlSourceEnumerator` 与 `MySqlHybridSplitAssigner` 维护和分配 Snapshot Split。`SnapshotSplitReader` 在有回填的路径中，将 LOW/HIGH 区间内相关的 binlog 变更折进该 Split 的快照结果。完成 Split 的 HIGH 则进入 Binlog Split 元数据，`BinlogSplitReader.shouldEmit` 用它过滤已经覆盖的区间。并行快照交接还依赖 Assigner 的 Checkpoint 完成条件。 [Flink MySQL 增量快照](https://nightlies.apache.org/flink/flink-cdc-docs-release-3.6/docs/connectors/flink-sources/mysql-cdc/#incremental-snapshot-reading) · [Flink SnapshotSplitReader](https://github.com/apache/flink-cdc/blob/release-3.6.0/flink-cdc-connect/flink-cdc-source-connectors/flink-connector-mysql-cdc/src/main/java/org/apache/flink/cdc/connectors/mysql/debezium/reader/SnapshotSplitReader.java) · [Flink BinlogSplitReader](https://github.com/apache/flink-cdc/blob/release-3.6.0/flink-cdc-connect/flink-cdc-source-connectors/flink-connector-mysql-cdc/src/main/java/org/apache/flink/cdc/connectors/mysql/debezium/reader/BinlogSplitReader.java)

Pekko 保存每张表的 `B/F` 和恢复进度。窗口路径在 Worker 内回填 LOW/HIGH，快速路径让分页基线先写目标，再回放整个 `(B,F]` 消解各分片读视图的时间差。`BootstrapRunner` 驱动初始化，进入 `STREAMING` 后由 materialized Graph 继续消费。两套系统都可以并行扫表，工程代价落在不同地方：Flink 要维护 Split 状态及合并缓冲，Pekko 要维护独立的持久日志、目标激活条件和可重读范围。 [Pekko 快照与回放](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/worker/src/main/scala/cn/xuyinyin/magic/cdc/worker/bootstrap/BootstrapRunner.scala#L375-L423)

```mermaid
flowchart LR
    subgraph Flink["Flink CDC MySQL Source"]
        FE["Enumerator 分派 Split"] --> FS["Split 内 LOW/HIGH 合并"]
        FS --> FB["Checkpoint 后交接 Binlog Split"]
    end
    subgraph Pekko["Pekko CDC 单表订阅"]
        PB["B 闭合"] --> PS["分片快照"]
        PS --> PF["回放到 F 并激活"]
        PF --> PT["表级实时 Graph"]
    end
```

## 故障恢复和扩容的边界

Flink 用 Checkpoint 协调 Source、算子和参与协议的 Sink，Savepoint 通过 Operator UID 映射作业状态。端到端目标语义取决于 Sink。Pekko 让每张表用 Journal、目标证据和 `L` 恢复，同时让 Capture 从其自己的源位点恢复。若多个表共用一个源端事务，它们各自写入目标，业务侧可能先看到其中一部分。Worker 副本数影响分表处理及快照容量，单捕获域的活跃 Reader 和共享日志写入仍由该域和状态库约束。 [Flink Savepoint](https://nightlies.apache.org/flink/flink-docs-release-1.20/docs/ops/state/savepoints/) · [Pekko TableActor](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/worker/src/main/scala/cn/xuyinyin/magic/cdc/worker/stream/TableActor.scala) · [Worker HPA 清单](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/support/deploy/kubernetes/cdc-runtime/worker-hpa.yaml)

毒丸 DDL 对照里，Pekko 暂停故障表，另外五张表继续写。采用 `region` 失效转移的 Flink SQL 对照中，六条独立 pipeline 同属一个作业，坏 pipeline 反复失败，健康五条也继续写。强杀 Capture 的实测样本约 `5.31 s` 后目标看到标记行，Flink 强杀实际承载作业的 TaskManager 三次中位约 `4.00 s`。Capture 租约接管可以先发生，目标可见还要跨过 Reader 启动与重放。 [毒丸与强杀对照](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/docs/zh/research/2026-12-09-p9-coverage-measurements.md) · [Capture 本地选举原始记录](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/support/benchmark/live/chaos/results/2026-12-09-local-election.log)

## 看同一口径下的数字

| 观测项 | 当次结果 | 读数的限制 |
|---|---|---|
| 12.8 万行目标写满 | Pekko 两个镜像共六次，中位 `8.706 s`，Flink 并行度 4 三次，中位 `12.835 s` | Pekko 样本 `7.493–11.746 s`，目标行数达到预期与进入实时的时刻应分别计量 |
| 19,980 行持续压力 | 一轮 Pekko `3,187 rows/s`，Flink `3,865 rows/s` | 重复实验的源端发压速率有漂移，吞吐比仍依赖本轮输入 |
| 部署进程内存峰值 | 当轮 Pekko 4 Pod 共 `1,572 MiB`，Flink 3 Pod 共 `920 MiB` | 单 Pod 限额相同，总 Pod 数不同，状态库与目标库另计 |
| 万表目录 | Pekko 实机建表并登记 1 万订阅，批量 HTTP 超时后服务器继续登记 | 目录接受、任务排空及长时间活跃同步各自需要测量 |

[快照重复采样](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/docs/zh/research/2026-12-10-p10g-parallelism-and-claim-adoption.md) · [实机性能](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/docs/zh/research/2026-12-09-pekko-vs-flink-cdc-live-benchmark.md) · [发压重复采样](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/docs/zh/research/2026-12-09-p10-repeated-sampling.md) · [万表注册](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/docs/zh/research/2026-12-10-cold10k-control-plane.md)

对频繁变更订阅的多表复制，表级生命周期使 `orders_06` 能独自建基线、转流和停用。这是我做这套内核的理由。Flink CDC 则把源端复制接入了更完整的作业状态、计算拓扑和连接器生态。选择哪条路线，要看业务是在管理一组常驻表，还是在维护一项具有统一状态和发布边界的流式作业。

[Flink CDC 深入解析系列](/flink-cdc-series/)

[上一篇 · 从 LOW/HIGH 到 F，一张新表怎样转入实时](/2026/10/18/pekko-cdc-4-protocol-design/) · [返回系列](/pekko-cdc-series/)
