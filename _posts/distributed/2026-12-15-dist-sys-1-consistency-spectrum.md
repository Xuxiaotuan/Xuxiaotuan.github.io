---
layout: post
title: "分布式数据系统工程（一）：一致性的工程光谱——全局 Barrier、局部因果序、OCC 与事务 Outbox"
description: "厘清 Linearizability、Serializability、Snapshot Isolation 与 Causal Consistency 到真实数据基础设施的映射，深度对照 Flink 全局 Barrier、Pekko CDC 局部因果序、Paimon/Iceberg 对象存储 OCC 与 Transactional Outbox 四大工程协议。"
permalink: "/2026/12/15/dist-sys-1-consistency-spectrum/"
keywords: 分布式一致性, Chandy-Lamport Barrier, 因果一致性, OCC, Transactional Outbox, Flink, Paimon, Pekko CDC
categories: [分布式系统]
tags: [分布式系统, 一致性, 架构设计, CDC, 湖仓存储]
mermaid: true
math: true
last_modified_at: 2026-12-15
---

分布式架构评审中最容易陷入鸡同鸭讲的场景，莫过于各方都在喊“要强一致”，但数据库团队说的是 **Strict Serializability**，共识团队说的是 **Linearizability**，流计算团队说的是 **Checkpoint 一致割集**，而业务方真正依赖的，往往只是“订单支付落库后，下游库存与对账视图在可控延迟内不丢、不重、不乱序”。

混淆抽象层级直接导致两类工程事故：**过度协调（Over-Coordination）**——在单表复制场景里硬套全局同步屏障，把万张表的可用性绑在同一条生命线上；或**契约缺口（Contract Gap）**——误以为“Kafka + 幂等消费”就能兜住业务双写 DB+MQ 的原子性，直到进程 `kill -9` 爆出悬空订单。

一致性在工程世界从来不是“强/弱”二元开关，而是**以协调半径与延迟置换异常消除范围的连续光谱**。本文从理论公理映射到真实基础设施，深度解剖并横向对照四大主流协议——**Chandy-Lamport 全局异步屏障快照（Flink）**、**四域局部因果序（Pekko CDC）**、**对象存储 OCC（Paimon / Iceberg）**与 **Transactional Outbox + CDC**，最终给出 8 维选型矩阵与生产反例。

---

## 1 一致性理论谱系：从学术公理到基础设施的严格映射

在阅读任何数据库论文或同步引擎设计文档前，必须先把学术界两条长期被工程人员混用的正交主线彻底拆开：**单对象并发模型（Data-Centric / Single-Object Consistency）**与**多对象事务隔离模型（Transaction Isolation）**。

### 1.1 两条正交轴与五大核心理论锚点

考虑分布式系统中的一次执行历史 $H$，它由一系列操作的调用事件（Invocation）与响应事件（Response）构成。每个操作 $op$ 对应物理时间轴上的一个闭区间 $[t_{\text{inv}}(op), t_{\text{res}}(op)]$。如果在物理时间上 $t_{\text{res}}(op_1) < t_{\text{inv}}(op_2)$，我们定义实时偏序关系 $op_1 <_H op_2$。

#### 1. Linearizability（线性一致性，Herlihy & Wing 1990）
线性一致性刻画**单个共享对象**（etcd Key、ZooKeeper ZNode、分布锁租约）在并发读写下的最强实时语义。历史 $H$ 线性一致，当且仅当存在等价全序 $S$，同时满足：
1. **语义合法性**：$S$ 中对该对象的读写满足串行规约（`Read` 必返回前一次 `Write` 的值）；
2. **实时保序性**：$\forall op_1, op_2 \in H,\ op_1 <_H op_2 \implies op_1 <_S op_2$。

几何上，每个操作区间 $[t_{\text{inv}}, t_{\text{res}}]$ 内必存在一个原子生效点（Linearization Point），写操作一旦返回成功，任意副本后续读绝不返回旧值。线性一致具备**局部可组合性（Locality）**，但**不提供跨多对象的事务原子性**。

#### 2. Serializability 与 Strict Serializability
进入多对象事务 $T_1, T_2, \dots, T_n$ 的隔离轴后：
- **Serializability（可串行化）**：并发多事务历史等价于**某种**串行执行序，但**不约束实时顺序**——即使 $T_1$ 已提交，后续只读事务 $T_2$ 仍允许被排在 $T_1$ 之前（允许过期读 Stale Read）。
- **Strict Serializability（严格可串行化 / External Consistency）**：将 Linearizability 与 Serializability 叠加，等价串行序必须同时尊重全局实时序（$T_1$ 在 $T_2$ 开始前提交则必有 $T_1 \prec T_2$）。Google Spanner 依靠原子钟 + GPS 的 TrueTime API 与提交前 $\text{Commit-Wait}(2\epsilon)$ 等待，以物理延迟换取跨洲严格实时序。

#### 3. Snapshot Isolation（快照隔离，SI）与 Write Skew 反例
工程上绝大多数 OLTP 数据库（PostgreSQL `REPEATABLE READ`、Oracle `SERIALIZABLE` 实为 SI、MySQL InnoDB 的 MVCC 读视图）以及现代湖仓格式（Paimon / Iceberg）都落在 **Snapshot Isolation** 锚点上：
- 每个事务 $T$ 在启动时获得一个逻辑读时间戳 $t_{\text{read}}(T)$，其全部读操作都作用于该时刻的不可变一致性快照（彻底消除脏读、不可重复读与读视图幻读）；
- 提交时执行 **First-Committer-Wins（先提交者胜出）** 检测：若两个并发事务 $T_1, T_2$ 的写集合相交（$W(T_1) \cap W(T_2) \ne \emptyset$），则后提交者中止回滚。

但 SI **不是**可串行化，因为当两个并发事务的**读集合与写集合交叉但写集合互不相交**时，会触发经典的 **Write Skew（写偏斜）** 异常。看一个 100% 可复现的最小双会话反例（约束：任意时刻至少有 1 名值班医生 `on_call = true`）：

```sql
-- 初始状态: Alice(on_call=true), Bob(on_call=true); 约束: 至少 1 人值班
-- [Session 1: Alice 请假]                        -- [Session 2: Bob 请假]
BEGIN ISOLATION LEVEL REPEATABLE READ;            BEGIN ISOLATION LEVEL REPEATABLE READ;
SELECT COUNT(*) FROM doctors WHERE on_call=true;  SELECT COUNT(*) FROM doctors WHERE on_call=true; -- 均读到 2
UPDATE doctors SET on_call=false WHERE name='Alice'; UPDATE doctors SET on_call=false WHERE name='Bob';
COMMIT; -- W(T1)={Alice}, 成功                    COMMIT; -- W(T1)∩W(T2)=∅, SI 放行 -> 0 人值班!
```

要消灭 Write Skew，必须引入开销更高的锁机制（`SELECT ... FOR UPDATE` 物化冲突）或基于反依赖边环检测的 **SSI（Serializable Snapshot Isolation）**。

#### 4. Causal Consistency（因果一致性）
在满足分区容错（P）与高可用/低延迟（A/L）的前提下，**因果一致性已被证明是分布式系统无需全局协调所能达到的最强一致性模型（Mahajan et al., CAC Theorem）**。

基于 Lamport 的 **Happens-Before 偏序关系（$\to$）**，事件 $a \to b$ 成立当且仅当满足以下三条公理之一：
1. **进程内程序序**：$a$ 与 $b$ 发生在同一执行流中，且 $a$ 先于 $b$；
2. **读自/消息传递序**：$a$ 是发送消息（或写入版本 $v$），$b$ 是接收该消息（或读到版本 $v$）；
3. **传递性**：存在事件 $c$，使得 $a \to c$ 且 $c \to b$。

如果两个事件 $a, b$ 之间既没有 $a \to b$ 也没有 $b \to a$，则它们是**并发的（Concurrent，$a \parallel b$）**。因果一致性保证：**所有节点必须以相同的因果顺序观察到满足 $a \to b$ 的事件（杜绝“先看到评论再看到帖子”、“先看到下游删除再看到插入”等因果倒置），但允许不同节点以不同顺序观察彼此无关的并发事件 $a \parallel b$**——正是放宽了“对无关并发事件强行排全局全序”这一条，系统才得以彻底摘掉跨分片全局共识与全局同步屏障的沉重枷锁！

#### 5. Eventual Consistency 与 Strong Eventual Consistency（SEC）
最终一致性只保证“若停止新写入，所有副本最终收敛到同一状态”，却不对读取顺序和收敛期间的因果倒置作任何承诺；而基于状态/操作无冲突复制数据类型（CRDT，满足交换律、结合律、幂等律的半格结构）的强最终一致性，则保证只要两个副本收到了相同的更新集合（无论顺序与重复），它们的状态必然严格相等。

### 1.2 PACELC 物理约束与五大理论锚点映射表

结合 Daniel Abadi 提出的 **PACELC 定理**（若发生网络分区 **P**，必须在可用性 **A** 与一致性 **C** 间二选一；即便无分区正常运行 **E**，依然必须在延迟 **L** 与一致性 **C** 间权衡），主流数据基础设施精准落在以下光谱锚点：

| 理论模型 | 作用粒度 | 消除的并发异常 | 核心物理代价（PACELC） | 典型数据基础设施 |
| --- | --- | --- | --- | --- |
| **Strict Serializability** | 跨多对象/多表事务 | 全部异常（含过期读与 Write Skew） | 多数派共识 + 2PC/2PL + 时钟误差等待（PC/EC） | Google Spanner、CockroachDB、TiDB（开启全局强读） |
| **Linearizability** | 单对象（单 Key/租约） | 过期读、时钟倒流读、双主脑裂 | 每次读写走 Raft/Paxos 法定多数派或 Leader Lease（PC/EC） | etcd、ZooKeeper、Pekko Capture 租约纪元围栏 |
| **Snapshot Isolation** | 多对象/单表快照 | 脏读、不可重复读、读视图幻读（允许 Write Skew） | MVCC 多版本维护 + 原子版本指针 CAS（PC/EL 或 PA/EL） | PostgreSQL RR、Apache Paimon、Apache Iceberg |
| **Causal Consistency** | 因果偏序链路/单表流 | 因果倒置（先删后插、主键迁移撕裂） | 逻辑序号 / 向量时钟 / 单向链表前驱指针，**零全局屏障**（PA/EL） | Pekko CDC（单表四域序）、DynamoDB Streams、MongoDB Causal Session |
| **Eventual / SEC** | 无序副本/聚合指标 | 仅保证停写后最终状态收敛 | 异步 Gossip / 后台反熵修复，极低延迟（PA/EL） | Cassandra（`ONE`）、Redis 异步主从、CRDT 计数器 |

```mermaid
flowchart LR
    subgraph Spectrum["一致性工程光谱：协调半径 vs 吞吐与故障隔离"]
        direction LR
        E["Eventual / SEC<br/>协调半径: 0 (异步反熵)<br/>延迟: < 1ms"]
        C["Causal Consistency<br/>协调半径: 单表/单聚合根<br/>协议: 局部因果序 / Outbox"]
        SI["Snapshot Isolation<br/>协调半径: 单表元数据指针<br/>协议: 对象存储 OCC"]
        CC["Global Consistent Cut<br/>协调半径: 全作业拓扑<br/>协议: Chandy-Lamport Barrier"]
        SS["Strict Serializability<br/>协调半径: 全集群跨表<br/>协议: Raft + 2PC + TrueTime"]
        E -->|"增加局部序号与幂等账本"| C
        C -->|"增加不可变快照与原子 CAS"| SI
        SI -->|"增加全拓扑异步屏障对齐"| CC
        CC -->|"增加全局时钟与分布式锁"| SS
    end
```

工程上最值钱的认知跃迁在于：**协调半径每扩大一个数量级，单点抖动的放大系数就呈指数级攀升**。绝大多数数据同步与实时入湖管线，根本不需要跨全库 10,000 张表的 Strict Serializability；把多余的全局协调砍掉，才能在物理极限上同时赢得低延迟、高吞吐与微小的故障恢复半径。

---

## 2 协议一：Chandy-Lamport 全局异步屏障快照（Apache Flink）

当计算任务天然涉及**跨多条流的窗口 Join、全局状态聚合或端到端流式 ETL** 时，单靠单表因果序已无法描述“左右两路流在状态快照时刻的精确对应关系”。Apache Flink 选择的工程基石，是对 1985 年 Chandy-Lamport 分布式快照算法的深度流水线化改造——**ABS（Asynchronous Barrier Snapshotting）**。

### 2.1 一致割集（Consistent Cut）的数学定义

将流计算作业抽象为有向无环图 $G = (V, E)$，其中节点 $v_i \in V$ 为有状态算子（本地状态为 $S_i$），边 $e_{ij} \in E$ 为点对点 FIFO 网络通道（在途消息集合为 $C_{ij}$）。一个全局快照由所有算子本地快照与通道状态构成 $\Sigma = \big(\{S_i\}, \{C_{ij}\}\big)$，它对应分布式执行时空图上的一条割线（Cut）$C$。

割线 $C$ 被称为**一致割集（Consistent Cut）**，当且仅当它满足因果闭合不变式：

$$\forall e_1, e_2, \quad \big(e_2 \in C \land e_1 \to e_2\big) \implies e_1 \in C$$

换言之：**绝不能出现“下游算子已经把某条事件 $e_2$ 的计算结果写入了快照，而上游算子快照中却还没有包含产生 $e_2$ 的源头事件 $e_1$”的时空悖论。** 一旦作业崩溃，只需把所有算子回滚到同一编号 $n$ 的全局快照 $\Sigma_n$，并让所有 Source 从 $\Sigma_n$ 记录的源偏移量重新读取，整个流图的状态演化在数学上严格等价于从未崩溃过。

### 2.2 Aligned vs Unaligned Checkpoint 原理与背压雪崩推导

JobManager 中的 `CheckpointCoordinator` 按固定周期向所有 Source 并行实例注入携带单调递增编号 $n$ 的控制标记 **Checkpoint Barrier $n$**。Barrier 沿着与普通业务数据完全相同的 TCP FIFO 通道向下游流动，将无限数据流严丝合缝地切分成“属于快照 $n$ 之前”与“属于快照 $n$ 之后”两半。

当一个多输入算子（如 `KeyBy` 后的 `WindowJoin` 或多表汇合的 `Sink`）存在 $m$ 条上游输入通道时，面对不同速率通道先后抵达的 Barrier $n$，Flink 提供了两种截然不同的物理处置机制：

```mermaid
flowchart TB
    subgraph Aligned["对齐屏障 (Aligned Checkpoint)"]
        direction LR
        A1["通道 1: Barrier n 已先到<br/>阻塞通道 1，后续数据存入缓冲"] -->|"等待最慢通道"| AM["算子对齐触发点<br/>同步/异步落盘算子状态 S_i<br/>再向下游广播 Barrier n"]
        A2["通道 2 (遭遇背压/倾斜):<br/>排空大量在途数据后 Barrier n 才到"] --> AM
    end

    subgraph Unaligned["非对齐屏障 (Unaligned Checkpoint)"]
        direction LR
        U1["通道 1: Barrier n 刚进入 InputBuffer"] -->|"立即越过队列头"| UM["立刻快照 S_i + 全部在途<br/>Input/Output Buffers 写入对象存储<br/>立刻将 Barrier n 插队发往下游"]
        U2["通道 2: 无需等待对齐<br/>在途未到 Barrier 的数据一并落盘"] --> UM
    end
```

#### 对齐屏障（Aligned Checkpoint）的背压阻塞雪崩推导
在 Aligned 模式下，当最快的通道 1 率先收到 Barrier $n$ 后，算子必须**停止消费通道 1 的后续数据**（将其暂存在输入缓冲队列中），同时继续消费其余通道的数据，直到最慢的通道 $k$ 也收到 Barrier $n$ 才执行状态快照并广播 Barrier。

在零反压的稳态下，Aligned 极为优雅——它不需要把任何网络缓冲里的在途数据写入远端存储，状态体积最小且格式干净。但一旦下游出现局部抖动或单主键热点倾斜引发背压，灾难便以级联方式爆发：

设拓扑深度为 $D$ 层（如 `Source -> Map -> KeyBy/Window -> Sink`），每层单通道的物理输入+输出缓冲总容量为 $B$（例如默认数百个 32 KiB MemorySegment，合计数十 MiB），当某下游节点遭遇慢 SQL 使有效消费速率降至 $\mu_{\text{eff}}$ 时，Barrier $n$ 必须排队穿过前面所有积压的业务数据，单层排空耗时为：

$$T_{\text{align}}^{(l)} = \frac{B_{\text{backlog}}^{(l)}}{\mu_{\text{eff}}^{(l)}}$$

当整个拓扑处于重背压时，所有上游通道的缓冲区全部被顶满（$B_{\text{backlog}} \approx B_{\max}$），由于每层必须等本层对齐完毕才向下游发出 Barrier，整条链路的端到端对齐耗时呈线性甚至超线性叠加：

$$T_{\text{cp}} = \sum_{l=1}^{D} T_{\text{align}}^{(l)} + T_{\text{sync\_state}} + T_{\text{upload}}$$

更致命的是，在通道 1 阻塞等待慢通道 $k$ 的期间，**通道 1 本身也会迅速把反压传导回上游原本完全健康的算子**，把“1% 局部热点”扩散成“全作业冻结”！一旦 $T_{\text{cp}}$ 超过 `execution.checkpointing.timeout`（如 10 分钟），Checkpoint 失败并触发作业重启；重启后积压数据更深、背压更重，系统瞬间掉进**“背压 -> 对齐超时 -> Failover -> 积压更重”的死循环雪崩**。

#### 非对齐屏障（Unaligned Checkpoint）的代价转移
Flink 1.11 引入 Unaligned Checkpoint，允许 Barrier 越过输入/输出缓冲插队：第一条通道的 Barrier $n$ 抵达 InputBuffer 时，算子立刻把**本地状态 $S_i$ + 全部在途网络缓冲（In-Flight Buffers）**写入远端存储，同时将 Barrier 插队发往下游，传播耗时收敛至 $O(D \cdot \text{RTT})$。

但其代价同样沉重：
1. **对象存储写风暴与状态膨胀**：背压越重，落盘的在途缓冲越大（单 TM 可达数百 MiB ~ 数 GiB），反过来拖慢快照上传；
2. **恢复期 I/O 读放大与长尾 RTO**：重启需把全部在途网络缓冲原样回填进输入队列；
3. **运维弹性受限**：含在途数据的快照在扩缩容（Rescaling）和拓扑升级时受限明显。即便开启 **Buffer Debloating** 动态缩容缓冲，面对万表同步的结构性耦合依然治标不治本。

### 2.3 万表整库同步的结构性失配：全作业状态强耦合

当单个 Flink CDC 作业同步 5,000~10,000 张 SaaS 租户表时，全局 Barrier 会暴露三大痛点：
1. **爆炸的故障恢复半径**：万表共享同一 Checkpoint，**任意 1 张表**遇到不兼容 DDL、目标表死锁或脏数据抛错，都会引发整作业或整个 Region Failover，**其余 9,999 张健康表被迫陪葬回滚**；
2. **单表生命周期无法独立演进**：给单张表做全量重拉（Resync）、暂停或调参，往往要停掉整条作业再重启；
3. **稀疏冷表静态内存浪费**：静态算子、Slot 与 RocksDB 常驻内存，95% 稀疏冷表白白占用大量堆外内存。

---

## 3 协议二：无全局 Barrier 的四域局部因果序 $T \prec J \prec L \prec D$（Pekko CDC）

在万表整库实时复制场景中，如果我们诚实地向业务追问一个问题：**“你真的需要第 1 号租户的 `orders_01` 表和第 8,900 号租户的 `logs_8900` 表在目标库里处于同一个毫秒级全局原子割集吗？”** 99% 的答案都是“不需要！我只需要每张表自己严格保序、不丢不重，且某一张表挂了绝对不能拖垮其他 9,999 张表。”

一旦确认不需要跨表全局原子割集，就可以在架构上做一次彻底的范式反转：**拆掉横跨万表的全局 Checkpoint Barrier，让每张表在独立的 Actor 舱壁内运行一套自洽的四域局部因果序状态机**。这正是 [Pekko CDC 内核系列](/2026/10/18/pekko-cdc-1-resident-tasks/) 的核心理论地基。

### 3.1 四域单向不可逆演进契约：$T \prec J \prec L \prec D$

拆掉全局屏障后，单张表的端到端精确同步状态被正交分解为四个物理隔离的持久状态域：

| 状态域符号 | 物理载体与写入主体 | 守护的核心协议事实 |
| --- | --- | --- |
| **`T`（Target & Ledger）** | 目标库业务表 + 同事务幂等收据表 `pekko_sync_cdc_group_ledger` + 裁剪围栏（Worker `MySQLCdcApplyEngine` 写入） | 目标业务行数据与 64 字节 SHA-256 批次幂等收据的**单库本地 ACID 原子提交** |
| **`J`（Journal / DurableState）** | 状态库单表持久化进度 `durable_state`（单表 `TableActor` 独占写入） | 单表独立生命周期相位（`SCANNING / REPLAYING / STREAMING`）与崩溃回扫游标 `deltaAfter` |
| **`L`（Shared Capture Log）** | 共享不可变捕获日志（`pekko_capture_log` 或 3 副本顺序段 WAL `pekko-wal`，Capture 写入 / Worker 推进消费水位） | 全局单调 `seq` 组织的事件组流、订阅链表指针 `prevSubscriptionSeq` 与日志淘汰安全下界 |
| **`D`（Debezium Source Offset）** | 源端 Binlog 捕获器位点确认表（`SharedMySQLCapture` 写入） | 源库物理 Binlog 已落入 `L` 且可安全释放的连续前缀确认位点（ACK） |

对于任意一批事件组 $g$，其在四个存储域上的持久化推进必须严格满足**单向因果偏序**：

$$\text{Commit}(T, g) \prec \text{Persist}(J, g) \prec \text{AdvanceConsumer}(L, g) \prec \text{AckSource}(D, g)$$

```mermaid
flowchart LR
    subgraph Upstream["源库与共享捕获面 (多表共享连接，零跨表等待)"]
        SRC["源 MySQL Binlog"] -->|"单连接解析与主键配对"| CAP["SharedMySQLCapture"]
        CAP -->|"1. 顺序落盘不可变帧 (seq)"| L["L: 共享捕获日志 / WAL"]
        L -.->|"4. 全订阅水位推进后释放"| D["D: 源端 Offset ACK"]
    end

    subgraph PerTable["单表独立 Actor 舱壁 (万表完全解耦，冷表 Passivate = 0 B Heap)"]
        L -->|"Artery 热推 (prevSubscriptionSeq) / 冷拉补齐"| TA["TableActor (单表状态机)"]
        TA -->|"2. 同事务落业务表 + 64B 收据"| T["T: 目标库 + group_ledger"]
        T -->|"确认成功后再推进"| J["J: 单表 DurableState (deltaAfter)"]
        J -->|"3. 异步上报单表消费水位"| L
    end
```

#### 崩溃安全不变式的严格证明
为什么演进顺序**必须**是 $T \prec J \prec L \prec D$，调换任意相邻两步都会酿成致命数据丢失？我们逐一检视相邻两域之间的 4 个崩溃切点：

| 崩溃切点 | 宕机瞬间四域持久水位关系 | 重启后的精确恢复推导 | 结论 |
| --- | --- | --- | --- |
| **切点 C1：`L` 已落盘，`D` 尚未 ACK** | $L \ge g > D$ | Capture 从旧位点 $D$ 重读源 Binlog，计算确定性 `source_key`（基于 `(file, pos, row)`）探测 `L` 发现帧已存在，幂等跳过不重复追加 | **零丢零重** |
| **切点 C2：`T` 提交返回前断链（`08S01 CommitUnknown`），`J` 未推进** | $T \in \{\text{已提交}, \text{已回滚}\},\ J < g$ | `TableActor` 重启后从旧游标 `J.deltaAfter` 重读 $g$ 再次提交目标库；若上次已提交，同事务 `group_ledger` 主键冲突 + 64B 摘要核验返回 `AlreadyCommitted`；若未提交则正常补写 | **确定性收敛** |
| **切点 C3：`T` 已提交，`J` 已持久化，`L` 消费水位未上报** | $T = J = g > L_{\text{consumer}}$ | 下游单表恢复时以 `J.deltaAfter` 为权威起点跳过 $g$，并在下一次批次完成后将 `L` 的消费水位一次性覆盖推进至最新值（单调最大值） | **零丢零重** |
| **反证：若错将顺序颠倒为 $J \prec T$** | $J = g > T$（`J` 先落盘，写 `T` 前进程 `kill -9`） | 重启后 `TableActor` 看到 `J.deltaAfter = g`，误以为 $g$ 已落入目标库，直接跳过 $g$ 从 $g+1$ 读取——**批次 $g$ 永久静默丢失！** | **违反 Safety** |

数学归纳一目了然：只要始终维持水位单调不等式

$$\text{Watermark}(T) \ge \text{Watermark}(J) \ge \text{Watermark}(L_{\text{consumer}}) \ge \text{Watermark}(L_{\text{purge\_floor}})$$

那么任何时刻的进程崩溃、网络分区或节点漂移，都只会造成“下游已经落地但上游尚未记账”的**向后滞后（Lag）**，而绝不可能出现“上游已放行但下游未落地”的**空洞（Hole）**；重启重放滞后区间时，由 `T` 域的同事务幂等收据精确吸收全部重复，系统无需任何跨节点全局协调即可自愈至严格一致态。

### 3.2 零跨表协调如何线性扩展至万表？

在 `L -> TableActor` 的分发通路上，为了同时消除“万表高频轮询元数据库”与“分布式协调锁”的开销，Pekko CDC 为每个表订阅在共享日志 `L` 中维护一条逻辑单向链表：每条帧除了全局单调序号 `seq`，还携带同一订阅上一条帧的序号 `prevSubscriptionSeq`。消费端 `CaptureBatchStage` 仅凭本地内存变量 `expectedSeq` 即可完成无锁双路衔接：

```scala
final class SubscriptionFastPathTracker(private var expectedSeq: Long, private var activeSchemaId: String) {
  private val pushBuffer = scala.collection.mutable.Queue.empty[CapturedFrame]
  sealed trait PollDecision
  case class FastPathBatch(frames: Vector[CapturedFrame]) extends PollDecision
  case class FallbackToLog(fromExclusiveSeq: Long)        extends PollDecision
  case object Idle                                        extends PollDecision

  def onPushedFrame(frame: CapturedFrame): Unit =
    if (frame.seq > expectedSeq) pushBuffer.enqueue(frame)

  def nextBatch(maxBatchSize: Int): PollDecision = {
    while (pushBuffer.nonEmpty && pushBuffer.head.seq <= expectedSeq) pushBuffer.dequeue()
    if (pushBuffer.isEmpty) return Idle

    val head = pushBuffer.head
    if (head.prevSubscriptionSeq != expectedSeq) {
      // 丢包/冷唤醒/分片漂移：零分布式锁，直接清空乱序缓冲回退读共享日志 L
      pushBuffer.clear()
      return FallbackToLog(expectedSeq)
    }

    val acc = Vector.newBuilder[CapturedFrame]
    var cursor = expectedSeq
    var count = 0
    while (pushBuffer.nonEmpty && count < maxBatchSize) {
      val next = pushBuffer.head
      if (next.prevSubscriptionSeq == cursor && next.schemaId == head.schemaId) {
        acc += pushBuffer.dequeue()
        cursor = next.seq
        count += 1
      } else return FastPathBatch(acc.result())
    }
    FastPathBatch(acc.result())
  }
}
```

这套机制释放了三个惊人的扩展红利：
1. **故障完全舱壁化**：第 7,777 张表的目标表死锁或 schema 异常，只会让该表对应的 `TableActor` 进入独立指数退避或 `PAUSED` 状态，其余 9,999 张表的吞吐、延迟与恢复轨迹**零抖动**；
2. **冷表零堆内存驻留（Passivation）**：当某张 SaaS 租户表连续数分钟无写入时，`ClusterSharding` 自动将其 `TableActor` 从 JVM 堆中钝化清退（堆占用归零）；一旦源库对该表产生新变更，Capture 的直推消息会自动按需将其唤醒，实现“有限内存承载数万稀疏表”；
3. **单表独立运维**：单表暂停、单表全量重拉（Resync 换代）、单表在线加列（DDL 切批演进）全部精确限定在单表 `TableActor` 内部，零全局停顿。

### 3.3 精确的能力边界：它刻意放弃了什么？

任何诚实的架构分析都必须用红笔标出协议的放弃边界。无全局 Barrier 的局部因果序协议**刻意放弃了“跨表瞬时全局原子视图（Cross-Table Atomic Snapshot）”**：

> **反例推演**：假设源库在一个本地 ACID 事务 $T_x$ 中同时执行了：
> `UPDATE accounts SET balance = balance - 100 WHERE id = 'A'`（表 1）和
> `INSERT INTO ledger_entries(from_id, amount) VALUES ('A', 100)`（表 2）。
> 因为表 1 与表 2 由两个完全独立的 `TableActor` 异步应用到目标库，尽管两条记录在源库是原子提交的，但在目标库的某个 20ms 时间窗口内，下游查询极有可能观测到 **`accounts` 已经扣减了 100 元，而 `ledger_entries` 流水记录尚未落库**（跨表读撕裂）。

因此，如果你的下游核心诉求是**毫秒级跨多表强一致资金总额实时汇总（要求任意时刻查询 `SUM(accounts) + SUM(ledger) == const` 恒成立）**，或者需要**跨多条流做带精确水位对齐的流式 Join**，那么局部因果序协议就不适配——你必须回到基于全局 Barrier 的流计算引擎、单事务库内视图，或在查询侧引入跨表同切点校准。反之，对于整库异构复制、搜索/缓存物化、数仓 ODS 入湖与按租户隔离的业务同步，这种刻意放弃正是换取线性扩展万表的关键钥匙。

---

## 4 协议三：对象存储乐观并发控制 OCC（Apache Paimon / Iceberg）

当数据落入对象存储（S3 / OSS / RustFS / HDFS）上的湖仓表格式（Paimon / Iceberg / Delta）时，底层物理原语发生质变：**无原地随机修改**、**无行/表锁**、**S3 无原子目录 `rename`**。湖仓格式通过**自底向上不可变文件发布 + 乐观并发控制（OCC）+ 原子根指针交换**提供 **Snapshot Isolation**：

### 4.1 自底向上发布树与零锁快照读

```mermaid
flowchart TB
    PTR["Catalog 根指针 / snapshot-N+1 (原子 CAS 唯一临界区)"] --> SNAP["Snapshot JSON (500 B)<br/>schemaId / commitUser / commitIdentifier / baseManifestList / deltaManifestList"]
    SNAP --> ML["ManifestList (Avro)<br/>指向本次增量与历史 Manifest 文件列表"]
    ML --> M1["Manifest File (Avro)<br/>记录 ADD / DELETE 的数据文件清单与主键 Min/Max 统计"]
    M1 --> D1["DataFile 1 (Parquet/ORC, 不可变)<br/>Level 0 新写文件"]
    M1 --> D2["DataFile 2 (Parquet/ORC, 不可变)<br/>Level 5 压缩输出文件"]
    SNAP -.-> IDX["IndexManifest (可选)<br/>Deletion Vectors 桶级位图索引"]
```

提交严格**自底向上**：
1. **无锁重 I/O 准备**：依次写出不可变 `DataFile`、`Manifest`、`ManifestList` 与（可选）`IndexManifest`；根指针仍指旧快照，并发查询完全隔离、零脏读；
2. **毫秒级 CAS 发布**：所有底层文件就绪后，通过 `JdbcCatalogLock` / HMS 乐观锁或 S3 `PUT If-None-Match: *` 原子切换 `snapshot-(N+1)`，最后 500B 指针翻转瞬间令整批 GB 级数据原子可见。

### 4.2 `FileStoreCommitImpl` 冲突检测的两条数学不变量

当两个独立作业同时基于 `snapshot-N` 准备好提交（例如常驻流写作业提交 `APPEND`，同时后台独立 Compaction 作业提交 `COMPACT`），抢号失败的写者并不需要把辛苦生成的几百 MB Parquet 文件全扔掉重算，而是进入 **OCC Rebase 重试循环**。以 Apache Paimon `1.2.0` 的 `FileStoreCommitImpl` 为原型，其核心提交骨架如下：

```java
// 精简还原自 Apache Paimon FileStoreCommitImpl.tryCommit 乐观并发提交循环
public CommitResult commitWithOcc(ManifestCommittable committable, List<ManifestEntry> deltaChanges) {
    for (int retry = 1; retry <= commitMaxRetries; retry++) {
        Snapshot latest = snapshotManager.latestSnapshot();
        long nextId = (latest == null) ? 1L : latest.id() + 1;
        // 幂等去重：检查崩溃前同一 (commitUser, commitIdentifier) 是否已发布
        if (isAlreadyCommitted(latest, committable.user(), committable.identifier())) {
            return CommitResult.SKIPPED_IDEMPOTENT;
        }
        // 锁外校验删除存在性与 L>=1 键区间互斥，违规立即抛错中止
        List<SimpleFileEntry> baseFiles = readBaseEntries(latest, touchedPartitions(deltaChanges));
        noConflictsOrFail(baseFiles, deltaChanges);
        // 锁外上传增量 Manifest 与 ManifestList
        ManifestPublishArtifacts artifacts = writeDeltaManifests(latest, deltaChanges);
        // 唯一临界区：仅包裹 500B Snapshot 指针的原子发布
        boolean swapped = catalogLock.runWithLock(() ->
            snapshotManager.tryCommitSnapshotAtomic(nextId, buildSnapshot(nextId, artifacts))
        );
        if (swapped) return CommitResult.COMMITTED;
        // 抢号失败：清理临时清单，带抖动退避后基于最新快照自动 Rebase
        cleanUpTmpManifests(artifacts);
        backoffWithJitter(retry);
    }
    throw new RuntimeException("OCC retries exhausted: " + commitMaxRetries);
}
```

决定一次过期的并发提交究竟是“可以无损自动 Rebase”还是“必须当场熔断中止”的，是 `noConflictsOrFail` 校验的**两条硬性数学不变量**（详见本博 [Paimon 存储内核（四）](/2026/12/05/paimon-storage-4-occ-conflict-matrix/) 的实机源码验证）：

1. **不变量一：删除存在性（No Double-Delete）**
   设当前最新基线快照的存活文件集合为 $B$，待提交事务要标记删除的旧文件集合为 $\Delta^-$，新增文件集合为 $\Delta^+$，则必须满足：
   $$\forall f \in \Delta^-, \quad f \in B$$
   如果两个 Compaction 作业同时选中了同一批旧文件 $\{f_1, f_2, f_3\}$ 执行合并，先提交者已将它们移出 $B$；若系统放行后提交者把合并产物 $f_{\text{out}}'$ 写入快照，旧数据就会同时存在于两份合并文件中导致数据翻倍。因此一旦发现 $f \notin B$，必须立即抛出 `File deletion conflicts detected` 熔断中止。
2. **不变量二：高层 LSM 键区间严格互不重叠（Key-Range Disjointness for $L \ge 1$）**
   将合并后的新存活集 $B' = (B \setminus \Delta^-) \cup \Delta^+$ 按 `(partition, bucket, level)` 分组。对任意 $L \ge 1$ 的层级，按 `minKey` 排序后的任意相邻文件 $a, b$ 必须满足：
   $$\text{compare}(a.\text{maxKey},\ b.\text{minKey}) < 0$$
   而 `Level 0` 允许任意键区间重叠（查询时由 `SortMergeReader` 归并）。

### 4.3 湖仓并发冲突矩阵与 Deletion Vectors 潜伏陷阱

由这两条数学不变量，可直接推演出湖仓四大并发交错组合的精确行为矩阵：

| 并发交错组合（同分区同分桶） | 冲突检测结果 | 底层数理解释与工程警示 |
| --- | --- | --- |
| **流写 `L0 Append` $\parallel$ 流写 `L0 Append`** | **自动 Rebase 成功** | 两者均满足 $\Delta^- = \emptyset$ 且仅写 `L0`（不校验键区间），抢号失败后换新快照号直接成功 |
| **流写 `write-only (L0 Append)` $\parallel$ 单一外部 `COMPACT`** | **自动 Rebase 成功** | 流写只向 `L0` 做加法，不触碰 Compactor 要删的旧文件 $\Delta^-$，也不侵入 `L5` 键区间，读写/维护解耦得以成立 |
| **独立 `COMPACT 1` $\parallel$ 独立 `COMPACT 2`（重叠输入）** | **后者精确熔断中止** | 违反不变量一（$\exists f \in \Delta^-_2,\ f \notin B$），抛出 `Trying to delete file ... which is not previously added` |
| **开启 Deletion Vectors（DV）表上两写者并发局部 `COMPACT`** | **高危静默覆盖陷阱！** | 在 Paimon 1.2.0 等版本中，若数据文件删除集无交集，`noConflictsOrFail` 放行，但 `IndexManifestFileHandler$BucketedCombiner` 对同桶 DV 索引文件按桶键整体覆盖，后提交者基于旧快照生成的 DV 位图可能静默覆写掉先提交者的删除标记，导致已删旧行“复活”！ |

**工程红线**：OCC 仅在“冲突概率低、写者高度分散或写/压缩角色单一”时展现极高吞吐；一旦同一分区桶上存在多个高频流写同时做内嵌 Compaction，抢号失败引发的 **OCC 重试活锁（Livelock）** 和 DV 索引覆盖风险会迅速击穿 SLA——生产必须严格实行 **`write-only` 流写 + 单一独立 Compactor** 的写维护解耦拓扑。

---

## 5 协议四：Transactional Outbox + CDC 模式

离开数据同步与湖仓存储，回到日常业务微服务开发，最高频、也最容易藏雷的一致性漏洞就是**异构双写（Dual Write）**：业务服务在响应用户支付请求时，既要更新 MySQL 中的 `orders` 表，又要向 Kafka 发送一条 `OrderPaid` 领域事件通知库存、积分与物流系统。

### 5.1 为什么业务代码直接双写（DB + Kafka）在数学上无解？

无论先写 DB 再发 Kafka（提交 DB 后进程 `kill -9` 导致消息永不发出），还是在 DB 事务内先发 Kafka 再提交 DB（消息已发下游消费后 DB 死锁回滚，或发 MQ 遇 `SocketTimeoutException` 实际已落盘却误判回滚 DB），只要两个异构系统间没有分布式原子提交协议，**数据撕裂窗口在数学上永不闭合**：

```mermaid
sequenceDiagram
    participant App as "业务服务 Pod"
    participant DB as "OLTP MySQL"
    participant MQ as "Kafka Broker"

    Note over App,MQ: 反例 A: 先提交 DB，再发 Kafka
    App->>DB: "BEGIN; UPDATE orders SET status='PAID'; COMMIT;"
    DB-->>App: "COMMIT OK"
    Note over App: "此时 Pod OOM / 节点断电 / 网络超时!"
    App--xMQ: "OrderPaid 消息永远未发出 -> 钱扣了，库存与物流永远收不到通知!"

    Note over App,MQ: 反例 B: 在 DB 事务内先发 Kafka，再提交 DB
    App->>DB: "BEGIN; UPDATE orders SET status='PAID';"
    App->>MQ: "发送 OrderPaid 事件"
    MQ-->>App: "ACK OK (下游已开始扣库存发货!)"
    App->>DB: "COMMIT; -> 遭遇死锁/主库切换触发 ROLLBACK!"
    Note over DB,MQ: "订单在 DB 中仍是未支付，但下游已经发出了幽灵消息!"
```

即便是把“发 Kafka”放在 `COMMIT` 之前并捕获异常手动回滚，也挡不住“Kafka 发送遭遇 `SocketTimeoutException`（实际 Broker 已落盘，客户端却以为失败而回滚 DB）”这一经典的 `CommitUnknown` 悖论。

### 5.2 Transactional Outbox 的降维本质

**Transactional Outbox（事务发件箱）**没有引入笨重的 XA 两阶段提交，而是用极简的工程智慧完成了一次维度坍缩：**把“跨 MySQL 与 Kafka 两个异构系统的分布式双写”，降维成“同一个 MySQL 实例内部的单机本地 ACID 事务”**。

首先在业务同库中建立一张精简的发件箱表（建议按日或按序列做 `RANGE` 分区以便 $O(1)$ `DROP PARTITION` 清理）：

```sql
CREATE TABLE tx_outbox_event (
    event_id        BIGINT UNSIGNED NOT NULL, -- 全局单调 ID (兼下游幂等键)
    aggregate_type  VARCHAR(64)     NOT NULL, -- 聚合根类型 (决定 Topic)
    aggregate_id    VARCHAR(64)     NOT NULL, -- 聚合根 ID (决定 Partition Key 保序)
    event_type      VARCHAR(64)     NOT NULL,
    aggregate_ver   BIGINT          NOT NULL, -- 乐观版本号 (防乱序覆盖)
    payload         JSON            NOT NULL,
    created_at      DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (event_id),
    KEY idx_created_at (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

BEGIN;
  UPDATE orders SET status = 'PAID', version = version + 1, updated_at = NOW(3)
   WHERE order_id = 10086 AND status = 'CREATED' AND version = 3;
  INSERT INTO tx_outbox_event (event_id, aggregate_type, aggregate_id, event_type, aggregate_ver, payload)
  VALUES (72839104421889, 'Order', '10086', 'OrderPaid', 4, '{"orderId":10086,"paidCents":29900,"version":4}');
COMMIT;
```

`COMMIT` 一旦落盘，业务表状态与发件箱事件同生共死；回滚则发件箱记录同步蒸发，绝不泄露幽灵事件；即便应用进程在 `COMMIT` 返回前 `kill -9`，事件已持久化待 Relay 异步投递。

### 5.3 Relay 路线生死对决：Polling Publisher vs Transaction Log Tailing（CDC）

事件落入 `tx_outbox_event` 后，如何将它搬运到 Kafka？工程上有两条主流路线，但第一条路线藏着一个极其隐蔽的数据丢失陷阱：

#### 陷阱重重的路线一：Polling Publisher（定时轮询表）
后台线程每隔几百毫秒扫描 `tx_outbox_event` 中未发送的行，发完 Kafka 后更新状态为 `SENT` 或推进偏移游标 `last_event_id`。除了会给 OLTP 主库带来持续的空轮询 CPU 消耗和二级索引锁争用外，按自增 ID 推进游标存在一个经典的 **MVCC 提交乱序空洞（Commit-Order Gap Bug）**：
1. 事务 $T_1$ 在 `t=0` 拿到自增 `event_id = 100`，因业务耗时较长，直到 `t=500ms` 才提交；
2. 事务 $T_2$ 在 `t=10ms` 拿到自增 `event_id = 101`，并在 `t=20ms` 迅速提交；
3. Polling Publisher 在 `t=100ms` 执行 `SELECT * FROM tx_outbox_event WHERE event_id > 99 ORDER BY event_id`：由于 $T_1$ 尚未提交，MVCC 快照只看到了 `event_id = 101`！
4. 轮询器发完 `101` 后把高水位游标推进到 `last_event_id = 101`——**当 $T_1$ 在 `t=500ms` 提交后，`event_id = 100` 永远掉在了游标身后，彻底静默丢失！**

即便改用 `status = 'PENDING'` 字段加 `SELECT ... FOR UPDATE SKIP LOCKED` 规避空洞，也会把表变成高频增删改热点，引发严重的 InnoDB 锁竞争、间隙锁死锁与大量回表 I/O。

#### 工业标准路线二：Transaction Log Tailing（Binlog / WAL CDC）
利用 Debezium 或 Pekko CDC 直接挂载读取源库 Binlog / WAL 日志（配合 `tx_outbox_event` 插入后可立即在同一事务内删行，或直接按天分区淘汰）：
- **天然按 Commit 顺序严格捕获**：MySQL `binlog_order_commits = 1` 保证事件严格按事务物理提交顺序写入 Binlog，彻底根绝 MVCC 自增 ID 空洞；
- **零业务库查询压力**：完全不向 OLTP 主库发任何轮询 `SELECT` 与状态回写 `UPDATE`，消除主库锁争用；
- **天然同聚合根因果保序**：以 `aggregate_id` 作为 Kafka Partition Key，同一个订单的 `OrderCreated -> OrderPaid -> OrderShipped` 全部严格按提交先后落入同一分区；
- **零膨胀技巧**：在 MySQL Binlog 模式下，甚至可以在同一个本地事务中 `INSERT INTO tx_outbox_event ...` 紧接着 `DELETE FROM tx_outbox_event WHERE event_id = ?`，CDC 只订阅 `INSERT` 事件——这样 `tx_outbox_event` 表体积永远保持为 **0 行**，连定期归档清理都省去了（注：需确保业务审计不需要在源库保留历史发件箱）。

### 5.4 Relay 幂等投递与下游消费契约

CDC 中继器提供的是 **At-Least-Once（至少一次）** 投递保证（若发出 Kafka 后、更新自身 Offset 前宕机，重启会重发同一条 `event_id`）。因此完整的 Outbox 闭环必须由下游消费者的**同事务去重表 + 聚合版本号校验**收口：

```java
@Transactional
public void handleOrderPaidEvent(OrderPaidEvent event) {
    // 1. 同事务乐观插入消费去重表（主键: consumer_group + event_id），重放零副作用跳过
    int inserted = jdbcTemplate.update(
        "INSERT IGNORE INTO consumer_inbox_dedup(consumer_group, event_id, processed_at) VALUES (?, ?, NOW(3))",
        "inventory-service", event.getEventId()
    );
    if (inserted == 0) return;

    // 2. 附加聚合版本号单调条件，防跨分区乱序覆写新状态
    jdbcTemplate.update(
        "UPDATE inventory_reservations SET state = 'CONFIRMED', last_agg_ver = ? " +
        "WHERE order_id = ? AND last_agg_ver < ?",
        event.getAggregateVer(), event.getOrderId(), event.getAggregateVer()
    );
}
```

到这里，我们用零 2PC、零分布式锁的纯本地事务组合，完成了从上游核心交易库到下游异步微服务集群的**因果保序 + 端到端精准一次**事件传播。

---

## 6 八维工程选型决策矩阵与经典生产反例

把前面四套协议摊在同一张工程坐标系里，用 8 个生产评审最核心的硬指标逐一横评：

| 评估维度 | 1. 全局 Barrier（Apache Flink） | 2. 局部因果序 $T \prec J \prec L \prec D$（Pekko CDC） | 3. 对象存储 OCC（Paimon / Iceberg） | 4. Transactional Outbox + CDC |
| --- | --- | --- | --- | --- |
| **1. 理论一致性锚点** | Global Consistent Cut（跨算子一致割集） | Per-Table Causal Consistency（单表严格因果序） | Single-Table Snapshot Isolation（表级快照隔离） | 单库本地 ACID + 跨服务 Causal Eventual Consistency |
| **2. 跨表原子性** | **强**（全作业拓扑对齐于同一 Checkpoint 割集） | **无**（刻意放弃跨表瞬时原子，仅保单表因果） | 单表快照原子（跨表需 Catalog 级多表事务） | 源库内多业务表强原子，跨下游服务最终一致 |
| **3. 单表故障隔离度** | **弱**（单表异常触发 Region 或全作业 Failover） | **极强**（单表独立 Actor 舱壁，零波及万表） | **中**（冲突局限于同表/同分区桶的并发写者） | **极强**（上游交易与下游消费者完全时空解耦） |
| **4. 背压与热点敏感度** | **高**（Aligned 阻塞雪崩；Unaligned 写放大） | **极低**（单表独立背压与冷热隔离，热点不传染） | **中**（高频小文件提交引发 Catalog 锁争用与重试） | **极低**（数据库 WAL + Kafka 分区天然削峰） |
| **5. 故障恢复物理半径** | 全作业（或 Pipelined Region）回滚至上次 Barrier | **单表最近一个未确认微批**（毫秒~秒级自愈） | 单次失败的 Snapshot 元数据重试（数据文件已落盘） | 单条未确认的 Outbox Binlog Offset |
| **6. 端到端可见延迟** | 秒级 ~ 分钟级（强绑定 Checkpoint 周期与 2PC） | **亚秒级 ~ 秒级**（微批本地提交即刻可见） | 秒级 ~ 分钟级（受对象存储可见性与合并节奏约束） | **几十毫秒 ~ 秒级**（流式 Log Tailing 直推） |
| **7. 横向扩展瓶颈点** | Checkpoint 元数据中心聚合与全局对齐尾延迟 | 源库 Binlog 单流解析带宽与目标库写入 IOPS | 单表 Catalog 根指针 CAS 串行提交 QPS 上限 | 业务库单表写入吞吐与 Kafka 分区并发度 |
| **8. 最佳工程适用场景** | 跨多流窗口 Join、全局状态聚合、实时数仓复杂 ETL | 万表整库实时异构复制、SaaS 多租户低成本常驻同步 | 流批一体湖仓入湖、海量分析读、时间旅行与审计 | 微服务核心交易域事件发布、彻底消灭 DB+MQ 双写 |

### 6.1 三个高发生产选型反例复盘

1. **反例一：单个 Flink 巨无霸作业硬扛 8,000 张 SaaS 分库分表**
   - **症状与根因**：8,000 张租户表共用同一全局 Barrier，任意租户临时 DDL 或归档表死锁即触发全作业 Failover，重启积压又引爆 Aligned Checkpoint 超时死循环。本质是为不需要的跨租户全局割集支付了爆炸故障半径。
   - **修正**：切换为单表独立生命周期与四域局部因果序引擎（如 Pekko CDC），冷表钝化出堆、故障严格舱壁化。
2. **反例二：跨表强一致实时风控 Join 误选无 Barrier 单表异步复制**
   - **症状与根因**：`orders` 与 `risk_rules_hit` 独立异步同步至下游做实时 `LEFT JOIN`，因局部因果序不保跨表齐步可见，风控明细滞后 80ms 导致漏判放行高危交易。
   - **修正**：上游改用 Transactional Outbox 将订单+风控打包为单一自包含领域事件原子发布，或在 Flink 中基于 Watermark 做双流 Interval Join。
3. **反例三：开启 Deletion Vectors 的 Paimon 表多作业并发内嵌 Compaction**
   - **症状与根因**：3 个流作业并发写同一 DV 表且各自触发局部压缩，因 `IndexManifest` 桶级覆盖丢失并发 DV 位图更新，已删除历史订单静默“复活”。
   - **修正**：严格实行写维护分离——流写全部开启 `'write-only' = 'true'`，全表仅部署唯一独立 Compactor。

---

## 7 生产一致性架构评审 Checklist

- [ ] **最小不变式边界是否明确？** 业务依赖的是单主键因果序、单表快照隔离还是跨表全局割集？严禁为多余全局割集买单。
- [ ] **协调半径与故障爆炸半径是否匹配？** 单表异常、慢查询或 DDL 演进时，最坏波及 1 张表、1 个分片还是全集群？
- [ ] **无事务双写是否 100% 清零？** 凡“改 DB + 发 MQ / 清缓存”一律改为 Transactional Outbox + Log Tailing CDC（禁用存在 MVCC 空洞的自增 ID 轮询）。
- [ ] **湖仓 OCC 写者拓扑是否受控？** Paimon / Iceberg 是否隔离了 `write-only` 流写与单一 Compactor，并监控 `commit.retry.count`？
- [ ] **契约放弃项是否明示下游？** 采用局部因果序时，必须明确声明跨表异步读撕裂窗口。

---

## 小结

一致性工程的核心不是生搬最强理论，而是**看清每种协议的协调半径，精准匹配业务最小不变式，把多余的全局等待与故障耦合面彻底削平**。厘清四大协议边界后，下一篇直击分布式同步最深的水区——面对 `COMMIT` 断网灰区，如何做到真正的精准一次？见[第二篇：精准一次（Exactly-Once）的数学与工程真相](/2026/12/15/dist-sys-2-exactly-once-and-idempotency/)。
