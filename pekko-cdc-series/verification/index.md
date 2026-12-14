---
layout: page
title: "Pekko CDC 系列：独立验证档案"
description: "源码基线 ed8a9ae、双域 19,996 表同切点对账、本地 30 轮等资源 Flink CDC 3.6 对撞压测、千表冷唤醒十轮消融与真实缺陷修复档案索引。"
permalink: /pekko-cdc-series/verification/
last_modified_at: 2026-12-14
math: true
---

这页保存本系列五篇内核剖析长文引用的全部源码基线、实测环境口径、真实生产缺陷修复档案与未超越边界。正文负责拆解机制与代码，这页负责回答**“在哪个提交、什么资源约束下、跑了多少轮、验证了什么、还有哪些物理取舍”**。

## 1 当前源码基线与运行环境

- **固定源码基线**：[`Xuxiaotuan/pekko-reference @ ed8a9ae`](https://github.com/Xuxiaotuan/pekko-reference/tree/ed8a9ae)（`common` 145 + `capture` 150 + `worker` 217 = **512 条自动化测试通过，0 失败，0 警告**）。
- **线上 K8s 验证集群**：`bigdata-lab` 双物理节点（`xjw` + `xxt`），生产运行 `2 × pekko-cdc-capture`（一主一备本地租约竞选）+ `2 × pekko-cdc-worker`（零 HTTP / 零 Debezium），当前生产域运行镜像对齐 `ed8a9ae`，稳态承载 **`9,997 STREAMING` 任务**。
- **Flink CDC 对照基线**：Apache Flink 1.20 + Flink CDC `release-3.6.0`（`flink-connector-mysql-cdc`），开启 `execution.failover-strategy: region`。

---

## 2 核心实测矩阵与边界总账（截至 2026-12-14）

| 验证模块 | 实测口径与数据结果 | 物理边界与限定条件 |
|---|---|---|
| **`LocalCaptureDomains` 双副本租约接管 + 单源 1 条 Binlog** | K8s 实测：租约竞选夺主 **`514 ms`（优雅）/ `245 ~ 466 ms`（`SIGKILL`）**；嵌入式 Debezium 启动 `1.5 ~ 2.1 s`；删除主 Pod 后 400ms 写入业务行到达目标表的**用户可见 RTO 中位 `5,308 ms`**（同口径 Flink TM 强杀恢复为 `3,997 ms`），全程零丢数 | 租约 TTL（`2 s` / 心跳 `500 ms`）为权威判据（MySQL 会为静默死去的客户端保留 `GET_LOCK`）；单源坚持只开 1 条物理 Binlog 连接，故不隐藏 Debezium 冷启动建连的 `~1.8 s` |
| **本地严格等总资源单表突发 vs Flink CDC 3.6（30 次交替运行）** | 引擎侧均锁死 3 容器、每容器 `1,536 MiB` 内存，每次校验源目 `25,001` 行 SHA-256 100% 一致：<br/>• **单核 `3 × 1 CPU`**：Pekko 从基线 `1,113.44` 经四波优化升至 **`2,725.55 rows/s`**（`+144.8%`，P95 `6,350 ms`）vs Flink `p=1` `10,417.77 rows/s`（`3.82×`）<br/>• **双核 `3 × 2 CPU`**：Pekko 升至 **`4,068.55 rows/s`**（峰值 **`4,362.08`**，P95 **`3,371 ms`**，内存 `1,559 MiB`）vs Flink `p=2` `11,670.82 rows/s`（内存 `1,712 MiB`），差距收敛至 **中位 `2.87×` / 配对最低 `2.60×`** | 剩余 `2.60× ~ 2.87×` 为状态库 `pekko_capture_log`（`L`）持久化事务与目标端 `pekko_sync_cdc_group_ledger`（`T`）同事务收据的固有物理 I/O 成本 |
| **双域万表冷启动、恢复与 `LiveXorHashVerifier` 同切点对账** | • 独立空域 **`10,000 / 10,000` 表**（`9,992` 空表走 `F=B` 直切 + `8` 非空表）100% 进入 `STREAMING` 并通过同切点 128 位 XOR-Hash 对账（`0` 差异）<br/>• 原生产域 **`1,336` 张历史暂停表**经新世代接管全部恢复至 `STREAMING`（排除 4 张保留毒丸/无主键混沌表），全域 **`9,996 / 9,996` 张独立源表**同切点对账 `0` 差异；`10,000` 行目录分页 API 响应 **`4.2 ms`** | 同切点对账在绑定源目 MVCC 读视图的几十毫秒握手窗内对单表加 `FOR SHARE` 锁（硬看门狗上限 `5 s`，`innodb_lock_wait_timeout = 2 s`），全表行扫描在物理释放锁之后执行 |
| **千表并发冷唤醒与常驻扇出（十轮消融）** | `10,000` 表域单 Worker Pod + `2C/2G state-mysql`：落地 `createStreamingAsync` + `initialPushed` 预置后，`0 -> 1,000` 与 `1,000 -> 2,000` 冷唤醒均达成 **`direct_push = 1,000 / log_poll = 0`**（读耗时从 `34.39 ms` 降至 `0.70 ms`），冷唤醒中位 **`21.72 ~ 23.27 s`**（`-39%`）；已驻留 `2,000` 表千表写入 P50 **`8.82 s`** / P95 **`16.37 s`** | 不提供跨多张业务表的瞬时原子事务读视图（保证单表内按主键强因果有序与跨表最终一致） |
| **在线动态加表与毒丸 `DROP COLUMN` 隔离** | • 5 表持续写入期接入第 6 张表：Pekko 新表首行 **`4.98 s`** 且**原有 5 表停写 `0.0 s`**；Flink 取消+重提 6 表作业首行 `16.85 s`、原有表停写中位 **`14.2 s`**<br/>• 毒丸删列：Pekko 故障表确定性冻结于 `PAUSED`；Flink `region` 策略下健康表数据流同样继续推进，但作业状态在 `RUNNING ↔ RESTARTING` 间持续翻转 | 不内置跨流 SQL Join 或窗口聚合算子 |
| **`RANGE (seq)` $O(1)$ 分区淘汰与目标账本双条件裁剪** | • `CaptureLogPartitionManager` 空尾预分裂 + `pekko_capture_log_pinned` 零堆控制帧救援 + `DROP PARTITION` + `isOrphanedLeftover` 孤儿消费者剥离<br/>• `GroupLedgerStore` `TTL + scope_floor` 双条件裁剪在 MySQL 8.0.36 完成 **65 分钟（770 轮）浸泡 `0` 异常**，线上 `target-mysql` `13,732` 条存量收据无损纳管 | 单表积压超 `per-table-max-log-bytes`（默认 `128 MiB`）时自动熔断置为 `PAUSED` 以保护共享状态库空间 |

---

## 3 研究报告与生产缺陷复盘档案索引（`docs/zh/research/`）

本系列坚持保留所有真实踩坑过程、阴性实验结果与证伪记录：

### 架构论文与实机基准总账
- [分片 Actor 表级状态机 CDC 架构论文重写定稿（含 `ed8a9ae` 全量数据）](https://github.com/Xuxiaotuan/pekko-reference/blob/ed8a9ae/docs/zh/research/2026-12-06-pekko-cdc-sharded-actor-cdc-paper-rewrite.md)
- [Pekko CDC vs Flink CDC 3.6 K8s 同口径实机对撞基准总账](https://github.com/Xuxiaotuan/pekko-reference/blob/ed8a9ae/docs/zh/research/2026-12-09-pekko-vs-flink-cdc-live-benchmark.md)
- [Flink 并行度 `p=1/2/4` 扫描与声明采信口径校准](https://github.com/Xuxiaotuan/pekko-reference/blob/ed8a9ae/docs/zh/research/2026-12-10-p10g-parallelism-and-claim-adoption.md)
- [在线动态加表双引擎停写窗口测量](https://github.com/Xuxiaotuan/pekko-reference/blob/ed8a9ae/docs/zh/research/2026-12-10-p9-dynamic-add.md)
- [毒丸 DDL 隔离 3 轮重复验证与 `region` failover 对照](https://github.com/Xuxiaotuan/pekko-reference/blob/ed8a9ae/docs/zh/research/2026-12-10-p9-poison-3reps.md)
- [12.8 万行快照初始化全链路延迟分解](https://github.com/Xuxiaotuan/pekko-reference/blob/ed8a9ae/docs/zh/research/2026-12-10-snapshot-latency-decomposition.md)

### 万表规模化与真实缺陷攻克实录
- [万表目录控制面 $O(A(t))$ 实机测量](https://github.com/Xuxiaotuan/pekko-reference/blob/ed8a9ae/docs/zh/research/2026-12-10-cold10k-control-plane.md)
- [`SUBSCRIBE_BATCH` / `F_BATCH` 批量控制标记设计与实现](https://github.com/Xuxiaotuan/pekko-reference/blob/ed8a9ae/docs/zh/research/2026-12-11-batch-marker-design.md)
- [千表唤醒突发下的状态库连接池风暴诊断](https://github.com/Xuxiaotuan/pekko-reference/blob/ed8a9ae/docs/zh/research/2026-12-11-wake-burst-state-pool.md)
- [缺陷实录：Worker 滚动重启引发的非对称服务发现集群分裂孤岛（`3,980` 次 `No coordinator found`）](https://github.com/Xuxiaotuan/pekko-reference/blob/ed8a9ae/docs/zh/research/2026-12-10-defect-cluster-split-island.md)
- [缺陷实录：并行分桶落库跨连接拆事务导致的账本超前与删除哈希不对称](https://github.com/Xuxiaotuan/pekko-reference/blob/ed8a9ae/docs/zh/research/2026-12-10-defect-parallel-apply-correctness.md)
- [缺陷实录：`ReconcileGate` 轮转排序饥饿与 `15.9×` 单 tick 提速](https://github.com/Xuxiaotuan/pekko-reference/blob/ed8a9ae/docs/zh/research/2026-12-10-defect-reconcile-ordering-starvation.md)
- [缺陷实录：恢复预算耗尽覆盖真实底层失败根因](https://github.com/Xuxiaotuan/pekko-reference/blob/ed8a9ae/docs/zh/research/2026-12-10-defect-recovery-cause-overwritten.md)

---

## 4 五篇正文快速入口

- [一：从连接绑定到分片解耦——多表常驻 CDC 的执行模型与资源边界](/2026/10/18/pekko-cdc-1-resident-tasks/)
- [二：一条行变更的内核生命周期——事件组组装、双路队列与目标账本](/2026/10/18/pekko-cdc-2-recovery-contract/)
- [三：跨存储域崩溃恢复与日志 Purge——D / L / J / T 对齐、同切点对账与 O(1) 分区回收](/2026/10/18/pekko-cdc-3-mysql-journal-experiment/)
- [四：无锁全量转流与多版本 Schema——从一致性快照切分到在线加列](/2026/10/18/pekko-cdc-4-protocol-design/)
- [五：路线裁决与实测对照——表级 Actor 状态机与 Flink CDC 全局 Barrier 算子图](/2026/10/18/pekko-cdc-5-flink-comparison/)
