---
layout: post
title: "Apache Iceberg 内核剖析（四）：乐观并发控制（OCC）、隔离级别与表维护工程（Compaction 与孤儿清理）"
description: "深度拆解 Apache Iceberg 乐观并发控制（OCC）提交重试循环、Serializable 与 Snapshot Isolation 冲突校验矩阵、Branch/Tag WAP 数据质量门禁，以及 Compaction、快照过期与孤儿文件清理的生产红线。"
permalink: "/2026/12/15/iceberg-4-occ-transactions-and-maintenance/"
keywords: Apache Iceberg, OCC, Snapshot Isolation, Serializable, WAP, Branch, Compaction, Z-Order, Orphan Files
categories: [Iceberg]
tags: [Iceberg, Lakehouse, 湖仓一体, Paimon, 并发控制, 表维护]
mermaid: true
math: true
last_modified_at: 2026-12-15
---

[专栏总目录](/iceberg-series/) · [01. 四层元数据与 Catalog](/2026/12/15/iceberg-1-metadata-tree-and-catalog/) · [02. 隐藏分区与 Schema 演进](/2026/12/15/iceberg-2-hidden-partitioning-and-schema-evolution/) · [03. CoW/MoR 与 V3 DV](/2026/12/15/iceberg-3-cow-mor-and-deletion-vectors/) · [04. OCC 事务与表维护](/2026/12/15/iceberg-4-occ-transactions-and-maintenance/) · [05. Iceberg vs Paimon 对决](/2026/12/15/iceberg-5-iceberg-vs-paimon-architecture/) · [Paimon 存储内核](/paimon-storage-series/) · [Pekko CDC 专栏](/pekko-cdc-series/)

生产环境里的湖仓表从来不是“单写单读”的温室：白天 Flink 实时流每分钟提交一次 Append/Upsert，凌晨 Spark 批量任务执行分区修正与 `MERGE INTO`，后台定时作业同时在跑 `rewrite_data_files` 小文件压实、`expire_snapshots` 快照过期和 `remove_orphan_files` 孤儿清理——外加几十个在线 BI 查询正挂在历史快照上慢慢扫描。

如果没有严密的并发冲突仲裁与生命周期安全边界，轻则作业频繁报错重试，重则出现数据静默丢失或线上慢查询大面积 `FileNotFoundException`。本篇全面剖析 Iceberg 的 **OCC 事务内核、WAP 数据门禁，以及四大表维护工程的底层原理与防事故红线**。

---

## 1 乐观并发控制（OCC）：Commit-Validate-Swap 循环

Iceberg 不在数据写入期间持有任何长事务锁（对象存储也不支持分布式行锁），而是采用 **乐观并发控制（Optimistic Concurrency Control, OCC）**：写者乐观地假设写入期间无冲突，先基于读取时的基线快照 $S_{\text{base}}$ 把所有 Data/Delete 文件写完落盘，仅在最终提交元数据指针的一瞬间做冲突检测与 CAS 原子切换。

```mermaid
flowchart TD
    START["1. 读取当前表基线快照 S_base"] --> WRITE["2. 并行写出新 Data/Delete Files 与 Manifests"]
    WRITE --> VALIDATE["3. 拉取最新快照 S_latest<br/>按隔离级别校验 (S_base, S_latest] 区间变更"]
    VALIDATE -->|"存在语义冲突"| FAIL["抛出 ValidationException<br/>中止事务（保留未提交文件待孤儿清理）"]
    VALIDATE -->|"无冲突：基于 S_latest Rebase 新 Snapshot"| CAS["4. 向 Catalog 发起 CAS 原子指针交换"]
    CAS -->|"成功 (200 OK)"| DONE["提交完成，新 Snapshot 对读端立即可见"]
    CAS -->|"被其他并发写者抢先 (409 Conflict)"| RETRY{"重试次数 < commit.retry.num-retries ?"}
    RETRY -->|"是（指数退避，仅重算元数据，不重写 Data File）"| VALIDATE
    RETRY -->|"否"| FAIL
```

核心工程红利在于：**OCC 冲突重试只重新合并轻量级 Manifest 元数据，绝不重新计算和重写已经落盘的 GB 级 Parquet 数据文件**！默认参数由 `commit.retry.num-retries`（默认 `4`）与 `commit.retry.min-wait-ms`（默认 `100ms`）控制。

---

## 2 隔离级别与冲突校验矩阵

Iceberg 为行级修改操作（`UPDATE` / `DELETE` / `MERGE`）提供两种隔离级别，通过表属性配置：
- **`Serializable`（可串行化，默认）**：严格禁止写偏斜（Write Skew）。只要在 $(S_{\text{base}}, S_{\text{latest}}]$ 期间，目标过滤条件（Conflict Detection Filter）覆盖范围内出现了**任何新增的数据文件或删除文件**，就拒绝提交，防止漏改并发新写入的符合条件记录；
- **`Snapshot Isolation`（快照隔离）**：放宽校验——仅校验当前事务试图修改/删除的**那批既有文件**是否被其他并发事务提前删改，**允许**并发新追加（Append）文件通过校验，大幅降低流批混写时的提交冲突率。

下表给出生产中最常见的并发操作碰撞结果（可与[Paimon 第四篇 OCC 冲突矩阵](/2026/12/05/paimon-storage-4-occ-conflict-matrix/)对照阅读）：

| 正在提交 \ 并发已提交 | Append（纯追加） | Compaction（压实） | 同分区 Delete/Update | 跨分区 Delete/Update |
| --- | --- | --- | --- | --- |
| **Append** | **自动 Rebase** | **自动 Rebase** | **自动 Rebase** | **自动 Rebase** |
| **Compaction** | **自动 Rebase** | 文件无交集成功；**有交集失败** | 源文件被 CoW 删改则失败 | **自动 Rebase** |
| **Update (`Serializable`)** | 同过滤范围有新文件 → **失败** | 源文件被替换 → **失败** | **失败**（冲突重试/报错） | **自动 Rebase** |
| **Update (`Snapshot`)** | **自动 Rebase** | 源文件被替换 → **失败** | 改同批文件 → **失败**；不相交成功 | **自动 Rebase** |

> **关键实战调优**：当 Flink 实时追加流与 Spark 夜间 `MERGE INTO` 并发操作同一张表时，将 `write.merge.isolation-level` 从默认的 `serializable` 调整为 `snapshot`（前提是业务允许不回溯刚刚流进来的那几秒新数据），往往能直接把冲突失败率从 40% 降到接近 0%。

---

## 3 Branch & Tag：零拷贝的 WAP（Write-Audit-Publish）质量门禁

传统数仓为了避免把脏数据直接写进线上主表，往往不得不先写一张临时 Staging 表、跑完 DQ 校验再整表 `INSERT OVERWRITE` 拷贝进正式表，既翻倍存储 I/O 又破坏事务原子性。

Iceberg 在 `metadata.json` 的 `refs` 字段中引入了类 Git 的 **Branch（可变分支指针）** 与 **Tag（不可变快照标签）**，使 **WAP（Write-Audit-Publish）** 成为零拷贝的元数据原生能力：

```sql
-- 1. 开启 WAP 模式并基于 main 创建隔离审计分支
ALTER TABLE catalog.dw.orders SET TBLPROPERTIES ('write.wap.enabled' = 'true');
ALTER TABLE catalog.dw.orders CREATE BRANCH audit_20261215 RETAIN 3 DAYS;

-- 2. 写入作业将新批次数据仅写入 audit 分支（下游读 main 完全不可见）
SET spark.wap.branch = audit_20261215;
INSERT INTO catalog.dw.orders SELECT * FROM staging_orders_daily;

-- 3. 数据质量引擎直查分支做行数、空值率、主键唯一性审计
SELECT COUNT(*), COUNT(DISTINCT order_id)
FROM catalog.dw.orders VERSION AS OF 'audit_20261215';

-- 4. 审计通过：O(1) 原子 Fast-Forward 推送到 main，零数据拷贝！
CALL catalog.system.fast_forward('dw.orders', 'main', 'audit_20261215');

-- 5. 为月末财报打上长期不可变 Tag（防止被常规 expire_snapshots 误清）
ALTER TABLE catalog.dw.orders CREATE TAG release_2026_12 RETAIN 365 DAYS;
```

如果第 3 步审计发现上游字段解析错乱，直接 `DROP BRANCH audit_20261215` 即可，线上 `main` 分支用户自始至终未看到一丁点脏数据。

---

## 4 生产表维护四大金刚与防事故红线

Iceberg 的强一致性与高读性能并非“建表即永久免费”，必须依靠周期性的四大维护 Procedure 保持健康：

### 4.1 `rewrite_data_files`（数据文件压实与多维聚簇）
解决高频流写导致的小文件泛滥与 MoR Delete File 堆积，支持三种策略：
- **`binpack`（默认）**：仅按目标大小（`target-file-size-bytes`，通常 256MB–512MB）合并小文件、切分超大文件，**CPU 开销最低**，同时自动把关联的 Position/Equality Delete 物理应用并消除；
- **`sort`**：按单列或多列全局字典序排序重写，极大提升单维度范围过滤的 Min/Max 剪枝率；
- **`zorder`**：基于 Z-Order 空间填充曲线对多列（如 `(tenant_id, event_ts)`）联合聚簇，让多维组合查询都能跳过 90%+ 无关数据文件。

```sql
CALL catalog.system.rewrite_data_files(
    table    => 'dw.orders',
    strategy => 'sort',
    sort_order => 'zorder(tenant_id, order_ts)',
    where    => 'order_ts >= TIMESTAMP "2026-12-14 00:00:00"',
    options  => map(
        'target-file-size-bytes', '268435456',
        'delete-file-threshold',  '2',
        'partial-progress.enabled', 'true',
        'partial-progress.max-commits', '10'
    )
);
```
**红线提示**：大表压实务必开启 `partial-progress.enabled = true`，把整表压实拆成多笔增量提交，否则压实跑了 40 分钟后在最后一秒因并发写冲突失败，所有计算量全部白费。

### 4.2 `rewrite_manifests`（元数据清单优化）
高频流写不仅产生小数据文件，还会产生数千个只有几 KB 的小 Manifest File，拖慢 Query Planning。定期执行 `rewrite_manifests` 会按分区边界重新聚类合并 Manifest 至 ~8MB 目标大小，把规划耗时重新压回百毫秒级。

### 4.3 `expire_snapshots`（快照过期与旧文件回收）
随着不断写入和压实，不再被任何分支/标签引用的历史快照仍会锁住大量已淘汰的数据文件，导致对象存储费用持续攀升。`expire_snapshots` 会移除过期的 Snapshot 指针，并物理删除不再被任何存活快照（含 Tag/Branch）引用的数据文件与 Manifest。

```sql
CALL catalog.system.expire_snapshots(
    table           => 'dw.orders',
    older_than      => TIMESTAMP '2026-12-12 00:00:00',
    retain_last     => 10
);
```
**核心安全红线**：`older_than` 窗口必须**严格大于线上最长慢查询的执行时间**（通常至少留 24–72 小时，参考[Paimon 第五篇快照过期生命周期分析](/2026/12/05/paimon-storage-5-lifecycle-orphan-clean/)）；否则正在读旧快照的 Trino/Spark 慢查询会立刻遭遇 S3 `404 NoSuchKey` 崩溃！

### 4.4 `remove_orphan_files`（孤儿文件清理）
当写入作业在提交 Catalog 之前 OOM/崩溃，或 OCC 重试放弃旧文件时，对象存储上会留下**从未进入过任何 `metadata.json`** 的“孤儿文件”。`remove_orphan_files` 会扫描表目录并与所有存活元数据引用的文件集求差集并删除。

```sql
-- 强烈建议先 dry_run = true 核对将删除的文件清单，严禁设为几分钟前！
CALL catalog.system.remove_orphan_files(
    table      => 'dw.orders',
    older_than => TIMESTAMP '2026-12-12 00:00:00',
    dry_run    => true
);
```
**最高危事故红线**：**绝对禁止将 `older_than` 设为小于 24 小时（官方默认强制 3 天）！** 若设得太近（如 10 分钟），一个正在跑 30 分钟尚未提交 Catalog 的写入任务刚落盘的 Parquet 会被当“孤儿”删掉，随后任务成功提交指向缺失文件的元数据——**造成不可逆的 Corrupted Snapshot**！

---

## 小结

第四篇打通了 Iceberg 生产稳定性的核心命脉：**OCC 用无锁 Rebase + 精准隔离级别仲裁平衡多引擎并发吞吐，Branch/Tag 把数据质量门禁与版本回滚做到零拷贝，而四大表维护动作则决定了集群的查询延迟、存储账单与数据安全底线**。

至此，我们已经完整剖开了 Apache Iceberg 从元数据树、演进模型、行级更新到事务运维的全部内核。最后一篇，我们把 **Apache Iceberg** 与本站另一套深度专栏的主角 **Apache Paimon** 拉上同一张架构对决台，从第一性原理给出最硬核、最不和稀泥的底层拆解与企业数仓选型指南——见[第五篇：湖仓双雄架构对决——Apache Iceberg vs Apache Paimon 底层取舍与选型指南](/2026/12/15/iceberg-5-iceberg-vs-paimon-architecture/)。
