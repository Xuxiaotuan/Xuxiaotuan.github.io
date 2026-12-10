---
layout: page
title: "从共享捕获到表级分片：Pekko CDC 内核设计与源码剖析"
description: "从一张已有存量订单表的在线接入，拆解 Pekko CDC 的共享捕获、批转流、恢复和 Flink CDC 实机对照。"
permalink: /pekko-cdc-series/
last_modified_at: 2026-12-10
mermaid: true
math: true
---

已有五张订单表持续复制。业务要把有历史数据的 `orders_06` 加进来，给它单独做全量，再接着读实时。原有表继续使用各自的进度。五篇文章沿着这次接入，从 Reader 的职责走到目标库的提交与故障恢复。

`capture` 负责捕获和订阅控制，`worker` 以表为单位执行快照与实时 Graph，`common` 持有两侧共用的日志、协议和模型。MySQL 捕获域由各 Capture Pod 的本地候选竞争数据库 owner，Worker 侧用 Cluster Sharding 承载活跃的表。共享日志 `L` 给两侧提供独立的恢复边界。

```mermaid
flowchart LR
    S["MySQL binlog"] --> C["Capture owner"]
    C --> L["持久共享日志 L"]
    L --> W["Worker 表级实体"]
    S2["orders_06 分片快照"] --> W
    W --> T["目标表与组账本"]
    W --> J["表级 Journal"]
```

## 五篇目录

| 篇目 | 阅读问题 | 主要源码 |
|---|---|---|
| [Pekko CDC 内核剖析（一）：共享 Binlog 怎样支撑多表常驻](/2026/10/18/pekko-cdc-1-resident-tasks/) | 一条 Reader 怎样服务各自推进的多张表 | LocalCaptureDomains、SharedMySQLCapture、TableActor |
| [Pekko CDC 内核剖析（二）：一条主键 UPDATE 怎样跨回调确认](/2026/10/18/pekko-cdc-2-recovery-contract/) | 改主键跨回调时怎样组装、确认和重放 | MySQLCdcGroup、SharedCaptureCallbackRouter、GroupLedgerStore |
| [Pekko CDC 内核剖析（三）：目标提交后崩溃，怎样恢复消费进度](/2026/10/18/pekko-cdc-3-mysql-journal-experiment/) | 目标提交后崩溃，怎样用 D/L/J/T 决定恢复 | BootstrapJournal、CaptureAckChainStore、CaptureLogPartitionManager |
| [Pekko CDC 内核剖析（四）：从 LOW/HIGH 到 F，一张新表怎样转入实时](/2026/10/18/pekko-cdc-4-protocol-design/) | 从多个读视图拼出可恢复的全量转流 | BootstrapSnapshotStrategy、BootstrapRunner、TableCdcGraphRuntime |
| [Pekko CDC 内核剖析（五）：同一张新表，对照 Flink CDC 与 Pekko CDC](/2026/10/18/pekko-cdc-5-flink-comparison/) | 给运行中的五张表再加一张有存量的表 | MySqlSourceEnumerator、SnapshotSplitReader、BinlogSplitReader |

## 全系列验证范围汇总

正文源码固定在 [`pekko-reference @16701a4`](https://github.com/Xuxiaotuan/pekko-reference/tree/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60)。Flink 源码对照固定为 Flink CDC 3.6.0，集群实验各自标注镜像、工作负载和计时点。70 万表来自业务背景与元数据规模问题，实机万表材料覆盖建表和目录受理，持续活跃复制另有验收范围。

[独立验证档案](/pekko-cdc-series/verification/) · [Flink CDC 深入解析](/flink-cdc-series/)
