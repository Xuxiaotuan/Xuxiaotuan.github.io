---
layout: post
title: "Pekko CDC（一）：一个 MySQL 实例为什么只需要一个 Shared Reader"
description: "用 orders_06 与真实 Pekko Cluster Sharding 源码，深入拆解 70 万冷表目录、共享 Reader、纯函数式 TableActor 状态机与 K8s 零空转分片架构。"
permalink: /2026/10/18/pekko-cdc-1-resident-tasks/
keywords: Pekko, CDC, MySQL, SharedMySQLCapture, TableActor, ClusterSharding, Passivation
categories: [Pekko]
tags: [CDC, Pekko, MySQL, 源码分析]
mermaid: true
math: true
last_modified_at: 2026-12-03
---

> **Pekko CDC 深度源码系列导航**（源码基线：[`e8c674d`](https://github.com/Xuxiaotuan/pekko-reference/tree/e8c674d) · 历史全量 Fence 归档：[`v1-full-fence`](https://github.com/Xuxiaotuan/pekko-reference/tree/v1-full-fence)）
> **（一）Shared Reader 与 Cluster Sharding（本篇）** · [（二）确定性身份与同事务 Ledger](/2026/10/18/pekko-cdc-2-recovery-contract/) · [（三）6 崩溃切点与在线物理回收](/2026/10/18/pekko-cdc-3-mysql-journal-experiment/) · [（四）无锁批转流与在线 DDL](/2026/10/18/pekko-cdc-4-protocol-design/) · [（五）源码对照 Flink CDC 3.6.0](/2026/10/18/pekko-cdc-5-flink-comparison/)

一个 MySQL 实例有 70 多万张表，今天只同步 `orders_01` 到 `orders_05`，明天再增加 `orders_06` 和 `orders_07`。已有表继续追增量，新表先完成全量，再进入实时，整个过程不重启 Reader。

这要求系统把三个数量彻底解耦：**目录里有多少张表、已经订阅多少张表、当前有多少张表正在消耗内存与数据库连接**，绝不能用同一个运行时对象表达。

本文深入源码回答一个核心问题：**为什么一个 MySQL 实例只需要一个 Shared Reader，同时能借助 Pekko Cluster Sharding + Passivation 让每张表拥有独立的初始化、取消、恢复与水平分片能力。**

## 1. 先把三个数量在数学上分开

设目录表数量为 `N`，已订阅表数量为 `S`，时刻 `t` 正在执行快照、回填或实时写入的活跃表数量为 `A(t)`：

```text
N = 700,000       目录规模（只存在于 MySQL 控制表索引）
S = 7             当前订阅表（CdcTaskStore 中的 RUNNING 任务行）
A(t) <= W         当前活跃执行表（Cluster Sharding 中已激活的 TableActor 实体）
```

真正决定 JVM 堆内存与 MySQL 连接数上界的不是 `N`，甚至不是 `S`，而是 `A(t)`：

$$
A(t) \leq W_{snapshot} + W_{tail}
$$

$$
C_{db}(t) = O(R) + O(A(t)), \quad M_{heap}(t) = O(R) + O(A(t))
$$

其中 `R` 是 capture domain 数量（通常一个源 MySQL 实例对应 `R = 1`）。冷表既不常驻 Actor，也不占用 JDBC 连接或 Stream 缓冲区；只有当消息到达 `ClusterSharding` 时才按需激活，空闲超时后自动 `Passivate` 回收全部堆内存。

```mermaid
flowchart LR
    N["目录 N<br/>70 万张表"] --> C["CdcTaskStore<br/>订阅意图索引"]
    C --> CS["ClusterSingleton<br/>ShardedTaskActivator"]
    CS --> SH["TableCdcSharding<br/>100 Shards · Passivate 30m"]
    SH --> W1["Worker-1<br/>TableActor(orders_01..03)"]
    SH --> W2["Worker-2<br/>TableActor(orders_04..06)"]
    R["Capture Pod (x1)<br/>SharedMySQLCapture"] --> L["持久日志 L<br/>MySQLCaptureStore"]
    L --> W1
    L --> W2
    W1 --> J["表级 BootstrapJournal"]
    W1 --> T["目标事务 / Ledger"]
```

## 2. 双角色彻底解耦：为什么扩容 Worker 不会复制 Reader

在 v2 架构中，系统已收拢为 **6 个扁平领域包**（`model / capture / bootstrap / stream / sink / platform`，共 85 个主源码文件），并在生产部署上严格拆分为两个独立角色：

- **`pekko-cdc-capture`（单副本，入口 `CaptureMain`）**：通过 `CdcCaptureRuntime` 独占 `SharedMySQLCapture` 与 `MySQLCaptureStore`。控制面与源端探活复用角色隔离的 HikariCP 连接池 `CdcConnectionPool`（`control`、`sdk-state`、`source` 账号严格隔离，绝不混池）。
- **`pekko-cdc-worker`（多副本，入口 `WorkerMain`）**：直接运行 `ShardedCdcWorkerService`，不再存在旧版的单主 MySQL 抢锁（`pekko_cdc_owner_v1`）与热备空转。每个 Worker Pod 都是平等的 `ACTIVE` 分片宿主，扩容 Worker 只会触发 Pekko Cluster Sharding 将 `TableActor` 实体再平衡，**源端 MySQL 始终只有 1 条 binlog dump 连接**。

```text
CaptureMain (pekko-cdc-capture x1)
  -> CdcCaptureRuntime
       -> CdcConnectionPool (角色隔离 HikariCP)
       -> SharedMySQLCapture (唯一 Debezium Engine)
       -> MySQLCaptureStore (持久日志 L + 物理空间回收)

WorkerMain (pekko-cdc-worker xN, Pekko Cluster)
  -> CdcRuntime.start
       -> PekkoManagement + ClusterBootstrap (pekko-dns 零 RBAC 自动发现)
       -> ShardedCdcWorkerService
            -> TableCdcSharding (EntityTypeKey[TableActor.Command])
            -> ClusterSingleton (ShardedTaskActivator -> TableActor.StartRecovered)
```

`SharedMySQLCapture` 的职责边界非常克制，只做三件事：
1. 从源库接收严格有序的 Debezium 回调；
2. 经 `MySQLCdcGroupAssembler` 组装成不可变、带确定性身份的 GROUP 并顺序追加进持久日志 `L`；
3. **仅当 `L` 持久化覆盖了回调前缀后**，才向 Debezium 返回原始 callback ACK。

```mermaid
sequenceDiagram
    participant M as Source MySQL
    participant R as SharedMySQLCapture
    participant L as Capture Log L
    participant A as Sharded TableActor
    participant T as Target MySQL
    M->>R: binlog callback batch
    R->>L: append immutable GROUP + schema
    L-->>R: durable sequence prefix
    R-->>M: commit Debezium offset prefix
    A->>L: pull table subscription range (B..F..live)
    A->>T: atomic DML + ledger commit
```

这带来一个关键工程收益：**慢表绝对不会反压拖死源端 Reader**。`orders_01` 目标库抖动甚至宕机时，只会导致它自己的 `TableActor` 暂停或背压，`SharedMySQLCapture` 仍以全速将 binlog 落盘到 `L`，`orders_02..05` 毫秒级延迟不受任何影响。

## 3. 源码深潜：纯函数式 `TableActor` 状态机与自动 Passivation

很多早期用 Actor 写流处理的项目容易掉进一个坑：在 Actor 里混用 `synchronized` 锁和 `Await.result`，把 Actor 退化成了“套了壳的线程池”，一旦下游 JDBC 阻塞，整个 Dispatcher 就会线程饥饿。

在 `TableActor.scala` 中，我们用纯函数式 Pekko Typed `Behavior` 显式建模单表的 6 个生命周期阶段，**全文件零 `var` 共享状态、零 `synchronized`、零 `Await.result`**：

```scala
sealed trait TablePhase extends CborSerializable
object TablePhase {
  case object Idle         extends TablePhase
  case object Initializing extends TablePhase // 全量快照 U (LOW..HIGH)
  case object CatchingUp   extends TablePhase // 有限回放 (B..F)
  case object Streaming    extends TablePhase // 实时追平 (F..)
  case object Paused       extends TablePhase // Fail-Closed 人工介入态
  case object Stopping     extends TablePhase // 排空 KillSwitch 与句柄
}
```

所有异步操作（恢复游标、全量快照 Future、背压流终止）一律通过 `context.pipeToSelf` 转回 Actor 邮箱消息串行处理；空闲超时则由 `Behaviors.withTimers` 触发 `ClusterSharding.Passivate`，通知 ShardRegion 优雅停机并释放整条 `TableCdcGraph`：

```scala
// TableCdcSharding.scala：每张表就是一个按需激活、空闲自动回收的 Sharding Entity
object TableCdcSharding {
  val TypeKey: EntityTypeKey[TableActor.Command] =
    EntityTypeKey[TableActor.Command]("pekko-cdc-table")

  def init(
      system: ActorSystem[_],
      graphForTable: String => TableCdcGraph,
      idlePassivateAfter: Option[FiniteDuration] = None,
      role: Option[String] = None): ActorRef[ShardingEnvelope[TableActor.Command]] = {
    val entity = Entity(TypeKey) { entityContext =>
      TableActor.sharded(
        tableId = entityContext.entityId,
        shard = entityContext.shard,
        graph = () => graphForTable(entityContext.entityId),
        idlePassivateAfter = idlePassivateAfter)
    }.withStopMessage(TableActor.Passivate)

    ClusterSharding(system).init(role.fold(entity)(entity.withRole))
  }
}
```

这里有两个极易踩坑的分布式细节：
1. **跨节点消息序列化**：当 Worker-1 上的 `ShardedTaskActivator` 向驻留在 Worker-2 上的 `TableActor` 发送 `StartRecovered` 时，消息会穿过 Artery TCP，因此 `TableActor.Command`、`TableActor.Reply` 与 `TablePhase` 必须全部混入 `CborSerializable`，由 Jackson CBOR 零反射编解码。
2. **重连续跑必须发 `StartRecovered` 而非 `Start`**：`Start` 默认从 `deltaAfter = 0` 启动新表；重启恢复或分片迁移后，必须发送 `StartRecovered`，由 `TableActor` 异步调用 `graph.materializeRecovered()` 读取 `BootstrapJournal` 中已持久化的游标，避免游标回退触发防篡改校验拒绝。

## 4. `orders_06` 动态加表与 K8s 实机 2+2 均衡分片

已有五张表处于 `STREAMING` 时，10:00 通过 HTTP API 提交 `orders_06`：

```text
10:00  POST /api/v1/cdc-tasks -> 持久化订阅意图 B，同步发消息给 TableCdcSharding.entityRef(taskId)
10:02  SharedMySQLCapture 捕获控制 marker，绑定 K 并写入 L
10:03  TableActor 进入 Initializing：锁定 LOW，ParallelChunkSnapshotExecutor 并行扫描快照
10:08  快照完成，封口 HIGH 并生成确定性 completionRoot
10:10  进入 CatchingUp：从 L 回放 (LOW, HIGH] 并追平到边界 F，验证 T/J/D
10:12  进入 Streaming：无缝切换至 LiveTailSource(F..)，全程未重启 Shared Reader
```

在 `bigdata-lab` K8s 集群部署中，我们没有写复杂的 Kubernetes API RBAC，而是直接利用 Headless Service（`clusterIP: None`、`publishNotReadyAddresses: true`）配合 `pekko-dns` 完成自动组网：

```hocon
pekko {
  actor.provider = cluster
  cluster {
    roles = ["worker"]
    downing-provider-class = "org.apache.pekko.cluster.sbr.SplitBrainResolverProvider"
    sharding {
      role = "worker"
      number-of-shards = 100
      state-store-mode = ddata
      passivate-idle-entity-after = 30m
      least-shard-allocation-strategy {
        rebalance-threshold = 1
        max-simultaneous-rebalance = 5
      }
    }
  }
  management.cluster.bootstrap.contact-point-discovery {
    discovery-method = pekko-dns
    service-name = "pekko-cdc-worker-headless.bigdata-lab.svc.cluster.local"
    required-contact-point-nr = 2
  }
}
```

实机验收（Build `#36`，commit `4ba6d56` → 6 包重构 `e8c674d`）中：
- `pekko-cdc-capture`（1 Pod）：仅占用 **29m CPU / 244Mi 内存**，连接 `binlog.000017` 实测追平吞吐 **~9,200–12,500 records/s**（20 秒 184,576 条）。
- `pekko-cdc-worker`（2 Pod）：`:8558/cluster/members` 实测双节点均为 `status: Up`、`unreachable: []`，`/api/v1/cdc-status` 返回双节点均为 `ownerState: ACTIVE`、`activeSteps: 2`，4 张活跃表完美 **2 + 2** 分布到两个 Pod 上全部 `StartRecovered → Success(Started)`，零空转热备：

```json
// Worker-1 (10.233.65.33) /api/v1/cdc-status
{"activeSteps": 2, "enabled": true, "maxActiveSteps": 4, "ownerState": "ACTIVE", "reason": null}

// Worker-2 (10.233.65.114) /api/v1/cdc-status
{"activeSteps": 2, "enabled": true, "maxActiveSteps": 4, "ownerState": "ACTIVE", "reason": null}
```

### 真实排雷复盘：从“1 主 1 空转”到“真 2+2 分片”

在早期 K8s 部署（Build `#33`）中，我们踩过一个非常隐蔽的架构坑：两个 Worker Pod 虽然同时 `Running`，但因为底层仍保留旧版 `CdcPlatformRuntime` 的 MySQL 单主锁 `pekko_cdc_owner_v1`，结果 Worker-1 抢到锁承接全部任务，Worker-2 每隔 1.25 秒都在打 `WARN: CDC owner admission rejected`，变成了一个**只烧内存不干活的假多活**。

彻底根治靠三刀：
1. 在集群模式下彻底删除 `CdcPlatformRuntime` 轮询主循环，由 `ShardedCdcWorkerService` 直接作为唯一入口；
2. 把 `least-shard-allocation-strategy.rebalance-threshold` 从默认 `3` 调为 `1`，保证 4 张表在 2 个 Pod 上立刻触发均匀分布而非全挤在先启动的节点；
3. 启动重连统一向 `TableCdcSharding` 发送 `TableActor.StartRecovered`（而非从 0 开始的 `Start`），让 `source_rows_p0` 等已有断点表无缝沿 `BootstrapJournal` 游标续跑。

## 5. 源码结论与验证边界

当前 v2 实现已完成彻底瘦身与目录扁平化（历史全量 Fence/Guardian 版本永久留档在 tag `v1-full-fence`）：`src/main` 从 177 文件 / 29,457 行收敛至 **85 文件 / 6 个扁平领域包（`model / capture / bootstrap / stream / sink / platform`）**，`CdcTaskStore` 从 2,044 行收口至 214 行，剔除生产未使用的 Calcite / Kafka / Prometheus 依赖，全量 69 套测试 200/200 通过。

本篇仍严格区分“机制已证实”与“超大规模未实测”的边界：70 万张表是目录规模背景，当前实机与基准验证覆盖的是单实例共享 Reader、多表并发动态加表、2 节点 K8s Cluster Sharding 均衡分片与自动 Passivation，尚未进行 70 万真实物理表的长期压测。

下一篇沿着 `orders_06.id=4` 的一条 UPDATE，深入源码拆解事件确定性身份 `I_g`、目标同事务幂等 Ledger 以及 `T → J → ACK(L)` 的严格偏序契约。

## 源码入口

- [`ShardedCdcWorkerService.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/stream/ShardedCdcWorkerService.scala)
- [`TableActor.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/stream/TableActor.scala)
- [`TableCdcSharding.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/stream/TableCdcSharding.scala)
- [`CdcBootstrapKernel.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/platform/CdcBootstrapKernel.scala)
- [`CdcCaptureRegistry.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/platform/CdcCaptureRegistry.scala)
- [`CdcConnectionPool.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/platform/CdcConnectionPool.scala)
- [`SharedMySQLCapture.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/capture/SharedMySQLCapture.scala)
- [`CdcTaskStore.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/platform/CdcTaskStore.scala)
- [`TableCdcGraph.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/stream/TableCdcGraph.scala)
- [`TableCdcGraphRuntime.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/stream/TableCdcGraphRuntime.scala)

验证矩阵、失败材料和版本档案见[独立验证页](/pekko-cdc-series/verification/)。
