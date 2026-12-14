---
layout: page
title: "从共享捕获到表级分片：Pekko CDC 内核设计与源码剖析"
description: "五篇深入 Apache Pekko CDC 四状态域内核、bigdata-lab K8s 万表实机验收与 30 轮严格等资源 Flink CDC 对撞压测的架构专栏：单源共享捕获、单回调 appendBatchAndCover 原子合并、D/L/J/T 崩溃恢复与 RANGE O(1) 分区回收、无锁并行快照转流，以及表级 Actor 与全局 Barrier 算子图的源码级路线裁决。"
permalink: /pekko-cdc-series/
last_modified_at: 2026-12-14
mermaid: true
math: true
---

一个 MySQL 实例里挂着数万乃至数十万张业务表，运维与业务方需要按需挑出其中一部分先无锁追平存量、再持续同步增量，运行期间还要随时在线加表、暂停、重建或退订任意单表，且任何一张表遭遇脏数据、目标锁等待或非兼容 DDL 时绝不能反压源端 Binlog、更不能拖停同实例的其他健康表——这是本系列五篇内核剖析长文共同拆解的工程问题。

全文基于开源仓库 [`pekko-reference`](https://github.com/Xuxiaotuan/pekko-reference/tree/ed8a9ae) 最新生产基线（[`ed8a9ae`](https://github.com/Xuxiaotuan/pekko-reference/commit/ed8a9ae)）物理拆分的 **`common`**（确定性事件组代数、DBSP $\mathbb{Z}$-Set 相位感知折叠、同切点 128 位 XOR-Hash 对账、按 `RANGE (seq)` 分区的共享日志 `L` 存储与控制目录）、**`capture`**（独享 Debezium 与 Pekko HTTP 的单连接捕获、单回调 `appendBatchAndCover` 单事务合并及全局控制面）、**`worker`**（零 HTTP / 零 Debezium 依赖的纯分片执行引擎，含 `createStreamingAsync` 异步物化、冷唤醒直推预置与 $K=4$ `SubSpanBatchPipeline`）展开，直接进入 MySQL 表结构、Actor 状态机与核心源码实现。完整的实验口径、历史故障档案与已验证边界统一归档在[独立验证档案](/pekko-cdc-series/verification/)。

---

## 运行时结构与内置双层 Actor 控制台速览

生产环境拆为两个职责严密隔离的集群角色：`pekko-cdc-capture` 负责通过 `2 s` TTL 租约纪元（`FencedJdbc`）持有源 MySQL 唯一一条物理 Binlog 连接，写入按 `RANGE (seq)` 分区的共享日志 `pekko_capture_log`（下称 `L`），并对外提供全局 HTTP 控制面与双层 Actor 运行时控制台（`:8080/ui`）；`pekko-cdc-worker` 为纯计算分片节点，按 `taskId` 承载无锁并行全量扫描与增量落库，运行期不含任何 `io.debezium` 或 `pekko-http` JAR。

![Pekko CDC 分布式 Actor 分片架构与 D/L/J/T 四状态域](/assets/pekko-cdc-series/v5/arch-overview.svg)

在 `bigdata-lab` Kubernetes 集群（`2 Capture + 2 Worker`）上，内置运行时控制台（`:8080/ui`）直接将两类物理角色 Pod、100 个分片路由矩阵与 `0 B JVM Heap` 钝化冷表池渲染为实时拓扑，并支持经 Artery TCP 对热态 `TableActor` 执行零唤醒内省（Zero-Wake `InspectActor`）：

![Pekko CDC 集群物理 Pod 与 Actor 分片驻留实时控制台](/assets/pekko-cdc-series/v5/ui-cluster-topology.png)

这套结构刻意放弃了两件事：一是**不做跨表事务的瞬时原子读视图**（同一源端事务修改多张表时，目标端各表由各自的 `TableActor` 独立异步落库，只保证单表内按主键强因果一致与跨表最终一致）；二是**不内置跨流 SQL 算子图**（多流 Join、窗口聚合交由下游计算引擎负责）。换来的是**单源恒定 1 条 Binlog 连接、冷表零堆内存驻留、单表故障确定性 `PAUSED` 零连坐，以及万表常驻集群稳稳运行在 `1.2 ~ 1.7 GiB` 内存预算之内**。

---

## 核心实证基线速览（`ed8a9ae`，截至 2026-12-14）

| 验证维度 | 实测规模与环境口径 | 核心实测结果 |
|---|---|---|
| **万表冷启动与双域全量对账** | K8s 独立空域 `10,000` 表冷启动 + 原域 `1,336` 暂停表恢复，共 **`19,996` 对源/目标表** | 独立域 `10,000/10,000` 达 `STREAMING`，原域 `9,997 STREAMING`；`LiveXorHashVerifier` 同切点 128 位 XOR-Hash 对账 **`19,996/19,996` 表 `0` 差异** |
| **千表并发冷唤醒与常驻扇出** | `10,000` 表域内单 Worker Pod + `2C/2G state-mysql`，`0 -> 1,000 -> 2,000` 表十轮消融 | 解决流启动竞态后，冷唤醒与热态写入均达 **`1,000 / 1,000` Artery 直推命中（`log_poll = 0`）**；冷唤醒中位 **`21.72 ~ 23.27 s`**，常驻千表 P50 **`8.82 s`** / P95 **`16.37 s`** |
| **单表突发等总资源对照 Flink CDC** | 本地隔离容器严格等配额：**`3 × 1 CPU / 1,536 MiB`** 与 **`3 × 2 CPU / 1,536 MiB`**（30 次运行双端 `25,001` 行 SHA-256 全一致） | 单核 Pekko 中位从 `1,113.44` 跃升至 **`2,725.55 rows/s`**（`+144.8%`）；双核扩展至 **`4,068.55 rows/s`**（峰值 **`4,362.08 rows/s`**，P95 **`3,371 ms`**），对双核 Flink（`p=2`，`11,670.82 rows/s`）差距从 `8.67×` 收敛至 **中位 `2.87×` / 配对最低 `2.60×`**，内存低 `152 MiB` |
| **12.8 万行快照、在线加表与故障接管** | K8s 同节点每 Pod `1 CPU / 1 GiB` 对照 Flink CDC 3.6（`p=1/2/4`、`region` failover） | `128,000` 行建流中位 **`3.582 ~ 8.706 s`**（领先 Flink `p=4` `12.79 ~ 12.84 s`）；在线加表旧表停写 **`0.0 s`**（Flink 重提停写 `14.2 s`）；捕获 `SIGKILL` 行可见 RTO 中位 **`5.308 s`**（租约选举 `245 ~ 466 ms`） |
| **目标账本双条件裁剪与长稳浸泡** | MySQL 8.0.36 双条件（`TTL + scope_floor`）裁剪浸泡 + 线上 `target-mysql` 迁移 | 65 分钟（770 轮）持续写入与并发淘汰 **`0` 异常、行集 100% 一致**，线上 `13,732` 条历史收据平滑纳管收敛 |

---

## 五篇目录与核心问题

| 篇目 | 拆解的核心问题 | 涉及的核心结构与源码 |
|---|---|---|
| **[一：从连接绑定到分片解耦：多表常驻 CDC 的执行模型与资源边界](/2026/10/18/pekko-cdc-1-resident-tasks/)** | 静态管道在万表稀疏常驻下哪里失配；`Capture`（单连接采集+全局控制面）与无头部 `Worker` 如何通过 Artery 协同；`Pending` 前缀屏障如何斩断慢表反压；千表并发冷唤醒时 `state-mysql` 空轮询风暴与 `.run()` 竞态如何破局至 `1,000/1,000` 直推命中 | `CaptureMain` · `WorkerMain` · `LocalCaptureDomains` · `SharedMySQLCapture` · `TableActor` · `TableCdcGraph` · `TablePushProtocol` |
| **[二：一条行变更的内核生命周期：事件组组装、双路队列与目标账本](/2026/10/18/pekko-cdc-2-recovery-contract/)** | 主键更新跨回调拆包怎么配对成确定性事件组 $I_g$；单回调 `appendBatchAndCover` 如何把 `GROUP` 落盘与 `ACK` 锚点压进单事务；`prevSubscriptionSeq` 怎么无锁桥接 Artery 快路与持久日志 `L`；单表流水线如何从 `1,113` 打磨到双核 `4,362 rows/s` | `MySQLCdcGroupAssembler` · `CdcFastJson` · `MySQLCaptureStore` · `CaptureTableGraphAccess` · `SubSpanBatchPipeline` · `CdcZSetBatchFolder` · `MySQLCdcApplyEngine` |
| **[三：跨存储域崩溃恢复与日志 Purge：D / L / J / T 对齐、同切点对账与 O(1) 分区回收](/2026/10/18/pekko-cdc-3-mysql-journal-experiment/)** | `08S01 CommitUnknown` 与分片漂移僵尸写者如何靠 `LIMIT 2 FOR SHARE` 与目标账本精确裁决；`RANGE (seq)` 滚动分区 `DROP PARTITION` 如何配合 `pinned` 控制帧救援表实现 $O(1)$ 零碎片回收；`scope_floor` 双条件账本裁剪与 `LiveXorHashVerifier` 同切点对账如何闭环 | `CaptureLogPartitionManager` · `CaptureAckChainStore` · `BootstrapJournalProgressVerifier` · `GroupLedgerStore` · `LiveXorHashVerifier` |
| **[四：无锁全量转流与多版本 Schema：从一致性快照切分到在线加列](/2026/10/18/pekko-cdc-4-protocol-design/)** | 跨连接 `REPEATABLE READ` 续扫游标为什么必然漏行；跨节点并行直扫 + `(B, F]` 全镜像右覆盖为何精确收敛、遇到二级唯一键为何有反例以及如何通过因果槽与空表 `F=B` 快路闭环；快照撞上 `MySQL 1412` 与流内 `schemaId` 切批如何零停机演进 | `BootstrapSnapshot` · `BootstrapRunner` · `SnapshotChunkWorker` · `CausalitySlotDetector` · `OnlineDdlTableGraphEvolver` |
| **[五：路线裁决与实测对照：表级 Actor 状态机与 Flink CDC 全局 Barrier 算子图](/2026/10/18/pekko-cdc-5-flink-comparison/)** | Flink CDC 3.6（`MySqlSourceEnumerator` / `MySqlSnapshotSplitReader` / Chandy-Lamport Barrier）与本系统各自如何组织快照合并、故障恢复与拓扑监控；K8s 实机与本地 30 轮严格等总资源对照数据的逐项物理成因与工程选型矩阵 | `MySqlSourceEnumerator` / `MySqlSnapshotSplitReader` 对照 `LocalCaptureDomains` / `TableActor` / `SubSpanBatchPipeline` |

---

## 验证档案与开源仓库

- **[查看源码版本、K8s 万表验收、30 轮等资源 Flink 对照、缺陷修复实录与边界说明](/pekko-cdc-series/verification/)**
- **源码仓库**：[`Xuxiaotuan/pekko-reference`](https://github.com/Xuxiaotuan/pekko-reference/tree/ed8a9ae)（当前系列正文固定基线提交 [`ed8a9ae`](https://github.com/Xuxiaotuan/pekko-reference/commit/ed8a9ae)，全仓 512 条自动化测试通过；Flink CDC 源码对照固定为 `release-3.6.0`）。
