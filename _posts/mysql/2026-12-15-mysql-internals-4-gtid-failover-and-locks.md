---
layout: post
title: "MySQL 复制内核精讲（四）：GTID 集合演算、主从切换边界与 InnoDB 锁体系排障"
description: "对比 File/Position 与 GTID 集合演算机制，定位 Error 1236 位点丢失根因，剖析半同步复制（After-Sync vs After-Commit）在主从切换时的 CDC 防丢防重边界，系统梳理 InnoDB 行锁矩阵与 MDL 阻塞链现场排障 SQL。"
permalink: "/2026/12/15/mysql-internals-4-gtid-failover-and-locks/"
keywords: MySQL, GTID, Error 1236, Semi-Sync, After-Sync, InnoDB Lock, Next-Key Lock, MDL, performance_schema
categories: [MySQL]
tags: [MySQL, InnoDB, Binlog, CDC, GTID, Lock]
mermaid: true
math: true
last_modified_at: 2026-12-15
---

生产环境中，单节点 MySQL 几乎不存在——核心业务永远运行在一主多从、Orchestrator 自动托管或 MGR（MySQL Group Replication）的高可用拓扑之下。一旦遭遇 **主库故障切主（Failover）** 或 **高并发写热点叠加 DDL 变更**，两类足以触发 P0 级告警的棘手事故便会接踵而至：

1. **复制与同步边界撕裂**：从库或实时 CDC 链路突然抛出 `Error 1236`，切主后出现静默丢数据、双写分叉，甚至下游数仓与缓存写入了主库根本未曾持久化的“幽灵事务”；
2. **锁等待雪崩与死锁风暴**：业务接口大面积超时，连接池数秒内打满，背后要么是 InnoDB 行锁矩阵中隐蔽的 Gap Lock / Insert Intention Lock 循环等待，要么是 Server 层 Metadata Lock（MDL）的排他队列把整张表的正常 `SELECT` 全部卡死。

前一篇我们逐字节拆解了 Binlog ROW 线协议与流式解码；本篇我们直面高可用复制与高并发加锁这两座大山——用严谨的 **GTID 集合代数**、**半同步 2PC 可见性证明**、**InnoDB 锁矩阵推演** 与 **生产一键排障 SQL 工具箱**，把故障根因与实战防线一次打透。

---

## 1 File/Position 位点为何在切主时彻底失效 vs GTID 集合代数

### 1.1 传统 `File/Position` 的物理耦合死穴

在 MySQL 5.6 引入 GTID 之前，主从复制与早期 CDC（如旧版 Canal、Maxwell）全部依赖物理二元组 `(binlog_file, position)`（例如 `mysql-bin.000124:884210`）来定位消费进度。这套机制在单主稳定运行时看似简洁，一旦发生主从切换便立刻崩盘，根源在于 **`File` 与 `Position` 只是单台 MySQL 实例的局部磁盘物理偏移，在集群拓扑内毫无全局语义**：

- **文件序号与切分点完全独立**：原主库的 `mysql-bin.000124` 对应新主（原从库）本地可能是 `mysql-bin.000087`。从库重启、手动 `FLUSH BINARY LOGS`、或是 `max_binlog_size` 触发轮转的时机与主库截然不同，两台机器的字节偏移量不可能对齐；
- **并行复制乱序落盘**：开启基于 `WRITESET` 或 `LOGICAL_CLOCK` 的多线程复制（MTS）后，即使不配置 `replica_preserve_commit_order=ON`，从库重放无冲突事务的提交顺序也可能与主库不同，导致新主本地 Binlog 的字节布局被彻底重排；
- **事件头与辅助事件字节差异**：`ROTATE_EVENT`、`FORMAT_DESCRIPTION_EVENT`、心跳事件乃至不同版本的 `server_id` 与校验和配置，都会让相同逻辑事务在两台机器上的偏移彻底错位。

因此，基于 `File/Position` 的传统拓扑在切主时，运维或 CDC 只能退化为两套充满风险的土办法：要么停写对齐位点后人工反查时间窗口再强行指定新文件偏移（极易漏数或重放），要么直接放弃增量重跑全量快照。

### 1.2 GTID 的数据结构与生命周期

**GTID（Global Transaction Identifier）** 为整个复制拓扑内每一笔提交的事务分配了全球唯一、与物理存储彻底解耦的逻辑身份证：

$$\text{GTID} = \text{source\_id} : \text{transaction\_id}$$

- **`source_id`**：最初产生该事务的源 MySQL 实例的 128 位 `server_uuid`（首次启动时生成并持久化于数据目录的 `auto.cnf` 中，克隆虚拟机/镜像建从库时若忘记删除 `auto.cnf` 导致 UUID 撞车，复制会直接拒绝启动）；
- **`transaction_id`（简称 `GNO`）**：该 `source_id` 上从 `1` 开始单调递增的 64 位整型序列号（上限 $2^{63}-1$）。连续的事务编号在集合表示中会自动压缩为区间，例如 `3E11FA47-71CA-11E1-9E33-C80AA9429562:1-1024:1026-2048`（其中缺失的 `1025` 即为一个 GTID 空洞）。

在 MySQL 内核中，一个事务的 GTID 生命周期严格绑定在会话变量 `@@SESSION.GTID_NEXT` 与 2PC 提交链路之上：

1. **普通业务写入（`GTID_NEXT = 'AUTOMATIC'`）**：事务执行期间并不急于抢占编号，避免长事务或最终 `ROLLBACK` 的事务造成大量 GNO 空洞；直到进入 `MYSQL_BIN_LOG::ordered_commit` 的 Flush 阶段，确认事务必将落盘 Binlog 时，才由 `Gtid_state::generate_automatic_gtid()` 原子分配最小可用 `GNO`，生成一条 `GTID_LOG_EVENT` 置于该事务所有 Row Event 之前，并携带 `last_committed`、`sequence_number`（供从库 Logical Clock 并行回放）以及 MySQL 8.0 新增的 `original_commit_timestamp`（微秒级原始提交时间，用于精准衡量跨多级从库的端到端复制延迟）；
2. **从库重放（`GTID_NEXT = 'uuid:gno'`）**：从库 SQL Applier 线程解析主库传来的 `GTID_LOG_EVENT` 后，显式将当前会话的 `GTID_NEXT` 设为原事务 GTID。这样即使经过 A → B → C 三级级联复制，该事务的 `source_id:gno` 始终保持源主库的原始标识不变，实现天然幂等防重放——**任何实例若发现 `GTID_NEXT` 已存在于本地 `gtid_executed` 中，会直接静默跳过该事务**。

### 1.3 四大 GTID 集合变量与集合代数演算

要彻底驾驭 GTID，必须把 MySQL 节点维护的四个核心集合变量放到同一套集合代数坐标系里审视：

| 集合符号 | MySQL 变量 / 状态来源 | 精确内核语义 | 持久化与更新时机 |
| --- | --- | --- | --- |
| $G_{\text{exec}}$ | `@@GLOBAL.gtid_executed` | 本机已经**执行并提交完毕**的全部 GTID 集合 | 实时更新内存；Binlog 轮转或后台压缩线程异步写入 `mysql.gtid_executed` 表（关闭 Binlog 时随事务原子写入该表） |
| $G_{\text{purged}}$ | `@@GLOBAL.gtid_purged` | 本机曾执行过、但对应 Binlog 文件**已被删除清理**的 GTID 集合 | 写入当前最早活跃 Binlog 文件的 `PREVIOUS_GTIDS_LOG_EVENT` 中，重启时自动恢复 |
| $G_{\text{owned}}$ | `@@GLOBAL.gtid_owned` | 当前正在执行、尚未最终提交的活跃事务**独占持有**的 GTID 集合（格式为 `uuid:gno#thread_id`） | 纯内存锁保护，防止多个并发 SQL Applier 线程同时应用同一个 GTID |
| $G_{\text{recv}}$ | `SHOW REPLICA STATUS` 中的 `Retrieved_Gtid_Set`（`performance_schema.replication_connection_status`） | 从库 I/O 线程已从上游拉取并落盘到 **Relay Log** 的 GTID 集合 | I/O 线程每写入一个 `GTID_LOG_EVENT` 到 Relay Log 即更新 |

在这四个集合之间，任何健康运行的 MySQL 实例都严格满足三条集合不变量：

1. **清理子集不变量**：
   $$G_{\text{purged}} \subseteq G_{\text{exec}}$$
   磁盘上尚未被清理的活跃 Binlog 文件所覆盖的完整事务集合，恰好等于两者的差集：
   $$G_{\text{binlog}} = G_{\text{exec}} \setminus G_{\text{purged}}$$
2. **互斥执行不变量**：
   $$G_{\text{owned}} \cap G_{\text{exec}} = \emptyset$$
   一旦事务提交，其 GTID 会原子地从 $G_{\text{owned}}$ 移入 $G_{\text{exec}}$；若事务回滚，则直接从 $G_{\text{owned}}$ 释放，绝不污染 $G_{\text{exec}}$。
3. **从库回放积压差集**：
   $$G_{\text{backlog}} = G_{\text{recv}} \setminus G_{\text{exec}}$$
   该差集精确刻画了“已落盘到从库 Relay Log、但尚未被 SQL 线程回放进 InnoDB”的积压事务集合。**在优雅主从切换（Switchover）前，必须确认目标新主的 $G_{\text{backlog}} = \emptyset$（且 I/O 线程已追平老主），才能保证零数据丢失。**

当一台从库或 CDC 客户端携带自己已消费/已落盘的位点集合 $G_{\text{client}}$（从库传的是 $G_{\text{exec}}^{\text{replica}} \cup G_{\text{recv}}^{\text{replica}}$，CDC 客户端传的是自身持久化 Checkpoint 中的 `gtid_set`），向新主发起 `COM_BINLOG_DUMP_GTID (0x1e)` 握手请求时，新主 `Binlog Dump` 线程立刻执行如下集合演算：

```mermaid
flowchart TD
    A["CDC / 从库发送 COM_BINLOG_DUMP_GTID<br/>携带已消费集合 G_client"] --> B["新主读取本地 G_exec 与 G_purged"]
    B --> C["计算缺失集合<br/>G_missing = G_exec - G_client"]
    C --> D{"校验交集<br/>G_missing ∩ G_purged == ∅ ?"}
    D -->|"非空 (存在已清理事务)"| E["立即拒连并抛出<br/>Error 1236: master purged required binary logs"]
    D -->|"为空 (全部缺失事务仍在磁盘)"| F["倒序扫描各 Binlog 文件头<br/>PREVIOUS_GTIDS_LOG_EVENT"]
    F --> G["找到第一个满足<br/>Prev_Gtids ⊆ G_client 的最早 Binlog 文件"]
    G --> H["从该文件头正向遍历事件流<br/>跳过 GTID ∈ G_client 的事务"]
    H --> I["按序推送所有 GTID ∈ G_missing 的事件<br/>切主全程零重复、零漏数"]
```

留意图中最精妙的**倒序定位算法**（源码位于 `MYSQL_BIN_LOG::find_first_log_not_in_gtid_set`）：

- 每个 Binlog 文件开头都自带一个 `PREVIOUS_GTIDS_LOG_EVENT`，记录**在此文件创建之前**所有历史 Binlog 文件里已经包含的 GTID 总集（记为 $P_k$）。
- Dump 线程并不是从最老的文件开始傻傻地全量扫描，而是**从最新的 Binlog 文件往前倒序检查每个文件头的 $P_k$**：只要发现某个文件 $F_k$ 满足 $P_k \subseteq G_{\text{client}}$，就说明在 $F_k$ 之前的所有历史事务客户端全都已经拥有了！于是 Dump 线程直接定位到文件 $F_k$ 的起始偏移，开始正向读取：遇到事务的 GTID 在 $G_{\text{client}}$ 中就跳过（连 `TableMap` 和 `Rows` 一并跳过，只推 `Heartbeat` 保持活性），不在 $G_{\text{client}}$ 中的则原样发送给客户端。
- 即使新主与老主的 Binlog 文件名、偏移量、甚至事务物理排列顺序完全不同，只要集合条件 $G_{\text{missing}} \cap G_{\text{purged}} = \emptyset$ 成立，切主后的位点续传便在数学上严格闭合！

### 1.4 精确推导 `Error 1236` 四大诱因与空洞恢复安全边界

一旦线上报出臭名昭著的 `Error 1236 (ER_MASTER_FATAL_ERROR_READING_BINLOG)`，绝不要盲目 `RESET MASTER` 或强行跳过，而应先用 MySQL 内置的集合函数 `GTID_SUBTRACT(setA, setB)` 与 `GTID_SUBSET(setA, setB)` 精准定性。

#### `Error 1236` 的四大生产诱因

| 触发场景 | 集合数学表征 | 典型现场症状与根因 |
| --- | --- | --- |
| **1. Binlog 过期清理过激** | $(G_{\text{exec}}^{\text{M}} \setminus G_{\text{client}}) \cap G_{\text{purged}}^{\text{M}} \neq \emptyset$ | CDC 停机修复或周末积压超过 `binlog_expire_logs_seconds`，主库自动清理旧日志；最常见的 `Cannot replicate because the master purged required binary logs` |
| **2. 新主未开 `log_replica_updates`** | 新主 $G_{\text{exec}}^{\text{M}}$ 含事务，但本地未写入 Binlog，重启/切主时 $G_{\text{purged}}^{\text{M}}$ 被迫抬升覆盖缺失段 | MySQL 5.7 默认关闭 `log_slave_updates`（8.0 默认开启）。从库执行了老主事务却不写自己的 Binlog，升级为新主后，其他从库或 CDC 来拉取历史事务直接触发 1236 |
| **3. 误操作 `RESET MASTER` / 磁盘坏块** | 主库 $G_{\text{exec}}^{\text{M}}$ 归零或截断，$G_{\text{client}}$ 反超主库 | 运维在新主误执行 `RESET MASTER` 清空位点，或磁盘满导致 Binlog 末尾半截事件 CRC32 校验失败 |
| **4. 幽灵事务（Errant Transaction）** | $G_{\text{client}} \setminus G_{\text{exec}}^{\text{M}} \neq \emptyset$ | 曾在从库本地执行过写操作（忘记开 `super_read_only=ON`），或旧主切主时发生局部双写；一旦反向同步或新旧主互切，就会触发 1236 或主键冲突 `Error 1062` |

#### 诊断 SQL：秒级定位缺失集合与幽灵事务

在接管故障前，第一时间在**新主**上代入客户端（或从库）的 GTID 集合执行集合运算：

```sql
-- 1. 查看新主当前的 executed 与 purged 集合
SELECT @@GLOBAL.gtid_executed AS master_exec,
       @@GLOBAL.gtid_purged   AS master_purged;

-- 2. 计算客户端落后于新主的缺失集合 G_missing
SET @client_gtid = '3e11fa47-71ca-11e1-9e33-c80aa9429562:1-10000';
SELECT GTID_SUBTRACT(@@GLOBAL.gtid_executed, @client_gtid) AS g_missing;

-- 3. 精确找出落入 purged 禁区的“不可恢复空洞”：G_missing ∩ G_purged
-- 集合恒等式：A ∩ B = A \ (A \ B)
SELECT GTID_SUBTRACT(
           GTID_SUBTRACT(@@GLOBAL.gtid_executed, @client_gtid),
           GTID_SUBTRACT(
               GTID_SUBTRACT(@@GLOBAL.gtid_executed, @client_gtid),
               @@GLOBAL.gtid_purged
           )
       ) AS purged_gap_causing_1236;

-- 4. 检测客户端/从库是否携带了新主根本不存在的“幽灵事务”：G_client \ G_exec
SELECT GTID_SUBTRACT(@client_gtid, @@GLOBAL.gtid_executed) AS errant_transactions;
```

#### `SET GLOBAL gtid_purged` 与空事务注入的安全边界

面对 `Error 1236` 或幽灵事务，DBA 工具箱里常出现两把“手术刀”——**操作 `gtid_purged`** 与 **空事务注入（Empty Transaction Injection）**，但两者都有极其严格的**安全红线**：

1. **`SET GLOBAL gtid_purged` 的两种模式与红线**：
   - **全量覆盖赋值（`SET GLOBAL gtid_purged = 'uuid:1-1000'`）**：仅允许在实例的 **`gtid_executed` 与 `gtid_purged` 均为空** 时执行（即刚初始化的空从库导入逻辑/物理备份的场景，如 `mysqldump --set-gtid-purged=ON` 或 XtraBackup 读取 `xtrabackup_binlog_info` 后重放位点）。它会同时把该集合写入 `gtid_executed` 和 `gtid_purged`；
   - **MySQL 8.0 追加语法（`SET GLOBAL gtid_purged = '+uuid:1001-1005'`）**：允许在非空实例上向 `gtid_purged` 追加**与当前 `gtid_executed` 完全不相交**的新区间。常用于从库多源合并或逻辑导入额外分片数据；
   - **绝对红线**：绝不能仅仅为了消除 `Error 1236` 就把客户端漏消费的真实业务区间手动塞进 CDC 位点或 `gtid_purged`！这无异于闭着眼睛把真实业务订单丢进黑洞。**一旦确认 `purged_gap_causing_1236` 非空且对应 Binlog 无归档备份可回溯，唯一保证数据一致性的正道是重做受影响表的快照（或利用归档 Binlog 离线补数）。**

2. **空事务注入（Empty Transaction Injection）的安全边界**：
   当确认从库上存在一条**确认无业务危害的幽灵事务**（例如运维误在从库建了一个临时测试表后又删掉，产生了 `replica_uuid:1`，或者某条仅做无关 DDL 的毒药事务需要定向跳过）时，可以在**新主**（或跳过方）执行空事务注入，使全集群的 `gtid_executed` 对齐：

   ```sql
   -- 仅在严格核实该 GTID 不会破坏数据一致性时执行！
   SET SESSION GTID_NEXT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee:1';
   BEGIN;
   COMMIT;
   SET SESSION GTID_NEXT = 'AUTOMATIC';
   ```

   **为什么严禁对未知业务事务盲目注入空事务？**
   在 `binlog_format=ROW` 下，表数据是一个连续的状态机。如果你为了“赶紧恢复复制”强行用空事务跳过了一条 `INSERT id=100` 的事务，表面上从库瞬间恢复 `Running`，但 10 分钟后主库执行 `UPDATE ... WHERE id=100`，从库找不到这行记录，立刻爆出 `Error 1032 (HA_ERR_KEY_NOT_FOUND)`；更可怕的是如果跳过的是某条 `UPDATE balance = balance - 100`，从库不会报错，但**主从账务从此永久静默漂移**，直到月底对账炸雷！因此，空事务注入前必须通过 `mysqlbinlog --include-gtids='...'` 完整审阅原事务的每一行变更，确认其确实为冗余/无害变更，或已通过独立修复 SQL 人工对齐了目标行状态。

---

## 2 半同步复制（`AFTER_SYNC` vs `AFTER_COMMIT`）与切主防丢边界

GTID 解决了“切主后位点怎么对齐”的定位问题，但并没有回答一个更根本的分布式系统问题：**主库突然断电宕机那一毫秒，客户端收到“成功”的事务一定在新主上吗？CDC 已经发给 Kafka 的事务一定不会被新主回滚掉吗？**

要回答这两个问题，必须把异步复制、半同步复制的两种等待点（`rpl_semi_sync_source_wait_point`，5.7 名为 `rpl_semi_sync_master_wait_point`）放到第二篇讲过的 **内部 XA 两阶段提交（2PC）** 轴线上逐帧解剖。

### 2.1 `AFTER_COMMIT` 与 `AFTER_SYNC` 的内核级防幻读证明

回忆一条 InnoDB 事务提交的三个核心步骤：① **InnoDB Prepare**（Redo 刷盘，锁仍持有，对其他会话不可见）→ ② **Binlog Flush & Sync**（`sync_binlog=1` 落盘，更新 `binlog_end_pos` 并唤醒 Dump 线程）→ ③ **InnoDB Commit**（写入 Commit 标记，释放行锁，MVCC 对其他会话立即可见，返回客户端 `OK`）。

半同步复制的两种模式，分水岭就在于**“主库阻塞等待至少一台从库写完 Relay Log 并返回 ACK”的拦截点放在第 ② 步和第 ③ 步之间，还是放在第 ③ 步之后**：

```mermaid
sequenceDiagram
    autonumber
    participant ClientA as "写会话 A (事务 T1)"
    participant ClientB as "并发读会话 B"
    participant Master as "MySQL 主库 (InnoDB + Binlog)"
    participant Slave as "从库 (I/O Thread + Relay Log)"

    Note over ClientA,Slave: "=== 模式一: AFTER_COMMIT (MySQL 5.6 默认 / 存在幻读与丢数) ==="
    ClientA->>Master: "COMMIT (T1)"
    Master->>Master: "1. InnoDB Prepare + 2. Binlog Sync"
    Master->>Master: "3. InnoDB Commit (提前释放锁, T1 对外可见!)"
    Master->>Slave: "Dump 线程推送 T1 Binlog"
    ClientB->>Master: "SELECT 读到 T1 已提交结果! (触发下游发券/扣款)"
    Note right of Master: "💥 此刻主库断电! 从库未收到 T1!"
    Note over ClientB,Slave: "灾难: 外部世界已观测到 T1 生效, 但新主上 T1 彻底蒸发!"

    Note over ClientA,Slave: "=== 模式二: AFTER_SYNC (MySQL 5.7/8.0 默认 / Lossless 无损复制) ==="
    ClientA->>Master: "COMMIT (T2)"
    Master->>Master: "1. InnoDB Prepare + 2. Binlog Sync"
    Master->>Slave: "Dump 线程推送 T2 Binlog"
    Note over Master: "阻塞挂起! InnoDB 尚未 Commit, T2 对会话 B 不可见!"
    ClientB->>Master: "SELECT 走 MVCC 只能看到旧版本, 绝无幻读"
    Slave->>Slave: "写入并落盘 Relay Log"
    Slave-->>Master: "返回 Semi-Sync ACK"
    Master->>Master: "3. 执行 InnoDB Commit, 释放锁"
    Master-->>ClientA: "返回客户端 COMMIT OK"
```

我们可以对 **`AFTER_SYNC` 的无损与防幻读性质** 做出严格的边界证明：

- **性质一（防已确认提交丢失）**：在 `AFTER_SYNC` 下，只要 `Client A` 收到了主库返回的 `COMMIT OK`，必然意味着主库在执行步骤 3 之前已经收到了至少 `rpl_semi_sync_source_wait_for_slave_count` 台从库的 Relay Log 落盘 ACK。假设新主从已收到 ACK 的从库中选出（Orchestrator / MHA / 人工选位点最新的从库），则该事务 $T_2$ **必然存在于新主上**，实现主库单点宕机下的 `RPO = 0`；
- **性质二（防外部幻读 / 幽灵提交）**：假设主库在等待从库 ACK 期间断电。由于 InnoDB 尚未执行步骤 3（Commit），$T_2$ 的 `DB_TRX_ID` 仍处于活跃事务列表（`ReadView.m_ids`）中，**主库上的任何其他并发会话（哪怕隔离级别是 `READ COMMITTED`）都不可能读到 $T_2$ 的修改！**
  - 若此时从库确实没收到 $T_2$，新主提升后没有 $T_2$，老主 `Client A` 收到的是连接断开/超时异常（而非 `OK`），整个系统对外界完全一致，零幻读；
  - 若此时从库已经收到了 $T_2$ 但 ACK 丢在半路，新主提升后重放了 $T_2$，老主 `Client A` 虽收到连接断开（落入 `CommitUnknown` 灰区，见第五篇深坑三），但只需反查新主即可确认 $T_2$ 已持久化，同样不存在“先看见生效、后凭空消失”的逻辑悖论。

#### 警惕半同步静默退化（Degradation）

生产环境中无数标榜“用了半同步绝不丢数据”的集群，最终切主时还是丢了数秒事务，罪魁祸首往往是**半同步超时退化为异步复制**：

- 当从库网络抖动或全部宕机超过 `rpl_semi_sync_source_timeout`（默认 **10,000 ms**，即 10 秒），主库为了保可用性，会立刻把状态 `Rpl_semi_sync_source_status` 从 `ON` 切换为 `OFF`，退化为纯异步复制，期间所有提交都不再等 ACK！
- 另一个隐蔽参数是 `rpl_semi_sync_source_wait_no_slave`（默认 `ON`）：只要主库认为还有半同步从库连着就会等待超时；但若最后一个从库在主库重启后从未连上，设为 `OFF` 时会立刻退化。
- **生产强一致底线**：金融账务等强一致场景，要么调大 `rpl_semi_sync_source_timeout`（例如设为极大值宁可卡写也不降级，配合高可用探活切主），要么直接采用基于 Paxos 多数派共识的 **MGR（MySQL Group Replication）**；常规核心业务则必须对 `Rpl_semi_sync_source_status = OFF` 和 `Rpl_semi_sync_source_no_tx`（未走半同步的事务计数）配置最高级别告警！

### 2.2 MGR 与 Orchestrator 切主时 CDC 面临的三大真实边界

哪怕底层开启了 `AFTER_SYNC` 半同步甚至部署了 MGR，只要架构里接入了实时 CDC（Debezium / Flink CDC / Pekko CDC），主从切换那一瞬间依然潜伏着三个极难察觉的“数据撕裂陷阱”：

#### 边界一：脑裂双写分叉（Split-Brain & Divergent GTID）

假设老主发生网络分区（与控制面失联，但部分应用机器仍能连上老主），Orchestrator 判定老主死亡并把从库提升为新主；如果老主未能及时被执行 `SET GLOBAL super_read_only = ON` 或网络隔离（Fencing / STONITH），在长达几秒的“双主窗口”内：
- 老主继续写入并提交了事务 $U_{\text{old}}:5001$，直连老主的 CDC 在断连前的最后一毫秒恰巧把 $U_{\text{old}}:5001$ 消费并推给了 Kafka 与下游风控/数仓；
- 与此同时，新主已经开始写入 $U_{\text{new}}:1$，且新主永远不会包含 $U_{\text{old}}:5001$！

当 CDC 感知断连并重连到新主时，它携带的 $G_{\text{client}}$ 中包含 $U_{\text{old}}:5001$。注意：**新主在执行 $G_{\text{missing}} = G_{\text{exec}}^{\text{new}} \setminus G_{\text{client}}$ 时并不会报错**（因为 $U_{\text{old}}:5001$ 不在 $G_{\text{exec}}^{\text{new}}$ 里，差集运算直接忽略了它！），CDC 看似风平浪静地继续消费新主，**但下游已经永久混入了一条主库根本不存在的分叉脏数据！**

- **防线 1（MGR 单主共识）**：MGR 底层通过 XCom（变体 Paxos）协议要求每笔事务提交前必须经过集群**多数派（Majority）认证（Certify）**。发生网络分区时，落入少数派的老主无法凑齐多数派投票，写请求自动阻塞并最终被踢出集群进入 `super_read_only` 状态，从根源上消灭脑裂双写；
- **防线 2（CDC 切主分叉自检）**：在生产级自研 CDC（如 Pekko CDC）或切主钩子脚本中，每当 CDC 重连发现上游 `server_uuid` 发生变化时，应主动执行一次分叉校验：
  ```sql
  SELECT GTID_SUBTRACT('<cdc_checkpoint_gtid_set>', @@GLOBAL.gtid_executed) AS diverged_gtids;
  ```
  如果返回的 `diverged_gtids` **非空**，说明 CDC 曾消费过新主上不存在的幽灵/分叉事务！此时必须立即触发 P0 级告警甚至熔断暂停，交由对账修复流程回滚或重刷受影响主键，绝不能放任静默污染扩散。

#### 边界二：`AFTER_SYNC` 下直连主库 CDC 的“提前嗅探未提交事务”陷阱

这是一个连资深 DBA 都极容易忽略的内核细节：**在 `AFTER_SYNC` 模式下，如果 CDC 直接连在主库上，它有没有可能读到一笔最终在主库未完成 Commit、且也没有被新主收到的事务？**

答案是：**完全可能！** 回到 2.1 节的内核顺序：
1. 主库在执行完第 ② 步 **Binlog Sync** 之后，会立即调用 `MYSQL_BIN_LOG::update_binlog_end_pos()` 唤醒**所有**挂在主库上的 `Binlog Dump` 线程——不仅包括参与半同步选主的真实从库，也包括**伪装成普通异步从库的 CDC 客户端**！
2. 此时，主库事务线程正在苦等半同步从库的 ACK，InnoDB 尚未 Commit；
3. 如果恰巧 CDC 所在网络比半同步从库更快，CDC 先拿到了这条 Binlog 并迅速落盘下游；紧接着主库和半同步从库之间光纤中断、主库断电，而半同步从库根本没收到这条 Binlog，随后被提升为新主！
4. 结果：**主库 InnoDB 从未提交该事务，新主也没有该事务，但直连主库的 CDC 却把它发出去了！**

更进一步，如果主库发生崩溃重启（原主恢复），虽然 Binlog 已写盘（2PC 恢复时看到 Binlog 里有完整的 `XID_EVENT`，InnoDB 会把处于 `PREPARED` 状态的该事务**前滚提交**而不是回滚），但只要发生的是**主库永久宕机切从库**，且从库未收到该事件，这条事务就会成为切主截断的“孤儿事件”。

- **架构根治建议**：
  1. **首选方案**：将 CDC 挂载在**具备高可用能力且开启 `log_replica_updates=ON` 的专用同步从库**上（在 MGR 拓扑中挂载在健康的 Secondary 节点上，且配置 `binlog_transaction_dependency_tracking=WRITESET` 降低从库回放延迟）。从库只有通过半同步或 MGR 共识确认、并真正写入本地 Binlog 后才会推给 CDC，彻底规避主库未提交事务提前泄露，同时把 Binlog 读取的网络与 CPU 压力从主库剥离；
  2. **若因极低延迟要求必须直连主库**：务必启用 MGR（仅在 Paxos 多数派认证通过后才会写入主库 Binlog，杜绝孤儿事务）或配置 `rpl_semi_sync_source_wait_for_slave_count >= 1` 配合切主后的 `diverged_gtids` 审计校验。

#### 边界三：Orchestrator 优雅切换与故障强切的 CDC 位点对齐实战

在生产级 Orchestrator 托管拓扑中，一次标准的主从切换（Graceful Master Takeover）必须遵循严格的五步位点对齐协议，确保 CDC 零丢数、零报错、零人工介入：

1. **老主禁写与排空**：Orchestrator 向老主下发 `SET GLOBAL super_read_only = ON;`（并可选杀掉挂起的写事务），记录老主最终静态位点 $G_{\text{final}}^{\text{old}}$；
2. **候选新主追平**：等待候选新主的 `RETRIEVED_GTID_SET` 与 `gtid_executed` 完全覆盖 $G_{\text{final}}^{\text{old}}$（即 `GTID_SUBSET(G_final_old, new_master_exec) = 1` 且无 `Errant GTID`）；
3. **拓扑改指与 VIP 漂移**：其余从库执行 `CHANGE REPLICATION SOURCE TO ... SOURCE_AUTO_POSITION = 1` 指向新主，新主关闭 `super_read_only = OFF`，业务与 CDC VIP（或 ProxySQL / DNS）平滑漂移；
4. **CDC 断线重连与 GTID 续传**：老主主动断开旧连接后，CDC 进程触发重连，从本地状态后端（Kafka Offset Topic / Flink Checkpoint / Pekko Persistence）加载**最后一个已完整提交事务（收到 `XID_EVENT` 且成功落盘 Sink）** 对应的 `gtid_set`，向新主发起 `COM_BINLOG_DUMP_GTID`；
5. **幂等界定**：若切主前 CDC 消费了半个未收到 `XID_EVENT` 的事务，CDC 内存缓冲直接丢弃该半截事务，重连后新主会完整重推该事务；若最后一笔事务已写入 Sink 但 Checkpoint 未来得及持久化，新主重推一次该 GTID，由下游 Sink 基于主键的 `UPSERT` 幂等吸收，实现严格意义上的 **At-Least-Once 传输 + 端到端 Effectively-Once 语义**。

---

## 3 InnoDB 完整锁体系矩阵与生产死锁深度推演

切主故障决定数据会不会丢，而并发锁体系决定线上服务会不会在流量高峰期原地窒息。在 MySQL 8.0 中，锁分属于两个完全独立的层级：**InnoDB 存储引擎层（表级意向锁 + 行级索引锁 + 自增锁）** 与 **MySQL Server 层（全局锁 + 表锁 + Metadata Lock）**。这一节先彻底拆解 InnoDB 存储引擎层的完整锁矩阵。

### 3.1 表级意向锁（`IS` / `IX`）与兼容性矩阵

很多人初学 InnoDB 时不解：既然 InnoDB 支持行锁，为什么每次加行锁前还要在表级多加一个看似多余的 **意向共享锁（`IS`）** 或 **意向排他锁（`IX`）**？

答案在于 **O(1) 复杂度的表锁冲突判定**：假设事务 A 刚刚给 1 亿行大表的第 88,421,000 行加了排他行锁（`X`），此时事务 B 想对整张表加表级读锁（`LOCK TABLES t READ`，即表级 `S` 锁）。如果没有意向锁，事务 B 必须遍历整张表的内存锁哈希表检查是否有一亿分之一的行正在被锁！有了意向锁后：
- 事务 A 在给任意行加 `S` 锁前，必须先给表加 `IS` 锁；给任意行加 `X` 锁前，必须先给表加 `IX` 锁；
- 事务 B 来申请表级 `S` 锁时，只需在表头 O(1) 看一眼发现存在 `IX` 锁，立刻判定冲突并阻塞！

**核心铁律：`IS` 与 `IX` 之间永远彼此兼容！** 它们只会阻塞表级的 `S` / `X` 锁，绝不会阻塞其他事务对其他行的并发加锁。完整表级兼容矩阵如下：

| 已持有锁 \ 新申请锁 | `IS`（意向共享） | `IX`（意向排他） | `S`（表级共享） | `X`（表级排他） |
| --- | :---: | :---: | :---: | :---: |
| **`IS`** | 兼容 | 兼容 | 兼容 | **冲突** |
| **`IX`** | 兼容 | 兼容 | **冲突** | **冲突** |
| **`S`** | 兼容 | **冲突** | 兼容 | **冲突** |
| **`X`** | **冲突** | **冲突** | **冲突** | **冲突** |

### 3.2 行级锁四大家族与 `AUTO-INC` 自增锁机制

InnoDB 的“行锁”本质上是**加在 B+Tree 索引记录及其间隙上的锁**（如果没有可用索引，则会锁住聚簇索引的每一条记录及所有间隙，实质退化为全表锁死）。在 MySQL 8.0 的 `performance_schema.data_locks` 表中，我们可以直接通过 `LOCK_MODE` 字段观察到它们的底层真身：

| 锁类型 | `data_locks.LOCK_MODE` 常见值 | 锁定区间数学定义 | 核心冲突规则与设计目的 |
| --- | --- | --- | --- |
| **Record Lock（记录锁）** | `X,REC_NOT_GAP` / `S,REC_NOT_GAP` | 单点 $\{curr\}$ | 仅锁住当前一条索引记录本身；`X` 与 `S`/`X` 互斥，`S` 与 `S` 兼容 |
| **Gap Lock（间隙锁）** | `X,GAP` / `S,GAP` | 左开右开区间 $(prev, curr)$ | **仅用于阻止其他事务向该间隙插入新记录！** 最反直觉的铁律：**任意两个事务的 Gap Lock（无论是 `S,GAP` 还是 `X,GAP`）彼此完全兼容！** 仅在 `REPEATABLE READ`（RR）隔离级别生效（RC 仅在唯一键冲突检查与外键检查时短暂出现） |
| **Next-Key Lock（临键锁）** | `X` / `S`（不带后缀） | 左开右闭区间 $(prev, curr]$ | 等于 `Record Lock + Gap Lock`，InnoDB 在 RR 级别下的默认行锁单位；向右延伸直到锁定第一个不满足条件记录的间隙（直至伪记录 `supremum pseudo-record` 锁定 $(max, +\infty)$），彻底封堵幻读 |
| **Insert Intention Lock（插入意向锁）** | `X,INSERT_INTENTION` | 插入点所在的间隙意图 | `INSERT` 真正写入前必须先申请的特殊间隙锁。**多个事务向同一间隙插入不同主键值时，`INSERT_INTENTION` 彼此兼容**，不会互相阻塞；但**会被任何其他事务已持有的 `GAP` 或 `Next-Key` 锁阻塞！** |
| **AUTO-INC Lock（自增锁）** | 表级特殊短锁（不走常规行锁表） | 表级自增计数器 | 保护自增主键的连续性与并发分配；行为由 `innodb_autoinc_lock_mode` 决定 |

#### 行锁精确兼容性速查矩阵（死锁推演核心依据）

| 已有锁 \ 申请锁 | `Record S` | `Record X` | `Gap S/X` | `Next-Key X` | `Insert Intention` |
| --- | :---: | :---: | :---: | :---: | :---: |
| **`Record S`** | 兼容 | **冲突** | 兼容 | **冲突** | 兼容 |
| **`Record X`** | **冲突** | **冲突** | 兼容 | **冲突** | 兼容 |
| **`Gap S/X`** | 兼容 | 兼容 | **兼容** | 兼容（间隙部分兼容） | **冲突** |
| **`Next-Key X`** | **冲突** | **冲突** | 兼容（记录点外） | **冲突**（记录点冲突） | **冲突** |
| **`Insert Intention`** | 兼容 | 兼容 | 兼容 | 兼容（不阻塞后来的 Gap） | **兼容** |

> **死锁密码就在上面最后两行**：`Gap Lock` **阻塞**后来的 `Insert Intention`，但两个事务可以**同时持有同一个间隙的 `Gap Lock`**！只要事务 A 和事务 B 同时拿到了同一段间隙的 Gap Lock（或唯一键冲突时的 S Next-Key 锁），接着两者都想往这个间隙里 `INSERT` 申请 `Insert Intention`，就会瞬间互相把对方锁死！

#### `AUTO-INC` 锁与 `innodb_autoinc_lock_mode`

自增锁的并发度直接由参数 `innodb_autoinc_lock_mode` 控制：
- **`0`（Traditional）**：所有 `INSERT` 语句持有表级 `AUTO-INC` 锁直到整条 SQL 语句结束，高并发吞吐极差；
- **`1`（Consecutive，MySQL 5.7 默认）**：对于已知行数的简单 `INSERT`（如 `VALUES (...)`）改用极轻量的互斥量（Mutex）瞬间分配完即释放；但对于未知行数的批量写入（如 `INSERT INTO t1 SELECT ... FROM t2`、`LOAD DATA`），依然退化为**持有表级 `AUTO-INC` 锁直到整条大 SQL 结束**——线上跑一条 30 秒的 `INSERT ... SELECT` 会把该表所有普通写入全部卡死 30 秒！
- **`2`（Interleaved，MySQL 8.0 默认）**：彻底取消表级 `AUTO-INC` 锁，全部走轻量 Mutex 交错分配。因为 MySQL 8.0 默认 `binlog_format=ROW` 直接记录生成好的具体主键数值，不再依赖语句重放的自增连续性，因此 **生产环境配合 ROW 模式强烈建议保持 `innodb_autoinc_lock_mode = 2`**。

#### InnoDB RR 隔离级别加锁核心法则速览

在 `REPEATABLE READ` 下，执行当前读（`SELECT ... FOR UPDATE` / `UPDATE` / `DELETE`）时，InnoDB 加锁遵循“**基本单位为 Next-Key Lock，按索引唯一性与命中情况精确退化**”原则：
1. **主键/唯一索引等值查询命中**：Next-Key Lock 退化为精确的 **Record Lock**（仅锁命中行；若为唯一二级索引，先锁二级索引记录，再回表锁对应主键记录）；
2. **主键/唯一索引等值查询未命中**：向左找到前一条记录、向右找到第一条大于查询值的记录，Next-Key Lock 退化为精确的 **Gap Lock** $(prev, next)$（不锁 `next` 记录本身）；
3. **普通二级索引等值查询**：向右遍历直到遇到第一个不满足等值条件的记录 `next`——所有命中的二级索引记录加 Next-Key Lock（并回表对主键加 Record Lock），而对终止记录 `next` 退化为 **Gap Lock**（仅封锁最后一个命中值到 `next` 之间的间隙）；
4. **范围查询（`>` / `>=` / `<` / `<=` / `BETWEEN`）**：遵循区间边界逐条加 Next-Key Lock（MySQL 8.0.18+ 修复了部分主键/唯一索引上限右边界多锁一条记录的细节，但普通二级索引仍会向右多锁到第一个越界记录的 Next-Key Lock）；
5. **无索引 / 优化器放弃索引走全表扫描**：对聚簇索引的**全部记录及全部间隙（含 `supremum`）** 逐一加上 Next-Key Lock！即使 `WHERE` 只匹配了 1 行，在 RR 级别下也会把整张表锁死（RC 模式下，InnoDB 会在引擎层评估 `WHERE` 条件后，对不满足条件的行提前释放锁，称为 **Semi-Consistent Read** 优化，但仍会短暂锁过所有扫描行）。

---

### 3.3 实战死锁推演一：唯一索引高并发 `INSERT ... ON DUPLICATE KEY UPDATE`（IODKU）

这是线上支付幂等表、订单创建表、防重发券表中**爆发频率最高、也最让人一头雾水**的死锁：表上只有一条简单的单行 `INSERT ... ON DUPLICATE KEY UPDATE`（甚至没有显式多语句事务），为什么一上并发就会频频抛出 `ERROR 1213 (40001): Deadlock found when trying to get lock`？

#### 场景构造

```sql
CREATE TABLE pay_idempotent (
    id      BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    biz_no  VARCHAR(64) NOT NULL,
    status  TINYINT NOT NULL DEFAULT 0,
    UNIQUE KEY uk_biz_no (biz_no)
) ENGINE=InnoDB;

-- 表中初始已有记录: (id=10, biz_no='BIZ_010'), (id=20, biz_no='BIZ_030')
```

现在有 **3 个并发会话（T1、T2、T3）** 在同一毫秒尝试插入**同一个业务幂等号 `'BIZ_020'`**（注意：即使在 **`READ COMMITTED`** 隔离级别下，该死锁依然 100% 复现！因为 InnoDB 对唯一键做 Duplicate Check 时，无论 RC 还是 RR 都必须加 `S` 锁！）：

```mermaid
sequenceDiagram
    participant T1 as "事务 T1"
    participant T2 as "事务 T2"
    participant T3 as "事务 T3"
    participant UK as "唯一索引 uk_biz_no"

    T1->>UK: "1. INSERT ('BIZ_020') 成功写入, 持有 'BIZ_020' 的 Record X 锁 (尚未提交)"
    T2->>UK: "2. INSERT ('BIZ_020') ON DUPLICATE KEY UPDATE<br/>检测到唯一键冲突! 申请 'BIZ_020' 的 Next-Key S 锁 -> 被 T1 阻塞!"
    T3->>UK: "3. INSERT ('BIZ_020') ON DUPLICATE KEY UPDATE<br/>检测到唯一键冲突! 申请 'BIZ_020' 的 Next-Key S 锁 -> 被 T1 阻塞!"
    T1->>UK: "4. 事务 T1 因业务异常 ROLLBACK! 释放 'BIZ_020' 的 X 锁"
    Note over T2,T3: "致命瞬间: S 锁与 S 锁彼此兼容!<br/>T2 和 T3 被同时唤醒, 双双拿到 ('BIZ_010', 'BIZ_020'] 上的 S Next-Key 锁!"
    T2->>UK: "5. 发现冲突行已被 T1 回滚删掉, 转为真正插入:<br/>申请 ('BIZ_010', 'BIZ_030') 的 X,INSERT_INTENTION 锁 -> 被 T3 的 S 锁阻塞!"
    T3->>UK: "6. 同样转为真正插入:<br/>申请 ('BIZ_010', 'BIZ_030') 的 X,INSERT_INTENTION 锁 -> 被 T2 的 S 锁阻塞!"
    Note over T2,T3: "💥 循环等待形成! InnoDB 死锁检测立刻牺牲 T3 (Error 1213)!"
```

> **如果 T1 不是 `ROLLBACK` 而是 `COMMIT` 呢？**
> 哪怕 T1 正常 `COMMIT`，在 MySQL 8.0 的 `IODKU` 中，如果 T2 和 T3 争抢同一个不存在的间隙或紧邻的唯一键值（例如分别插入 `'BIZ_018'` 与 `'BIZ_019'`，或是高并发撞上同一条记录的唯一键后两者同时拿了 `S` 锁再尝试升级为 `X` 锁去执行 `UPDATE`），同样会形成 **“双方同持 `S` 锁 → 双方同申 `X` 锁升级”** 的经典死锁！

#### 真实 `SHOW ENGINE INNODB STATUS` 死锁日志逐行解剖

当现场抓到如下死锁日志时，请重点盯住 `HOLDS THE LOCK(S)` 与 `WAITING FOR THIS LOCK TO BE GRANTED` 里的锁模式关键词：

```text
LATEST DETECTED DEADLOCK
------------------------
*** (1) TRANSACTION:
TRANSACTION 42190812, ACTIVE 0 sec inserting
mysql tables in use 1, locked 1
LOCK WAIT 4 lock struct(s), heap size 1128, 2 row lock(s)
MySQL thread id 9102, OS thread handle 1402311, query id 882104 10.0.1.15 app update
INSERT INTO pay_idempotent (biz_no, status) VALUES ('BIZ_020', 1) ON DUPLICATE KEY UPDATE status = 1

*** (1) HOLDS THE LOCK(S):
RECORD LOCKS space id 58 page no 4 n bits 72 index uk_biz_no of table `prod`.`pay_idempotent`
trx id 42190812 lock mode S   <-- [关键1] T2 在唯一键冲突检测时拿到了 Next-Key S 锁!
Record lock, heap no 3 PHYSICAL RECORD: n_fields 2; compact format; info bits 32
 0: len 7; hex 42495a5f303230; asc BIZ_020;;  <-- [关键2] info bits 32 表示该记录已打上 delete-mark(被 T1 回滚标记删除)!

*** (1) WAITING FOR THIS LOCK TO BE GRANTED:
RECORD LOCKS space id 58 page no 4 n bits 72 index uk_biz_no of table `prod`.`pay_idempotent`
trx id 42190812 lock_mode X locks gap before rec insert intention waiting  <-- [关键3] T2 申请插入意向锁, 被 T3 的 S 锁挡住!

*** (2) TRANSACTION:
TRANSACTION 42190813, ACTIVE 0 sec inserting
...
*** (2) HOLDS THE LOCK(S):
RECORD LOCKS space id 58 page no 4 n bits 72 index uk_biz_no of table `prod`.`pay_idempotent`
trx id 42190813 lock mode S   <-- [关键4] T3 同样持有同一条 delete-marked 记录上的 S 锁!

*** (2) WAITING FOR THIS LOCK TO BE GRANTED:
RECORD LOCKS space id 58 page no 4 n bits 72 index uk_biz_no of table `prod`.`pay_idempotent`
trx id 42190813 lock_mode X locks gap before rec insert intention waiting  <-- [关键5] 完美闭环!
*** WE ROLL BACK TRANSACTION (2)
```

读懂这 5 处标记，就读懂了 70% 的线上 MySQL 死锁：
- `info bits 32`（二进制 `0010 0000`）：代表这条索引记录是 **Delete-Marked**（刚被删除或回滚，还没来得及被后台 Purge 线程物理清理）；
- 只要看到两个事务同时持有 `lock mode S`，又同时等待 `lock_mode X locks gap before rec insert intention waiting`，**100% 锁定为唯一索引高并发插入/更新冲突（IODKU / `REPLACE INTO` / 删后即插）死锁**！

#### 工程根治三板斧

1. **避免多唯一键并发 `IODKU`**：MySQL 官方文档明确警告，表上存在**多个唯一索引**或高并发热点同一唯一键时，应避免依赖 `INSERT ... ON DUPLICATE KEY UPDATE` 与 `REPLACE INTO`；
2. **改写幂等逻辑 + 应用层有限重试**：对于并发写入同一 `biz_no` 的场景，拆分为“先按 `biz_no` 查询（或 Redis 分布式轻量去重拦截 99% 重试请求）→ 不存在则 `INSERT`（捕获 `1062` 唯一键冲突后转 `UPDATE ... WHERE id = ?`）”；同时在数据访问层对 `Error 1213 (Deadlock)` 实施带随机退避（Jitter）的 2~3 次幂等重试；
3. **调优 `transaction_isolation = READ-COMMITTED`**：虽然不能消灭唯一键冲突本身的 `S` 锁，但可以大幅消除普通范围更新与非唯一索引上的 Gap Lock，将线上整体死锁率降低一个数量级。

---

### 3.4 实战死锁推演二：二级索引范围更新与主键更新的加锁顺序反转

另一类高频死锁发生在**正常业务更新之间**：两个 SQL 语句看似井水不犯河水，却因为**走不同的索引导致加锁路径完全相反（AB-BA 锁顺序反转）**。

#### 场景构造

假设订单表 `orders` 主键为 `id`，建有普通二级索引 `idx_user_status(user_id, status)`。表中存在两条记录：
- `(id=100, user_id=8, status=1)`
- `(id=105, user_id=8, status=1)`

现在两个并发事务几乎同时执行：
- **事务 A（按二级索引范围更新订单状态）**：
  ```sql
  BEGIN;
  UPDATE orders SET amount = 99 WHERE user_id = 8 AND status = 1;
  ```
- **事务 B（按主键直接更新订单状态，注意它修改了二级索引列 `status`）**：
  ```sql
  BEGIN;
  UPDATE orders SET status = 2 WHERE id = 100;
  ```

#### 逐微秒加锁顺序推演

| 时间点 | 事务 A（路径：`idx_user_status` → `PRIMARY`） | 事务 B（路径：`PRIMARY` → `idx_user_status`） | 锁状态演变 |
| :---: | --- | --- | --- |
| $t_1$ | 通过 `idx_user_status` 命中 `(8, 1, id=100)`，对该二级索引记录加 `Next-Key X` 锁 | 通过聚簇索引 `PRIMARY` 命中 `id=100`，对该主键记录加 `Record X` 锁 | **各自成功拿到第一把锁！** |
| $t_2$ | 事务 A 需要回表修改 `amount`，尝试申请聚簇索引 `PRIMARY(id=100)` 的 `Record X` 锁 | 事务 B 因为修改了 `status`（二级索引列），需要维护 `idx_user_status`（将旧索引项 `(8, 1, 100)` 标记删除），尝试申请 `idx_user_status(8, 1, 100)` 的 `X` 锁 | **A 等 B 手里的 `PRIMARY(100)`，B 等 A 手里的 `idx_user_status(8, 1, 100)`！** |
| $t_3$ | 等待队列成环 | 等待队列成环 | **💥 瞬间爆发死锁（Error 1213）！** |

同样的顺序反转也经常发生在**两个批处理更新语句**里：例如事务 A 执行 `UPDATE ... WHERE id IN (105, 100)`（某些 ORM 或分批逻辑未排序），或事务 A 走二级索引按 `(create_time, id)` 扫描先锁 `id=105` 再锁 `id=100`，而事务 B 走主键正序先锁 `id=100` 再锁 `id=105`，立刻成环！

#### 根治策略

1. **先查主键、排好序、再按主键精准更新（黄金模式）**：将原本直接走二级索引的大范围 `UPDATE` 改写为两步——先用普通快照读 `SELECT id FROM orders WHERE user_id = 8 AND status = 1 ORDER BY id ASC`，拿到主键列表后再按主键升序执行 `UPDATE orders SET amount = 99 WHERE id IN (100, 105) AND status = 1`。所有写事务统一遵循 **先锁主键升序、再维护二级索引** 的全局偏序，从数学上打破死锁的循环等待条件！
2. **拆小单次更新批次**：每次 `UPDATE` 控制在 100~500 行以内，尽量缩短锁持有窗口，同时配合 `SELECT ... FOR UPDATE SKIP LOCKED`（MySQL 8.0+）改造任务抢占类队列查询，彻底消灭热点锁争抢。

---

## 4 Server 层 Metadata Lock（MDL）队列雪崩与一键排障工具箱

如果说 InnoDB 行锁死锁只是让个别请求报错 `1213`，那么 **MySQL Server 层的 Metadata Lock（元数据锁，简称 MDL）阻塞雪崩**，则足以在 10 秒之内把整座几百核的高配生产库彻底打瘫，连最简单的主键 `SELECT` 都全部卡死！

### 4.1 致命的 FIFO 优先级队列：长查询 → `ALTER TABLE` → 全库 `SELECT` 卡死

MDL 引入于 MySQL 5.5，用于保护表结构的并发一致性——绝不允许一个会话正在读表数据，另一个会话却把表的列删掉了。MDL 不需要显式声明，由 Server 层自动管理，并在**整个事务结束（`COMMIT` / `ROLLBACK`）时才统一释放**（**注意：不是语句结束时释放，是事务结束时释放！**）。

核心 MDL 锁类型包括：
- **`MDL_SHARED_READ`**：所有 `SELECT` 查询自动获取；彼此兼容；
- **`MDL_SHARED_WRITE`**：所有 `INSERT / UPDATE / DELETE` 自动获取；与 `MDL_SHARED_READ` 彼此兼容；
- **`MDL_SHARED_UPGRADABLE`**：Online DDL（如 `INPLACE`）执行期间持有，允许并发的 `SHARED_READ` 与 `SHARED_WRITE`，但互斥于其他 DDL；
- **`MDL_EXCLUSIVE`**：传统 DDL、表结构变更的 Prepare/Commit 切换瞬间、以及 `TRUNCATE` / `DROP` / `RENAME TABLE` 必须申请的排他锁，与上述**所有锁全部互斥**！

按直觉，如果 Session 1 正在跑一个慢查询（持有 `MDL_SHARED_READ`），Session 2 发起 `ALTER TABLE` 申请 `MDL_EXCLUSIVE` 被阻塞，那后续来的 Session 3 只是普通 `SELECT`（申请 `MDL_SHARED_READ`），跟 Session 1 明明是兼容的，为什么也会被卡死？

**答案是 MySQL Server 层为了防止排他 DDL 锁被源源不断的读请求“永久饿死（Starvation）”，在 MDL 锁等待队列中引入了严格的写锁优先阻塞机制（`MDL_lock::can_grant_lock`）**：只要等待队列中已经排着一个高优先级的 `MDL_EXCLUSIVE`（Session 2），**后续所有新到达的读写请求（Session 3..N），哪怕与当前已授权的 `MDL_SHARED_READ` 兼容，也一律不准插队，必须乖乖排在 `MDL_EXCLUSIVE` 后面！**

```mermaid
flowchart LR
    subgraph Running["已获取锁 (GRANTED)"]
        S1["Session 1: 慢查询 / 未提交的空闲事务<br/>持有 MDL_SHARED_READ (一直不 COMMIT!)"]
    end
    subgraph Waiting["等待队列 (PENDING - 阻塞链雪崩!)"]
        S2["Session 2: ALTER TABLE / ADD INDEX<br/>申请 MDL_EXCLUSIVE<br/>状态: Waiting for table metadata lock"]
        S3["Session 3: 线上核心 SELECT<br/>申请 MDL_SHARED_READ (被 S2 堵死!)"]
        S4["Session 4: 线上订单 INSERT/UPDATE<br/>申请 MDL_SHARED_WRITE (被 S2 堵死!)"]
        S5["Session 5..500: 应用连接池瞬间打满!<br/>全站业务雪崩超时!"]
    end

    S1 -.->|"阻塞"| S2
    S2 -.->|"禁止插队 (防写锁饿死)"| S3
    S3 -.->|"连环排队"| S4
    S4 -.->|"雪崩扩散"| S5
```

#### 最隐蔽的真凶：伪装成 `Sleep` 的空闲未提交事务

现场排查 MDL 雪崩时，新手执行 `SHOW FULL PROCESSLIST` 往往一头雾水：明明满屏都是 `Waiting for table metadata lock`，却根本看不到任何正在运行的慢查询！

原因就在于 **长事务处于 `Sleep` 状态（Idle in Transaction）**：
- 例如某个 Python/Java 脚本设了 `autocommit = 0`（或开启了 `BEGIN`），执行了一条极快的 `SELECT * FROM orders LIMIT 1`（耗时 1ms），随后去调了一个超时的外部 HTTP 接口，或者程序员忘记写 `commit()` / `close()` 就把连接闲置在那里；
- 此时该连接在 `SHOW PROCESSLIST` 中显示 `Command: Sleep`、`Info: NULL`，**但它的事务并没有提交，所以它手里的 `MDL_SHARED_READ` 依然死死攥着不放！**
- 紧接着 DBA 在窗口期发起一个看似毫秒级完成的 `ALTER TABLE ... ALGORITHM=INSTANT`，却不幸被这个隐身的 `Sleep` 事务堵在队列头，10 秒后整座数据库彻底瘫痪！

---

### 4.2 MySQL 8.0 现场一键排障 SQL 工具箱

遇到线上锁卡死，切忌盲目重启 MySQL！MySQL 8.0 已彻底废弃了老旧的 `information_schema.innodb_locks` 与 `innodb_lock_waits`，全面转向高性能的 `performance_schema` 观测体系。以下是建议直接收藏进值班手册的 **4 套生产级一键排障 SQL**。

#### 前置确认：确保 MDL 与历史语句采集器已开启

MySQL 8.0 默认开启了大部分 `performance_schema` 锁观测，但建议先确认 MDL 采集器处于 `YES` 状态（可在 `my.cnf` 中持久化配置 `performance-schema-instrument='wait/lock/metadata/sql/mdl=ON'`）：

```sql
-- 检查 MDL 采集器是否开启
SELECT NAME, ENABLED, TIMED
FROM performance_schema.setup_instruments
WHERE NAME = 'wait/lock/metadata/sql/mdl';

-- 若未开启，可在线动态打开（仅对之后新申请的 MDL 生效）
UPDATE performance_schema.setup_instruments
SET ENABLED = 'YES', TIMED = 'YES'
WHERE NAME = 'wait/lock/metadata/sql/mdl';
```

#### 工具 1：InnoDB 行锁阻塞树一键透视（精准到索引、锁模式与被锁记录值）

这条 SQL 直接把“谁卡死了谁、持有什么锁、锁了哪个索引的哪条记录、甚至一键 `KILL` 命令”全部拉平输出：

```sql
SELECT
    w.REQUESTING_ENGINE_TRANSACTION_ID           AS wait_trx_id,
    r_trx.trx_mysql_thread_id                    AS wait_pid,
    r_trx.trx_query                              AS wait_sql,
    TIMESTAMPDIFF(SECOND, r_trx.trx_wait_started, NOW()) AS wait_sec,
    w.BLOCKING_ENGINE_TRANSACTION_ID             AS block_trx_id,
    b_trx.trx_mysql_thread_id                    AS block_pid,
    b_thd.PROCESSLIST_STATE                      AS block_state,
    COALESCE(b_trx.trx_query, b_stmt.SQL_TEXT)   AS block_last_sql,
    TIMESTAMPDIFF(SECOND, b_trx.trx_started, NOW()) AS block_trx_age_sec,
    CONCAT(dl.OBJECT_SCHEMA, '.', dl.OBJECT_NAME) AS locked_table,
    dl.INDEX_NAME                                AS locked_index,
    dl.LOCK_TYPE                                 AS lock_type,
    dl.LOCK_MODE                                 AS lock_mode,
    dl.LOCK_DATA                                 AS locked_record_data,
    CONCAT('KILL ', b_trx.trx_mysql_thread_id, ';') AS kill_blocker_cmd
FROM performance_schema.data_lock_waits w
JOIN information_schema.innodb_trx r_trx
  ON r_trx.trx_id = w.REQUESTING_ENGINE_TRANSACTION_ID
JOIN information_schema.innodb_trx b_trx
  ON b_trx.trx_id = w.BLOCKING_ENGINE_TRANSACTION_ID
JOIN performance_schema.data_locks dl
  ON dl.ENGINE_LOCK_ID = w.BLOCKING_ENGINE_LOCK_ID
LEFT JOIN performance_schema.threads b_thd
  ON b_thd.PROCESSLIST_ID = b_trx.trx_mysql_thread_id
LEFT JOIN performance_schema.events_statements_current b_stmt
  ON b_stmt.THREAD_ID = b_thd.THREAD_ID
ORDER BY wait_sec DESC;
```

> **亮点解读**：哪怕阻塞元凶是一个处于 `Sleep` 状态的未提交长事务（`b_trx.trx_query` 为 `NULL`），通过左连接 `events_statements_current` 的 `SQL_TEXT`，依然能直接揪出它在这个事务里最后执行过的那条罪魁祸首 SQL！

#### 工具 2：Server 层 MDL 阻塞链全景追踪（穿透 `Sleep` 假象）

当 `SHOW PROCESSLIST` 满屏出现 `Waiting for table metadata lock` 时，立刻执行此 SQL，直击持有 `GRANTED` MDL 锁且阻塞了 `PENDING` 队列的源头线程：

```sql
SELECT
    ml.OBJECT_SCHEMA,
    ml.OBJECT_NAME,
    ml.LOCK_TYPE,
    ml.LOCK_DURATION,
    ml.LOCK_STATUS,
    t.PROCESSLIST_ID                             AS pid,
    t.PROCESSLIST_USER                           AS db_user,
    t.PROCESSLIST_HOST                           AS client_host,
    t.PROCESSLIST_COMMAND                        AS cmd,
    t.PROCESSLIST_TIME                           AS state_sec,
    t.PROCESSLIST_STATE                          AS state,
    COALESCE(t.PROCESSLIST_INFO, esc.SQL_TEXT)   AS current_or_last_sql,
    trx.trx_started                              AS innodb_trx_started,
    CONCAT('KILL ', t.PROCESSLIST_ID, ';')       AS kill_cmd
FROM performance_schema.metadata_locks ml
JOIN performance_schema.threads t
  ON ml.OWNER_THREAD_ID = t.THREAD_ID
LEFT JOIN performance_schema.events_statements_current esc
  ON esc.THREAD_ID = t.THREAD_ID
LEFT JOIN information_schema.innodb_trx trx
  ON trx.trx_mysql_thread_id = t.PROCESSLIST_ID
WHERE ml.OBJECT_SCHEMA NOT IN ('mysql', 'performance_schema', 'information_schema', 'sys')
  AND ml.OBJECT_NAME IN (
      -- 只聚焦当前确实发生了 PENDING 等待的表
      SELECT DISTINCT OBJECT_NAME
      FROM performance_schema.metadata_locks
      WHERE LOCK_STATUS = 'PENDING'
  )
ORDER BY ml.OBJECT_NAME,
         FIELD(ml.LOCK_STATUS, 'GRANTED', 'PENDING'),
         t.PROCESSLIST_TIME DESC;
```

现场处置优先级极为清晰：
- **止血第一招**：如果 `PENDING` 队列最前方是一条线上变更引发的 `ALTER TABLE`，**第一时间 `KILL` 掉这个排队的 DDL 线程**，整张表积压的所有业务 `SELECT` / `UPDATE` 会在 10 毫秒内瞬间恢复！
- **除根第二招**：找出同一张表上 `LOCK_STATUS = 'GRANTED'` 且 `cmd = 'Sleep'`、`innodb_trx_started` 很早的僵尸长事务，确认来源应用并清理，修复业务代码遗漏的事务提交/超时逻辑。

#### 工具 3：长事务与高锁开销隐患日常巡检

```sql
SELECT
    trx.trx_id,
    trx.trx_mysql_thread_id                      AS pid,
    t.PROCESSLIST_USER                           AS db_user,
    t.PROCESSLIST_HOST                           AS client_host,
    trx.trx_state,
    TIMESTAMPDIFF(SECOND, trx.trx_started, NOW()) AS trx_duration_sec,
    trx.trx_rows_locked,
    trx.trx_rows_modified,
    trx.trx_isolation_level,
    COALESCE(trx.trx_query, esc.SQL_TEXT)        AS last_sql
FROM information_schema.innodb_trx trx
LEFT JOIN performance_schema.threads t
  ON t.PROCESSLIST_ID = trx.trx_mysql_thread_id
LEFT JOIN performance_schema.events_statements_current esc
  ON esc.THREAD_ID = t.THREAD_ID
WHERE TIMESTAMPDIFF(SECOND, trx.trx_started, NOW()) >= 10
ORDER BY trx_duration_sec DESC
LIMIT 20;
```

#### 工具 4：线上 DDL 保命三件套（写进发布平台硬规范）

执行任何线上原生 `ALTER TABLE`、`CREATE INDEX`、`TRUNCATE` 或 `RENAME TABLE` 前，**必须在同一会话强制注入短锁等待超时**：

```sql
-- 1. 核心保命参数：拿不到 MDL 锁超过 5 秒立刻自动报错退出，绝不排队拖死业务！
SET SESSION lock_wait_timeout = 5;

-- 2. 明确声明期望的算法与锁级别（宁可报错拒绝退化为 COPY 锁表，也绝不盲目执行）
ALTER TABLE orders
    ADD COLUMN ext_tag VARCHAR(64) NOT NULL DEFAULT '',
    ALGORITHM=INSTANT;
-- 或对于必须重建的变更：
-- ALTER TABLE orders ADD INDEX idx_created(created_at), ALGORITHM=INPLACE, LOCK=NONE;
```

如果执行超时报 `ERROR 1205 (HY000): Lock wait timeout exceeded`，只需等待几秒重试，或先用工具 2 排查长事务再重发——把一次潜在的全站 P0 雪崩，优雅地收敛为一条无伤大雅的客户端提示。

---

## 小结

这一篇我们把 MySQL 复制与高并发内核中最硬的两块骨头彻底嚼碎：

1. **GTID 集合代数**：用 $G_{\text{missing}} = G_{\text{exec}} \setminus G_{\text{client}}$ 与 $G_{\text{missing}} \cap G_{\text{purged}} = \emptyset$ 讲透了主从无感切主与 `Error 1236` 的数学充要条件，划清了 `gtid_purged` 与空事务注入的安全红线；
2. **切主防丢边界**：在 2PC 轴线上严格证明了 `AFTER_SYNC` 相比 `AFTER_COMMIT` 防幻读与防丢提交的机制，并揭示了脑裂分叉、半同步退化以及直连主库 CDC 提前嗅探未提交事务的顶级隐蔽边界；
3. **锁体系与排障闭环**：完整推导了 InnoDB 表级意向锁与四类行锁的兼容矩阵，现场拆解了唯一索引 `IODKU` 与二级索引顺序反转两类经典死锁日志，最后用 Server 层 MDL 优先级队列拆穿全库卡死真相，并交付了一套可直接上线的 `performance_schema` 排障 SQL 工具箱。

既然已经看到了 DDL 拿 MDL 排他锁会引发如此恐怖的阻塞链，那么现代 MySQL 8.0 的三代 **Online DDL（`COPY` / `INPLACE` / `INSTANT` Row Version）** 底层到底是如何实现“近乎无锁改表”的？第三方无锁神器 `gh-ost` / `pt-osc` 的影子表又会如何冲垮实时 CDC 链路？在线上踩过无数坑后，有哪些必须提前封堵的 **CDC 十大真实深坑**？下一篇全面收官——见[第五篇：Online DDL 底层演进与生产级 CDC 十大隐蔽深坑](/2026/12/15/mysql-internals-5-online-ddl-and-cdc-traps/)。
