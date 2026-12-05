---
layout: page
title: "从共享捕获到表级分片：Pekko CDC 内核设计与源码剖析"
description: "五篇深入 Apache Pekko CDC 三模块内核与 bigdata-lab K8s 实机压测的架构专栏：单源共享捕获、跨回调主键配对、四状态域恢复与 RANGE O(1) 分区回收、无锁并行快照转流，以及与 Flink CDC 3.6 的源码级路线对照。"
permalink: /pekko-cdc-series/
last_modified_at: 2026-12-05
mermaid: true
math: true
---

一个 MySQL 实例里有几十万张表，业务按需挑出其中一部分，先无锁追平存量再持续同步增量，运行期间随时动态加表、暂停或重刷单表，且任意一张表遇到毒丸 DDL 不能拖停其他表——这是本系列五篇文章共同拆解的工程问题。

全文基于开源仓库 [`pekko-reference`](https://github.com/Xuxiaotuan/pekko-reference/tree/3c5e9b2) 物理拆分的 **`common`**（领域代数、共享日志 `L`、控制目录与 `cdc.spi` 扩展契约）、**`capture`**（独享 Debezium 与 Pekko HTTP 的捕获及全局控制面）、**`worker`**（零 HTTP / 零 Debezium 依赖的纯分片执行引擎）三个编译隔离模块展开，直接进入表结构、内存状态机与关键源码实现。历史版本日志、故障注入材料与验证范围统一归档在[独立验证档案](/pekko-cdc-series/verification/)。

---

## 运行时结构与内置双层 Actor 控制台速览

生产环境拆为两个职责严密隔离的集群角色：`pekko-cdc-capture` 负责持有单条源库 Binlog 连接写入按 `RANGE (seq)` 分区的共享日志 `pekko_capture_log`（下称 `L`），并对外提供全局 HTTP 控制面与双层 Actor 运行时控制台（`:8080/ui`）；`pekko-cdc-worker` 为纯计算分片节点，按表承载无锁并行全量扫描与增量落库（支持 MySQL 与 PostgreSQL `UNNEST`），运行期不含任何 `io.debezium` 或 `pekko-http` JAR。

![Pekko CDC 分布式 Actor 分片架构与 D/L/J/T 四状态域](/assets/pekko-cdc-series/v5/arch-overview.svg)

在 `bigdata-lab` Kubernetes 集群（`2 Capture + 2 Worker`）上，内置运行时控制台（`:8080/ui`）直接将物理角色 Pod、100 个分片路由与 `0 B JVM Heap` 钝化冷表池渲染为实时拓扑，并支持经 Artery TCP 非唤醒式内省热态 `TableActor`：

![Pekko CDC 集群物理 Pod 与 Actor 分片驻留实时控制台](/assets/pekko-cdc-series/v5/ui-cluster-topology.png)

这套结构刻意放弃了两件事：一是**不做跨表事务的瞬时原子可见**（同一源端事务改了两张表，目标端两张表由各自的 `TableActor` 独立落库，只保证单表内按主键因果有序与最终一致）；二是**不内置流式 SQL 算子图**（多流 Join、窗口聚合属于计算引擎的职责）。换来的是**单源只有一条 Binlog 连接、冷表零堆内存驻留、以及单表故障爆炸半径严格收敛为 0%**。

---

## 五篇目录与核心问题

| 篇目 | 拆解的核心问题 | 涉及的核心结构与源码 |
|---|---|---|
| **[一：从连接绑定到分片解耦：多表常驻 CDC 的执行模型与资源边界](/2026/10/18/pekko-cdc-1-resident-tasks/)** | 静态管道在多表常驻下哪里失配；`Capture`（采集+全局控制面）与无头部 `Worker` 如何通过 Artery 协同；单源 Binlog 怎么摆脱慢表反压，跨节点 `InspectActor` 如何做到对钝化冷表零唤醒内省 | `CaptureMain` · `WorkerMain` · `CaptureDomainSharding` · `SharedMySQLCapture` · `TableActor` · `TablePushProtocol` |
| **[二：一条行变更的内核生命周期：事件组组装、双路队列与目标账本](/2026/10/18/pekko-cdc-2-recovery-contract/)** | 主键更新跨回调拆包怎么配对成不可变组 $I_g$；`CdcFastJson` 如何消除热路径 AST 分配；Artery 直推与持久日志 `L` 怎么靠单链表指针无锁切换；MySQL 与 PostgreSQL `UNNEST` 如何共享同一套幂等账本 | `MySQLCdcGroupAssembler` · `CdcFastJson` · `CaptureTableGraphAccess` · `MySQLCdcApplyEngine` · `PostgresSinkApplyEngine` |
| **[三：跨存储域崩溃恢复与日志 Purge：T / J / D 对齐与 O(1) 分区回收](/2026/10/18/pekko-cdc-3-mysql-journal-experiment/)** | `T / J / D` 在宕机或 `08S01` 提交未知时怎么裁决；`Resync` 世代竞态与 `EventSourcedBehavior` 包重构迁移如何无损闭环；`RANGE (seq)` 滚动分区 `DROP PARTITION` 如何配合控制帧归档表实现 $O(1)$ 零碎片回收 | `CaptureLogPartitionManager` · `CaptureAckChainStore` · `BootstrapJournalProgressVerifier` · `LegacyBootstrapJournalMigration` |
| **[四：无锁全量转流与多版本 Schema：从一致性快照切分到在线加列](/2026/10/18/pekko-cdc-4-protocol-design/)** | 跨连接 `REPEATABLE READ` 续扫游标为什么会漏行；跨节点并行直扫 + `(B, F]` 全镜像回放为何精确收敛；快照撞上并发 DDL 报 `MySQL 1412` 如何切片自愈；流内 `schemaId` 切批如何零停机加列 | `BootstrapSnapshot` · `SnapshotChunkWorker` · `OnlineDdlTableGraphEvolver` · `ExecutionFailure` (`1412`) |
| **[五：路线裁决与实测对照：表级 Actor 状态机与 Flink CDC 全局 Barrier 算子图](/2026/10/18/pekko-cdc-5-flink-comparison/)** | Flink CDC 3.6 与本系统各自如何组织快照切分、水位合并、故障恢复与运行时拓扑监控；同 K8s 集群实测数据（`1.20 GiB` 常驻内存、`35,585 rows/s` 快照、`542ms` 接管、`0%` 毒丸连坐）背后的物理原因与选型边界 | `MySqlSourceEnumerator / MySqlSnapshotSplitReader` 对照 `CaptureDomainActor / TableActor / SnapshotChunkWorker` |

---

## 验证档案与开源仓库

- **[查看源码版本、K8s 实机压测、历史失败证据与边界说明](/pekko-cdc-series/verification/)**
- **源码仓库**：[`Xuxiaotuan/pekko-reference`](https://github.com/Xuxiaotuan/pekko-reference/tree/3c5e9b2)（当前系列正文固定基线提交 [`3c5e9b2`](https://github.com/Xuxiaotuan/pekko-reference/commit/3c5e9b2)，Flink CDC 源码对照固定为 `release-3.6.0`）。
