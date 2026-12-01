---
layout: page
title: "Pekko CDC 系列：验证档案"
description: "源码版本、真实实验、失败证据和未验证边界的独立索引。"
permalink: /pekko-cdc-series/verification/
last_modified_at: 2026-11-30
---

这页保存系列文章引用的版本、实验和边界。文章正文负责解释机制，这页负责回答“在哪个版本、什么环境、跑了什么、结果是什么”。

## 当前文章源码基线

正文当前使用 `pekko-reference` 的 `main` 分支提交 [`b342a5b`](https://github.com/Xuxiaotuan/pekko-reference/commit/b342a5b)。该提交包含 Runtime、Capture/Worker 结构、Table Graph 边界和当前测试设施。文章中的源码链接固定到该提交，避免分支后续变化影响阅读。

Flink CDC 对照固定为 `release-3.6.0`。文章只做源码和运行时责任对照，没有把本系列实验写成 Flink 性能基准。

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

- [动态订阅与共享捕获阶段一](https://github.com/Xuxiaotuan/pekko-reference/blob/main/support/docs/experiments/2026-10-28-ab-matrix/README.md)
- [共享 Reader 多表 Graph](https://github.com/Xuxiaotuan/pekko-reference/blob/a7c48a7/docs/experiments/2026-11-20-table-graph-multi/README.md)
- [Graph 取消验证](https://github.com/Xuxiaotuan/pekko-reference/blob/299c954/docs/experiments/2026-11-20-table-graph-cancel/README.md)

### LOW/HIGH/F 与恢复

- [初始化与重启故障矩阵](https://github.com/Xuxiaotuan/pekko-reference/blob/main/support/docs/experiments/2026-10-25-bootstrap/README.md)
- [跨 Chunk 与跨重启材料](https://github.com/Xuxiaotuan/pekko-reference/blob/main/support/docs/experiments/2026-11-22-cross-chunk-restart/README.md)
- [Graph Journal 重启恢复](https://github.com/Xuxiaotuan/pekko-reference/blob/56b1daf/docs/experiments/2026-11-20-table-graph-restart/README.md)
- [跨重启游标反例](https://github.com/Xuxiaotuan/pekko-reference/blob/main/support/docs/experiments/2026-10-29-proof-cursor-snapshot/README.md)

### T/J/D、owner 和 ACK proof

- [Reader 身份与 ACK 矩阵](https://github.com/Xuxiaotuan/pekko-reference/blob/main/support/docs/experiments/2026-10-28-ab-matrix/README.md)
- [Checkpoint 恢复报告](https://github.com/Xuxiaotuan/pekko-reference/blob/228dba6/docs/experiments/2026-11-19-checkpoint-recovery/README.md)
- [C1 提交结果未知恢复材料](https://github.com/Xuxiaotuan/pekko-reference/blob/main/support/docs/experiments/2026-11-22-graph-fence-v2/k8s-v2-reader-20261122/README.md)

### L floor 与 GC

- [RG02/LG 当前版本材料](https://github.com/Xuxiaotuan/pekko-reference/tree/main/support/docs/experiments/2026-11-23-rg02-lg-current)
- [L floor 后续复跑](https://github.com/Xuxiaotuan/pekko-reference/blob/main/support/docs/experiments/2026-11-22-graph-fence-v2/l-floor-followup-20261122/README.md)
- [运行时 GC acceptance](https://github.com/Xuxiaotuan/pekko-reference/blob/472e809a2393769d468d1e385bf1373a1f453ec3/docs/experiments/2026-11-12-runtime-gc/cluster-live-20261113/final/README.md)

## 当前验证范围

| 项目 | 当前状态 | 边界 |
|---|---|---|
| Shared Reader + 表级状态 | 已有单表和少量表真实材料 | 未证明 70 万张真实物理表长期运行 |
| LOW/HIGH/F 批转流 | 固定窗口和少量表已验证 | 未覆盖所有隔离级别、DDL 和 Sink |
| T/J/D 重放 | 指定提交结果未知窗口已验证 | 不等于所有外部 Sink 的统一语义 |
| Graph 独立 materialize | 单表、少量表材料已归档 | Savepoint 协调仍需独立验证 |
| source fence v2 / 多 owner | 保留失败与暂停证据 | 完整生产级接管矩阵未完成 |
| L floor / GROUP deletion | namespace、pin 和阻断边界有材料 | 跨进程 GROUP deletion 证据不完整 |
| 70 万目录元数据 | 有冷任务索引分页实验 | 不等于 70 万活跃物理表容量 |

失败材料继续保留。安全暂停、`evidence_incomplete` 和权限/超时阻断不会被后续局部通过结果改写成端到端成功。

## 文章入口

- [一：一个 MySQL 实例为什么只需要一个 Shared Reader](/2026/10/18/pekko-cdc-1-resident-tasks/)
- [二：一条 UPDATE 如何获得可恢复身份](/2026/10/18/pekko-cdc-2-recovery-contract/)
- [三：提交结果未知时，为什么只能暂停或重放](/2026/10/18/pekko-cdc-3-mysql-journal-experiment/)
- [四：LOW、HIGH、F 如何把一张新表接入实时流](/2026/10/18/pekko-cdc-4-protocol-design/)
- [五：同一张 orders_06，Pekko 与 Flink CDC 如何完成批转流](/2026/10/18/pekko-cdc-5-flink-comparison/)
