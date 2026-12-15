---
layout: post
title: "MySQL 复制内核精讲（二）：Redo Log、Binlog 与内部两阶段提交（2PC）——Crash-Safe 与 Group Commit 解剖"
description: "解剖 InnoDB Buffer Pool 与 WAL Redo Log、Server 层 Binlog 的协同机制，完整推演内部 XA 两阶段提交（2PC）在三种断电场景下的崩溃恢复逻辑，并深入解析双 1 代价、三阶段 Group Commit 与大事务复制延迟。"
permalink: "/2026/12/15/mysql-internals-2-redo-binlog-two-phase-commit/"
keywords: MySQL, InnoDB, Redo Log, Binlog, Two-Phase Commit, 2PC, Crash-Safe, Group Commit, WAL
categories: [MySQL]
tags: [MySQL, InnoDB, Binlog, CDC, 2PC, GroupCommit]
mermaid: true
math: true
last_modified_at: 2026-12-15
---

[MySQL 专栏总目录](/mysql-internals-series/) · [01. MVCC 与 ReadView](/2026/12/15/mysql-internals-1-innodb-mvcc-readview/) · [02. Redo/Binlog 与 2PC](/2026/12/15/mysql-internals-2-redo-binlog-two-phase-commit/) · [03. Binlog ROW 协议与 Debezium](/2026/12/15/mysql-internals-3-binlog-row-protocol-debezium/) · [04. GTID 演算与锁体系](/2026/12/15/mysql-internals-4-gtid-failover-and-locks/) · [05. Online DDL 与 CDC 十大深坑](/2026/12/15/mysql-internals-5-online-ddl-and-cdc-traps/) · [Pekko CDC 内核](/pekko-cdc-series/) · [Flink CDC 专栏](/flink-cdc-series/)

MySQL 拥有独特的**两层架构**：上层是负责连接、SQL 解析与复制的 **Server 层**，下层是可插拔的 **InnoDB 存储引擎层**。这套历史架构带来一个极具工程挑战的现实——**一份事务提交必须同时写两套完全独立的日志**：引擎层的 **Redo Log**（保崩溃恢复）与 Server 层的 **Binlog**（保主从复制与 CDC 订阅）。

如果机器在两份日志之间突然掉电，就会出现“主库提交了但 Binlog 没写（从库/CDC 永久丢数）”，或者“Binlog 写了但主库回滚了（下游多出幽灵数据）”。本文完整剖析 MySQL 如何用**内部两阶段提交（Internal XA 2PC）**锁死一致性，又如何用**三阶段 Group Commit** 把双 `fsync` 的性能损耗压到最低。

---

## 1 Buffer Pool、WAL 与 Redo Log：为什么不直接刷数据页？

InnoDB 读写数据全部围绕内存中的 **Buffer Pool** 展开。修改一行数据时，InnoDB 绝不会立刻把对应的 16KB 磁盘页随机刷回 `.ibd` 文件（随机写 IOPS 极低），而是遵循 **WAL（Write-Ahead Logging，预写日志）**原则：

1. 在 Buffer Pool 中修改目标数据页（使其成为**脏页 Dirty Page**）；
2. 将本次页内偏移量的增量修改记录顺序追加到 **Redo Log Buffer**，并在提交时按策略刷入磁盘的 Redo Log 文件（MySQL 8.0.30 前为循环写的 `ib_logfile0/1`，8.0.30+ 演化为 `#innodb_redo/` 目录下的动态槽位文件）；
3. 后台 Page Cleaner 线程异步按 **LSN（Log Sequence Number，全局单调递增日志字节偏移）** 推进 **Fuzzy Checkpoint**，将脏页批量刷回数据文件。

> **Doublewrite Buffer（双写缓冲）**：InnoDB 数据页大小是 16KB，而操作系统与底层磁盘扇区通常是 4KB/512B。若刷脏页到一半断电（写完前 8KB），磁盘上的数据页就会损坏（Partial Page Write），此时**光靠物理偏移量 Redo Log 根本无法重放**。因此脏页落盘前必须先顺序写入 Doublewrite 共享区，再刷入 `.ibd`；崩溃恢复时先用 Doublewrite 修复损坏页，再按 LSN 重放 Redo Log。

Redo Log 与 Binlog 在本质上完全互补，不可互相替代：

| 对比维度 | Redo Log（InnoDB 引擎层） | Binlog（MySQL Server 层） |
| --- | --- | --- |
| **日志内容** | **物理-逻辑混合日志（Physiological）**：记录“某个表空间某页某偏移量做了何种修改” | **逻辑日志**：ROW 模式下记录行变更前后的完整字段镜像，天然跨引擎、跨节点可消费 |
| **写入方式** | 固定总容量的**环形覆盖写**，`write pos` 追上 `checkpoint` 会触发同步刷脏（抖动元凶） | **只追加（Append-Only）**，写满 `max_binlog_size` 自动滚动切新文件 |
| **事务落盘时机** | 事务执行过程中就可能随后台刷盘或 Buffer 满提前写入（带未提交标记） | 事务执行期间暂存在线程私有的 `binlog_cache`，**仅在 `COMMIT` 时一次性整体写入** |
| **核心使命** | 单机 **Crash-Safe**（掉电后重放已提交但未刷脏的数据页） | **主从复制、PITR 时间点恢复、CDC 实时流订阅** |

---

## 2 内部 XA 两阶段提交（2PC）与三种断电场景推演

为了让 Redo Log 与 Binlog 像原子操作一样“同生共死”，MySQL Server 充当内部 XA 事务协调者（TC），将事务提交拆为 **Prepare -> Binlog Fsync -> Commit** 三个严格有序的步骤，并用同一个 64 位 **`XID`** 关联两份日志：

```mermaid
sequenceDiagram
    participant C as "客户端"
    participant S as "Server 层 (TC 协调者)"
    participant B as "Binlog 磁盘"
    participant I as "InnoDB (Redo Log)"

    C->>S: "发起 COMMIT"
    S->>I: "1. Prepare 阶段：写入 Redo (状态=PREPARE, 携带 XID)"
    I-->>I: "Redo Log fsync 刷盘"
    I-->>S: "Prepare OK"
    Note over S,I: "【断电点 A】在 Prepare fsync 前掉电"
    S->>B: "2. 写入完整事务 Binlog (末尾附带 XID_EVENT)"
    B-->>B: "Binlog fsync 刷盘"
    Note over S,B: "【断电点 B】Prepare 完成，Binlog 未落盘前掉电"
    S->>I: "3. Commit 阶段：写入 Redo COMMIT 标记 (无需强制 fsync)"
    Note over S,I: "【断电点 C】Binlog 已落盘，Redo Commit 未写前掉电"
    S-->>C: "返回 COMMIT 成功"
```

重启崩溃恢复时，InnoDB 扫描 Checkpoint 之后的 Redo Log，将所有处于 `PREPARE` 态的事务提取出 `XID` 集合，再扫描最后一个 Binlog 文件里所有完整落盘的 `XID_EVENT`，按以下状态机精准裁决：

1. **断电点 A（Redo Prepare 未落盘）**：重启后两份日志均无该事务记录，InnoDB 直接利用 Undo Log 回滚该事务。**主库与从库/CDC 均无此事务，一致！**
2. **断电点 B（Redo Prepare 已落盘，但 Binlog 未写完或未 fsync）**：恢复阶段发现 Redo 中存在 `PREPARE` 态的 `XID`，但去 Binlog 中**找不到对应的完整 `XID_EVENT`** -> 协调者命令 InnoDB **回滚（Rollback）**该事务。**主库与从库/CDC 均无此事务，一致！**
3. **断电点 C（Binlog 已完整落盘并 fsync，但 Redo Commit 标记未写）**：恢复阶段发现 Redo 为 `PREPARE` 态，且在 Binlog 中**成功匹配到完整 `XID_EVENT`** -> 协调者命令 InnoDB **前滚提交（Commit）**该事务！因为 Binlog 已经持久化，从库和 CDC 极可能已经拉走了这条变更，主库必须提交以对齐下游。**主库与从库/CDC 均有此事务，一致！**

**核心洞见**：在内部 2PC 中，**Binlog 完整落盘的那一瞬间就是整个事务逻辑提交的不可逆分界点（Commit Point）**！正因如此，第 3 步 InnoDB 写入 Commit 标记甚至不需要再做一次独立的磁盘 `fsync`——即便此刻立刻断电，重启后也能凭 Binlog 的 `XID` 重新补完提交。

---

## 3 “双 1”配置代价与三阶段 Group Commit 解剖

要让上述 2PC 崩溃恢复在物理断电时 100% 成立，生产环境必须开启经典的**“双 1”配置**；不同参数组合的持久化边界对比如下：

| 参数 | 取值 | 刷盘语义 | 掉电风险与适用场景 |
| --- | --- | --- | --- |
| `innodb_flush_log_at_trx_commit` | **1（双 1 推荐）** | 每次事务提交调用 `write()` + `fsync()` 刷 Redo 到磁盘 | 零丢失，严格满足 ACID 持久性 |
| `innodb_flush_log_at_trx_commit` | 2 | 提交仅 `write()` 到 OS Page Cache，后台每秒 `fsync()` | MySQL 进程崩不丢，但宿主机掉电丢最多 1 秒数据 |
| `innodb_flush_log_at_trx_commit` | 0 | 仅放 Redo Log Buffer，后台每秒刷盘 | 进程崩即丢最多 1 秒数据，仅限非核心日志表 |
| `sync_binlog` | **1（双 1 推荐）** | 每次事务（或每组 Group Commit）同步 `fsync()` Binlog | 主从与 CDC 零丢失，配合 Redo=1 实现完整 Crash-Safe |
| `sync_binlog` | 0 / N (N>1) | 交由 OS 调度或每 N 组提交才 `fsync()` 一次 | 宿主机掉电导致主库比 Binlog 多出已提交事务，**从库/CDC 永久丢数且主备分裂** |

### 从 `prepare_commit_mutex` 到三阶段 Group Commit (BLGC)

如果每个并发事务各自做一次 Redo `fsync` 和一次 Binlog `fsync`，单盘 SATA/NVMe SSD 很快就会撞上 `fsync` 延迟墙。更糟糕的是，早年 MySQL 5.5 为了保证 Redo Log 提交顺序与 Binlog 写入顺序严格一致，用一把全局 `prepare_commit_mutex` 把整个 Prepare -> Binlog -> Commit 串行化，导致开启 Binlog 后 TPS 断崖式暴跌。

从 **MySQL 5.6+** 开始，官方引入了 **Binary Log Group Commit（BLGC）三阶段流水线队列**，彻底移除了全局锁，将提交拆为三个无锁队列阶段，每个阶段由第一个入队的线程担任 **Leader**，代表整批 Follower 一次性打包执行重 I/O：

```text
并发事务 T1, T2, T3, T4 各自并行完成 InnoDB Prepare（仅锁内存写 Redo Buffer）
       │
       ▼  进入 Stage 1: FLUSH 队列（Leader 一次性处理整批事务）
  [1. 批量将 T1..T4 的 Redo Prepare 合并做 1 次 fsync 刷盘]
  [2. 将 T1..T4 的 binlog_cache 依次 write() 到 Binlog 文件（OS Cache）]
       │
       ▼  进入 Stage 2: SYNC 队列（可能吸纳多个 Flush 批次一起攒批！）
  [3. Leader 对 Binlog 文件执行 1 次 fsync() 刷盘（覆盖整批所有事务）]
       │
       ▼  进入 Stage 3: COMMIT 队列
  [4. Leader 依次在 InnoDB 层为 T1..T4 标记 Commit 并释放行锁（按 Binlog 同序）]
```

这就是为什么高并发下开启“双 1”依然能跑出数万 TPS：**100 个并发事务被 BLGC 折叠成了 1 次 Redo `fsync` + 1 次 Binlog `fsync`**！为了进一步放大攒批收益，MySQL 提供了两个微调旋钮：
- `binlog_group_commit_sync_delay`（微秒）：Sync 阶段 Leader 刻意多等一会儿再 `fsync`，用极小的单事务延迟换更高的批大小与 IOPS 降载；
- `binlog_group_commit_sync_no_delay_count`：队列里攒够多少个事务就直接跳过等待立即刷盘，防止低负载高延迟。

---

## 4 大事务如何击穿 Group Commit 并引发复制延迟雪崩

虽然 Group Commit 在短小 OLTP 事务下如鱼得水，但**一旦业务执行单个超大事务**（如一条 `DELETE FROM orders WHERE created_at < '2025-01-01'` 删掉 200 万行，产生 1.5GB Binlog），整条流水线会被瞬间击穿：

1. **临时文件溢出**：线程私有内存 `binlog_cache_size`（默认仅 32KB~4MB）迅速打满，剩余 1.5GB 日志被迫溢出写入磁盘临时文件（`ML_xxxx`）。
2. **独占 `LOCK_log` 阻塞全库提交**：大事务进入 `Stage 1 (FLUSH)` 时，Leader 必须把 1.5GB 临时文件完整拷贝并追加到主 Binlog 文件里，期间死死占住 `LOCK_log` 互斥锁——全库所有正常小事务全部卡死在提交队列门外，业务 QPS 瞬间归零！
3. **从库与 CDC 断崖式延迟**：由于 Binlog 直到大事务 `COMMIT` 才开始写入并下发，从库和 Debezium/Flink CDC 直到主库提交完成后才收到这 1.5GB 的单个事务包，再串行重放数分钟，直接造成 `Seconds_Behind_Master` 与 CDC 端到端延迟尖刺。

日常巡检务必盯紧以下两个诊断 SQL：

```sql
-- 1. 检查 binlog_cache 溢出到磁盘的比例（Disk_use 持续飙升说明存在大事务或缓存过小）
SHOW GLOBAL STATUS WHERE Variable_name IN (
    'Binlog_cache_use', 'Binlog_cache_disk_use',
    'Binlog_stmt_cache_use', 'Binlog_stmt_cache_disk_use'
);

-- 2. 观察 InnoDB Checkpoint 推进距离与脏页刷盘压力
SHOW ENGINE INNODB STATUS\G
-- 重点关注 LOG 段：Log sequence number - Last checkpoint at 若逼近 Redo 总容量 75%，会触发同步刷脏抖动
```

---

## 小结

第二篇我们打通了事务持久化的全部脉络：InnoDB 用 **Buffer Pool + WAL + Doublewrite** 解决随机写性能与半页写损坏；MySQL 用 **内部 XA 2PC** 把 Redo Log 与 Binlog 牢牢绑在同一个 `XID` 提交点上，保证三种断电场景零分裂；再用 **三阶段 Group Commit** 把“双 1”的磁盘 `fsync` 摊薄到极致。

当事务成功跨越 Commit Point、化作一段段二进制字节写入 Binlog 文件后，下游从库与 CDC 引擎究竟是如何通过 TCP 把它们拉出来、又如何把冰冷的字节流还原成带列名与类型的结构化变更事件的？下一篇直接拆包——见[第三篇：Binlog ROW 线协议拆包与 Debezium 流式解码](/2026/12/15/mysql-internals-3-binlog-row-protocol-debezium/)。
