---
layout: post
title: "Apache Iceberg 内核剖析（三）：行级更新与删除内核——CoW、MoR（Position/Equality Delete）与 V3 Deletion Vectors"
description: "深度剖析不可变对象存储上实现行级 UPDATE/DELETE 的核心矛盾，定量对比 Copy-on-Write 与 Merge-on-Read，拆解 V2 Position Delete / Equality Delete 与序列号可见性，以及 Format V3 Puffin + Roaring Bitmap Deletion Vectors 如何革新读性能。"
permalink: "/2026/12/15/iceberg-3-cow-mor-and-deletion-vectors/"
keywords: Apache Iceberg, Copy-on-Write, Merge-on-Read, Position Delete, Equality Delete, Deletion Vectors, Puffin, Roaring Bitmap
categories: [Iceberg]
tags: [Iceberg, Lakehouse, 湖仓一体, Paimon, CoW, MoR, Deletion Vectors]
mermaid: true
math: true
last_modified_at: 2026-12-15
---

[专栏总目录](/iceberg-series/) · [01. 四层元数据与 Catalog](/2026/12/15/iceberg-1-metadata-tree-and-catalog/) · [02. 隐藏分区与 Schema 演进](/2026/12/15/iceberg-2-hidden-partitioning-and-schema-evolution/) · [03. CoW/MoR 与 V3 DV](/2026/12/15/iceberg-3-cow-mor-and-deletion-vectors/) · [04. OCC 事务与表维护](/2026/12/15/iceberg-4-occ-transactions-and-maintenance/) · [05. Iceberg vs Paimon 对决](/2026/12/15/iceberg-5-iceberg-vs-paimon-architecture/) · [Paimon 存储内核](/paimon-storage-series/) · [Pekko CDC 专栏](/pekko-cdc-series/)

在纯追加（Append-Only）日志表上，对象存储的不可变性（Immutability）是天赐礼物；但一旦进入 **CDC 业务库入湖、GDPR 合规删数、订单状态回填（UPSERT）** 场景，矛盾立刻尖锐起来：**S3/OSS 上的一个 256MB Parquet 文件不允许就地修改其中 100 字节的某一行**。

围绕“如何在不可变列存文件上高效实现行级变更”，Apache Iceberg 走过了从 V1 的 **Copy-on-Write (CoW)**，到 V2 的 **Merge-on-Read (MoR: Position Delete & Equality Delete)**，再到 **Format V3 Deletion Vectors (DV)** 的三代内核演进。本篇带你彻底看懂每一代设计的时空代价与底层数据布局。

---

## 1 CoW vs MoR：写放大与读放大的定量权衡

面对一条需要更新 1 行数据的请求，不可变存储上只有两条路线：

- **Copy-on-Write（CoW，写时复制）**：把受影响的整份 256MB Parquet 文件读出，在内存中替换或删除那 1 行，再完整写出一个新的 256MB Parquet 文件，并在新 Snapshot 中将老文件标为 `DELETED`、新文件标为 `ADDED`。
- **Merge-on-Read（MoR，读时归并）**：**不动原有 256MB 基线 Data File**，仅追加写出一个极小的 **Delete File**（标记旧行失效）和包含新值的小 Data File；把“剔除旧行、合并新值”的计算推迟到读取端（以及后台定期 Compaction）。

假设一张表有 $M = 1{,}000$ 个 256MB 数据文件（总计 256GB），一次 `MERGE INTO` 批次均匀修改了 1,000 行，恰好命中其中 $k = 500$ 个文件：

$$\text{CoW 写放大} \approx \frac{500 \times 256\text{ MB}}{1{,}000 \times 200\text{ B}} \approx 6.4 \times 10^5\text{ 倍（单次重写 128 GB！）}$$

而同样这次更新在 MoR 模式下，写入量仅为**数 MB 的 Delete File + 新行 Data File**，提交延迟从几分钟骤降至秒级；但代价是**读端必须把 Data File 与关联的 Delete File 做反连接（Anti-Join）**，如果 Delete File 长期不压实，读放大同样会让查询吞吐断崖式下跌。

```sql
-- 在 Iceberg 中可以按操作粒度分别指定 CoW 或 MoR（非常灵活）
ALTER TABLE catalog.dw.orders SET TBLPROPERTIES (
    'format-version'           = '2',
    'write.delete.mode'        = 'merge-on-read',
    'write.update.mode'        = 'merge-on-read',
    'write.merge.mode'         = 'copy-on-write'
);
```

---

## 2 Format V2 两种删除文件深度拆解

为了同时兼顾**批处理精确更新（Spark MERGE）**与**低延迟流式 CDC 写入（Flink UPSERT）**，Iceberg V2 规范定义了两种截然不同的 Delete File，均存于独立标记为 `content = DELETES` 的 Delete Manifest 中：

### 2.1 Position Delete File（位置删除）
Schema 固定包含两列强制元数据字段：`file_path (string)` 和 `pos (long)`（行在目标 Data File 内的 0-based 偏移号），并按 `(file_path, pos)` 严格排序存储。

- **写入代价**：写端必须先扫描定位到被删/被改行所在的准确 `(file_path, pos)`（如 Spark `UPDATE/DELETE/MERGE` 天然先读后写，顺手即可拿到 `_file` 与 `_pos` 元数据列），然后写出极紧凑的 Position Delete Parquet 文件。
- **读取代价（较低）**：由于 Data File 与 Position Delete 都天然按行号有序，读端只需做一次轻量的 **流式有序归并（Merge-Join on Row Position）**，几乎不耗内存即可跳过被删除的行号。

### 2.2 Equality Delete File（等值删除）
Schema 由一组业务主键列的 `equality_ids` 构成（例如 `equality_ids = [1]` 对应 `order_id`），记录所有需要被逻辑删除的主键值，**不需要知道目标行到底躺在哪个历史 Data File 的第几行**。

- **为什么流式 Flink CDC 离不开它？** 当 Flink 消费 MySQL Binlog（或像本仓[Pekko CDC](/pekko-cdc-series/) 推送的实时变更流）以每秒数万条速度做 `UPSERT` 时，根本无法在写路径里去 S3 扫描历史文件定位 `(file_path, pos)`。于是 Flink 直接将 `UPDATE` 拆成一条 **Equality Delete（写主键） + 一条新 Data Row（写最新值）** 盲写落盘，实现无索引查表的高吞吐写入。
- **读端性能黑洞（严重读放大）**：读端在扫描一个历史 Data File 时，必须加载所有对其生效的 Equality Delete Files，在内存中构建 **Hash Set / Anti-Join 表**，逐行提取业务主键去探测是否被删！一旦流写持续数小时产生几百个 Equality Delete 文件，读端不仅要反复拉取这些删除文件，还极易触发 **Executor OOM 与 CPU 飙升**。

### 2.3 Sequence Number 可见性法则：为什么新行不会被旧删除误杀？
假设在 `seq = 10` 时我们删除了 `order_id = 1001`（写出 Equality Delete），随后在 `seq = 12` 时又重新插入了 `order_id = 1001`（写出新 Data File）。读端如何保证只删旧数据、不误杀新数据？

Iceberg V2 靠 **数据序列号（`data_sequence_number`）** 给出铁律：
- **Equality Delete**（序列号 $S_{\text{eq}}$）**仅作用于**满足 $S_{\text{data}} < S_{\text{eq}}$ 的 Data File（严格小于！同快照内先删后写的新行自然免疫）；
- **Position Delete**（序列号 $S_{\text{pos}}$）**作用于**满足 $S_{\text{data}} \le S_{\text{pos}}$ 的 Data File（同快照内可定位自身）。

| 维度 | CoW | V2 Position Delete | V2 Equality Delete | V3 Deletion Vectors (DV) |
| --- | --- | --- | --- | --- |
| **写前定位旧行** | 是（整文件重写） | 是（需 `(file_path, pos)`） | **否**（盲写主键，流写友好） | 是（或异步压实生成） |
| **写放大** | **极高** | 极低 | 极低 | 极低 |
| **单 DataFile 删除文件数** | 0 | 多对多（多次更新扇出） | 多对多（同分区扇出） | **严格 1:1（至多 1 个活跃 DV）** |
| **读端过滤算法** | 零过滤直读 | 多路有序位置归并 | 内存哈希 Anti-Join（最慢） | **O(1) Roaring64 位图直判** |
| **适用场景** | 读多写少、T+1 批改 | 批量点更新、微批 | 高频无状态流式 CDC | **全场景 MoR 读性能终极形态** |

---

## 3 Format V3 里程碑：Puffin + Roaring Bitmap Deletion Vectors

V2 的 Position Delete 虽然比 Equality Delete 快得多，但在高频更新下仍有一个顽疾：**多删除文件扇出（Multiple Delete File Fan-out）**。如果同一个 256MB Data File 在 2 小时内被 30 次微批更新各删了 5 行，它就会关联 30 个微小的 Position Delete Parquet 文件——每次读这个数据文件，引擎都得向 S3 额外发 30 次小文件 `GET` 请求并在内存里做 30 路归并！

为此，**Apache Iceberg Format V3** 正式引入了与 Delta Lake 及我们在[Paimon 第二篇](/2026/12/05/paimon-storage-2-lsm-deletion-vectors/)深度剖析过的同源利器——**Deletion Vectors（DV，删除向量）**。

```mermaid
flowchart LR
    subgraph V2["Format V2 Position Delete (扇出瓶颈)"]
        D2["Data File A<br/>(256 MB Parquet)"]
        PD1["pos-del-1.parquet<br/>(seq=11, 5 rows)"]
        PD2["pos-del-2.parquet<br/>(seq=15, 3 rows)"]
        PD3["pos-del-3.parquet<br/>(seq=19, 8 rows)"]
        D2 -.->|"读端需拉取 3 个文件 + 3 路归并"| PD1
        D2 -.-> PD2
        D2 -.-> PD3
    end

    subgraph V3["Format V3 Deletion Vector (1:1 位图直查)"]
        D3["Data File A<br/>(256 MB Parquet)"]
        MF["Delete Manifest Entry<br/>content = POSITION_DELETES<br/>referenced_data_file = File A<br/>content_offset = 1024, size = 384"]
        PUF["Puffin Blob File (*.puffin)<br/>Blob Type: deletion-vector-v1<br/>64-bit Roaring Bitmap (已合并 16 rows)"]
        D3 -->|"唯一活跃指针"| MF
        MF -->|"单次 Range GET (384 B)"| PUF
    end
```

### 3.1 V3 Deletion Vector 的底层物理规范
Iceberg V3 复用侧车文件格式 **Puffin（`*.puffin`）** 承载 DV，核心设计极其克制：
1. **单 Puffin 文件打包多个 DV Blob**：一次提交改 50 个数据文件，把 50 个 `deletion-vector-v1` Blob 顺序写入同一 Puffin 文件，杜绝小文件爆炸；
2. **64-bit Roaring Bitmap 编码**：每个 Blob 存 `Roaring64Bitmap` 字节流（带 CRC-32 校验），体积比 Parquet 缩小一个数量级且支持 O(1) 位测试；
3. **Manifest 字节级 Range GET 寻址**：Delete Manifest 新增 `referenced_data_file`、`content_offset`、`content_size_in_bytes`，读端单次几百字节 Range GET 即可精准拉取位图；
4. **严格 1:1 预合并契约**：同一 Data File 在单快照中至多关联一个活跃 DV；再次删行时写端读取旧 DV 执行位图并集（`oldDV.or(newRows)`）产出新 Blob，旧 DV 标为 `DELETED`。

```sql
-- 升级表至 Format V3 并开启 Deletion Vectors（Spark 3.5+/4.0 + Iceberg 1.8+）
ALTER TABLE catalog.dw.orders SET TBLPROPERTIES (
    'format-version'    = '3',
    'write.delete.mode' = 'merge-on-read',
    'write.update.mode' = 'merge-on-read'
);
-- 排查某张表当前活跃 Delete File / DV 堆积情况
SELECT content, file_format, COUNT(*) AS cnt, SUM(record_count) AS del_rows
FROM catalog.dw.orders.delete_files
GROUP BY content, file_format;
```

这一设计让 Iceberg V3 的 MoR 读性能几乎追平 CoW，同时保留极低写放大，正式在读侧与 **Paimon Deletion Vectors** 站在同一起跑线。

---

## 4 生产实践检查清单

1. **慎用长期无压实的 Equality Delete**：若使用 Flink CDC 向 Iceberg V2 表写 `UPSERT`，必须配套高频后台 Compaction（如每 15–30 分钟将 Equality Delete 合并转为 Position Delete 或直接压实回 CoW Data File），否则读端 Trino/StarRocks 查询延迟会在数小时内恶化 10 倍以上。
2. **利用分区/分桶收窄 Delete File 作用域**：Position Delete 与 Equality Delete 均严格限定在**同一分区（Partition Tuple）内**生效。如果表未分区，哪怕只写了一条 Equality Delete，也会广播匹配全表所有历史数据文件！高频更新表务必配合 `days()` + `bucket(N, pk)` 缩小单次删除文件的波及半径。
3. **V2 升级 V3 的渐进路径**：在 Spark 3.5+/4.0 与 Iceberg 1.8+ 环境中，可通过 `ALTER TABLE t SET TBLPROPERTIES ('format-version'='3')` 平滑开启 V3 DV；注意确认下游所有查询引擎（Trino / StarRocks / Flink）均已升级到支持 V3 Puffin DV 的版本再开启，避免旧客户端报错。

---

## 小结

第三篇我们剖析了不可变对象存储上行级变更的三代内核：**CoW 用写放大换极致读性能；V2 MoR 用 Position/Equality Delete 换高频写能力，却受限于多删除文件扇出与 Equality 反连接开销；V3 Puffin + Roaring64 Deletion Vectors 则通过 1:1 预合并位图与 Range GET 精准寻址，终结了 MoR 读放大顽疾**。

当高频实时写入、后台 Compaction 压实、离线批量修正同时撞在同一张 Iceberg 表上时，无中心锁的湖仓引擎如何保证并发事务互不踩踏、不丢数据，又如何在运维清理时不误删正在读取的文件？下一篇我们直击事务与运维深水区——见[第四篇：乐观并发控制（OCC）、隔离级别与表维护工程（Compaction 与孤儿清理）](/2026/12/15/iceberg-4-occ-transactions-and-maintenance/)。
