---
layout: post
title: "MySQL 复制内核精讲（一）：InnoDB MVCC、Undo 版本链与 Repeatable Read 一致性快照真相"
description: "深入 InnoDB B+Tree 聚簇索引隐藏列、Undo Log 多版本链与 Purge 机制，逐行拆解 ReadView 四元组可见性判定算法，厘清 RC 与 RR 本质差异及 CDC 无锁全量快照绑定 Binlog 位点的底层时序。"
permalink: "/2026/12/15/mysql-internals-1-innodb-mvcc-readview/"
keywords: MySQL, InnoDB, MVCC, ReadView, Undo Log, Repeatable Read, CDC, Consistent Snapshot
categories: [MySQL]
tags: [MySQL, InnoDB, Binlog, CDC, MVCC, ReadView]
mermaid: true
math: true
last_modified_at: 2026-12-15
---

[MySQL 专栏总目录](/mysql-internals-series/) · [01. MVCC 与 ReadView](/2026/12/15/mysql-internals-1-innodb-mvcc-readview/) · [02. Redo/Binlog 与 2PC](/2026/12/15/mysql-internals-2-redo-binlog-two-phase-commit/) · [03. Binlog ROW 协议与 Debezium](/2026/12/15/mysql-internals-3-binlog-row-protocol-debezium/) · [04. GTID 演算与锁体系](/2026/12/15/mysql-internals-4-gtid-failover-and-locks/) · [05. Online DDL 与 CDC 十大深坑](/2026/12/15/mysql-internals-5-online-ddl-and-cdc-traps/) · [Pekko CDC 内核](/pekko-cdc-series/) · [Flink CDC 专栏](/flink-cdc-series/)

在生产实践中，几乎所有关于 MySQL 并发读写的诡异问题——“为什么 `BEGIN` 之后第一次查询竟然读到了后面提交的数据？”“为什么长事务会把线上磁盘和查询 RT 拖垮？”“为什么 Debezium / `mysqldump` 必须先开 Repeatable Read 事务再记 Binlog 位点？”——归根结底都指向同一个内核机制：**InnoDB 多版本并发控制（MVCC）与 `ReadView` 一致性快照**。本文从磁盘行格式出发，把这套机制拆解到数据结构与字节层面。

---

## 1 B+Tree 聚簇索引、二级索引回表与行记录隐藏列

InnoDB 是一套典型的**索引组织表（Index-Organized Table, IOT）**引擎：表数据本身就挂在主键 B+Tree（聚簇索引，Clustered Index）的叶子节点上。

- **聚簇索引（PK）**：叶子节点直接存储完整用户行数据（按默认 16KB Page 组织，内部以单向链表串起行记录，页间以双向链表相连）。
- **二级索引（Secondary Index）**：叶子节点**不存整行**，仅存索引列值与对应主键值。查询若需要非索引列，必须拿着主键再次检索聚簇索引，这就是**回表（Bookmark Lookup）**；若查询所需列全部命中二级索引，则触发**覆盖索引（Covering Index）**，免去回表。

关键在于：**InnoDB 只在聚簇索引记录上维护 MVCC 隐藏列，二级索引上没有 `DB_TRX_ID` 和 `DB_ROLL_PTR`！** 在 `DYNAMIC` / `COMPACT` 行格式下，每条聚簇索引记录头部都隐藏着 2~3 个系统列：

```text
+---------------+-------------+-------------+------------+---------------+------------+-----+
| 变长字段长度表 | NULL 标志位 | 记录头(5B)  | 主键列(PK)  | DB_TRX_ID(6B) | DB_ROLL_PTR(7B) | 其余列... |
+---------------+-------------+-------------+------------+---------------+------------+-----+
                                             ^              ^
                                             |              +-- 指向 Undo Log 历史版本的回滚指针
                                             +-- 最后一次修改/插入该行的事务 ID（单调递增）
```

> **第三隐藏列 `DB_ROW_ID`（6 字节）**：仅当表**既无显式主键、又无非空唯一索引**时，InnoDB 才会自动生成全局单调的 6 字节隐式行 ID 作为聚簇键。该全局序列 `dict_sys->row_id` 受同一把全局互斥锁保护，高并发写入无主键表不仅引发隐式锁竞争，还会在 Binlog ROW 模式与 CDC 分片中酿成灾祸（第五篇详述）。

**那二级索引如何做 MVCC 可见性判断？** 二级索引页头部只记录了本页最后被修改的最大事务 ID——`PAGE_MAX_TRX_ID`。当查询扫描二级索引时：
1. 若 `PAGE_MAX_TRX_ID < ReadView.min_trx_id`，说明整页修改都早于当前快照，**无需回表**即可直接信任覆盖索引；
2. 否则，InnoDB **必须回表**到聚簇索引读取该行的 `DB_TRX_ID` 与 Undo 版本链，逐条验证可见性。这也是为何写频繁的表上即便建了覆盖索引，依然可能出现意外回表抖动。

---

## 2 Undo Log 版本链与 Purge 线程的生死时速

每当事务对聚簇索引行执行 `UPDATE` 或 `DELETE`（InnoDB 的 `DELETE` 本质只是把记录头部的 `delete_mask` 置 1，等待后续物理清理），InnoDB 会把修改前的旧值写入 **Undo Log**（位于系统表空间或独立 Undo Tablespace 的 Rollback Segment 中），并把新行的 `DB_ROLL_PTR` 指向该 Undo 记录，形成一条**从最新到最旧的单向版本链**：

```mermaid
flowchart LR
    ROW["聚簇索引当前行<br/>id=10, balance=300<br/>trx_id=205, roll_ptr=P3"] -->|"DB_ROLL_PTR"| U3["Undo 版本 v2<br/>balance=500<br/>trx_id=198, roll_ptr=P2"]
    U3 -->|"roll_ptr"| U2["Undo 版本 v1<br/>balance=800<br/>trx_id=180, roll_ptr=P1"]
    U2 -->|"roll_ptr"| U1["Undo 版本 v0 (Insert)<br/>balance=1000<br/>trx_id=120, roll_ptr=NULL"]
    PURGE["Purge 后台线程<br/>对比全局最老 ReadView.min_trx_id"] -.->|"仅当 trx_id < 最老 ReadView 时可回收"| U1
```

Undo Log 分为两类：
- **Insert Undo**：仅用于事务回滚；事务一旦 `COMMIT`，该 Insert Undo 立即可丢弃（其他事务不需要看到插入前的“不存在状态”）。
- **Update Undo**（涵盖 `UPDATE` 与 `DELETE`）：事务提交后**不能立即删除**，而是挂入 Rollback Segment 的 **History List**，供其他活跃快照读追溯旧版本。

后台 **Purge 线程**周期性扫描全局所有活跃 `ReadView`，取其中最小的低水位线 `oldest_view.low_limit_no`：只有早于该水位的 Update Undo 才能被物理回收。一旦业务或 CDC 全量拉取打开了一个持续数小时的长事务，Purge 线程被彻底卡死，会导致：
1. `History list length` 暴涨至数百万甚至上千万，Undo 表空间撑爆磁盘；
2. 哪怕普通单行主键查询，也必须顺着超长版本链回溯成千上万次旧版本，线上 P99 延迟瞬间雪崩。

---

## 3 ReadView 四元组与行可见性判定算法

在 InnoDB 源码（`storage/innobase/include/read0types.h`）中，快照读（普通 `SELECT`，不带 `FOR UPDATE` / `LOCK IN SHARE MODE`）依靠 **`ReadView`** 对象判定版本链上哪一条记录对当前事务可见。`ReadView` 的核心是以下四个字段：

| 字段名 | 物理含义 | 边界作用 |
| --- | --- | --- |
| `m_ids` | 生成 `ReadView` 瞬间，所有**活跃（已分配事务 ID 但未提交）**的读写事务 ID 列表 | 中间灰区判据：在列表内代表当时未提交，不可见 |
| `m_up_limit_id` (`min_trx_id`) | `m_ids` 中的最小值（若 `m_ids` 为空则等于 `m_low_limit_id`） | **低水位**：`trx_id < min_trx_id` 必然早已提交，**直接可见** |
| `m_low_limit_id` (`max_trx_id`) | 生成 `ReadView` 时系统即将分配给**下一个事务**的 ID（注意不是 `m_ids` 最大值） | **高水位**：`trx_id >= max_trx_id` 必然晚于快照开启，**直接不可见** |
| `m_creator_trx_id` | 创建该 `ReadView` 的当前事务自身 ID（只读未写事务为 0） | 自己修改的数据永远对自己可见 |

给定聚簇索引行（或版本链上某一 Undo 版本）的 `trx_id`，InnoDB 的精确可见性判定逻辑如下：

```java
// 等价于 InnoDB ReadView::changes_visible(trx_id)
boolean isVisible(long rowTrxId, ReadView rv) {
    // 1. 落在低水位之前，或属于本事务自身的修改 -> 可见
    if (rowTrxId < rv.minTrxId || rowTrxId == rv.creatorTrxId) {
        return true;
    }
    // 2. 落在高水位及之后 -> 事务在快照之后才开启，不可见
    if (rowTrxId >= rv.maxTrxId) {
        return false;
    }
    // 3. 落在 [minTrxId, maxTrxId) 区间：二分查找是否在活跃列表 m_ids 中
    //    在 m_ids 中 => 快照生成时尚未提交 => 不可见；不在 => 已提交 => 可见
    return !rv.mIds.contains(rowTrxId);
}
```

若 `isVisible` 返回 `false`，InnoDB 就沿着 `DB_ROLL_PTR` 跳到上一个 Undo 版本重新调用 `isVisible`，直到找到第一个可见版本，或抵达版本链末尾（说明该行在快照时刻尚不存在，返回空）。

### RC 与 RR 的本质差异

**Read Committed（RC）** 与 **Repeatable Read（RR）** 共用完全相同的 Undo 版本链与 `isVisible` 代码，唯一的核心差异在于 **`ReadView` 的生成时机**：

| 对比维度 | Read Committed (RC) | Repeatable Read (RR，MySQL 默认) |
| --- | --- | --- |
| **`ReadView` 创建时机** | **每一条普通 `SELECT` 语句执行前**都重新拍一份新 `ReadView` | 仅在事务中**第一条普通 `SELECT` 执行时**创建一次，此后整个事务复用同一份 `ReadView` |
| **不可重复读** | 存在（两次相同 `SELECT` 之间若有其他事务提交，第二次可读到新值） | **快照读下完全消除**（整个事务看到同一静态世界） |
| **幻读（Phantom Read）** | 存在 | 纯快照读下借助固定 `ReadView` 避免；**当前读**（`UPDATE` / `SELECT ... FOR UPDATE`）靠 **Next-Key Lock（间隙锁）**封锁区间防止新行插入 |
| **混合当前读陷阱** | 无复用旧快照的割裂感 | **经典陷阱**：事务内先快照读，再对别人刚插入的新行执行 `UPDATE`，该行的 `DB_TRX_ID` 变为 `creator_trx_id`，下一次快照读会突然“看见”这行（伪幻读） |
| **Binlog 格式与锁开销** | 无 Gap Lock（仅主键冲突/外键检查除外），并发度高；强制要求 `binlog_format=ROW` | 启用 Gap Lock / Next-Key Lock，易引发死锁（第四篇拆解），但天然支撑全局一致性快照 |

---

## 4 `START TRANSACTION WITH CONSISTENT SNAPSHOT` 与 CDC 全量快照真相

理解了 RR 下 `ReadView` 的创建时机，就能解开开篇第一个经典谜题：普通 `BEGIN` / `START TRANSACTION` **并不会立即创建 `ReadView`**，而是拖到事务内**第一条 `SELECT`** 才拍快照；而 **`START TRANSACTION WITH CONSISTENT SNAPSHOT`** 则强制 InnoDB **在语句执行瞬间立即构建 `ReadView`**。

然而对于 **MySQL 全量 + 增量 CDC**（如 `mysqldump --single-transaction`、Debezium 初始快照），单靠这条语句依然不够——因为 **InnoDB 层的 `ReadView` 与 Server 层的 Binlog 位点（`File/Pos` 或 `GTID`）分属两套子系统**。如果先开快照事务，再执行 `SHOW MASTER STATUS`，两条语句间若有事务 T 提交，就会出现“T 不在 `ReadView` 里，却落在 `SHOW MASTER STATUS` 之前”，导致 T 被永久漏同步！

因此，传统一致性快照必须借助极短的全局读锁原子化对齐两个子系统的时间点：

```sql
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
FLUSH TABLES WITH READ LOCK;                 -- 极短全局读锁（通常仅几毫秒）
START TRANSACTION WITH CONSISTENT SNAPSHOT;  -- 瞬间冻结 InnoDB ReadView
SHOW MASTER STATUS;                          -- 同刻记录精确 File/Pos 与 Executed_Gtid_Set
UNLOCK TABLES;                               -- 立刻放锁恢复写入，后续全表扫描完全无锁
SELECT * FROM orders;                        -- 走一致性快照读，随后从上述位点无缝接入 Binlog
```

> **如何彻底干掉 `FTWRL` 全局锁？** 现代 CDC 引擎（如 [Flink CDC 增量快照算法](/flink-cdc-series/) 与 [Pekko CDC 分片引擎](/pekko-cdc-series/)）采用 **DBLog 无锁高低水位线算法**：按主键将大表切分为 Chunk；对每个 Chunk 先记低水位 `Binlog_Low` -> 普通快照读拉取 -> 再记高水位 `Binlog_High` -> 用 `[Binlog_Low, Binlog_High]` 区间增量在内存中覆盖修正。既无全局锁，又避免单长事务拖爆 InnoDB History List。

---

## 5 生产监控与长事务排障清单

在开启 RR 隔离级别并叠加 CDC 全量拉取的线上库中，务必对以下三项指标配置告警：

```sql
-- 1. 实时排查阻塞 Purge 的长事务（超过 60 秒即需预警）
SELECT trx_id, trx_state, trx_started, trx_mysql_thread_id,
       trx_rows_locked, trx_rows_modified, trx_query
FROM information_schema.innodb_trx
WHERE TIMESTAMPDIFF(SECOND, trx_started, NOW()) > 60
ORDER BY trx_started ASC;

-- 2. 检查 Undo History List 积压长度（健康值通常 < 100,000；破百万极度危险）
SELECT NAME, COUNT
FROM information_schema.innodb_metrics
WHERE NAME = 'trx_rseg_history_len';
```

- **切忌在主库直接跑数小时的单事务 `mysqldump`**：不仅拖爆 History List，还会因为长连接触发 `innodb_undo_log_truncate` 失效；应优先在延迟可控的只读从库或采用分片无锁 CDC 执行全量导出。
- **警惕隐式事务泄露**：应用层 `autocommit=0` 却忘记 `COMMIT` 的空闲连接，只要执行过一次 `SELECT` 就会一直攥着最老的 `ReadView` 不放。

---

## 小结

第一篇我们顺着聚簇索引隐藏列 -> Undo 版本链 -> `ReadView` 四元组，把 InnoDB 如何在不加读写锁的前提下提供一致性读彻底讲清，也揭示了为什么全量 CDC 必须在 `ReadView` 与 Binlog 位点之间做原子对齐。

下一篇我们深入事务提交的最核心战场——看看当一条 `COMMIT` 真正落盘时，InnoDB 的 Redo Log 与 Server 层的 Binlog 如何通过**内部两阶段提交（2PC）**保证断电不丢不错，以及**三阶段 Group Commit** 如何在“双 1”强一致下榨出极限吞吐——见[第二篇：Redo Log、Binlog 与内部两阶段提交（2PC）](/2026/12/15/mysql-internals-2-redo-binlog-two-phase-commit/)。
