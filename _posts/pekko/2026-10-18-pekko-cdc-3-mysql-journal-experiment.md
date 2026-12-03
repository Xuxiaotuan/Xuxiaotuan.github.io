---
layout: post
title: "Pekko CDC（三）：进程死在 T、J、D 之间时，系统如何不靠猜恢复"
description: "拆解 6 个精确崩溃切点、Commit-Unknown 的 Fail-Closed 分类、分页 ACK Ancestry Proof 与 InnoDB 在线物理空间回收。"
permalink: /2026/10/18/pekko-cdc-3-mysql-journal-experiment/
keywords: Pekko, CDC, Recovery, CommitUnknown, AckPaging, InnoDB, PhysicalReclaim, SBR
categories: [Pekko]
tags: [CDC, Pekko, MySQL, 容错恢复]
mermaid: true
math: true
last_modified_at: 2026-12-03
---

> **Pekko CDC 深度源码系列导航**（源码基线：[`e8c674d`](https://github.com/Xuxiaotuan/pekko-reference/tree/e8c674d) · 历史全量 Fence 归档：[`v1-full-fence`](https://github.com/Xuxiaotuan/pekko-reference/tree/v1-full-fence)）
> [（一）Shared Reader 与 Cluster Sharding](/2026/10/18/pekko-cdc-1-resident-tasks/) · [（二）确定性身份与同事务 Ledger](/2026/10/18/pekko-cdc-2-recovery-contract/) · **（三）6 崩溃切点与在线物理回收（本篇）** · [（四）无锁批转流与在线 DDL](/2026/10/18/pekko-cdc-4-protocol-design/) · [（五）源码对照 Flink CDC 3.6.0](/2026/10/18/pekko-cdc-5-flink-comparison/)

分布式数据同步最危险的时刻，从来不是进程干脆利落地抛异常退出，而是**进程在 `COMMIT` 返回前失去响应（Commit-Unknown）**，或者**死在目标库 `T`、控制面 `J`、日志确认 `ACK(L)` 与 Debezium 位点 `D` 之间的缝隙里**。

如果恢复逻辑靠“超时就当没提交重试”或“查不到错就当成功了继续往前走”，在真实生产环境里早晚会撞上双写或丢数。

本文把进程依次停在 **6 个精确崩溃切点** 上，结合源码拆解：
1. 系统如何区分**明确拒绝**与**结果未知（Commit-Unknown / Release-Unknown）**；
2. 为什么 ACK ancestry proof 必须分页校验；
3. 为什么逻辑 `DELETE` 救不了磁盘，必须联动 `CaptureLogPhysicalReclaimer` 做 InnoDB 在线物理回收；
4. 为什么 v2 把手工 MySQL Fence/Guardian 归档到 `v1-full-fence`，交由 Pekko Cluster `SplitBrainResolver` 原生接管。

## 1. 六个精确崩溃切点（Crash-Point Matrix）

一条 GROUP `I_g` 从进入 `SharedMySQLCapture` 到完成端到端确认，会穿越 6 个持久化边界。下表给出在每个边界瞬间 `kill -9` 后，磁盘上留下的证据以及重启时的确定性决策：

| 崩溃切点 | 磁盘持久化状态 | 重启后的读取证据 | 确定性恢复动作 | 是否丢数 / 双写 |
| :--- | :--- | :--- | :--- | :--- |
| **C1：写 `L` 之前** | `L` 无 `I_g`，`D` 未前移 | Debezium 旧 offset `D` | 源端重拉同一 binlog，重新组装 `I_g` 并写入 `L` | 零丢数、零双写 |
| **C2：`L` 已提交、`D` 未 ACK** | `L` 有 `I_g`，`D` 未前移 | `L` 中已有 `I_g` 的幂等记录 | Debezium 重放回调，`MySQLCaptureStore` 幂等去重后补发前缀 ACK | 零丢数、零双写 |
| **C3：`T` 提交中（Commit-Unknown）** | 网络断开，未知目标事务是否落盘 | `ExecutionFailure(releaseConfirmed=false)` | **Fail-Closed**：`TableActor` 转 `Paused`，禁止盲目推进；待探查/重放查 `pekko_sync_cdc_group_ledger` 判定 `AlreadyCommitted` 或重做 | 零双写 |
| **C4：`T` 已提交、`J` 未落盘** | 目标表与 Ledger 均有 `I_g`，`J` 停在旧 `deltaAfter` | `BootstrapJournal` 旧游标 + 目标 Ledger | `TableActor.StartRecovered` 从旧游标重读 `L` → 目标 Ledger 命中 `AlreadyCommitted`（不重复写 DML）→ 补写 `J` | 零丢数、零双写 |
| **C5：`J` 已落盘、`ACK(L)` 未写** | `T`、`J` 均已推进，`L` 未确认 | `BootstrapJournal` 新 `deltaAfter` | 恢复时发现 `J.deltaAfter > L.acked`，跳过目标写入，直接补齐 `L` 的消费确认 | 零丢数、零双写 |
| **C6：`ACK(L)` 已写、GC 触发前** | `T`、`J`、`L` 全部闭合 | 完整 ACK Ancestry Proof | 正常进入下一批，且该前缀进入可安全 GC 候选集 | 零丢数、零双写 |

## 2. `ExecutionFailure`：把“明确失败”与“结果未知”在类型层分开

在 `ExecutionFailure.scala`（`cn.xuyinyin.magic.cdc.model`）中，系统把所有异常映射为带有 `releaseConfirmed: Boolean` 标志的结构化失败：

```scala
final case class ExecutionFailure(
    code: String,
    stage: String,
    releaseConfirmed: Boolean = true)
```

两类故障的处理路径完全不同：
- **`releaseConfirmed = true`（明确拒绝）**：例如参数校验失败、Schema 不兼容（`CdcSchemaEvolutionException`）、主键冲突、事务明确回滚。此时旧连接与事务确定已结束，可以直接释放资源并安全重试或暂停。
- **`releaseConfirmed = false`（`CommitUnknown` / `ReleaseUnknown`）**：例如 `COMMIT` 阶段发生 `SQLTransientConnectionException`、`SocketTimeoutException`，或者关闭 JDBC 连接/Debezium 引擎时超时未返回。此时旧事务可能仍在 MySQL 服务端执行，**绝不允许立刻开启新写入**——`TableActor` 必须 Fail-Closed 进入 `Paused`，直到确认旧资源释放并通过目标 Ledger 对账。

```mermaid
stateDiagram-v2
    [*] --> Applying
    Applying --> JournalPersisting: T commit confirmed
    Applying --> Paused: CommitUnknown / releaseConfirmed=false
    JournalPersisting --> AckingLog: J receipt persisted
    JournalPersisting --> Recovering: crash before J
    Recovering --> JournalPersisting: Ledger hit AlreadyCommitted
    AckingLog --> Streaming: L prefix ACKed
```

## 3. 分页 ACK Ancestry Proof：为什么不能把证明全量塞进内存？

`MySQLCaptureStore` 中的持久日志 `L` 会随着业务持续增长。要安全删除 `L` 中已消费的历史帧，不能只看某个单调递增的整数 `last_ack_seq`，还必须证明**从创世帧或上一个归档点到当前 `seq` 之间没有空洞、没有篡改、且没有任何慢表或未封口 Savepoint 仍依赖该区间**。

如果一个 Capture 运行了数月，ACK 祖先链可能包含数十万条引用，一次性 `SELECT` 进 JVM 必然触发 OOM。因此在 `CaptureAckPaging.scala` 中，ACK Proof 被设计为**链式分页摘要结构**：

```text
page_0 (seq 1..1000)   -> digest_0 = SHA256(frames_0)
page_1 (seq 1001..2000)-> digest_1 = SHA256(digest_0 || frames_1)
...
page_n                 -> digest_n = SHA256(digest_{n-1} || frames_n)
manifest               -> totalDigest = digest_n, coveredFloor = seq_end
```

校验与 GC 删除时严格满足两条铁律：
1. **有界内存分页校验**：每次只加载一页（`pageSize` 可配），核对相邻页边界、父摘要连续性与最终 `manifestDigest`；
2. **三方取最小安全水位（Safe Deletion Floor）**：

$$
\text{safeFloor} = \min\Big(\text{minActiveTableAck}, \; \text{confirmedDebeziumOffset } D, \; \text{minProtectedSavepointSeq}\Big)
$$

只要任意一张慢表的 `TableActor` 尚未推进到某帧，或者存在受保护的 Savepoint，GC 就绝不会越过该水位删除 `L` 与 proof。

## 4. 逻辑删除救不了磁盘：`CaptureLogPhysicalReclaimer` 在线物理回收

在 MySQL InnoDB 中，对 `pekko_capture_log` 执行批量 `DELETE` 只是把 B+Tree 叶子页标记为可复用（`DATA_FREE` 膨胀），**`.ibd` 文件体积不会自动缩小**，长期运行依然会把状态库磁盘打满。

我们在 `CdcGcCoordinator` 逻辑删除批次进入 `DONE` 后，联动 `CaptureLogPhysicalReclaimer.scala` 执行**四重闸门保护的在线物理回收**：

1. **无活跃逻辑 GC 闸门**：当前不能有正在进行中的逻辑删除批次，避免长事务与 DDL 抢元数据锁；
2. **冷却期闸门（Cooldown）**：距上次物理整理必须超过配置的冷却窗口，防止频繁重建表抖动 IO；
3. **逻辑回收量门槛**：自上次整理以来累计逻辑删除行数/字节数达到阈值；
4. **InnoDB 碎片率门槛**：查询 `information_schema.TABLES`，仅当 `DATA_FREE` 与 `DATA_FREE / (DATA_LENGTH + INDEX_LENGTH + DATA_FREE)` 同时超标时才放行。

四重闸门全部通过后，执行无锁在线整理并将整理前后的 `DATA_LENGTH`、`DATA_FREE`、耗时写入审计表 `pekko_capture_gc_compactions_v1`：

```sql
ALTER TABLE pekko_capture_log ENGINE=InnoDB, ALGORITHM=INPLACE, LOCK=NONE;
```

### 真实排雷复盘：为什么必须把物理回收放在逻辑 GC 进入 `DONE` 之后？

如果把 `ALTER TABLE ... ENGINE=InnoDB` 做成独立的定时 Cron 盲跑，极易与正在执行的 `DELETE FROM pekko_capture_log WHERE seq <= ?` 撞上 MySQL Metadata Lock（MDL），导致 `SharedMySQLCapture` 的实时 `INSERT` 集体阻塞超时。将其严格编排在 `CdcGcCoordinator` 逻辑批次状态机进入 `DONE` 之后串行评估、再辅以冷却期与碎片率双重门槛，就能在不阻塞前台 binlog 写入的前提下稳定收回 `.ibd` 物理磁盘空间。

## 5. 架构演进：为什么 v2 把手工 MySQL Fence 交给 Pekko SBR？

在早期 v1 版本中，为了防止多 Worker 脑裂，我们在 MySQL 控制库里手工实现了超过 **11,000 行**的 `CaptureControlFence`、`cdc/guardian` 外部进程公证和 `CdcTaskStore` 多表冻结/委派逻辑（完整历史实现永久留档在 git tag [`v1-full-fence`](https://github.com/Xuxiaotuan/pekko-reference/tree/v1-full-fence)）。

但这套重装 SQL 协调器带来了沉重的阅读与维护成本：控制面代码体量反超了核心 CDC 数据面。在 v2 Pekko 原生化改造中，我们果断将集群选主、分片互斥与防脑裂交还给 Pekko 自身：
- **防脑裂**：由 Pekko Cluster 内置的 `SplitBrainResolverProvider`（`KeepMajority`）接管网络分区裁决；
- **单表互斥**：由 `TableCdcSharding` 保证任意时刻全集群最多只有一个 `TableActor(taskId)` 实体存活；
- **端到端幂等兜底**：即便极端分区下出现短暂双发，目标库 `pekko_sync_cdc_group_ledger` 的唯一键与 `payload_digest` 校验依然是最后一道不可绕过的原子防线。

下一篇我们把视角拉回 `orders_06` 的全量初始化过程，拆解 `LOW / HIGH / F` 批转流协议、4 路并行 Chunk 快照如何保证 Merkle 确定性，以及流中在线 DDL 演进的 Fail-Closed 决策矩阵。

## 源码入口

- [`ExecutionFailure.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/model/ExecutionFailure.scala)
- [`TableActor.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/stream/TableActor.scala)
- [`BootstrapJournal.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/bootstrap/BootstrapJournal.scala)
- [`CdcTaskStore.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/platform/CdcTaskStore.scala)
- [`CdcRecoveryCoordinator.scala` (`v1-full-fence` 归档)](https://github.com/Xuxiaotuan/pekko-reference/blob/v1-full-fence/common/src/main/scala/cn/xuyinyin/magic/cdc/platform/CdcRecoveryCoordinator.scala)
- [`CaptureAckPaging.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/capture/CaptureAckPaging.scala)
- [`CaptureGcRetention.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/capture/CaptureGcRetention.scala)
- [`CaptureLogPhysicalReclaimer.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/e8c674d/common/src/main/scala/cn/xuyinyin/magic/cdc/capture/CaptureLogPhysicalReclaimer.scala)
