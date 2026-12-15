---
layout: post
title: "分布式数据系统工程（二）：精准一次（Exactly-Once）的数学与工程真相——2PC、CommitUnknown 与 Z-Set 幂等折叠"
description: "从 FLP 不可能定理与两将军问题出发，剖析传输层伪 Exactly-Once 陷阱与 08S01/SocketTimeout 引发的 CommitUnknown 灰区，深度对比 XA/2PC、同事务幂等账本 group_ledger 与 DBSP/Z-Set 代数权重幂等折叠。"
permalink: "/2026/11/25/dist-sys-2-exactly-once-and-idempotency/"
keywords: Exactly-Once, FLP, CommitUnknown, 2PC, XA, Idempotency, group_ledger, Z-Set, DBSP
categories: [分布式系统]
tags: [分布式系统, 一致性, Exactly-Once, 幂等性, CDC]
mermaid: true
math: true
last_modified_at: 2026-11-25
---

在数据同步、消息队列与流计算领域，**Exactly-Once（精准一次）**是含水分最高、也最容易误导架构决策的术语。无数技术方案的架构图只需在源端与目标端之间画一根箭头、顺手标注“支持 Exactly-Once”，仿佛只要文档写下这三个词，交换机闪断、JVM Full GC、主从切换与进程 OOM 就不会造成丢数或双写。

现实却冷酷得多：**在不可靠异步网络之上，传输层物理上永远不可能存在原生的 Exactly-Once 投递语义**。凡是声称“网络层实现了恰好一次”的系统，要么是在偷换概念（只保证了单进程内存或单集群封闭事务内的状态一致性），要么是在面对最致命的提交灰区 **`CommitUnknown`** 时偷偷赌了概率。

本文从分布式计算理论的两道数学下界出发，彻底解剖数据库写入中最隐蔽的死亡地带——由 `SQLState 08S01` / `SocketTimeoutException` 引发的 `CommitUnknown`，随后深度拆解并定量对照三种工业级端到端解法：**分布式 XA / 两阶段提交**、**目标库同事务幂等收据账本（`group_ledger`）**，以及**基于 DBSP / $\mathbb{Z}$-Set 代数权重的无锁全量切增量幂等折叠**。

---

## 1 理论下界：FLP、两将军问题与传输层的不可能边界

任何关于“精准一次”的工程讨论，都必须先向两条无法绕过的计算理论铁律低头。

### 1.1 两将军问题（Two Generals' Problem）在数据同步中的物理映射

**定理（Gray, 1978）**：两个通过不可靠信道通信的进程，无法通过有限次消息交互达成“双方都确知对方已经收到并确认执行”的共同知识（Common Knowledge）。

证明极为简洁（反证 + 归纳）：假设存在一个需要最少 $k \ge 1$ 条消息就能达成确定共识的协议。考虑最后一条消息 $m_k$（例如目标库发回给同步引擎的 `COMMIT OK` 回包）：
- 因为网络可能任意丢弃消息，$m_k$ 在传输途中可能丢失；
- 发送方（目标库）发出 $m_k$ 后**不会**再收到关于 $m_k$ 的确认，因此无论 $m_k$ 是否送达，目标库都必须已经做出“提交”决定；
- 若接收方（同步引擎）在没收到 $m_k$ 时依然敢断定“目标库已提交”，那 $m_k$ 本身就是多余的，存在更短的 $k-1$ 条消息协议——矛盾！
- 若接收方在没收到 $m_k$ 时必须认为“未提交”并重发或放弃，那当 $m_k$ 恰好丢失时，目标库已提交而同步引擎误判未提交，双端认知撕裂——依然矛盾！

把两位将军替换成 **Sink Writer（同步引擎）** 与 **Target DB（目标库）**，整个物理映射触目惊心：同步引擎发出 `COMMIT` 后，**最后一个 TCP ACK 回包永远存在丢失的物理可能**。

### 1.2 FLP 不可能定理与故障检测的不可判定性

**定理（Fischer, Lynch, Paterson, 1985）**：在纯异步网络模型中（消息延迟无已知上界），只要允许哪怕 **1 个进程**发生崩溃（Crash Fault），就不存在任何确定性共识协议能同时满足**安全性（Safety，永不做出矛盾决定）**与**活性（Liveness，有限步内必然终止）**。

在生产数据链路中，FLP 的日常投影就是**慢节点与宕机节点的不可区分性**：当同步引擎向目标 MySQL 发出 `COMMIT` 后等待了 30 秒仍无回包，客户端绝对无法从网络信号本身分辨出以下哪种物理事实正在发生：
1. 目标库网卡故障，数据包压根没送达；
2. 目标库正在经历长达 35 秒的 InnoDB Checkpoint 刷盘毛刺，`COMMIT` 仍在排队中；
3. 目标库 29 秒前就已经 `fsync` 提交成功，但回包被中间 LVS/NAT 网关因连接超时静默丢弃；
4. 目标库已经宕机。

### 1.3 端到端精准一次的唯一数学恒等式

由于发送端超时未收到 ACK 时永远存在上述二义性，纯传输层只能提供两种语义：
- **At-Most-Once（至多一次）**：超时不重试，直接放弃或推进位点——宁可丢数，绝不重发；
- **At-Least-Once（至少一次）**：超时必重试，直到收到明确确认——宁可重发，绝不丢数。

因此，工业界唯一在数学上成立的端到端恒等式是：

$$\text{Effectively-Once（端到端精准一次）} \equiv \text{At-Least-Once（至少一次投递）} + \text{Deterministic Idempotency（确定性幂等 / 同事务原子去重）}$$

设状态空间为 $S$，批次变更算子集合为 $F$。确定性幂等要求对任意批次操作 $f \in F$、任意合法前置状态 $s \in S$ 以及任意重复投递次数 $k \ge 1$，均满足吸收律：

$$f^k(s) = f(s)$$

#### 为什么“有主键 + `UPSERT` 就天然幂等”是致命幻觉？
很多初级方案以为给目标表建个主键、全部改写为 `INSERT ... ON DUPLICATE KEY UPDATE` 就达成了幂等。下面三个真实生产场景会立刻将其击碎：
1. **非幂等增量更新与无主键流水表**：如 `UPDATE account SET balance = balance + 100` 或无主键日志表 `INSERT INTO audit_log(...)`，重放一次直接余额翻倍或产生重复行；
2. **主键变更组（`pk.d + pk.c`）跨批/重放交错**：`UPDATE orders SET id = 2 WHERE id = 1` 在 Binlog 中被拆为 `DELETE(1)` 与 `INSERT(2)`。如果某批次提交成功但位点未推进，后续又有新业务插入了 `id = 1`，此时盲目重放旧批次会错误删掉新插入的 `id = 1`！
3. **跨批次乱序重放导致新值被旧值回滚**：若批次 #10（将 `status` 改为 `'PAID'`）与批次 #11（将 `status` 改为 `'REFUNDED'`）之间发生异常，无防重机制的旧批次 #10 重放会把已经退款的订单静默覆写回 `'PAID'`。

---

## 2 最致命的提交灰区：`SQLState 08S01` / `SocketTimeoutException` 与 `CommitUnknown`

绝大多数自研同步工具的写入器代码里，都会把数据库事务执行结果天真地划成非黑即白的二元分支：`try { commit(); advanceOffset(); } catch (SQLException e) { rollback(); retry(); }`。

但在真实生产网络中，数据库提交结果永远存在**第三种致命灰色状态——`CommitUnknown`（提交结果未知）**。

### 2.1 物理内核时序还原：回包在 `fsync` 之后被 `TCP RST` 斩断

当 Sink Writer 在事务末尾发出 `COMMIT` 指令时，数据包在目标 MySQL 内核与网络链路中穿过一条精密的流水线：
1. `mysqld` 收到 `COM_QUERY("COMMIT")`，执行两阶段内部提交（InnoDB Prepare -> Binlog 写盘 `fsync` -> InnoDB Redo Log 写 Commit 标记 `fsync`）；
2. **此时事务已经在物理磁盘上 100% 永久提交成功**，对目标库所有并发查询瞬间可见；
3. `mysqld` 向操作系统内核 Socket 发送缓冲写入 MySQL `OK_Packet`；
4. 恰在这一毫秒，中间云厂商 SLB / NAT 网关因连接空闲或瞬时拥塞发送 `TCP RST`，或者网络抖动令客户端配置的 `socketTimeout=30000ms` 率先到期——JDBC 驱动立刻向调用方抛出 `SQLNonTransientConnectionException (SQLState = "08S01")` 或 `SocketTimeoutException`！

```mermaid
sequenceDiagram
    participant W as "Sink Writer (同步引擎)"
    participant GW as "NAT / LB / 网络链路"
    participant DB as "Target MySQL (InnoDB)"
    participant J as "Offset Store (位点存储)"

    W->>DB: "BEGIN; DML(batch #42); COMMIT;"
    Note over DB: "1. Binlog & Redo Log fsync 完成<br/>2. 事务 #42 已物理永久提交!"
    DB->>GW: "发送 MySQL OK_Packet"
    GW--xW: "TCP RST / 丢包 / socketTimeout 到期!"
    Note over W: "JDBC 抛出 SQLState 08S01 / SocketTimeoutException<br/>进入 CommitUnknown 灰色状态!"

    alt 错误策略 A: 盲目当失败重试 (无同事务防重)
        W->>DB: "重放 batch #42"
        Note over DB: "累加语句/无主键表双写污染, 或旧值覆写新态!"
    else 错误策略 B: 乐观假设已提交推进位点
        W->>J: "推进 offset = #42"
        Note over DB: "若实际是在 fsync 前主库宕机回滚 -> batch #42 永久静默丢数!"
    else 工业正确策略 C: 驱逐脏连接 + Probe-Before-Retry
        W->>W: "evictConnection() 销毁半开物理连接"
        W->>DB: "新连接查询同事务账本 group_ledger (batch #42)"
        DB-->>W: "命中收据行 -> 100% 确定上次已提交, 直接安全推进位点!"
    end
```

必须清醒地认识到：**完全相同的 `SQLState 08S01` 异常，背后对应着两种截然相反的物理真相**：
- **真相一（已提交，回包丢了）**：业务表数据已经落盘。若盲目重试无幂等保护的批次，直接造成**不可逆的脏写与数据翻倍**；
- **真相二（未提交，请求丢了或落盘前 mysqld OOM）**：业务表数据已经完整回滚。若乐观跳过并推进位点，直接造成**永久性的静默丢数**。

一切工业级 Exactly-Once 方案，本质上都是在回答同一个核心命题：**“当进程撞上 `CommitUnknown` 时，如何用确定性的持久化状态机消除二义性？”**

### 2.2 JDBC 异常精准分类器与半开连接驱逐铁律

进入任何恢复方案之前，写入器第一层必须建立精确的异常分类状态机，严禁把所有 `SQLException` 混为一谈：

```scala
// 生产级 JDBC 异常分类器：严密剥离 CommitUnknown 灰区与明确回滚态
sealed trait CommitOutcome
case object Committed                                      extends CommitOutcome
case class DefiniteRollback(reason: String, retryable: Boolean) extends CommitOutcome
case class CommitUnknown(cause: Throwable)                 extends CommitOutcome

object JdbcCommitClassifier {
  // 08S01: Communications link failure; 08007: Transaction resolution unknown
  private val UnknownSqlStates = Set("08S01", "08007", "08003", "08006")
  // 40001: Deadlock / Serialization failure; 1205: Lock wait timeout; 1213: InnoDB deadlock
  private val RetryableRollbackStates = Set("40001", "HYT00")
  private val RetryableMysqlVendorCodes = Set(1205, 1213)

  def classifyOnCommit(t: Throwable): CommitOutcome = {
    val chain = Iterator.iterate(t)(_.getCause).takeWhile(_ != null).toList

    // 1. 任何网络断链、EOF、SocketTimeout 发生在 COMMIT 阶段，一律无条件归为 CommitUnknown!
    val isUnknown = chain.exists {
      case _: java.net.SocketTimeoutException | _: java.io.EOFException | _: java.net.SocketException => true
      case sql: java.sql.SQLException if Option(sql.getSQLState).exists(UnknownSqlStates.contains)   => true
      case _ => false
    }
    if (isUnknown) return CommitUnknown(t)

    // 2. 目标库明确返回了错误包 (ERR_Packet)，证明服务端已经回滚了本次事务
    chain.collectFirst { case sql: java.sql.SQLException => sql } match {
      case Some(sql) =>
        val state = Option(sql.getSQLState).getOrElse("")
        val code  = sql.getErrorCode
        val retryable = RetryableRollbackStates.contains(state) || RetryableMysqlVendorCodes.contains(code)
        DefiniteRollback(s"sqlState=$state, vendorCode=$code, msg=${sql.getMessage}", retryable)
      case None =>
        CommitUnknown(t) // 保守兜底：无法证明服务端已回滚的异常，一律按 CommitUnknown 处理
    }
  }
}
```

> **连接池致命陷阱警示**：一旦捕获 `CommitUnknown`，**必须立即调用连接池的强制驱逐方法（如 HikariCP `dataSource.evictConnection(conn)`）将这条半开/脏缓冲物理连接彻底销毁**！绝不能仅仅调用 `conn.close()` 放回连接池——否则上一笔未读完的滞留 `OK_Packet` 字节留在 TCP 接收缓冲里，下一次复用该连接执行探测查询时会导致 MySQL 协议帧错位（Packet Out of Order）并引发连锁崩盘。

---

## 3 解法一：分布式两阶段提交（XA / Flink `TwoPhaseCommitSinkFunction`）

面对 `CommitUnknown` 与跨系统原子性，教科书给出的第一套经典答案是 **2PC（Two-Phase Commit，分布式两阶段提交）**，典型工程落地如数据库标准 **XA 协议** 以及 Apache Flink 著名的 `TwoPhaseCommitSinkFunction`（用于 Kafka 事务写入与支持 XA 的 JDBC Sink）。

### 3.1 协议状态机与四钩子生命周期

2PC 的核心思想是在“执行 DML”与“最终提交”之间硬塞入一个持久化的中间态——**`PREPARED`（预提交态）**，将“数据落盘”与“上游 Checkpoint 位点推进”绑定在全局协调者（如 Flink JobManager）的统一指挥下：

```mermaid
sequenceDiagram
    participant JM as "Coordinator (Flink JM)"
    participant Sink as "TwoPhaseCommitSink"
    participant DB as "Target DB (XA Resource)"

    Sink->>DB: "beginTransaction(): XA START 'xid-101'"
    loop Barrier 101 到达前持续写入
        Sink->>DB: "执行业务 INSERT/UPDATE/DELETE"
    end
    JM->>Sink: "Checkpoint Barrier #101 到达"
    Sink->>DB: "preCommit(): XA END 'xid-101'; XA PREPARE 'xid-101'"
    Note over DB: "Redo Log 持久化 PREPARED 态<br/>所有行锁/Gap 锁继续死死持有!"
    Sink->>JM: "将 'xid-101' 写入 Checkpoint 状态并 ACK"
    Note over JM: "等待全作业所有算子完成 Barrier #101 快照..."
    JM->>Sink: "notifyCheckpointComplete(#101)"
    Sink->>DB: "commit(): XA COMMIT 'xid-101'"
    Note over DB: "释放全部锁，数据终于对下游查询可见!"
```

Flink 的 `TwoPhaseCommitSinkFunction` 将上述过程抽象为四个严格受控的生命周期钩子：
1. `beginTransaction()`：开启新的外部事务句柄（如生成全局唯一 `xid = (jobId, subtaskId, checkpointId)` 并执行 `XA START`）；
2. `preCommit(txn)`：当 Checkpoint Barrier $n$ 抵达时，执行 `XA END` + `XA PREPARE` 将事务冻结为可恢复的预提交态，并将 `xid` 序列化进 Flink Checkpoint 状态；
3. `commit(txn)`：仅当 JobManager 确认全作业所有算子的快照 $n$ 均持久化成功后，异步触发 `notifyCheckpointComplete(n)`，执行 `XA COMMIT` 使数据对外可见；
4. `recoverAndCommit(txn)` / `abort(txn)`：一旦作业在 `preCommit` 之后、`commit` 之前崩溃，重启恢复 Checkpoint $n$ 后，Flink 从状态中读回挂起的 `xid` 列表，幂等补发 `XA COMMIT`（若遇到 `XAER_NOTA` 说明崩溃前实际已经提交，安全忽略），彻底消除 `CommitUnknown` 的歧义。

### 3.2 XA / 2PC 在高并发数据同步中的四大硬伤

尽管 2PC 在理论上极为严谨，但在真实生产 OLTP 数据库（尤其是 MySQL InnoDB）上部署基于 XA 的流式 Sink，往往会踩穿四道性能与运维绝壁：

1. **跨越整个 Checkpoint 周期的恐怖长事务锁表**：
   从第一个记录进入 `XA START`，经历整个 Checkpoint 间隔（通常 30 秒 ~ 5 分钟），再到 `XA PREPARE` 之后等待全作业最慢算子快照上传完毕回调 `notifyCheckpointComplete`，这期间**目标表上被修改的所有行锁、唯一索引间隙锁（Gap Lock）与 InnoDB Undo 版本全部无法释放**！目标库上只要有任何在线业务尝试更新重叠行，立刻大面积触发 `ERROR 1205 (HY000): Lock wait timeout exceeded`，甚至拖爆 InnoDB History List 导致全库查询延迟雪崩。
2. **协调者永久失联引发的悬挂事务（In-Doubt Transaction）与 `XA RECOVER` 噩梦**：
   2PC 本质上是**阻塞协议（Blocking Protocol）**。如果 Flink 作业因配置变更被运维“不带状态重启（Fresh Start）”或 State Backend 损坏，协调者彻底遗忘了 `xid-101`——但目标 MySQL 里的 `xid-101` 将**永远停留在 `PREPARED` 态**（即便重启 `mysqld`，InnoDB 崩溃恢复也会忠实地把 `PREPARED` 事务重新挂起加锁！）。唯一解法是 DBA 半夜手动连上目标库执行 `XA RECOVER`，人工核对十六进制 `gtrid` 后逐条敲入 `XA COMMIT` 或 `XA ROLLBACK`。
3. **可见性延迟与吞吐的死锁权衡**：
   数据必须在 `XA COMMIT` 之后才对下游可见。如果想把端到端延迟压到 1 秒内，就得每秒做一次全局 Checkpoint——这会瞬间把 JobManager 元数据、对象存储写 QPS 与目标库 `XA PREPARE` 磁盘刷盘频率打到崩溃；如果放宽 Checkpoint 到 60 秒，下游实时大盘就要忍受 1 分钟起步的延迟阶梯。
4. **异构生态与分布式数据库兼容性差**：
   MySQL 5.7 之前存在臭名昭著的 XA 崩溃后主从 Binlog 不一致 Bug；部分云数据库或分库分表中间件（如 ShardingSphere / PolarDB-X）对跨分片 XA 性能惩罚高达 50%~80%，且大量分析型存储（ClickHouse、Doris、Paimon）根本不提供标准 XA 接口。

---

## 4 解法二：目标库同事务幂等收据账本（`group_ledger` / Offset Table）

既然跨系统协调（2PC）贵如黄金且自带阻塞锁表诅咒，分布式系统设计中还有没有一种**既不需要全局 XA 协调者、又能以 1~5ms 本地事务延迟 100% 确定性消灭 `CommitUnknown`** 的工业解法？

答案是肯定的：**当目标库支持本地 ACID 单库事务（MySQL、PostgreSQL、Oracle、OceanBase、TiDB 等所有主流 RDBMS）时，把“业务表 DML 变更”与“同步批次幂等收据（`group_ledger` / Offset）”强行关进目标库的同一个本地 ACID 事务里！**

### 4.1 核心第一性原理：借壳单机 InnoDB Redo Log 实现原子绑定

如果业务表更新与收据表插入处于目标库的**同一个本地事务 `BEGIN ... COMMIT`** 中，根据数据库单机 ACID 原子性（Atomicity），对于任意一次提交（哪怕遭遇了最凶险的 `08S01 CommitUnknown`），目标库的物理磁盘上只可能存在两种合法状态：
- **状态 A（整体提交）**：业务表 DML **已生效**，且收据表 `group_ledger` 中**必然存在**该批次收据行；
- **状态 B（整体回滚）**：业务表 DML **已回滚**，且收据表 `group_ledger` 中**必然不存在**该批次收据行。

**“业务写了但收据没写”或“收据写了但业务没写”的撕裂态，被单机数据库内核的 Write-Ahead Log（Redo + Undo）在物理层面 100% 消灭！** 因此崩溃恢复时，同步引擎根本不需要任何外部协调者，只需要新建一条干净连接去目标库查一眼收据表，就能以 **100% 数学确定性** 判定上一笔 `CommitUnknown` 的生死！

### 4.2 工业级物理 Schema 设计与 64B 定长证据摘要

结合 [Pekko CDC 内核剖析（二）](/2026/10/18/pekko-cdc-2-recovery-contract/) 与（三）的生产实测打磨，一套经受过万表与混沌断网考验的同事务收据账本 Schema 如下：

```sql
-- 1. 目标库同事务幂等收据账本表（与业务表位于同一数据库实例）
CREATE TABLE pekko_sync_cdc_group_ledger (
    task_id       VARCHAR(64)  NOT NULL, -- 任务/作业隔离键，防止多同步任务互相覆盖
    group_id      CHAR(64)     NOT NULL, -- 确定性组身份: SHA256(protocol, db, table, file, pos, row)
    group_seq     BIGINT       NOT NULL, -- 共享日志单调序号，供双条件安全裁剪使用
    evidence      CHAR(64)     NOT NULL, -- 64 字节定长 SHA-256 证据指纹(绑定组内容与目标表路由)
    committed_at  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (task_id, group_id),
    KEY idx_task_seq_time (task_id, group_seq, committed_at)
) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin;

-- 2. 单表已持久化上游 J 水位投影表（用于安全裁剪账本，防止长暂停表未刷 J 的收据被误删）
CREATE TABLE pekko_sync_cdc_ledger_positions (
    task_id        VARCHAR(64) NOT NULL,
    applied_seq    BIGINT      NOT NULL, -- 上游 J (DurableState) 已安全持久化的连续水位
    updated_at     DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (task_id)
) ENGINE=InnoDB DEFAULT CHARSET=ascii COLLATE=ascii_bin;
```

这里藏着三个极其考究的内核级细节：
1. **字符集强制 `ascii_bin` + `CHAR(64)` 定长内联存储**：全十六进制 SHA-256 摘要使用 `ascii_bin`（1 字节/字符，比 `utf8mb4` 省 4 倍索引元数据开销），并把早期存完整规范化 JSON 的 `1.25 KiB LONGTEXT` 压缩为 `64 B` 定长指纹——彻底消灭 InnoDB 溢出页（Off-Page Blob）写入！
2. **协议防篡改指纹（`evidence`）**：账本不仅判重 `group_id`，还存了绑定 `(groupPayload, streamIdentity, targetTable)` 的 SHA-256 证据摘要。若重放时发现同 `group_id` 的摘要失配，立刻抛出 `ProtocolConflict` 原地熔断，杜绝错配路由静默污染生产表。
3. **双条件裁剪围栏（`TTL + applied_seq`）**：清理历史账本必须同时满足 `committed_at < NOW() - INTERVAL 1 HOUR` **且** `group_seq <= applied_seq`——既保证账本表不会无限膨胀挤爆 `innodb_buffer_pool_size`，又杜绝“某张表因故障暂停超过 1 小时、其 `J` 水位尚未刷盘时账本收据被 TTL 提前误删，导致重启后无法防重”的理论盲区！

### 4.3 常态热路径（Savepoint 乐观认领）与 `CommitUnknown` 恢复状态机

在早期直觉实现中，每写一批数据之前都会先发一条 `SELECT group_id, evidence FROM group_ledger WHERE group_id IN (...)` 检查是否重放。但在生产中，**99.99% 的正常微批都是首次到达**，每次都前置一次随机 B+Tree 探测 `SELECT` 白白增加了一次网络 RTT 与索引读放大。

工业级优化采用 **Savepoint 保护下的乐观多行 `INSERT` 认领（Optimistic Claim）**——正常路径 **零前置 `SELECT`**，仅在真正撞上崩溃重放引发唯一键冲突时才回滚 Savepoint 查账本精准分流：

```mermaid
stateDiagram-v2
    [*] --> BeginTx: "BEGIN 本地事务"
    BeginTx --> SetSavepoint: "SAVEPOINT sp_claim"
    SetSavepoint --> OptimisticInsert: "多行 INSERT INTO group_ledger VALUES (...)"
    OptimisticInsert --> ExecDml: "成功 (99.99% 常态零 SELECT!)"
    OptimisticInsert --> RollbackSp: "唯一键冲突 (SQLState 23000, 重放路径)"
    RollbackSp --> ProbeLedger: "SELECT group_id, evidence WHERE group_id IN (...)"
    ProbeLedger --> ProtocolConflict: "任意已存在行 evidence 失配 -> 原地熔断!"
    ProbeLedger --> AlreadyCommitted: "整批全在账本且摘要一致 -> 零 DML, 直接推进 J"
    ProbeLedger --> PartialInsert: "部分已提交 -> 过滤剩新组再 INSERT 账本"
    PartialInsert --> ExecDml
    ExecDml --> CommitTx: "执行剩余新组显式多行 DML + COMMIT"
    CommitTx --> AdvanceJ: "COMMIT OK -> 推进上游位点 J"
    CommitTx --> HandleUnknown: "08S01 / SocketTimeout -> CommitUnknown!"
    HandleUnknown --> EvictAndRetry: "evictConnection() 驱逐脏连接 + 指数退避"
    EvictAndRetry --> BeginTx: "新连接从旧 J 重读同批组再次走乐观认领!"
```

对应的核心 Scala 恢复与提交状态机代码实现如下：

```scala
sealed trait BatchApplyResult
case class Applied(committedCount: Int) extends BatchApplyResult
case object AlreadyCommitted            extends BatchApplyResult
case class ProtocolConflict(groupId: String, expected: String, actual: String) extends BatchApplyResult

final class CoTransactionalLedgerApplier(pool: HikariDataSource, taskId: String) {

  /** 端到端带 CommitUnknown 确定性自愈的批次写入入口 */
  def applyBatchWithRecovery(batch: Vector[EventGroup], maxAttempts: Int = 8): Unit = {
    var attempt = 0
    while (attempt < maxAttempts) {
      attempt += 1
      val conn = pool.getConnection()
      var evictDirtyConn = false
      try {
        conn.setAutoCommit(false)
        applyInSingleLocalTx(conn, batch) match {
          case ProtocolConflict(gid, exp, act) =>
            conn.rollback()
            throw new IllegalStateException(s"FATAL ProtocolConflict on group=$gid expected=$exp actual=$act")
          case AlreadyCommitted =>
            conn.rollback() // 纯只读探测确认已提交，无须空提交，直接跳出推进 J
            return
          case Applied(_) =>
            conn.commit() // <- 唯一可能抛出 08S01 CommitUnknown 的临界点!
            return
        }
      } catch {
        case t: Throwable =>
          JdbcCommitClassifier.classifyOnCommit(t) match {
            case CommitUnknown(_) =>
              evictDirtyConn = true // 强制驱逐半开物理连接，绝不放回池中!
              // 无需特殊分支：下轮循环用全新连接从旧位点重放，claimNewGroups 必以 100% 确定性判重!
              backoffWithFullJitter(attempt)
            case DefiniteRollback(_, retryable = true) =>
              safeRollback(conn)
              backoffWithFullJitter(attempt)
            case DefiniteRollback(reason, retryable = false) =>
              safeRollback(conn)
              throw new RuntimeException(s"Non-retryable DB failure: $reason", t)
          }
      } finally {
        if (evictDirtyConn) pool.evictConnection(conn) else safeClose(conn)
      }
    }
    throw new RuntimeException(s"Batch apply exhausted $maxAttempts attempts")
  }

  /** 同事务 Savepoint 乐观认领 + 业务 DML 执行 */
  private def applyInSingleLocalTx(conn: Connection, batch: Vector[EventGroup]): BatchApplyResult = {
    val sp = conn.setSavepoint("sp_ledger_claim")
    val groupsToApply: Vector[EventGroup] =
      try {
        // 常态热路径：单条多行 INSERT 认领整批 64B 收据，零前置 SELECT!
        batchInsertLedger(conn, taskId, batch)
        batch
      } catch {
        case dup: java.sql.SQLIntegrityConstraintViolationException =>
          // 重放路径：回滚至 Savepoint，查账本精确比对 64B evidence 摘要
          conn.rollback(sp)
          val existing: Map[String, String] = selectExistingEvidence(conn, taskId, batch.map(_.groupId))
          val pending = Vector.newBuilder[EventGroup]
          for (g <- batch) {
            existing.get(g.groupId) match {
              case Some(storedEvidence) if storedEvidence == g.evidenceSha256 =>
                () // 确认上次已提交，安全过滤
              case Some(storedEvidence) =>
                return ProtocolConflict(g.groupId, g.evidenceSha256, storedEvidence)
              case None =>
                pending += g
            }
          }
          val remaining = pending.result()
          if (remaining.isEmpty) return AlreadyCommitted
          batchInsertLedger(conn, taskId, remaining)
          remaining
      }

    // 与账本收据在完全相同的本地事务内执行业务表显式多行 DML
    executeCompiledBusinessDml(conn, groupsToApply)
    Applied(groupsToApply.size)
  }
}
```

### 4.4 并发分桶落库时的致命铁律与 64B 写放大实测代价分析

#### 致命工程红线：收据认领与业务 DML 绝禁止跨连接拆事务！
在为了追求更高单表吞吐而引入多连接分桶并发（如 $K=4$ 主键哈希子通道）时，极易犯下一个致命错误：主连接先把整批 32 条收据写入 `group_ledger` 并提前 `commit()`，随后把业务 DML 按主键哈希分成 4 个子桶交给 4 条子连接并发落库。
一旦第 2 个子桶因锁超时或建连失败中断，**账本已经永久领先于业务表数据**——1 秒后同步引擎重试这 32 条记录时，`claimNewGroups` 看到 32 条收据全在账本里，立刻返回 `AlreadyCommitted` 跳过执行，失败桶的数据从此**永久静默蒸发**！

**铁律**：并发分桶时，每个哈希子桶必须在自己独立的一条 JDBC 连接与**同一个本地事务**内，原子打包完成 `claimNewGroups(bucketGroups) + executeBusinessDml(bucketGroups) + COMMIT`，并且对同一主键的 `Upsert` 与 `Delete` 必须经过完全一致的规范化主键哈希路由函数，防止先插后删跨桶乱序残留幽灵行。

#### 64B 写放大与缓冲池驻留的定量实测账单
“在目标库多写一张收据表，到底贵不贵？”我们在隔离容器实测中（详细基准数据见本博 [Pekko CDC 内核剖析（二）](/2026/10/18/pekko-cdc-2-recovery-contract/) 与（五））交出了精确的物理对账单：
1. **证据定长化的 60× 延迟收益**：早期将完整组 JSON（均值 `1.25 KiB LONGTEXT`）存入账本时，每行触发 InnoDB Off-Page Blob 写放大，单表等效提交 RTT 被拖垮至 `118 ms`（吞吐跌至 `1,085 rows/s`）；压缩为 `64 B CHAR(64)` 内联存储并叠加 Savepoint 乐观认领后，账本额外写入耗时直接压回 **`1 ~ 2 ms`**！
2. **随机 SHA-256 主键溢出 Buffer Pool 的 17~19× 悬崖**：因为 `group_id` 是均匀分布的 64 位 SHA-256 哈希串，B+Tree 插入属于纯随机页访问。当账本表受控裁剪、体积驻留在 `innodb_buffer_pool_size` 内存内时，277 行微批写入仅需 **`10 ~ 12 ms`**；一旦裁剪失效令账本暴涨至 73 万行 / 1.35 GB 挤爆缓冲池，同等批次写入时间瞬间恶化到 **`192 ~ 205 ms`（暴慢 `17 ~ 19×`）**！因此 `TTL + applied_seq` 双条件有界裁剪是账本方案的生命线。
3. **端到端精准架构成本**：在严格等总 CPU/内存（`3 × 2C / 4.5 GiB`）的交替对比压测下，裸写业务表的 Flink CDC 吞吐为 `10,363 rows/s`，带 `pekko-wal` 与同事务 64B `group_ledger` 落库的 Pekko-Native v2 实测吞吐为 `6,067 rows/s`（峰值 `6,122 rows/s`），等资源比值收敛在 **`1.68× ~ 1.71×`**。用这不足 0.7 倍的额外物理写入成本，换来了**零 2PC 锁表、100% 免疫 `08S01 CommitUnknown`、表级独立恢复与协议防篡改**，性价比远超 XA 方案。

---

## 5 解法三：基于 DBSP / $\mathbb{Z}$-Set 代数权重的无锁全量切增量幂等折叠

前面两种方案都聚焦在增量流写入事务型 RDBMS。但数据同步还有两个绕不开的硬骨头场景：
1. **无锁全量快照切增量流（Lockless Snapshot-to-Stream Cutover）**：如何在**完全不锁源表（零 `FLUSH TABLES WITH READ LOCK`）**、多个 Worker 在不同物理时刻并发扫描源表切片的同时，把全量数据与并发期间源库产生的海量增删改严丝合缝地融合，且崩溃重放 10 次结果依然精确一致？
2. **无事务湖仓 / OLAP 引擎写入**：如 Apache Paimon、StarRocks 主键表、RisingWave 等不支持跨表本地事务账本的目标端。

**DBSP 理论（Budiu et al., VLDB 2023 Best Paper）中的 $\mathbb{Z}$-Set（整数权重多重集）代数**，为这类问题提供了教科书级别的数学基石。

### 5.1 为什么无锁全量快照天然产生时空撕裂？

先看一个直击本质的并发反例：假设源表有 1 亿行，我们在不加锁的情况下派出 4 个 Worker 分别在时刻 $t_1, t_2, t_3, t_4$ 建立各自短生命周期的 `START TRANSACTION WITH CONSISTENT SNAPSHOT` 读取切片 1~4 并直写目标表。因为 $t_1 \ne t_2 \ne t_3 \ne t_4$：
- 切片 1 读到的可能是 10:00:01 的旧数据，切片 4 读到的却是 10:05:30 的新数据；
- 如果不在任何快照开始之前先于源库 Binlog 流中闭合**起点围栏 $B$**，就会像跨连接游标续扫反例一样，在快照间隙永久丢失新插入的较小主键行；
- 而我们在所有切片开始前打入起点围栏 $B$、在全部切片结束后打入终点围栏 $F$ 后，增量流 $\Delta_{(B, F]}$ 与全量切片 $S_{\text{snap}}$ 在区间 $(B, F]$ 内必然发生**大量重叠加重复**！

### 5.2 $\mathbb{Z}$-Set 的交换群代数定义

给定关系表的合法元组空间 $U$，定义一个 **$\mathbb{Z}$-Set** 为从元组空间到整数环的有限支撑函数（仅在有限个元组上非零）：

$$S : U \to \mathbb{Z}$$

函数值 $S(x) \in \mathbb{Z}$ 称为元组 $x$ 在关系中的**代数权重（Multiplicity / Weight）**。对于标准集合型主键表，任意合法快照状态满足 $\forall x \in U,\ S(x) \in \{0, 1\}$（0 表示不存在，1 表示存在）。所有 $\mathbb{Z}$-Set 在逐点加法 $(A + B)(x) = A(x) + B(x)$、取反 $(-A)(x) = -A(x)$ 与零元 $0_{\mathbb{Z}}(x) \equiv 0$ 下构成一个严谨的**交换群（Abelian Group）** $(\mathcal{Z}[U], +, 0_{\mathbb{Z}})$。

数据库 Binlog（要求 `binlog_format = ROW, binlog_row_image = FULL`）中的每一条行级变更事件 $e$，都可以无损映射为一个增量 $\mathbb{Z}$-Set $\delta(e) \in \mathcal{Z}[U]$：
- `INSERT(r)` $\mapsto +1 \cdot r$；
- `DELETE(r)` $\mapsto -1 \cdot r$；
- `UPDATE(r_{\text{old}} \to r_{\text{new}})` $\mapsto (-1 \cdot r_{\text{old}}) + (+1 \cdot r_{\text{new}})$。

设源表在逻辑时刻 $t$ 的真实状态为 $S_{\text{src}}(t)$。根据交换群的望远镜求和性质（Telescoping Sum），源表从 $B$ 时刻演化至任意后续时刻 $F$ 的增量总和精确满足：

$$S_{\text{src}}(F) = S_{\text{src}}(B) + \sum_{\tau \in (B, F]} \delta(\tau)$$

### 5.3 $(B, F]$ 增量回放与异步并发快照收敛至 $F$ 时刻的严格证明

现在考虑无锁并行全量转流协议 `B -> Async Chunks -> F -> Replay (B, F]`：
1. 在所有切片读视图建立之前，先在源库 Binlog 流中物理闭合起点围栏 $B$；
2. 多个 Worker 在 $(B, F)$ 区间内的不同物理时刻 $t_1, t_2, \dots, t_m \in (B, F)$ 各自独立建立短事务一致快照，读取对应主键区间 $K_i$ 内的行并幂等写入目标表（称此时目标表状态为 $S_{\text{dirty}}$）；
3. 全部切片写完后，在源库 Binlog 流中物理闭合终点围栏 $F$；
4. 按 Binlog 物理提交顺序，将共享日志 $L$ 中区间 $(B, F]$ 内的全列镜像变更流 $\Delta_{(B, F]}$ 经由主键右覆盖/折叠算子 $\mathcal{R}$ 施加到 $S_{\text{dirty}}$ 上。

**定理（无锁并行切流收敛定理）**：设源表具有不可变主键函数 $\pi: U \to K$，且源库开启 `ROW + FULL + binlog_order_commits = 1`。对于任意单个主键 $k \in K$，不论读取包含 $k$ 的切片读视图时刻 $t_i$ 落在 $(B, F)$ 内的哪一纳秒，也不论 $(B, F]$ 增量流因故障被重放多少次（$m \ge 1$），只要最终按顺序完整施加一遍 $\Delta_{(B, F]}$，目标表上主键 $k$ 的最终状态严格等于 $S_{\text{src}}(F)|_k$！

**严格分情况证明**（令 $\Delta_{(B, F]}|_k$ 为区间 $(B, F]$ 内作用于主键 $k$ 的有序事件序列）：

- **Case 1：$\Delta_{(B, F]}|_k = \emptyset$（区间内主键 $k$ 无任何变更）**
  既然整个 $(B, F]$ 内没有任何提交事务修改过主键 $k$，那么 $k$ 在区间内所有时刻的状态恒为常量：
  $$S_{\text{src}}(B)|_k = S_{\text{src}}(t_i)|_k = S_{\text{src}}(F)|_k$$
  切片在 $t_i$ 读到并写入目标表的就是 $S_{\text{src}}(t_i)|_k$，回放 $(B, F]$ 不触碰 $k$，因此终态严格等于 $S_{\text{src}}(F)|_k$。

- **Case 2：$\Delta_{(B, F]}|_k \ne \emptyset$，且序列中最后一条作用于 $k$ 的事件为 `INSERT(v*)` 或 `UPDATE(v_old -> v*)`**
  因为 `binlog_row_image = FULL`，最后一条事件携带了 $k$ 在 $F$ 时刻的**完整全列终态镜像 $v^*$**（满足 $S_{\text{src}}(F)|_k = +1 \cdot v^*$）。无论切片在 $t_i$ 写入目标表的是空行（$t_i$ 在首次插入前）、过期旧值 $v_0$（$t_i$ 在更新前）还是已经是 $v^*$（$t_i$ 在更新后），在施加 $\Delta_{(B, F]}|_k$ 的末尾执行幂等主键覆写 `UPSERT(k -> v*)` 后：
  $$\mathcal{R}\big(S_{\text{dirty}}|_k,\ \Delta_{(B, F]}|_k\big) = +1 \cdot v^* = S_{\text{src}}(F)|_k$$
  且显然若整段 $(B, F]$ 再被重放一遍，末尾依然是 `UPSERT(k -> v*)`，严格幂等！

- **Case 3：$\Delta_{(B, F]}|_k \ne \emptyset$，且序列中最后一条作用于 $k$ 的事件为 `DELETE(v_last)`**
  此时 $S_{\text{src}}(F)|_k = 0_{\mathbb{Z}}$（主键 $k$ 在 $F$ 时刻已被删除）。无论切片在 $t_i$ 是否把 $k$ 的历史残影写进了目标表，在施加 $\Delta_{(B, F]}|_k$ 末尾执行幂等主键删除 `DELETE WHERE pk = k` 后：
  $$\mathcal{R}\big(S_{\text{dirty}}|_k,\ \Delta_{(B, F]}|_k\big) = 0_{\mathbb{Z}} = S_{\text{src}}(F)|_k$$
  同样对任意次数重放严格幂等！

三类穷尽所有可能，证毕！这套证明的威力在于：**它把“需要全局锁冻结整张大表”的物理难题，完全转化成了纯代数的右覆盖幂等收敛问题**——哪怕全量扫表耗费 1 小时、跨 16 个 Worker 节点并发读取，源库全程零表锁、零长事务 `ReadView`！

### 5.4 相位感知批内折叠（`CdcZSetBatchFolder`）与墓碑安全不变量

在批处理应用层，我们还可以利用 $\mathbb{Z}$-Set 交换群的望远镜归约特性，在构造 SQL 前对单个批次内针对同一主键的多次连续变更进行内存折叠——例如某热点账户在 100ms 微批内被连续 `UPDATE` 了 50 次，直接归约为 1 次最终态 `UPSERT`，将目标库写放大骤降 50 倍！

但这里藏着一个**极易写错的致命相位陷阱**：假设在同一个微批内，主键 $k$ 先被 `INSERT(k)`（权重 $+1$），随后又被 `DELETE(k)`（权重 $-1$），批内净权重之和恰好归零（$(+1) + (-1) = 0_{\mathbb{Z}}$）——**此时能不能把这条主键的 DML 彻底抵消成 0 条 SQL？**

- **在 `STREAMING` 稳态相位**：因为此时不再有任何异步快照残影干扰，且批前状态必不包含 $k$，净权重 $0_{\mathbb{Z}}$ **可以**安全抵消为 0 次业务表 DML（仅写 `group_ledger` 收据）；
- **在 `REPLAYING` $(B, F]$ 全量转流相位**：**绝对禁止静默抵消！** 如果异步并发切片恰巧在源库 `INSERT(k)` 之后、`DELETE(k)` 之前读到了 $k$ 并把 $k$ 写进了目标表，一旦回放阶段把批内 `INSERT + DELETE` 抵消为 0 条 SQL，目标表将**永久残留一行幽灵脏数据 $k$**！因此 `REPLAYING` 相位必须强制保留一条**幂等墓碑 `DELETE(k)`**！

```scala
// 相位感知 DBSP Z-Set 批内折叠器（参考 Pekko CDC CdcZSetBatchFolder 核心逻辑）
enum SyncPhase { case Replaying, Streaming }

sealed trait FoldedMutation
case class FinalUpsert(pk: CanonicalKey, afterImage: RowImage) extends FoldedMutation
case class FinalDelete(pk: CanonicalKey)                       extends FoldedMutation
case object NetZeroNoOp                                        extends FoldedMutation

object PhaseAwareZSetFolder {
  /**
   * 对同一主键在单批次内的有序事件链执行望远镜归约
   * 关键安全不变量：Replaying (B, F] 阶段严禁将 Create->Delete 折叠为 NetZeroNoOp，必须保留幂等墓碑 Delete!
   */
  def foldKeyChain(pk: CanonicalKey, ops: Vector[RowOp], phase: SyncPhase): FoldedMutation = {
    var netWeight = 0
    var seenDelete = false
    var finalAfter: Option[RowImage] = None

    for (op <- ops) {
      op match {
        case RowOp.Create(after) =>
          netWeight += 1
          finalAfter = Some(after)
        case RowOp.Update(_, after) =>
          // Update = (-1 * before) + (+1 * after)，净权重变化为 0，终态更新为 after
          finalAfter = Some(after)
        case RowOp.Delete(_) =>
          netWeight -= 1
          seenDelete = true
          finalAfter = None
      }
    }

    (finalAfter, netWeight, seenDelete) match {
      case (Some(img), _, _) =>
        FinalUpsert(pk, img)
      case (None, w, _) if w < 0 =>
        FinalDelete(pk) // 批前已存在且批内被删，必须执行 DELETE
      case (None, 0, true) =>
        // Create -> ... -> Delete 净权重恰好为 0:
        phase match {
          case SyncPhase.Streaming => NetZeroNoOp     // 稳态无快照残影，安全省去业务表 DML
          case SyncPhase.Replaying => FinalDelete(pk) // 转流期保留墓碑，彻底清除异步快照残影!
        }
      case _ => NetZeroNoOp
    }
  }
}
```

### 5.5 $\mathbb{Z}$-Set 折叠的两大理论退化边界

数学工具再优雅，也必须清楚其前提假设何时失效：

1. **无主键表（Keyless Tables）的退化边界**：
   前文证明强依赖单射主键函数 $\pi: U \to K$（即任意合法状态对每个主键至多保留 1 行）。一旦遇到**无主键表**，表本身是一个允许存在完全相同重复行（权重 $S(r) \ge 2$）的**纯多重集**！此时：
   - 无法执行幂等 `UPSERT(k -> v*)`，因为相同的行再插一遍会变成权重 $+2$ 而不是覆盖 $+1$；
   - 无法靠“回放 $(B, F]$ 右覆盖”修复异步快照与增量重叠区的重复行——若快照已经读了 `('A', 100)`，增量里又重放了 `INSERT('A', 100)`，目标表会直接多出一行无法分辨的幽灵重复！
   - **工程解法**：对无主键表，要么在全量阶段退化为单连接一致快照 + 起点围栏严格不重叠策略（或依赖源库内部隐式单调行号如 Oracle `ROWID` / PG `ctid` + 目标合成代理主键），并在增量阶段严格依赖同事务 **`group_ledger`** 拦截批次级重放，而不能依赖“无状态主键覆写”。
2. **二级唯一索引（`UNIQUE KEY`）换绑冲突边界**：
   考虑源表同时有主键 `id` 和唯一键 `email`。事务 1 将 `(id=1, email='a@x')` 改为 `'b@x'`，紧接着事务 2 插入 `(id=2, email='a@x')`。如果在批内把不同主键拆开重排（或多线程跨桶并发），一旦 `id=2` 抢在 `id=1` 之前执行，就会触发二级唯一键 `Duplicate entry 'a@x'` 报错！工程上必须在检测到表含二级唯一索引时，挂载**因果槽冲突检测器（Causality Slot Detector）**或在换绑边界插入串行屏障，严守所有唯一键值的先删/改旧值、后插新值的因果偏序。

---

## 6 三大工业级 Exactly-Once 方案全景对照矩阵

| 对比维度 | 1. 分布式 2PC / XA（如 Flink 2PC Sink） | 2. 同事务幂等账本（`group_ledger`） | 3. DBSP / $\mathbb{Z}$-Set 代数权重折叠 |
| --- | --- | --- | --- |
| **1. 依赖目标端能力** | 必须原生支持标准 XA 或事务提交协议（MySQL XA / Kafka Tx） | 支持单库本地 ACID 事务（几乎全部 RDBMS） | 支持主键幂等覆写或带权重 Merge-on-Read（湖仓/OLAP/流物化） |
| **2. `CommitUnknown` 处置** | 依赖协调者状态恢复调用 `XA RECOVER` / `XA COMMIT` | **驱逐脏连接 + Probe-Before-Retry 查账本，毫秒级 100% 确定收敛** | 依靠主键终态覆写 / 单调序列号去重或 Z-Set 幂等折叠 |
| **3. 数据库锁与性能损耗** | **极高**（`XA PREPARE` 跨整个 Checkpoint 周期死锁行与 Undo） | **极低**（单微批本地事务内仅追加 64B 定长收据行，RTT `1~2ms`） | **极低**（源库全量转流零锁，批内热点行折叠大幅降写放大） |
| **4. 悬挂事务风险** | **高**（协调者丢状态即留永久 `PREPARED` 死锁，需人工 `XA RECOVER`） | **零**（纯本地短事务，连接断线由 InnoDB 自动提交或回滚） | **零**（无分布式预提交中间态） |
| **5. 无主键表 / 非幂等 DML** | 支持（由事务边界整体提交/回滚保障） | **完全支持**（`group_id` 主键唯一拦截整批重放，杜绝双写） | **退化受限**（无主键多重集失去覆盖幂等性，需合成代理键或结合账本） |
| **6. 端到端数据可见延迟** | 慢（强耦合全局 Checkpoint 周期，10s ~ 数分钟） | **极快**（微批本地提交即刻可见，10ms ~ 500ms） | 近实时（流式折叠亚秒级；湖仓 Snapshot 提交秒级 ~ 分钟级） |
| **7. 存储与运维额外代价** | 需监控 XA 悬挂事务、调大锁超时与 Undo 空间 | 需维护 `TTL + applied_seq` 双条件账本裁剪防溢出 Buffer Pool | 需严格守卫 `REPLAYING` 墓碑不变量与二级唯一键因果序 |
| **8. 最佳工业落地场景** | Flink 写 Kafka 事务端到端流计算、强依赖跨系统统一割集 | **OLTP/RDBMS 异构同步主力方案**（尤其万表实时复制） | **无锁全量切增量转流**、Paimon/StarRocks 实时入湖与流式物化视图 |

---

## 7 端到端防重与 `CommitUnknown` 生产验收 Checklist

在把任何号称“Exactly-Once”的同步引擎推向生产核心交易链路前，请用混沌代理（例如在目标库前挂接 TCP Proxy，精准拦截 `COMMIT` 回包注入 `TCP RST`）跑通以下五项硬核验收：

- [ ] **是否通过 `08S01 CommitUnknown` 真实故障注入测试？** 在目标库确认 `COMMIT` 落盘后、回包返回前强行切断 TCP 连接，验证引擎是否准确进入 `CommitUnknown` 路径而非盲目重写或跳过；核验非幂等累加表与无主键表 0 重复、0 丢失。
- [ ] **半开脏连接是否强制从连接池驱逐？** 检查 `CommitUnknown` 捕获块是否显式调用 `evictConnection(conn)`，绝不把残留半包字节的物理连接归还连接池。
- [ ] **并发分桶是否严守“收据与业务 DML 同连接同事务”？** 审计多线程 Sink 代码，确保不存在“先提交主账本再分桶写业务表”的致命事务撕裂。
- [ ] **账本裁剪是否满足 `TTL + applied_seq` 双条件围栏？** 验证账本表长期驻留在 `innodb_buffer_pool_size` 内（避免随机 SHA-256 键 19× 性能悬崖），同时验证单表暂停超过 TTL 后重启依然不会丢失未推进 `J` 的防重收据。
- [ ] **无锁全量切增量是否通过“同批建删墓碑 + 二级唯一键换绑”混沌压测？** 全量扫描期间对目标表高并发执行“插入新主键随即删除”和“两行交换唯一键”，最终全表行级 XOR/SHA-256 校验必须 100% 逐字节一致。

---

## 小结

Exactly-Once 从来不是传输层凭空变出来的魔法，而是**直面两将军问题与 FLP 物理下界后，用“At-Least-Once 投递 + 确定性幂等状态机”构筑起来的精密防线**。面向事务型数据库，**同事务 64B `group_ledger` 账本 + Savepoint 乐观认领 + `CommitUnknown` 驱逐探针**以极低的物理开销完胜笨重的 XA/2PC；面向无锁全量切增量与湖仓写入，**DBSP $\mathbb{Z}$-Set 相位感知代数折叠**则在零源库锁的前提下给出了无懈可击的收敛证明。

彻底解决了“异常与断网下怎么写得绝对准确”，生产环境横在眼前的下一座大山便是“洪峰与抖动下怎么扛得住不雪崩”——为什么系统在 75% 利用率风平浪静、流量刚涨 15% 就延迟爆炸全军覆没？见[第三篇：背压、流控与雪崩治理——排队论、连接池饥饿、空轮询风暴与三级 QoS](/2026/11/28/dist-sys-3-backpressure-qos-and-overload/)。
