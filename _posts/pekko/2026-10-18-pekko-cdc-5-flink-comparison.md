---
layout: post
title: "Pekko CDC（五）：源码级对照 Flink CDC 3.6.0——两套运行时分别在解决什么问题"
description: "从 MySqlSourceEnumerator / Chandy-Lamport Checkpoint 到 TableCdcSharding / TableActor，结合 K8s 实机验证与本地基准，彻底拆解 Pekko CDC v2 与 Flink CDC 3.6.0 的架构权衡。"
permalink: /2026/10/18/pekko-cdc-5-flink-comparison/
keywords: Pekko, Flink CDC, MySqlSourceEnumerator, Checkpoint, ClusterSharding, Passivation, Architecture
categories: [Pekko]
tags: [CDC, Pekko, Flink, 架构对比]
mermaid: true
math: true
last_modified_at: 2026-12-03
---

> **Pekko CDC 深度源码系列导航**（源码基线：[`e8c674d`](https://github.com/Xuxiaotuan/pekko-reference/tree/e8c674d) · 历史全量 Fence 归档：[`v1-full-fence`](https://github.com/Xuxiaotuan/pekko-reference/tree/v1-full-fence)）
> [（一）Shared Reader 与 Cluster Sharding](/2026/10/18/pekko-cdc-1-resident-tasks/) · [（二）确定性身份与同事务 Ledger](/2026/10/18/pekko-cdc-2-recovery-contract/) · [（三）6 崩溃切点与在线物理回收](/2026/10/18/pekko-cdc-3-mysql-journal-experiment/) · [（四）无锁批转流与在线 DDL](/2026/10/18/pekko-cdc-4-protocol-design/) · **（五）源码对照 Flink CDC 3.6.0（本篇）**

把前面四篇的协议和实机结果收束到一个终极问题：**业界已经有非常成熟的 Flink CDC 3.6.0，为什么还要用 Apache Pekko + Pekko Streams 重做一套 CDC 引擎？两者在源码机制上到底差在哪里？**

本文不做“谁更快”的情绪化跑分对比，而是把同一张动态加入的 `orders_06` 同时放进 **Flink CDC 3.6.0** 和 **Pekko CDC v2（`e8c674d`）** 的源码主路径里，从**状态承载模型、全局 Checkpoint vs 局部证据链、动态加减表隔离度、以及 K8s 实机资源模型**四个维度做一次彻底的工程对照。

## 1. 源码级核心机制一对一映射

两套系统在“无锁并发全量快照 + 增量无缝衔接”的算法思想上同源（都采用低/高水位 `LOW / HIGH` + 重叠窗口回放），但**运行时载体完全不同**：

| 架构维度 | Flink CDC 3.6.0（Job / Operator 范式） | Pekko CDC v2（Actor / Sharding 范式） |
| :--- | :--- | :--- |
| **调度与分片大脑** | `MySqlSourceEnumerator` + `MySqlHybridSplitAssigner`（JobManager 单点统筹所有表的 Split 分配） | `TableCdcSharding`（100 Shards）+ 轻量 `ClusterSingleton`（`ShardedTaskActivator`），表级实体自动分布到各 Worker Pod |
| **源端 binlog 采集** | `MySqlSplitReader`（`BinlogSplit` 常驻 TaskManager，与下游 Operator 共生在同一个 Flink Job DAG 内） | 独立角色 `pekko-cdc-capture`（`SharedMySQLCapture`）将 binlog 落盘至持久日志 `L`，与消费端彻底物理隔离 |
| **全量快照并发** | 多个 `SnapshotSplit` 分发给并行 Source Subtask，需在 Checkpoint 时汇报 `finishedSnapshotSplits` | 单表 `ParallelChunkSnapshotExecutor`（`mapAsyncUnordered(4)` + 按 `chunkIndex` 折叠确定性 `completionRoot`） |
| **批转流衔接** | `BinlogSplit` 携带 `finishedSnapshotSplitInfos` 过滤每张表的 `(LOW, HIGH]` 区间 | `UnifiedTableCdcStream` 用 `Source.concat` 声明式串联 `ParallelSnapshot(U) ++ FiniteReplay(B..F) ++ LiveTail(F..)` |
| **一致性与恢复** | **全局 Chandy-Lamport Barrier Checkpoint**：把 Source Split 状态、Operator 状态与 2PC Sink 状态统一打入全局快照 | **表级局部证据链**：目标库同事务 `pekko_sync_cdc_group_ledger`（`T`）+ `BootstrapJournal`（`J`）+ 分页 ACK Proof（`D`） |
| **冷表与空闲成本** | 所有已纳管表共享 Job 的常驻内存与全局 Checkpoint 元数据，冷表不会自动卸载 | `TableCdcSharding` 按需激活 `TableActor`，空闲 30 分钟自动 `Passivate` 释放整条 Stream 与堆内存 |
| **防脑裂与高可用** | JobManager HA（ZooKeeper / K8s ConfigMap）+ 全局 Job 重启恢复 | Pekko Cluster `SplitBrainResolver (KeepMajority)` + Sharding 单实体互斥 + 目标 Ledger 幂等兜底 |

## 2. 核心分歧：全局 Barrier Checkpoint vs 表级独立生命周期

理解两套系统差异的关键，在于看懂**“全局一致性快照”**与**“表级独立自治”**各自的代价：

```mermaid
flowchart TB
    subgraph Flink["Flink CDC 3.6.0 (全局 Job 耦合)"]
        JM["JobManager<br/>MySqlSourceEnumerator"] --> B["全局 Checkpoint Barrier"]
        B --> S1["Subtask 1 (orders_01..03)"]
        B --> S2["Subtask 2 (orders_04..06)"]
        S1 --> CK["全局 RocksDB / HDFS Checkpoint"]
        S2 --> CK
    end

    subgraph Pekko["Pekko CDC v2 (表级 Actor 自治)"]
        CAP["Capture Pod (x1)<br/>SharedMySQLCapture -> Log L"] --> W1["Worker-1<br/>TableActor(01, 02)"]
        CAP --> W2["Worker-2<br/>TableActor(03, 04)"]
        W1 --> J1["独立 Journal + Ledger"]
        W2 --> J2["独立 Journal + Ledger"]
    end
```

### Flink CDC 3.6.0 的强项与代价
- **强项**：如果业务是**多表流式 JOIN、窗口聚合、写入多样化 Sink（Iceberg / Paimon / Doris / Kafka）**，Flink 的全局 Chandy-Lamport Checkpoint 能把 Source、中间计算状态和下游 2PC 提交绑在同一个全局一致性时间点上，工程心智模型极其统一。
- **代价**：在“**一个库几万到几十万张冷表、频繁动态加减表、单张坏表不能影响其他表**”的场景下，全局耦合会放大运维成本：
  1. **动态加表 / 改配置**：虽然 Flink CDC 3.x 支持 `scan.newly-added-table.enabled`，但遇到复杂 Schema 变更、独立表级暂停/取消或 Sink 参数调整，仍常触发 Savepoint + 重启整个 Job；
  2. **故障爆炸半径**：如果 `orders_06` 遇到不兼容 DDL 或目标表锁超时导致异常，没有精细旁路隔离时容易触发整个 Task/Job 级联重启，打断其余健康表的实时同步；
  3. **常驻资源门槛**：即便只有几张表活跃，Flink 集群（JobManager + TaskManager + RocksDB + Checkpoint 存储）的最低基线内存通常在数 GB 量级。

### Pekko CDC v2 的强项与代价
- **强项**：
  1. **故障与背压天然按表隔离**：Capture 与 Worker 物理分离，每张表由独立的 `TableActor` + `UnifiedTableCdcStream` 驱动。`orders_06` 遇到不安全 DDL 触发 `CdcSchemaEvolutionException` 时，仅它自己 Fail-Closed 转入 `Paused`，`orders_01..05` 毫秒级延迟零抖动；
  2. **极致的冷表弹性与轻量资源**：`TableCdcSharding` 配合 `Passivate`，冷表零堆内存占用；实机 K8s 上 `pekko-cdc-capture` 仅占 **29m CPU / 244Mi 内存**，单个 `pekko-cdc-worker` 仅占 **~200–290Mi 内存**；
  3. **热加表零重启**：`POST /api/v1/cdc-tasks` 直接落库并路由给 `TableCdcSharding.entityRef(taskId)`，全程不碰 `SharedMySQLCapture`。
- **代价**：
  1. **不适合复杂跨表流式计算**：Pekko CDC 定位是**高可靠数据同步与表级状态机引擎**，不内置 RocksDB 大状态多表 JOIN / SQL 窗口引擎；
  2. **要求团队理解底层恢复契约**：需要维护 `T / J / D` 证据链与目标库幂等 Ledger，生态 Connector 数量目前远不如 Flink 丰富。

### 四个典型故障场景下的真实表现对照

| 故障场景 | Flink CDC 3.6.0 的行为与影响面 | Pekko CDC v2 的行为与影响面 |
| :--- | :--- | :--- |
| **`orders_06` 遇到不兼容 DDL（如删列/改主键）** | 若未配置旁路策略，异常冒泡触发 Task/Job 级联重启，波及同 Job 其余健康表 | 仅 `orders_06` 的 `TableActor` 抛 `CdcSchemaEvolutionException` 转 `Paused`，`orders_01..05` 零抖动继续流式写入 |
| **单个目标表锁超时 / 写入变慢** | 慢 Sink 反压沿 DAG 回传，若同 Subtask 复用多表，可能拖慢共享信道的其他表并导致全局 Checkpoint 对齐超时 | 仅该表的 `TableCdcGraph` 背压暂停，`SharedMySQLCapture` 继续全速写 `L`，其余表延迟完全不受影响 |
| **一个 Worker / TaskManager Pod 被 OOMKill** | 触发全局 Job 从最近一次 Checkpoint 回滚重算（全量受影响 Operator 重启） | 仅该 Pod 上的分片由 Pekko Cluster Sharding 迁移至健康 Worker，通过 `StartRecovered` 沿各表独立 Journal 游标精准续跑，另一 Worker 上的表完全无感知 |
| **动态新增第 101 张表** | 需触发 `scan.newly-added-table` 并在某些拓扑/Sink 变更下做 Savepoint + 重启 | HTTP `POST /api/v1/cdc-tasks` 实时落库并唤醒一个新 `TableActor`，源端 Reader 零重启、已有表 P99 延迟 `3μs → 4μs` |

## 3. 从 v1 到 v2：一次教科书级的架构瘦身复盘

在把项目真正打磨成“纯 Pekko 味”的过程中，我们做了一次大刀阔斧的架构瘦身（完整历史版永久留档于 git tag [`v1-full-fence`](https://github.com/Xuxiaotuan/pekko-reference/tree/v1-full-fence)）：

| 演进维度 | v1 (`v1-full-fence`) | v2 (`e8c674d`) | 架构意义 |
| :--- | :--- | :--- | :--- |
| `src/main` 文件数 | 177 | **85 (-52%)** | 剔除 Gen-1 Workflow 兼容层与 Gen-2 手工 Guardian/Fence 体系 |
| `src/main` 代码量 | 29,457 行 | **16,596 行 (-43.7%)** | 控制面瘦身，`CdcTaskStore` 从 2,044 行收口至 **214 行** |
| 包结构设计 | 14 个碎片包 + 4 层深嵌套 | **6 个扁平领域包** | `model / capture / bootstrap / stream / sink / platform` 一目了然 |
| Worker 调度模式 | 单主 MySQL 抢锁（副 Pod 空转） | **`ShardedCdcWorkerService`** | `TableCdcSharding` + `TableActor` 成为唯一主路径，双 Pod **2+2** 均衡运行 |
| 生产镜像依赖 | 混入 Calcite / Kafka / Prometheus | **纯 Pekko + Debezium + HikariCP** | Calcite 移入 `% Test`，镜像更轻、攻击面更小 |

## 4. 实机 K8s 同节点资源对比与可复现“领域碾压”基准

以下数据全部来自 **同一台 K8s 宿主机 `xjw`（`bigdata-lab` 命名空间）的实时 `kubectl top pods`** 与 **仓库内可直接重跑的自动化套件（`PekkoVsFlinkNicheBenchmarkSpec` / `PekkoNativeCdcSpec` / `PekkoCdcE2EComparisonSpec`）**：

### 4.1 同宿主机 `xjw` 实机常驻资源正面对比（Pekko CDC v2 vs Flink）

| 运行时（同集群 `bigdata-lab` / 同宿主机 `xjw` 实测） | Pod 拓扑 | 实测总内存 | 相对内存倍数 | 备注 |
| :--- | :--- | ---: | ---: | :--- |
| **Pekko CDC v2（连续运行 10h，0 重启）** | 1 Capture (`286Mi`) + 2 Worker (`308Mi` + `479Mi`) | **1,073 Mi (~1.05 GiB)** | **1.0x** | 完整 3 Pod 高可用 + 2+2 分片运行 |
| **Flink 基础集群（同节点空闲基线）** | 1 JM (`860Mi`) + 2 TM (`650Mi` + `676Mi`) | **2,186 Mi (~2.13 GiB)** | **2.0x** | 空闲态内存已达 Pekko CDC 活跃态 2 倍 |
| **Flink 1.20 + Paimon 生产集群（同节点）** | 1 JM (`2,745Mi`) + 2 TM (`1,253Mi` + `1,322Mi`) | **5,320 Mi (~5.20 GiB)** | **5.0x** | 常驻内存是 Pekko CDC v2 的 5 倍 |

### 4.2 特定领域可复现基准（海量冷表 + 零爆炸半径 + 热加表）

| 验证维度 | 实验条件 | 实测结果 | 证明的机制结论 |
| :--- | :--- | :--- | :--- |
| **10,000 冷表目录 + 按需分片激活** | `PekkoVsFlinkNicheBenchmarkSpec`：目录写入 10,000 张表，通过 `TableCdcSharding` 激活 20 张热表 | 目录写入 `186ms`；仅激活 20 个 Actor（**其余 9,980 冷表 = `0` Actor / `0` 堆内存**），冷→热首次激活 P99 **`318.61ms`** | 冷表目录规模与 JVM 堆内存彻底解耦，突破全局 Job 状态膨胀上限 |
| **单表不安全 DDL 零爆炸半径** | `PekkoVsFlinkNicheBenchmarkSpec`：20 张健康表持续流式写入期间，`orders_bad` 第 5 批遭遇 `BIGINT→INT` 缩窄 | `orders_bad` 精准停在第 4 批 Fail-Closed 熔断；**20/20 健康表完成 1,000/1,000 批（`0%` 爆炸半径、`0` 次重启）** | 故障隔离粒度精确到单表，彻底消除全局 Job 级联重启 |
| **K8s 2 节点 Pekko Cluster 分片实战** | `bigdata-lab` 部署 2 副本 `pekko-cdc-worker`（`ShardedCdcWorkerService`）+ Headless Service `pekko-dns` 自动发现，4 张活跃表 | 双节点均 `status: Up`、`ownerState: ACTIVE`（零空转），4 张表自动均衡为 **2 + 2**（两 Pod 各 `activeSteps: 2`），4/4 `StartRecovered → Success(Started)` | 彻底告别单主抢锁与热备空转，多 Worker 水平扩缩容与故障转移由 Pekko Cluster Sharding 原生接管 |
| **K8s 实机 Capture 吞吐与资源** | `bigdata-lab` 单 Pod `pekko-cdc-capture` 连接源库 `binlog.000017` | 20 秒追平 184,576 条（**~9,200–12,500 records/s**），单 Pod 仅占 **29m CPU / 244Mi 内存** | 双角色分离后采集端极度轻量，常驻成本远低于重型计算引擎 |
| **Cluster Sharding + Passivation** | `TableCdcSharding` 激活 `orders_06` → 空闲 250ms 自动 Passivate → 再次发送 `Start` | 实体自动停流释放并在下次消息到达时透明重激活（`activations: 1 → 2`） | 海量冷表可由 Pekko Cluster Sharding 原生承接，空闲零内存占用 |
| **统一批转流声明式管道** | `UnifiedTableCdcStream` 串联 4 路并行快照 → `B..F` 回放 → `F..` 实时流 + 流中 DDL | 阶段顺序 `Initializing → CatchingUp → Streaming`，提交顺序严格 `T→J→ACK→DDL→T→J→ACK` | 单一 Pekko Streams 拓扑即可清晰表达全量转实时与在线 DDL |
| **动态加表隔离度** | 10 张活跃 `TableCdcGraph` 运行中动态加入第 11 表 4 路并行快照（16k 行） | 已有 10 表提交延迟：加表前 P99 `3μs` → 快照中 P99 `4μs` | 新增表不重启 Reader，对已有流表几乎零抖动 |
| **大表单表并行快照** | 20,000 行 / 20 Chunk，1 路串行 vs 4 路并行 | 串行 `363ms` → 4 路并行 `66ms`（**5.5x 加速**），Merkle root 字节级一致 | 并行快照不破坏 `completionRoot` 确定性证明 |
| **控制面连接池化** | 300 次控制面查询，裸 `DriverManager` vs 角色隔离 `CdcConnectionPool` | `36ms` → `3ms`（**12x 提速**） | 角色隔离前提下消除高频协调短连接开销 |
| **有序流管线开销** | `TableCdcGraph` 500 批（25,000 行）`Source→Sink→Journal→ACK` | 耗时 `11ms`（`> 2M rows/s` 内存态） | Pekko Streams + `mapAsync(1)` 调度本身不构成瓶颈 |
| **流中在线 DDL** | 实时流中 `INT→BIGINT`、`VARCHAR(32→128)`、`ADD COLUMN` 及不安全缩窄 | 无损 DDL 幂等生效并继续写入；缩窄 DDL 抛出 `CdcSchemaEvolutionException` | 在线无损演进与不安全变更 Fail-Closed 可共存 |

## 5. 工程选型决策树

**优先选择 Pekko CDC v2 的场景**：
- 单实例拥有海量冷表（数千至数十万张），日常只有少量活跃表，要求空闲表零内存常驻；
- 业务需要高频动态加减表、表级独立暂停/恢复/Fail-Closed DDL 拦截，且绝不能重启源端 Reader；
- 团队希望在极低资源开销（数百 MB 内存）下运行高可靠 MySQL → 关系型目标库同步，并深度掌控 Actor/Stream 恢复语义。

**优先选择 Flink CDC 3.6.0 的场景**：
- 活跃表并发吞吐极高，且同步链路中需要做复杂的跨表流式 JOIN、状态聚合或 Flink SQL ETL；
- 下游涉及异构数据湖/数仓生态（Paimon、Iceberg、Hudi、Doris、StarRocks、Elasticsearch 等），优先复用现成 Connector 与成熟的 Flink 运维体系。

## 6. 本系列最终边界

本系列所有架构结论均有对应源码、自动化测试与 K8s `bigdata-lab` 实机运行记录支撑。仍需在后续长期演进中持续验证的边界包括：70 万真实物理表的长期容量曲线、并发写入缓冲期遭遇破坏性 DDL 的端到端 MySQL 窗口、以及与 Flink CDC 3.6.0 在同硬件同 Sink 下的长稳压测对比。完整验证矩阵与版本档案见[独立验证页](/pekko-cdc-series/verification/)。

## 源码入口

- [Pekko vs Flink 特定领域基准套件 (`PekkoVsFlinkNicheBenchmarkSpec.scala`)](https://github.com/Xuxiaotuan/pekko-reference/blob/fe2dc42/common/src/test/scala/cn/xuyinyin/magic/cdc/platform/PekkoVsFlinkNicheBenchmarkSpec.scala)
- [Pekko Cluster Sharding Worker 主路径 (`ShardedCdcWorkerService.scala`)](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/stream/ShardedCdcWorkerService.scala)
- [Pekko 原生 Actor / Stream / Sharding 套件 (`PekkoNativeCdcSpec.scala`)](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/test/scala/cn/xuyinyin/magic/cdc/stream/PekkoNativeCdcSpec.scala)
- [Pekko CDC 端到端对照与基准套件 (`PekkoCdcE2EComparisonSpec.scala`)](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/test/scala/cn/xuyinyin/magic/cdc/platform/PekkoCdcE2EComparisonSpec.scala)
- [Pekko CDC 吞吐基准 (`CdcThroughputBenchmarkSpec.scala`)](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/test/scala/cn/xuyinyin/magic/cdc/platform/CdcThroughputBenchmarkSpec.scala)
- [K8s Worker Pekko Cluster 部署清单 (`application-cdc-worker.conf`)](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/support/deploy/kubernetes/cdc-runtime/application-cdc-worker.conf)
- [Flink CDC 3.6.0 MySqlSourceEnumerator](https://github.com/apache/flink-cdc/blob/release-3.6.0/flink-cdc-connect/flink-cdc-source-connectors/flink-connector-mysql-cdc/src/main/java/org/apache/flink/cdc/connectors/mysql/source/enumerator/MySqlSourceEnumerator.java)
- [Flink CDC 3.6.0 MySqlHybridSplitAssigner](https://github.com/apache/flink-cdc/blob/release-3.6.0/flink-cdc-connect/flink-cdc-source-connectors/flink-connector-mysql-cdc/src/main/java/org/apache/flink/cdc/connectors/mysql/source/assigners/MySqlHybridSplitAssigner.java)
- [Flink Checkpoint](https://nightlies.apache.org/flink/flink-docs-stable/docs/ops/state/checkpoints/)
- [Flink Savepoint](https://nightlies.apache.org/flink/flink-docs-stable/docs/ops/state/savepoints/)
