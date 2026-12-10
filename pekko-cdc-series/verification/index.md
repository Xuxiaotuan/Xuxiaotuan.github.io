---
layout: page
title: "Pekko CDC 系列：验证档案"
description: "源码版本、真实实验、失败证据和未验证边界的独立索引。"
permalink: /pekko-cdc-series/verification/
last_modified_at: 2026-12-10
---

这页保存系列文章引用的版本、实验和边界。文章正文负责解释机制，这页负责回答“在哪个版本、什么环境、跑了什么、结果是什么”。

## 正文源码与归档版本

五篇正文的 Pekko 源码基线固定为 [`16701a4`](https://github.com/Xuxiaotuan/pekko-reference/tree/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60)。Flink MySQL Source 对照固定为 [Flink CDC 3.6.0](https://github.com/apache/flink-cdc/tree/release-3.6.0)，实机对照以记录里的 Flink 1.20.0、MySQL CDC Connector 3.6.0、Pekko 镜像和对应配置为准。本次文章更新复核代码与归档材料，实验日期沿用原记录。

[上一版源码 `3c5e9b2`](https://github.com/Xuxiaotuan/pekko-reference/tree/3c5e9b2) · [上一版架构图](/assets/pekko-cdc-series/v5/arch-overview.svg) · [上一版集群控制台截图](/assets/pekko-cdc-series/v5/ui-cluster-topology.png) · [上一版五篇正文](https://github.com/Xuxiaotuan/Xuxiaotuan.github.io/tree/177b374/_posts/pekko) · [上一版实验脚本](https://github.com/Xuxiaotuan/pekko-reference/tree/3c5e9b2/support/benchmark)

早期恢复证据从当时的 Git 树读取。`14476fe` 固定旧归档文件路径，各报告内部保留真实运行时使用的版本和失败记录。

## 贯穿案例

```text
已有 orders_01 到 orders_05 持续同步
10:00 新增 orders_06
10:03 建立 LOW 和快照读视图
10:05 初始化期间发生 UPDATE / DELETE
10:08 写 HIGH
10:10 回填 (LOW, HIGH]
10:11 追到 F
10:12 目标提交附近发生重启
```

## 证据等级

| 标记 | 含义 |
|---|---|
| 源码行为 | 当前代码路径能够直接读到的行为 |
| 真实实验 | 真实 MySQL、Journal、Sink 或独立 JVM 的运行结果 |
| 保存材料 | 历史版本下已经归档的日志、快照或逐字段对账 |
| 设计边界 | 文章解释的协议或模型，尚未被完整运行证明 |

## 主要实验材料

### 共享 Reader 与动态表

- [动态订阅与共享捕获阶段一](https://github.com/Xuxiaotuan/pekko-reference/blob/14476fe/support/docs/experiments/2026-10-28-ab-matrix/README.md)
- [共享 Reader 多表 Graph](https://github.com/Xuxiaotuan/pekko-reference/blob/a7c48a7/docs/experiments/2026-11-20-table-graph-multi/README.md)
- [Graph 取消验证](https://github.com/Xuxiaotuan/pekko-reference/blob/299c954/docs/experiments/2026-11-20-table-graph-cancel/README.md)

### LOW/HIGH/F 与恢复

- [初始化与重启故障矩阵](https://github.com/Xuxiaotuan/pekko-reference/blob/14476fe/support/docs/experiments/2026-10-25-bootstrap/README.md)
- [跨 Chunk 与跨重启材料](https://github.com/Xuxiaotuan/pekko-reference/blob/14476fe/support/docs/experiments/2026-11-22-cross-chunk-restart/README.md)
- [Graph Journal 重启恢复](https://github.com/Xuxiaotuan/pekko-reference/blob/56b1daf/docs/experiments/2026-11-20-table-graph-restart/README.md)
- [跨重启游标反例](https://github.com/Xuxiaotuan/pekko-reference/blob/14476fe/support/docs/experiments/2026-10-29-proof-cursor-snapshot/README.md)

### T/J/D、owner 和 ACK proof

- [Reader 身份与 ACK 矩阵](https://github.com/Xuxiaotuan/pekko-reference/blob/14476fe/support/docs/experiments/2026-10-28-ab-matrix/README.md)
- [Checkpoint 恢复报告](https://github.com/Xuxiaotuan/pekko-reference/blob/228dba6/docs/experiments/2026-11-19-checkpoint-recovery/README.md)
- [C1 提交结果未知恢复材料](https://github.com/Xuxiaotuan/pekko-reference/blob/14476fe/support/docs/experiments/2026-11-22-graph-fence-v2/k8s-v2-reader-20261122/README.md)

### L floor 与 GC

- [RG02/LG 历史故障矩阵](https://github.com/Xuxiaotuan/pekko-reference/tree/14476fe/support/docs/experiments/2026-11-23-rg02-lg-current)
- [L floor 后续复跑](https://github.com/Xuxiaotuan/pekko-reference/blob/14476fe/support/docs/experiments/2026-11-22-graph-fence-v2/l-floor-followup-20261122/README.md)
- [运行时 GC acceptance](https://github.com/Xuxiaotuan/pekko-reference/blob/472e809a2393769d468d1e385bf1373a1f453ec3/docs/experiments/2026-11-12-runtime-gc/cluster-live-20261113/final/README.md)

## 当前源码与实验覆盖

| 机制 | 当前证据 | 适用范围 |
|---|---|---|
| 原地加入有存量的表 | 5 张旧表与 1 张新表的加表对照 | 旧表行数合计按 2 秒采样。Flink 臂采用取消重提，Savepoint 恢复耗时待做同口径测量 |
| LOW/HIGH 与 F | 窗口回填、并行基线和有限回放的源码及历史 MySQL 故障实验 | 跨连接续扫、主键迁移与受控目标需要各自满足回填和重扫条件 |
| T/J/D 与提交未知 | 真实 MySQL、Journal 和 Sink 的历史 C1、Checkpoint 和拆批反例 | 当前 MySQL Sink 可选分桶路径存在账本先提交的源码窗口，本轮无故障注入结果 |
| L floor 与 GC | 旧版故障矩阵及当前上界、ACK checkpoint、控制帧归档源码 | 受保护恢复范围依赖日志与目标账本保留 |
| 表级 Schema 故障 | 同台毒丸 DDL 对照 | Pekko 单表暂停。Flink SQL 独立 pipeline 在 region 策略下保留健康表写入 |
| Capture 接管 | 本地候选的强杀记录及 Flink TaskManager 对照 | 租约取得、Reader 接管和目标标记行可见分别计时 |
| 容量与资源 | 70 万任务元数据分页、1 万物理表批量登记与小规模活跃同步 | 大批活跃表排空、长时间复制与总资源成本仍需独立度量 |

## 12 月集群测量

- [新增有存量的表与旧表可见性](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/docs/zh/research/2026-12-10-p9-dynamic-add.md)
- [快照并行度与重复采样](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/docs/zh/research/2026-12-10-p10g-parallelism-and-claim-adoption.md)
- [毒丸 DDL、强杀接管与四表快照](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/docs/zh/research/2026-12-09-p9-coverage-measurements.md)
- [吞吐与内存对照日志索引](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/docs/zh/research/2026-12-09-pekko-vs-flink-cdc-live-benchmark.md)
- [万表受理超时和排队证据](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/docs/zh/research/2026-12-10-cold10k-control-plane.md)
- [共享日志、目标账本与 Journal 写入归因](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/docs/zh/research/2026-12-10-p2-write-attribution.md)

## 文章入口

- [Pekko CDC 内核剖析（一）：共享 Binlog 怎样支撑多表常驻](/2026/10/18/pekko-cdc-1-resident-tasks/)
- [Pekko CDC 内核剖析（二）：一条主键 UPDATE 怎样跨回调确认](/2026/10/18/pekko-cdc-2-recovery-contract/)
- [Pekko CDC 内核剖析（三）：目标提交后崩溃，怎样恢复消费进度](/2026/10/18/pekko-cdc-3-mysql-journal-experiment/)
- [Pekko CDC 内核剖析（四）：从 LOW/HIGH 到 F，一张新表怎样转入实时](/2026/10/18/pekko-cdc-4-protocol-design/)
- [Pekko CDC 内核剖析（五）：同一张新表，对照 Flink CDC 与 Pekko CDC](/2026/10/18/pekko-cdc-5-flink-comparison/)
