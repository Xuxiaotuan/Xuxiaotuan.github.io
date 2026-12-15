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

[MySQL 专栏总目录](/mysql-internals-series/) · [01. MVCC 与 ReadView](/2026/12/15/mysql-internals-1-innodb-mvcc-readview/) · [02. Redo/Binlog 与 2PC](/2026/12/15/mysql-internals-2-redo-binlog-two-phase-commit/) · [03. Binlog ROW 协议与 Debezium](/2026/12/15/mysql-internals-3-binlog-row-protocol-debezium/) · [04. GTID 演算与锁体系](/2026/12/15/mysql-internals-4-gtid-failover-and-locks/) · [05. Online DDL 与 CDC 十大深坑](/2026/12/15/mysql-internals-5-online-ddl-and-cdc-traps/) · [Pekko CDC 内核](/pekko-cdc-series/) · [Flink CDC 专栏](/flink-cdc-series/)

生产环境中，单节点 MySQL 几乎不存在——线上永远运行在一主多从的高可用拓扑下。而一旦发生 **主库故障切主（Failover）** 或 **高并发写热点叠加 DDL 变更**，两类棘手事故便会接踵而至：一类是复制链路报错 `Error 1236`、切换后 CDC 丢数据或重复消费；另一类则是线上请求大面积超时卡死在 InnoDB 行锁与 Server 层 Metadata Lock（MDL）上。本文把这两座大山一次拆穿。

---

## 1 File/Position vs GTID 集合演算与 `Error 1236` 根因

传统基于 `binlog_file + position`（例如 `mysql-bin.000124:884210`）的位点模式有一个致命缺陷：**文件名与字节偏移只对单台实例局部有效**。主库宕机后，新主（原从库）自己的 Binlog 文件名可能是 `mysql-bin.000087`，偏移量完全对不上！传统 CDC 被迫人工介入或重跑全量。

**GTID（Global Transaction Identifier）**为每一笔在集群中提交的事务赋予全球唯一的逻辑身份证：`GTID = source_uuid:transaction_id`（如 `3E11FA47-71CA-11E1-9E33-C80AA9429562:1-1024`）。每个 MySQL 节点维护两个核心集合变量：
- **`gtid_executed`** ($G_{\text{exec}}$)：本机已经执行并提交过的全部 GTID 集合；
- **`gtid_purged`** ($G_{\text{purged}}$)：本机曾执行过、但其对应 Binlog 文件**已被清理过期**的 GTID 集合（恒有 $G_{\text{purged}} \subseteq G_{\text{exec}}$）。

当 CDC 或从库携带自己已消费集合 $G_{\text{client}}$ 向新主发起 `COM_BINLOG_DUMP_GTID` 时，新主立刻执行以下**集合演算**：

$$G_{\text{missing}} = G_{\text{exec}} \setminus G_{\text{client}}$$

紧接着，新主校验客户端缺失的事务是否落入了“已被清理的禁区”：

- 若 $G_{\text{missing}} \cap G_{\text{purged}} = \emptyset$：所有缺失事务仍在磁盘上的活跃 Binlog 文件中，新主自动扫描定位并顺序推送，**主从切换全程零人工干预、零重复、零漏数**！
- 若 $G_{\text{missing}} \cap G_{\text{purged}} \neq \emptyset$：说明客户端要找的旧事务已经被主库 `PURGE BINARY LOGS` 删掉了，主库直接拒绝并抛出臭名昭著的 **`Error 1236 (ER_MASTER_FATAL_ERROR_READING_BINLOG): Cannot replicate because the master purged required binary logs`**！

> **生产经验**：切记给新主或 CDC 对接的从库配置 `log_slave_updates = ON`（MySQL 8.0 默认开启），并合理拉长 `binlog_expire_logs_seconds`（至少 72~168 小时），确保任何故障恢复或 CDC 停机维护窗口内 $G_{\text{missing}} \cap G_{\text{purged}}$ 恒为空集。

---

## 2 半同步复制（After-Sync vs After-Commit）与切主防丢边界

仅开启 GTID 还不够——如果主从采用默认的**异步复制**，主库写完 Binlog 就立刻向业务返回 `COMMIT OK`，紧接着主库宿主机掉电，而最后 50 毫秒的事务尚未发给从库：此时从库被提升为新主，**业务侧认为已成功的订单就会在数据库里永久蒸发**；更隐蔽的是，如果 CDC 原本直连旧主且比从库更快拉走了这批事务，切到新主后就会出现**下游数仓多出了旧主“幽灵数据”（Phantom Transactions）**！

**半同步复制（Semi-Sync Replication）**通过在主库提交路径中强制等待至少 1 台从库将 Binlog 写入自己的 Relay Log 并落盘回 ACK，堵住了这条数据黑洞。两种模式的核心差异在于**等待 ACK 的时机**：

```mermaid
sequenceDiagram
    participant App as "业务客户端"
    participant M as "主库 (InnoDB + Binlog)"
    participant S as "半同步从库 (Relay Log)"

    App->>M: "COMMIT"
    M->>M: "1. Redo Prepare + Binlog fsync"
    alt After-Commit (MySQL 5.6 旧默认 - 有幽灵读风险)
        M->>M: "2a. InnoDB Commit (其他连接立即可读!)"
        M->>S: "3a. 发送 Binlog 并等待 ACK"
        S-->>M: "Relay Log fsync ACK"
        M-->>App: "返回 COMMIT OK"
    else After-Sync (MySQL 5.7+ 无损复制默认 - 强推荐)
        M->>S: "2b. 发送 Binlog 并阻塞等待 ACK"
        S-->>M: "Relay Log fsync ACK"
        M->>M: "3b. 收到 ACK 后才执行 InnoDB Commit"
        M-->>App: "返回 COMMIT OK"
    end
```

- **After-Commit 的致命漏洞**：主库在第 2a 步就已经提交并释放行锁，其他并发会话能立刻读到该事务；若此时还没收到从库 ACK 主库就宕机，新主上没有该事务，引发严重的“幽灵读”与状态倒退。
- **After-Sync（无损复制 `rpl_semi_sync_master_wait_point = AFTER_SYNC`）**：主库在收到从库 ACK 之前，事务停留在 InnoDB Prepare 态、对外不可见。即便此刻主库崩掉，业务收到超时错误（状态未知需幂等重试），其他会话也从未见过该脏数据，且切主后不会丢失任何已向业务返回 `OK` 的事务。
- **CDC 切换最佳实践**：永远通过 **GTID + VIP/Proxy** 接入开启 `AFTER_SYNC` 的集群（或直连高可用只读从库）；下游写入端（Kafka/ClickHouse/StarRocks）必须以主键做**幂等 Upsert**，将切主瞬间的极小概率“重放边界”吸收为 Exactly-Once 语义。

---

## 3 InnoDB 行锁矩阵：Record、Gap、Next-Key 与插入意向锁

搞定跨机复制边界后，再看单机高并发下最容易引发死锁与 RT 飙升的 **InnoDB 锁体系**。在默认的 Repeatable Read（RR）隔离级别下，所有“当前读”（`UPDATE`、`DELETE`、`SELECT ... FOR UPDATE`）都会按索引扫描路径加锁：

| 锁类型 | 锁定物理范围 | 互斥关系与核心目的 |
| --- | --- | --- |
| **Record Lock（记录锁）** | 仅锁住单个索引记录本身 | `S`（共享）与 `X`（排他）冲突；保护单行并发修改 |
| **Gap Lock（间隙锁）** | 锁住两条索引记录之间的**开区间** `(a, b)`，不锁记录本身 | **Gap 锁之间彼此完全兼容！**它只阻止其他事务往该间隙里 `INSERT` 新记录，消灭幻读 |
| **Next-Key Lock（临键锁）** | `Record Lock + Gap Lock`，锁住**左开右闭区间** `(a, b]` | InnoDB RR 下扫描索引的默认加锁单位；唯独**唯一索引等值命中**时退化为纯 Record Lock |
| **Insert Intention Lock（插入意向锁）** | 事务准备 `INSERT` 到某个间隙前申请的特殊间隙锁 | 插入意向锁之间互相兼容，但会被已存在的 **Gap Lock / Next-Key Lock 阻塞**！ |

### 最经典的线上死锁案例（Gap + Insert Intention 环路）

假设订单表 `orders(id PK, order_no UNIQUE)` 当前只有 `id=10` 和 `id=20` 两行记录：
1. 事务 T1 执行 `DELETE FROM orders WHERE id = 15;`（记录不存在）-> 对间隙 `(10, 20)` 加上 **Gap Lock**；
2. 事务 T2 执行 `DELETE FROM orders WHERE id = 16;`（记录不存在）-> 因为 Gap Lock 彼此兼容，T2 **同样成功拿到 `(10, 20)` 的 Gap Lock**；
3. 事务 T1 接着执行 `INSERT INTO orders VALUES (15, ...)` -> 申请 `(10, 20)` 的 **Insert Intention Lock**，被 T2 的 Gap Lock 阻塞等待！
4. 事务 T2 接着执行 `INSERT INTO orders VALUES (16, ...)` -> 申请 `(10, 20)` 的 **Insert Intention Lock**，被 T1 的 Gap Lock 阻塞等待 -> **瞬间死锁（Error 1213）**！

**破局要点**：业务若无需 RR 的幻读防线且已开启 `binlog_format=ROW`，将业务隔离级别降为 **Read Committed（RC）** 可直接关闭绝大多数 Gap Lock，死锁率可骤降 90% 以上；但切记 CDC 全量快照连接必须显式 `SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ`！

---

## 4 Metadata Lock (MDL) 阻塞链与 `performance_schema` 现场排障 SQL

除了引擎层的行锁，Server 层的 **MDL（元数据锁）** 才是让线上全库瞬间雪崩的“头号隐形杀手”：
- 所有普通 DML（哪怕最简单的 `SELECT`）会自动获取 **MDL 读锁（SHARED_READ / SHARED_WRITE）**，直到**整个事务提交或回滚**才释放；
- 所有 DDL（`ALTER TABLE`、`TRUNCATE` 等）必须获取 **MDL 写锁（EXCLUSIVE）**；
- **最致命的排队公平性规则**：当一个 `SELECT` 长事务攥着 MDL 读锁不放，此时只要进来一条 `ALTER TABLE` 申请 MDL 写锁并进入 `Waiting for table metadata lock` 排队，**此后所有新来的普通 `SELECT/INSERT/UPDATE` 全都会被堵在这条 DDL 后面排队**！几秒钟内连接池打满，整个微服务集群雪崩！

遇到线上雪崩时，绝不要盲目重启，立刻用以下 MySQL 8.0 `performance_schema` 组合拳秒级揪出罪魁祸首：

```sql
-- 1. 定位 InnoDB 行锁等待链：谁阻塞了谁、锁住了哪张表的哪个索引与记录
SELECT
    r.trx_id AS waiting_trx_id,
    r.trx_mysql_thread_id AS waiting_pid,
    r.trx_query AS waiting_query,
    b.trx_id AS blocking_trx_id,
    b.trx_mysql_thread_id AS blocking_pid,
    b.trx_query AS blocking_query,
    dl.OBJECT_NAME AS table_name,
    dl.INDEX_NAME,
    dl.LOCK_TYPE,
    dl.LOCK_MODE,
    dl.LOCK_DATA
FROM performance_schema.data_lock_waits w
JOIN information_schema.innodb_trx b ON b.trx_id = w.BLOCKING_ENGINE_TRANSACTION_ID
JOIN information_schema.innodb_trx r ON r.trx_id = w.REQUESTING_ENGINE_TRANSACTION_ID
JOIN performance_schema.data_locks dl ON dl.ENGINE_LOCK_ID = w.BLOCKING_ENGINE_LOCK_ID;

-- 2. 定位 Server 层 MDL 阻塞元凶（需开启 wait/lock/metadata/sql/mdl 采集器）
SELECT
    ml.OBJECT_SCHEMA,
    ml.OBJECT_NAME,
    ml.LOCK_TYPE,
    ml.LOCK_STATUS,
    t.PROCESSLIST_ID AS pid,
    t.PROCESSLIST_STATE AS state,
    t.PROCESSLIST_TIME AS elapsed_sec,
    t.PROCESSLIST_INFO AS current_sql
FROM performance_schema.metadata_locks ml
JOIN performance_schema.threads t ON ml.OWNER_THREAD_ID = t.THREAD_ID
WHERE ml.OBJECT_SCHEMA NOT IN ('mysql', 'performance_schema', 'information_schema')
ORDER BY ml.OBJECT_NAME, ml.LOCK_STATUS DESC;
```

> **保命操作**：执行任何线上 DDL 前，务必给当前会话加上短超时 `SET SESSION lock_wait_timeout = 5;`——宁可 DDL 拿不到 MDL 写锁自动报错退出，也绝不允许它在排队中把整个生产库拖死！

---

## 小结

第四篇我们补齐了 MySQL 复制与并发内核的两块硬骨头：用 $G_{\text{missing}} = G_{\text{exec}} \setminus G_{\text{client}}$ 集合演算根治 `Error 1236` 与无缝切主，用 `After-Sync` 半同步划清主从切换防丢边界，再把 InnoDB 四类行锁的死锁环路与 Server 层 MDL 阻塞链排障 SQL 收入囊中。

既然提到了 DDL 拿 MDL 写锁会拖死业务，那么现代 MySQL 8.0 的 **Online DDL（`COPY` / `INPLACE` / `INSTANT`）** 以及 `gh-ost` / `pt-osc` 工具到底是怎么工作的？它们又会给 Binlog 和实时 CDC 链路埋下哪些“炸库级”深坑？最后一篇全面收官——见[第五篇：Online DDL 底层演进与生产级 CDC 十大隐蔽深坑](/2026/12/15/mysql-internals-5-online-ddl-and-cdc-traps/)。
