---
layout: post
title: "Pekko CDC（五）：同一张 orders_06，Pekko 与 Flink CDC 如何完成批转流"
description: "用同一个新增表案例，对比 Pekko CDC 与 Flink CDC 3.6.0 的 Split、Checkpoint、Savepoint 和运行时责任。"
permalink: /2026/10/18/pekko-cdc-5-flink-comparison/
keywords: Pekko, CDC, MySQL, Flink CDC, Checkpoint, Savepoint
categories: [Pekko]
tags: [CDC, Pekko, MySQL, Flink CDC, 架构比较]
mermaid: true
math: true
last_modified_at: 2026-12-03
---

`orders_06` 在一个已经运行的 MySQL capture 中加入。它要先同步已有数据，初始化期间继续接收 UPDATE 和 DELETE，追到可发布边界后进入持续同步。

本文不讨论“哪个框架更强”。只比较一件事：**同一张表的状态、资源和恢复责任分别由 Pekko 和 Flink CDC 的哪个组件承担。**

对照源码固定为 Pekko `6a53f92` 和 Flink CDC `release-3.6.0`。本文补充了 Pekko 侧的本地可复现机制基准（H2 + 进程内流管线 + 单节点 Cluster Sharding），但尚未在相同硬件、相同真实 MySQL Sink 和相同故障点上同场重跑 Flink，因此不给出跨框架绝对吞吐排名。

## 1. 同一业务案例

```text
10:00  订阅 orders_06
10:02  捕获边界完成
10:03  开始快照
10:05  快照期间发生 UPDATE / DELETE
10:08  快照 Split 完成
10:10  回填窗口
10:11  进入持续同步
10:12  在目标提交附近重启
```

两套实现都要解决：

1. 快照期间的变化保存在哪里。
2. 快照和增量在哪里交接。
3. 重启从哪里恢复。
4. 什么时候允许目标发布。

## 2. Pekko 的责任分配

```mermaid
flowchart LR
    M["MySQL"] --> R["SharedMySQLCapture"]
    R --> L["持久日志 L"]
    L --> A["表级状态 / TableActor"]
    A --> J["Journal / Checkpoint"]
    A --> T["目标 ledger"]
    J --> P["T/J/D proof"]
    T --> P
```

Pekko 把一张表的状态拆成：

```text
B / K       订阅和捕获边界
LOW/HIGH    快照窗口
F           全量转流边界
T/J/D       目标、Journal、Source 交接
owner fence 进程和资源接管边界
```

共享 Reader 只负责捕获和 L。表级状态由 Journal、任务存储和有界 worker 共同维护。新增或取消一张表不会要求重建其他表的 Reader。

## 3. Flink CDC 的责任分配

Flink CDC 3.6.0 的 MySQL Source 将快照和增量表示为不同的 Split。核心调用关系是：

```text
MySqlSourceEnumerator
  -> MySqlHybridSplitAssigner
      -> MySqlSnapshotSplitAssigner
      -> MySqlBinlogSplitAssigner
  -> MySqlSourceReader
  -> Checkpoint state
```

`MySqlSnapshotSplitAssigner` 负责生成快照 Split，`MySqlHybridSplitAssigner` 在快照完成后建立 binlog Split，`MySqlSourceReader` 处理实际读取。失败 Split 由 Enumerator 重新分配，Reader 状态由 Checkpoint 保存。

```mermaid
flowchart LR
    M["MySQL"] --> E["Source Enumerator"]
    E --> SS["Snapshot Splits"]
    E --> BS["Binlog Split"]
    SS --> R["SourceReader"]
    BS --> R
    R --> CP["Checkpoint state"]
    CP --> E
```

Flink 的 Checkpoint 由 Job 运行时统一保存 Source 状态和下游状态。Savepoint 面向停机、升级、迁移和重部署，作用范围通常是整个 Job。

## 4. 状态对应关系

| 业务问题 | Pekko | Flink CDC 3.6.0 |
|---|---|---|
| 订阅意图 | B、generation、任务索引 + `TableCdcSharding` 按需激活与空闲 Passivation | Source 配置与 Split 生命周期 |
| 快照拆分 | `BootstrapRunner` Chunk + `ParallelChunkSnapshotExecutor` 有界多 Chunk 并行 | Snapshot Split Assigner |
| 快照到增量 | `UnifiedTableCdcStream`（`ParallelSnapshot ++ FiniteReplay(B..F) ++ LiveTail(F..)`） | Hybrid Split 与 binlog Split |
| 表级恢复 | Journal、Checkpoint、T/J/D | Checkpoint 中的 SourceReader / Enumerator 状态 |
| 任务取消 | 表级 STOP、K 和资源排空 | 由 Job 或 Source 变更路径处理 |
| 目标幂等 | group ledger | 取决于下游 Sink 和提交协议 |
| 资源准入 | grant、snapshot/tail worker 上限与角色隔离连接池 `CdcConnectionPool` | parallelism、slot 和 backpressure |
| 在线 DDL | `OnlineDdlTableGraphEvolver`（接入 `TableCdcGraph`，无损在线演进 / 不安全 Fail-Closed） | SchemaOperator / SchemaRegistry |
| 日志空间回收 | `CaptureGcRetention` 逻辑回收 + `CaptureLogPhysicalReclaimer` 在线 InnoDB 物理重建 | Checkpoint 过期清理 |
| 运维快照 | captureEpoch + 表级 Checkpoint 引用 | Job Savepoint |

这个表说明责任位置，不代表两套系统拥有相同的端到端语义。

## 5. 同一故障窗口

假设目标提交已经发生，进程在进度持久化前退出。

```mermaid
sequenceDiagram
    participant M as MySQL
    participant P as Pekko
    participant F as Flink
    participant T as Target
    participant J as Durable state
    M->>P: orders_06 GROUP I_g
    P->>T: commit target ledger
    P--xJ: process exits before receipt
    M->>F: same logical change
    F->>J: checkpoint captures reader state
    F->>T: downstream follows checkpoint
    P->>J: recover owner, receipt and proof
    P->>T: AlreadyCommitted or replay
```

Pekko 的恢复需要重新组合 T、J、D、owner fence 和 L ACK ancestry。目标 ledger 证明业务写入是否已经发生，Journal 证明控制面是否接受过执行，D 证明 L 前缀是否可以继续推进。

Flink 通过 Checkpoint 把 Source split state 和下游状态放在统一快照中。它减少了业务代码手工组合多份证据的工作，但动态新增和取消表仍然要经过 Job 和 Source 运行时治理。

## 6. 实机 K8s 集群验证与本地可复现基准（Pekko v2 `4ba6d56`）

仓库已完成 **Pekko-Native v2 瘦身与主路径统一**（历史完整版保留在 tag `v1-full-fence`）：`src/main` 从 177 文件 / 29,457 行精简至 **91 文件 / 16,657 行**（-43.5%），`CdcTaskStore` 从 2,044 行收口至 242 行，剔除生产未使用的 Calcite / Kafka / Prometheus 依赖，并在集群模式下由 `ShardedCdcWorkerService`（`TableCdcSharding` + `TableActor` + `ClusterSingleton`）彻底替代旧单主轮询运行时。

以下为 **K8s `bigdata-lab` 实机部署（Build `#36`）** 与 **仓库内可复现机制基准** 的真实观测结果：

| 验证维度 | 实验条件 | 实测结果 | 证明的机制结论 |
|---|---|---|---|
| K8s 2 节点 Pekko Cluster 分片实战 | `bigdata-lab` 部署 2 副本 `pekko-cdc-worker`（`ShardedCdcWorkerService`）+ Headless Service `pekko-dns` 自动发现，4 张活跃表 | 双节点均 `status: Up`、`ownerState: ACTIVE`（零空转），4 张表自动均衡为 **2 + 2**（两 Pod 各 `activeSteps: 2`），4/4 `StartRecovered → Success(Started)` | 彻底告别单主抢锁与热备空转，多 Worker 水平扩缩容与故障转移由 Pekko Cluster Sharding 原生接管 |
| K8s 实机 Capture 吞吐与资源 | `bigdata-lab` 单 Pod `pekko-cdc-capture` 连接源库 `binlog.000017` | 20 秒追平 184,576 条（**~9,200–12,500 records/s**），单 Pod 仅占 **29m CPU / 244Mi 内存** | 双角色分离后采集端极度轻量，常驻成本远低于重型计算引擎 |
| Cluster Sharding + Passivation | `TableCdcSharding` 激活 `orders_06` → 空闲 250ms 自动 Passivate → 再次发送 `Start` | 实体自动停流释放并在下次消息到达时透明重激活（`activations: 1 → 2`） | 海量冷表可由 Pekko Cluster Sharding 原生承接，空闲零内存占用 |
| 统一批转流声明式管道 | `UnifiedTableCdcStream` 串联 4 路并行快照 → `B..F` 回放 → `F..` 实时流 + 流中 DDL | 阶段顺序 `Initializing → CatchingUp → Streaming`，提交顺序严格 `T→J→ACK→DDL→T→J→ACK` | 单一 Pekko Streams 拓扑即可清晰表达全量转实时与在线 DDL |
| 动态加表隔离度 | 10 张活跃 `TableCdcGraph` 运行中动态加入第 11 表 4 路并行快照（16k 行） | 已有 10 表提交延迟：加表前 P99 `3μs` → 快照中 P99 `4μs` | 新增表不重启 Reader，对已有流表几乎零抖动 |
| 大表单表并行快照 | 20,000 行 / 20 Chunk，1 路串行 vs 4 路并行 | 串行 `363ms` → 4 路并行 `66ms`（**5.5x 加速**），Merkle root 字节级一致 | 并行快照不破坏 `completionRoot` 确定性证明 |
| 控制面连接池化 | 300 次控制面查询，裸 `DriverManager` vs 角色隔离 `CdcConnectionPool` | `36ms` → `3ms`（**12x 提速**） | 角色隔离前提下消除高频协调短连接开销 |
| 有序流管线开销 | `TableCdcGraph` 500 批（25,000 行）`Source→Sink→Journal→ACK` | 耗时 `11ms`（`> 2M rows/s` 内存态） | Pekko Streams + `mapAsync(1)` 调度本身不构成瓶颈 |
| 流中在线 DDL | 实时流中 `INT→BIGINT`、`VARCHAR(32→128)`、`ADD COLUMN` 及不安全缩窄 | 无损 DDL 幂等生效并继续写入；缩窄 DDL 抛出 `CdcSchemaEvolutionException` | 在线无损演进与不安全变更 Fail-Closed 可共存 |

## 7. 选择依据

Pekko 更适合：

- 一个 MySQL 实例有很大的表目录，日常只有少量活跃表。
- 新增和取消表需要保持已有 Reader 运行。
- 表级暂停、恢复和资源准入是核心需求。
- 团队愿意维护事件身份、目标 ledger 和恢复证据。

Flink CDC 更适合：

- 活跃表和事件吞吐是主要矛盾。
- 需要成熟的 Source、Checkpoint、State 和 Sink 生态。
- 任务拓扑和并行度由统一 Job 运行时管理。
- 团队优先考虑既有 connector 和运维经验。

这不是性能排名。没有同负载 benchmark 时，不能把组件数量、Actor 数量或某次实验耗时写成速度结论。

## 8. 本系列最终边界

Pekko 当前已经有真实材料支持：共享 Reader、表级状态、LOW/HIGH/F 批转流、指定故障窗口恢复、逐字段对账和少量表的独立 Graph。

仍需独立维护的边界包括：

- 70 万张真实物理表的长期运行曲线。
- source fence v2 的完整多 owner 接管矩阵。
- 跨进程 L floor GROUP deletion。
- DDL 与 writer 缓冲并发变化。
- 与 Flink 在同硬件、同 Sink、同故障点下的公平性能比较。

完整版本、实验材料、失败证据和未验证边界见[独立验证页](/pekko-cdc-series/verification/)。

## 源码入口

- [Pekko Cluster Sharding Worker 主路径 (`ShardedCdcWorkerService.scala`)](https://github.com/Xuxiaotuan/pekko-reference/blob/4ba6d56/common/src/main/scala/cn/xuyinyin/magic/cdc/runtime/ShardedCdcWorkerService.scala)
- [Pekko 原生 Actor / Stream / Sharding 套件 (`PekkoNativeCdcSpec.scala`)](https://github.com/Xuxiaotuan/pekko-reference/blob/4ba6d56/common/src/test/scala/cn/xuyinyin/magic/cdc/stream/PekkoNativeCdcSpec.scala)
- [Pekko CDC 端到端对照与基准套件 (`PekkoCdcE2EComparisonSpec.scala`)](https://github.com/Xuxiaotuan/pekko-reference/blob/4ba6d56/common/src/test/scala/cn/xuyinyin/magic/cdc/platform/PekkoCdcE2EComparisonSpec.scala)
- [Pekko CDC 吞吐基准 (`CdcThroughputBenchmarkSpec.scala`)](https://github.com/Xuxiaotuan/pekko-reference/blob/4ba6d56/common/src/test/scala/cn/xuyinyin/magic/cdc/platform/CdcThroughputBenchmarkSpec.scala)
- [K8s Worker Pekko Cluster 部署清单 (`application-cdc-worker.conf`)](https://github.com/Xuxiaotuan/pekko-reference/blob/4ba6d56/support/deploy/kubernetes/cdc-runtime/application-cdc-worker.conf)
- [Flink CDC 3.6.0 MySqlSourceEnumerator](https://github.com/apache/flink-cdc/blob/release-3.6.0/flink-cdc-connect/flink-cdc-source-connectors/flink-connector-mysql-cdc/src/main/java/org/apache/flink/cdc/connectors/mysql/source/enumerator/MySqlSourceEnumerator.java)
- [Flink CDC 3.6.0 MySqlHybridSplitAssigner](https://github.com/apache/flink-cdc/blob/release-3.6.0/flink-cdc-connect/flink-cdc-source-connectors/flink-connector-mysql-cdc/src/main/java/org/apache/flink/cdc/connectors/mysql/source/assigners/MySqlHybridSplitAssigner.java)
- [Flink Checkpoint](https://nightlies.apache.org/flink/flink-docs-stable/docs/ops/state/checkpoints/)
- [Flink Savepoint](https://nightlies.apache.org/flink/flink-docs-stable/docs/ops/state/savepoints/)
