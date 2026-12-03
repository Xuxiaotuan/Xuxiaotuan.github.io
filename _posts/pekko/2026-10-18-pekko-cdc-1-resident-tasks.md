---
layout: post
title: "Pekko CDC（一）：一个 MySQL 实例为什么只需要一个 Shared Reader"
description: "用 orders_06 说明 70 万张表目录、共享 Reader、表级状态和有界执行资源如何分离。"
permalink: /2026/10/18/pekko-cdc-1-resident-tasks/
keywords: Pekko, CDC, MySQL, SharedMySQLCapture, TableActor
categories: [Pekko]
tags: [CDC, Pekko, MySQL, 源码分析]
mermaid: true
math: true
last_modified_at: 2026-12-03
---

一个 MySQL 实例有 70 多万张表，今天只同步 `orders_01` 到 `orders_05`，明天再增加 `orders_06` 和 `orders_07`。已有表继续追增量，新表先完成全量，再进入实时，整个过程不重启 Reader。

这要求系统把三个数量分开。目录里有多少张表，已经订阅多少张表，当前有多少张表正在消耗快照和 Sink 资源，不能用同一个运行时对象表达。

本文只回答一个问题：**为什么一个 MySQL 实例可以只有一个 Shared Reader，同时让每张表拥有独立的初始化、取消和恢复状态。**

## 1. 先把三个数量分开

设目录表数量为 `N`，已经订阅的表数量为 `S`，时刻 `t` 正在执行快照、回填或 Sink 写入的表数量为 `A(t)`。

```text
N = 700,000       目录规模
S = 7             当前订阅表
A(t) <= W         当前活动任务
```

真正需要限制的是 `A(t)`，而不是 `N`。冷表只保留持久化任务记录和表级状态。只有拿到 grant 的任务，才会创建快照读视图、占用 worker 和打开目标连接。

```mermaid
flowchart LR
    N["目录 N<br/>70 万张表"] --> C["CdcTaskStore<br/>订阅意图"]
    C --> G["有界 grant<br/>snapshot / tail"]
    G --> W["活动 worker"]
    R["SharedMySQLCapture<br/>一个源端 Reader"] --> L["持久日志 L"]
    L --> W
    W --> J["表级 Journal"]
    W --> T["目标事务 / ledger"]
```

资源上界可以写成：

$$
A(t) \leq W_{snapshot} + W_{tail}
$$

$$
C_{db}(t) \approx O(R) + O(A(t))
$$

其中 `R` 是 capture domain 数量。一个 capture domain 通常对应一个 Shared Reader。活动任务才会额外打开快照、状态库和目标库连接。

## 2. 一个 capture domain 只持有一个 Reader

生产部署拆成两个角色：`pekko-cdc-capture`（单副本，入口 `CaptureMain`）负责为每个 capture domain 持有 `SharedMySQLCapture` 和 `MySQLCaptureStore`，控制面与源端检查通过角色隔离的 HikariCP 连接池 `CdcConnectionPool` 复用物理连接；`pekko-cdc-worker`（至少两副本，入口 `WorkerMain`）通过控制库竞争任务租约，扩容不会复制源端 Reader。在共享核心中，由 `CdcBootstrapKernel` 委托 `CdcCaptureRegistry` 完成校验、初始化并启动 Debezium Engine（单机兼容入口仍保留 `CdcRuntimeMain`）。

```text
CaptureMain (pekko-cdc-capture x1)
  -> CdcCaptureRuntime -> SharedMySQLCapture -> Capture Log L

WorkerMain (pekko-cdc-worker >= 2)
  -> CdcPlatformRuntime
  -> CdcBootstrapKernel.start
       -> CdcCaptureRegistry
            -> MySQLCaptureStore.initialize
            -> SharedMySQLCapture.start
```

`SharedMySQLCapture` 负责三件事。

1. 从源库接收有序的 Debezium 回调。
2. 把回调组装成可重放的 GROUP 并写入持久日志 `L`。
3. 只有持久日志覆盖了回调前缀，才向 Debezium 返回原始 ACK。

表级任务不直接从 Debezium 回调拿数据。它们从 `L` 读取自己的订阅范围。

```mermaid
sequenceDiagram
    participant M as MySQL
    participant R as SharedMySQLCapture
    participant L as Capture Log L
    participant A as TableActor
    participant T as Target
    M->>R: binlog callback
    R->>L: append GROUP
    L-->>R: durable prefix
    R-->>M: acknowledge callback prefix
    A->>L: read subscription groups
    A->>T: apply table batch
```

因此，`orders_01` 的慢 Sink 不会阻塞 `orders_02` 的 Reader 回调。Reader 只负责捕获和持久化，表级 worker 负责目标提交。在 `afe6dd6` 的本地机制基准（`PekkoCdcE2EComparisonSpec` / `CdcThroughputBenchmarkSpec`）中，角色隔离连接池 `CdcConnectionPool` 将 300 次控制面查询耗时从裸 `DriverManager` 的 `36ms` 降至 `3ms`；10 张活跃 `TableCdcGraph` 流表持续运行期间动态加入第 11 张表执行 4 路并行快照，已有 10 张表的提交 P99 延迟从 `3μs` 变为 `4μs`，全程零 Reader 重启。

## 3. TableActor 是状态边界，不是线程

本文把 TableActor 作为表级生命周期边界。当前代码中，它已经收敛为纯函数式 Pekko Typed Actor（`TableActor`：零 `synchronized`、零 `Await.result`，通过 `Behaviors.withTimers` 和 `context.pipeToSelf` 显式驱动 `Idle → Initializing → CatchingUp → Streaming → Paused → Stopping` 状态机），并由 `TableCdcSharding`（`EntityTypeKey[TableActor.Command]`）承接海量冷表——冷表未唤醒前占零内存，空闲表触发 `ClusterSharding.Passivate` 自动释放 `TableCdcGraph` 与堆内存，新消息到来时由集群透明重激活。

表级状态包括：

```text
subscriptionId
source table / target table
generation
B / K / LOW / HIGH / F
snapshot page
Journal revision
T/J/D 关系
cancel / pause / recovery state
```

这些状态可以有很多份，但真正同时执行的任务数量受 grant 和 worker 池限制。Actor 数量增长不会自动带来同等数量的 JDBC 连接或线程。

```mermaid
stateDiagram-v2
    [*] --> COLD
    COLD --> READY: 订阅和 Schema 已准备
    READY --> SNAPSHOT: grant acquired
    SNAPSHOT --> REPLAYING: HIGH sealed
    REPLAYING --> STREAMING: F verified
    STREAMING --> STOPPING: cancel / shutdown
    STOPPING --> RELEASED: resource drain confirmed
    STOPPING --> UNKNOWN: drain evidence missing
    UNKNOWN --> STOPPING: evidence refreshed
```

`UNKNOWN` 是持久化的保守状态。它表示资源释放证据不足，新的 owner 不能直接接管。

## 4. `orders_06` 如何加入而不重启 Reader

已有五张表处于 `STREAMING`。10:00 写入 `orders_06` 的订阅意图。

```text
10:00  持久化订阅意图 B
10:02  Shared Reader 看到 marker，绑定 K
10:03  创建 LOW 和快照范围
10:08  扫描完成，记录 HIGH
10:10  回填 (LOW, HIGH]
10:11  追到 F，验证 T/J/D
10:12  orders_06 进入 STREAMING
```

这个过程中，`orders_01` 到 `orders_05` 仍然使用同一个 Reader。新表只新增表级状态和活动执行资源。

取消 `orders_03` 时，系统只撤销它自己的订阅、Journal 和目标任务。Shared Reader 继续为其他表接收日志。

## 5. 源码结论与实机验证边界

源码层面，当前 v2 实现已完成 Pekko 原生化瘦身（历史完整版已留档为 `v1-full-fence`，`src/main` 从 177 文件 / 29,457 行精简至 **85 文件 / 6 个扁平领域包（`model / capture / bootstrap / stream / sink / platform`）**，`CdcTaskStore` 从 2,044 行收口至 214 行），彻底把 capture 级 Reader、表级 `TableActor` / `TableCdcSharding` 和有界 worker 分开，并由 `ShardedCdcWorkerService` 彻底取代集群模式下的旧单主轮询运行时。在 `bigdata-lab` K8s 集群实机部署中，`pekko-cdc-capture`（1 Pod，29m CPU / 244Mi 内存）稳定连接 binlog 实时追平（实测 ~9,200–12,500 records/s），2 个 `pekko-cdc-worker` Pod 通过 Headless Service DNS 自动发现组成 2 节点 Pekko Cluster（双节点 `status: Up`、`ownerState: ACTIVE`，零空转热备），4 张活跃表经 `TableCdcSharding`（`rebalance-threshold = 1`）自动均衡为 **2 + 2** 分布在两个 Worker 上通过 `TableActor.StartRecovered` 沿持久化 Journal 游标无缝续跑，并启用 30 分钟空闲自动 Passivate。

本篇不把以下目标写成已经完成的容量证明：

- 70 万张真实物理表长期运行。
- 70 万张表同时活跃。
- 长期新增、取消和 DDL churn。
- 所有 Sink 的 exactly-once。

70 万是目录规模背景。机制验证只需要用两到三张表证明 Shared Reader、表级状态和独立恢复的边界。

下一篇沿着 `orders_06.id=4` 的一条 UPDATE，说明事件如何获得稳定身份，并穿过 L、目标事务、Journal 和 ACK。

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
