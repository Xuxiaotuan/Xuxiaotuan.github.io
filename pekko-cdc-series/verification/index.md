---
layout: page
title: "Pekko CDC 系列：验证档案"
description: "源码版本、真实实验、失败证据和未验证边界的独立索引。"
permalink: /pekko-cdc-series/verification/
last_modified_at: 2026-12-05
---

这页保存系列文章引用的版本、实验和边界。文章正文负责解释机制，这页负责回答“在哪个版本、什么环境、跑了什么、结果是什么”。

## 当前文章源码基线与 K8s 实机闭环

正文当前对齐 `pekko-reference` 的 `main` 分支提交 [`3c5e9b2`](https://github.com/Xuxiaotuan/pekko-reference/commit/3c5e9b2)（三模块 `common / capture / worker` 编译隔离架构，线上 K8s `bigdata-lab` 运行镜像 `v1.0.0-rc1-8932316`）。文章中的源码链接固定到 `3c5e9b2`，避免分支后续变化影响阅读。

Flink CDC 源码对照固定为 `release-3.6.0`，内存水位对照取自同一 `bigdata-lab` K8s 命名空间实测监控，专项隔离与冷目录基准由仓库内 [`PekkoVsFlinkNicheBenchmarkSpec.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/3c5e9b2/worker/src/test/scala/cn/xuyinyin/magic/cdc/worker/stream/PekkoVsFlinkNicheBenchmarkSpec.scala)、[`pareto-500-tables.py`](https://github.com/Xuxiaotuan/pekko-reference/blob/3c5e9b2/support/benchmark/pareto-500-tables.py) 与 [`k8s-chaos-verify.sh`](https://github.com/Xuxiaotuan/pekko-reference/blob/3c5e9b2/support/chaos/k8s-chaos-verify.sh) 可复现验证。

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
| `CaptureDomainSharding` 双副本热备 + 单源 Binlog | K8s `bigdata-lab` 双副本实测接管 `542ms`，`GET_LOCK` 会话级互斥 | 单 `captureId` 写吞吐受限于状态库 `L` 顺序写 IOPS |
| 无锁并行快照 `SnapshotChunkWorker` + `(B, F]` 右覆盖 | 双 Worker Pod 实测 `128,000` 行扫写 `3.60s`（`35,585 rows/s`），支持复合/无符号主键与 `MySQL 1412` 切片重试 | `REPLAYING` 完成前目标表处于最终一致收敛过渡态 |
| 双路增量（Artery 直推 + `L` 回退）与 `J` 写合并 | 5,000 行突发实测快路命中率 `94.59%`，`event_journal` 写入削减 `81.1%` | 不提供跨多张业务表的瞬时原子事务可见性 |
| 流内多版本 Schema 与异构 Sink (`cdc.spi`) | 在线 `ADD COLUMN` 零停机切批演进，破坏性 DDL 单表 `PAUSED`（爆炸半径 `0%`）；内置 MySQL 与 PostgreSQL `UNNEST` Sink | 不内置跨流 SQL Join / 窗口聚合算子 |
| `RANGE (seq)` $O(1)$ `DROP PARTITION` + 三层 Purge | `CaptureLogPartitionManager` 预分裂空 `p_max`、归档控制帧至 `pekko_capture_log_pinned` 后毫秒级摘除旧分区 | 长期 `PAUSED` 超配额（`128 MiB`）的表会被自动退订剥离 |
| 10 万~70 万冷表目录与 `Passivate` 零堆驻留 | 冷目录分页压测 + 10,000 表仅激活 20 热表基准 + Artery `InspectActor` 零唤醒内省已验证 | 证明的是冷目录与执行资源解耦，不等于 70 万张物理表同时高频写入容量 |

失败材料继续保留。安全暂停、`evidence_incomplete` 和权限/超时阻断不会被后续局部通过结果改写成端到端成功。

## 文章入口

- [一：一个 MySQL 实例为什么只需要一个 Shared Reader](/2026/10/18/pekko-cdc-1-resident-tasks/)
- [二：一条 UPDATE 如何获得可恢复身份](/2026/10/18/pekko-cdc-2-recovery-contract/)
- [三：提交结果未知时，为什么只能暂停或重放](/2026/10/18/pekko-cdc-3-mysql-journal-experiment/)
- [四：LOW、HIGH、F 如何把一张新表接入实时流](/2026/10/18/pekko-cdc-4-protocol-design/)
- [五：同一张 orders_06，Pekko 与 Flink CDC 如何完成批转流](/2026/10/18/pekko-cdc-5-flink-comparison/)
