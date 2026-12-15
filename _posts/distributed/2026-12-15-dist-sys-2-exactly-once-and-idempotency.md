---
layout: post
title: "分布式数据系统工程（二）：精准一次（Exactly-Once）的数学与工程真相——2PC、CommitUnknown 与 Z-Set 幂等折叠"
description: "从 FLP 不可能定理与两将军问题出发，剖析传输层伪 Exactly-Once 陷阱与 08S01/SocketTimeout 引发的 CommitUnknown 灰区，深度对比 XA/2PC、同事务幂等账本 group_ledger 与 DBSP/Z-Set 代数权重幂等折叠。"
permalink: "/2026/12/15/dist-sys-2-exactly-once-and-idempotency/"
keywords: Exactly-Once, FLP, CommitUnknown, 2PC, XA, Idempotency, group_ledger, Z-Set, DBSP
categories: [分布式系统]
tags: [分布式系统, 一致性, Exactly-Once, 幂等性, CDC]
mermaid: true
math: true
last_modified_at: 2026-12-15
---

[系列总目录](/distributed-systems-series/) · [01. 一致性光谱](/2026/12/15/dist-sys-1-consistency-spectrum/) · [02. 精准一次真相](/2026/12/15/dist-sys-2-exactly-once-and-idempotency/) · [03. 背压与雪崩治理](/2026/12/15/dist-sys-3-backpressure-qos-and-overload/) · [04. 压测与火焰图](/2026/12/15/dist-sys-4-benchmarking-and-profiling/) · [05. K8s 高可用与混沌](/2026/12/15/dist-sys-5-k8s-stateful-chaos-and-ha/) · 关联专栏：[Pekko CDC](/pekko-cdc-series/) · [Flink CDC](/flink-cdc-series/) · [Paimon 存储](/paimon-storage-series/)

在数据同步与流计算领域，**Exactly-Once（精准一次）**是最常被滥用的词汇。不少架构图在源端与目标端间画一条箭头便标上“Exactly-Once”，仿佛只要文档写着这三个词，网络抖动、主从切换与进程 OOM 就不会造成丢数或重数。

本文用数学下界与网络协议细节还原 Exactly-Once 真相，重点解剖分布式写入最致命的灰区——**CommitUnknown**，并对比三种工业级解法的实现与防重公式。

---

## 1 理论下界：为什么传输层永远没有 Exactly-Once？

从计算理论看，两个铁律锁死了纯传输层语义的上限：

1. **两将军问题（Two Generals' Problem）**：在不可靠异步网络上，收发双方无法通过有限次消息达成“确知对方已收到”的共识——最后一个 ACK 本身也可能丢失。
2. **FLP 不可能定理（1985）**：异步网络中只要允许 1 个节点崩溃，就不存在确定性共识协议能同时满足安全性（Safety）与活性（Liveness）。

因此发送端未收到确认时，永远无法区分“包丢了”还是“已落盘但回包丢了”。纯传输层 Exactly-Once 是伪命题，工业界唯一成立的恒等式是：

$$\text{Effectively-Once (端到端精准一次)} \equiv \text{At-Least-Once (至少一次投递)} + \text{End-to-End Idempotency (端到端幂等落盘)}$$

如果操作集合为 $F$，状态空间为 $S$，端到端幂等要求对任意批次操作 $f \in F$、任意状态 $s \in S$ 与任意重复次数 $k \ge 1$，均满足：

$$f^k(s) = f(s)$$

---

## 2 最致命的提交灰区：`08S01` / SocketTimeout 与 CommitUnknown

绝大多数初级工程师写数据库写入器时，只会把 `COMMIT` 结果分成两类：`Success`（推进位点）和 `Failure`（回滚并重试）。但真实生产环境中存在第三种致命状态——**`CommitUnknown`**。

当客户端向目标库发出 `COMMIT` 指令，目标库其实已经将事务日志刷入 Redo Log 并标记提交成功，**但在 TCP 回包穿过交换机、NAT 网关或数据库连接池的瞬间连接断开**，客户端收到的是 JDBC `SQLState = 08S01`（Communications link failure）或 `SocketTimeoutException`。

```mermaid
sequenceDiagram
    participant W as "Sink Writer (同步引擎)"
    participant DB as "Target DB (目标库)"
    participant S as "State Store (位点存储)"

    W->>DB: "BEGIN; INSERT/UPDATE batch #42; COMMIT;"
    Note over DB: "Redo Log 刷盘成功, 事务 #42 已物理提交"
    DB--xW: "TCP RST / 交换机超时 (回包丢失)"
    Note over W: "捕获 08S01 / SocketTimeout -> 进入 CommitUnknown 灰区!"
    alt 错误策略 A: 乐观认为已提交
        W->>S: "直接推进位点至 #42 (若实际未提交则永久丢数)"
    else 错误策略 B: 盲目重试无防重
        W->>DB: "重新执行 batch #42 (非幂等累加/无主键表产生重复脏数据)"
    else 正确策略 C: 账本探测 (Probe-Before-Retry)
        W->>DB: "新建连接查询 group_ledger WHERE batch_id = #42"
        DB-->>W: "命中收据记录 -> 确认已提交, 安全推进位点!"
    end
```

一旦发生 `CommitUnknown`，如果引擎**盲目重试**，对 `UPDATE balance = balance + 100` 或无主键日志表就会造成不可逆的**双倍写入**；如果引擎**跳过推进位点**，一旦数据库实际执行了回滚（如主库宕机未刷盘），就会造成**静默丢数**。所有工业级 Exactly-Once 方案，本质上都是在回答：**“遇到 `CommitUnknown` 时，如何用确定性机制消除二义性？”**

---

## 3 三种工业级 Exactly-Once 解法深度对照

### 3.1 XA / 两阶段提交（2PC，如 Flink `TwoPhaseCommitSinkFunction`）
2PC 通过在外部协调者与目标库之间引入 `PREPARE` 预提交阶段，将“数据写入”与“状态推进”绑定：
1. **Phase 1（Pre-Commit）**：Sink 在 Checkpoint Barrier 到达前持续写入目标库临时事务，Barrier 到达时执行 `XA PREPARE xid`，把 `xid` 写入 Flink Checkpoint 状态；
2. **Phase 2（Commit）**：所有算子快照完成后，JobManager 回调 `notifyCheckpointComplete`，Sink 向目标库发出 `XA COMMIT xid`。

**工程痛点与隐性代价**：
- **长事务锁持有**：从 `XA PREPARE` 到下一次 Checkpoint 全部完成之间，目标库行锁与 Undo 版本无法释放，容易打爆 `innodb_lock_wait_timeout` 并拖慢主从复制；
- **悬挂事务（In-Doubt Transaction）**：若协调者在 Phase 2 崩溃，目标库中残留的 `PREPARED` 事务必须由运维或恢复逻辑通过 `XA RECOVER` 精准接管，否则死锁永不释放；
- **吞吐受限**：端到端数据可见性被强制拉长至一个完整的 Checkpoint 周期。

### 3.2 目标库同事务幂等收据账本（`group_ledger` 模式）
当目标库支持本地 ACID 事务（MySQL、PostgreSQL、Oracle、OceanBase、ClickHouse Keeper 事务等）时，完全不必动用昂贵的跨系统 2PC，只需将**业务数据变更**与**同步位点收据**合并进**同一个本地数据库事务**（Pekko CDC 核心采用此方案）：

```sql
-- 在目标库建立轻量级幂等收据账本表（按作业与表分片隔离）
CREATE TABLE _cdc_group_ledger (
    job_id        VARCHAR(64)  NOT NULL,
    table_id      VARCHAR(128) NOT NULL,
    group_seq     BIGINT       NOT NULL,
    epoch         BIGINT       NOT NULL,
    gtid_end      VARCHAR(256) NOT NULL,
    row_count     INT          NOT NULL,
    committed_at  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (job_id, table_id, group_seq)
) ENGINE=InnoDB;

-- 单个微批写入模板：业务 DML + 收据落盘构成不可分割的本地原子单元
BEGIN;
  -- 1. 写入幂等收据（若重复投递直接触发主键冲突 DuplicateKey，零副作用中止）
  INSERT INTO _cdc_group_ledger (job_id, table_id, group_seq, epoch, gtid_end, row_count)
  VALUES ('sync-ord-01', 'db.orders', 1042, 7, '3e11fa47:1-98231', 500);
  -- 2. 执行本批次的业务变更（INSERT / UPDATE / DELETE）
  INSERT INTO orders (...) VALUES (...) ON DUPLICATE KEY UPDATE ...;
COMMIT;
```

**`CommitUnknown` 确定性恢复协议（Probe-Before-Retry）**：
1. 捕获 `08S01` / `SocketTimeoutException` 后，立刻销毁当前可疑物理连接，标记本表进入 `UNCERTAIN` 恢复态；
2. 从连接池取新连接执行只读探测：`SELECT epoch FROM _cdc_group_ledger WHERE job_id = ? AND table_id = ? AND group_seq = 1042`；
3. 若查到收据行，说明上一笔本地事务**必定已整体提交**，直接把内存位点推进至 `1042`；
4. 若未查到收据行，说明上一笔事务**必定已整体回滚**（ACID 原子性保证业务 DML 也已回滚），安全重放 `group_seq = 1042`。

此方案彻底消灭了分布式锁与悬挂事务，单次提交延迟仅为一次本地事务 RTT（通常 1–5ms）。

### 3.3 基于 DBSP / Z-Set 代数权重（$+1 / -1$）的无锁幂等折叠
在 CDC 全量快照与增量 Binlog 衔接（Snapshot-to-Stream Handover）以及无事务 OLAP/湖仓 Sink 场景中，如何做到“不锁源库”且“全量与增量重叠区精准去重”？**DBSP 理论的 Z-Set（整数权重多重集）**提供了极为优雅的代数解法。

将一张关系表定义为从元组空间 $U$ 到整数群 $\mathbb{Z}$ 的映射 $S: U \to \mathbb{Z}$，其中每条记录 $x$ 携带代数权重 $w(x) \in \mathbb{Z}$：
- `INSERT(x)` 表示权重 $+1$；
- `DELETE(x)` 表示权重 $-1$；
- `UPDATE(x_old -> x_new)` 分解为 $(-1 \cdot x_{\text{old}}) + (+1 \cdot x_{\text{new}})$。

设源库全量扫描分片 $i$ 时记录低水位 $L_i$（扫前 Binlog 位点）与高水位 $H_i$（扫后 Binlog 位点），分片读到的快照集合为 $S_i$，区间 $[L_i, H_i]$ 内捕获的增量流为 $\Delta_{[L_i, H_i]}$。由于 Z-Set 在加法下构成**交换群（Abelian Group）**，对于任意主键 $k$，若存在单调版本序（Binlog Offset $p$），我们定义区间折叠算子 $\mathcal{F}$：

$$\mathcal{F}(S_i, \Delta_{[L_i, H_i]})(k) = \begin{cases} \text{last\_val}(\Delta_{[L_i, H_i]}, k) & \text{if } k \in \text{dom}(\Delta_{[L_i, H_i]}) \\ S_i(k) & \text{otherwise} \end{cases}$$

而在流式物化视图或湖仓 Merge-on-Read 引擎（如 Paimon / StarRocks 主键表 / RisingWave）中，进一步对所有带单调序列号 `seq` 的 Z-Set 变更执行按权重累加折叠：

$$S_{\text{target}}(t) = S_0 + \sum_{e \in \text{dedup}(\text{seq})} w(e) \cdot e$$

只要对每条变更记录保留唯一事件序（或主键 + 幂等覆盖 `UPSERT / DELETE`），即使上游因故障把高水位区间 $[L_i, H_i]$ 重复发送 10 次，折叠后的最终状态 $S_{\text{target}}$ 依然与严格执行一次完全等价，同时做到**源库全程零表锁、零 `FLUSH TABLES WITH READ LOCK`**。

---

## 4 三大工业级 Exactly-Once 方案横向对比

| 对比维度 | XA / 两阶段提交（2PC） | 同事务幂等账本（`group_ledger`） | DBSP / Z-Set 代数权重折叠 |
| --- | --- | --- | --- |
| **依赖目标端能力** | 必须支持标准 XA 协议（如 MySQL XA/Kafka 事务） | 支持本地 ACID 单库事务（几乎所有 RDBMS） | 支持主键幂等覆写或 Z-Set 权重合并（湖仓/OLAP） |
| **CommitUnknown 处置** | `XA RECOVER` 扫描悬挂事务并人工/协调者提交 | **Probe-Before-Retry 查询收据表，毫秒级确定性收敛** | 依靠单调版本序/幂等键覆盖或权重去重 |
| **数据库锁与性能损耗** | 高（Prepare 阶段跨越整个 Checkpoint 窗口持锁） | **极低（仅在单批次本地事务多插 1 行收据）** | 极低（无需锁源表，流式异步折叠） |
| **支持无主键表与非幂等 DML** | 支持（由事务边界保证） | **支持（`group_seq` 主键防重拦截整批重放）** | 需合成全局唯一行 ID 或按完整行哈希赋权 |
| **典型延迟** | 受限于 Checkpoint 周期（10s ~ 数分钟） | **实时微批（10ms ~ 500ms）** | 实时流或近实时湖仓提交（1s ~ 60s） |

---

## 5 端到端防重与 CommitUnknown 生产验收 Checklist

- [ ] **异常分类是否显式区分 `CommitUnknown`？** 严禁将 `08S01`、`08003`、`08007`、`SocketTimeoutException` 统一当作 `Rollback` 盲目重试，必须路由至探针恢复路径。
- [ ] **幂等键是否全局唯一且防冲突？** 账本主键覆盖 `(job_id, table_id, group_seq)`，防止多作业共用目标库相互覆盖。
- [ ] **历史账本是否安全清理？** 按时间归档旧收据防止索引膨胀，但**永久保留每表最新一条收据**供重启探测。
- [ ] **超时后是否强制驱逐半开连接？** 必须调用连接池 `evictConnection`，绝不在残留脏缓冲的物理连接上复用重试。
- [ ] **全量切增量是否通过热点乱序验证？** 全量扫描期间对同批主键并发执行 `INSERT/UPDATE/DELETE` 压测，核验最终内容哈希 100% 一致。

---

## 小结

Exactly-Once 从来不是网络层施展的魔法，而是**“至少一次投递 + 确定性防重状态机”**的严谨工程产物：面向事务型目标库，`group_ledger` 同事务收据配合 Probe-Before-Retry 是性价比最高的工业解法；面向全量切增量与湖仓场景，Z-Set 代数折叠则能在零锁开销下保证状态精确收敛。

解决了“写得对”，下一个生产拦路虎便是“扛得住”——高并发下系统为何会突然延迟爆炸、雪崩宕机？见[第三篇：背压、流控与雪崩治理](/2026/12/15/dist-sys-3-backpressure-qos-and-overload/)。
