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

在纯追加（Append-Only）的日志数仓场景下，对象存储的不可变性（Immutability）是实现零锁高并发读取的天赐礼物；但只要业务跨入 **MySQL / PostgreSQL CDC 实时入湖、订单状态高频回填（`MERGE INTO` / `UPSERT`）、GDPR / 个人信息保护法合规按用户精准删数**，一个尖锐的物理本质矛盾就会迎面撞来：

> **S3 / OSS 上的对象不支持随机原地覆盖（No In-Place Byte Update），且 Parquet / ORC 文件内部按列块（Column Chunk）执行字典编码、RLE 与 ZSTD 压缩——你绝对不可能原地改掉一个 256 MB Parquet 文件中间的 200 字节。**

围绕“如何在不可变列存文件上平衡**写放大（Write Amplification）**与**读放大（Read Amplification）**”，Apache Iceberg 走过了三代清晰的存储内核演进：
1. **Format V1 — Copy-on-Write（CoW，写时复制）**：把一切代价前置到写端，换取极致纯净的读性能；
2. **Format V2 — Merge-on-Read（MoR，读时归并：Position Delete & Equality Delete）**：引入两类差异化的删除文件与全局序列号偏序模型，解锁流式 CDC 与高频微批更新；
3. **Format V3 — Puffin + Roaring64 Deletion Vectors（DV，删除向量）**：用严格的 1:1 预合并位图与单次 `Range GET` 精准寻址，终结 MoR 的多文件扇出与读放大顽疾。

本篇将沿着这三代演进脉络，结合定量 I/O 数学公式、Iceberg Spec V2/V3 二进制格式与 Java 核心类（`DeleteFilter` / `PositionDeleteIndex` / `DeleteFileIndex`），把每一种行级更新内核的时空代价拆解透彻。

---

## 1 不可变存储上的本质博弈与 Copy-on-Write (CoW) 定量分析

面对一次需要修改或删除 $R_{\text{mod}}$ 行数据的事务，在不可变对象存储上只存在两种物理策略：要么**重写包含这些旧行的整个数据文件（CoW）**，要么**保留老文件不动、追加极小的增量删除标记并把合并推迟到读取时（MoR）**。

### 1.1 Copy-on-Write (CoW) 内核执行路径

CoW 是 Iceberg V1 的唯一更新机制，至今仍是离线批处理（T+1 宽表修正、低频大面积覆写）的默认配置（`write.update.mode = 'copy-on-write'`）。一次 CoW `UPDATE` / `DELETE` 的底层执行分为四步：
1. **定位受影响文件**：规划器利用第一篇讲的两级剪枝（分区投影 + Manifest `lower_bounds / upper_bounds`）筛选出候选 Data File，并在 Executor 端扫描确认实际命中被改行的 $k$ 个物理文件；
2. **整文件读出与内存替换**：将这 $k$ 个完整 Parquet 文件从对象存储全部拉回内存，解码全部列与全部未受影响的行，剔除被删行或替换为新行；
3. **全量重写新 Parquet 文件**：重新执行列式编码与 ZSTD 压缩，写出全新的 Parquet 文件上传到对象存储；
4. **原子切换 Manifest**：在新 Snapshot 的 Manifest 中，把老的 $k$ 个文件标为 `status = DELETED`，新写出的文件标为 `status = ADDED`。

### 1.2 CoW 写放大公式与边界定量推演

设表内平均单个 Parquet 文件物理大小为 $S_{\text{file}}$，本次事务修改了 $R_{\text{mod}}$ 行（单行压缩前/逻辑有效数据平均 $\bar{b}_{\text{row}}$ 字节），这些修改行分布落在了 $k$ 个不同的数据文件中，则本次写入的**物理写放大倍率（Write Amplification, $WA_{\text{CoW}}$）**为：

$$WA_{\text{CoW}} = \frac{k \cdot S_{\text{file}}}{R_{\text{mod}} \cdot \bar{b}_{\text{row}}}$$

让我们把两种完全相反的真实生产负载代入该公式，立刻就能看清 CoW 的天堂与地狱：

- **场景 A（最差场景：高频随机 CDC 点改 / 散落合规删数）**：
  - 某订单表由 $M = 2{,}000$ 个 $S_{\text{file}} = 128\text{ MB}$ 的 Parquet 文件组成（总计 256 GB）；
  - 每 5 分钟有一批 1,000 条分散的订单状态变更（$\bar{b}_{\text{row}} = 200\text{ B}$，有效变更净负载仅 **200 KB**），由于订单号随机分布，恰好命中了 $k = 500$ 个历史文件（平均每个文件只改了 2 行！）；
  - 代入公式：本次重写数据量高达 $500 \times 128\text{ MB} = \mathbf{64\text{ GB}}$，写放大达到惊人的：
    $$WA_{\text{CoW}} = \frac{64\text{ GB}}{200\text{ KB}} \approx \mathbf{3.2 \times 10^5\text{ 倍！}}$$
  - 极端情况下，即使整张表只删 1 行（$k = 1, R_{\text{mod}} = 1$），重写 1 个 128 MB 文件的写放大也高达 **$6.7 \times 10^5$ 倍**！不仅把 Spark/Flink 写任务拖死、对象存储 `PUT` 与带宽费用爆炸，而且会在极短时间内在桶里制造海量旧版本冗余文件（在 `expire_snapshots` 清理前存储成本暴涨数倍）。此外，**CoW 极大拓宽了并发冲突半径**：两个并发任务即便修改的是同一个 Parquet 文件里完全不相交的两行，只要都要把该文件标为 `DELETED`，就会在 OCC 校验阶段直接碰撞冲突（详见第四篇）。
- **场景 B（最优场景：T+1 集中批量修正 / 覆盖率高的离线重刷）**：
  - 夜间离线作业对当日分区内 20 个 128 MB 文件（共 2.56 GB）执行集中状态回填，单批修改了其中 40% 的行（净变更约 1.0 GB）；
  - 此时写放大仅为 $WA_{\text{CoW}} \approx 2.56\times$，耗时仅数十秒；而换来的收益是：**下游白天几百个 Trino/StarRocks BI 报表查询的读放大严格等于 $1.0\times$，零 Delete File 解析、零行号过滤、零 Anti-Join，且 Parquet 列存编码与统计信息 100% 保持最新最紧致！**

---

## 2 Merge-on-Read (MoR) Format V2 双删除文件内核深潜

为了在高频流式 CDC 与微批 `UPSERT` 场景下把写放大从 $10^5\times$ 打回个位数，**Iceberg Format V2** 引入了 **Merge-on-Read（MoR）** 架构，将行级 `UPDATE` 物理拆解为同一个原子事务（`RowDelta`）内的两条不可变追加操作：**写一条删除记录（Delete File）+ 写一条包含新值的数据记录（Data File）**，完全不碰原有的百 MB 基线文件。

在元数据树层面，V2 在 Manifest List 中引入了 `content` 字段将清单严格分流为 **`0 = DATA Manifest`** 与 **`1 = DELETE Manifest`**，并针对“批式定位删除”与“流式无状态主键删除”两种迥异的写入约束，同时设计了 **Position Delete** 与 **Equality Delete** 两套删除文件内核。

### 2.1 V2 正确性的数学基石：Sequence Number 偏序可见性规则

在同时存在增量 Data File 与 Delete File 的快照里，一个至关重要的问题是：**某一个 Delete File 到底应该作用在哪些 Data File 上？** 特别是当执行 `UPDATE orders SET status = 'PAID' WHERE order_id = 1001` 时，同一次提交（`sequence_number = 50`）既写出了“删除 `order_id = 1001` 的 Delete File”，又写出了“包含 `order_id = 1001, status = 'PAID'` 的新 Data File”——如果不加区分，删除文件岂不是把刚写进去的新行也顺手删掉了？

Iceberg Format V2 借助全局严格单调递增的 **`sequence_number`**（而非不可靠的物理时钟），定义了两条不容有丝毫偏差的**不对称偏序规则**：

1. **Position Delete 生效条件（非严格大于等于 `>=`）**：
   $$\text{pos\_del.sequence\_number} \ge \text{data\_file.sequence\_number}$$
   为什么允许 `=`？因为 Position Delete 精确指明了目标物理 `file_path` 与行号 `pos`，绝不可能误伤同批次刚写出的另一个新 Data File；允许 `=` 还支撑了一个高级优化——在单次批处理或流式微批去重中，可以在同一个 Snapshot 内对刚写出的新 Data File 直接附加 Position Delete！
2. **Equality Delete 生效条件（严格大于 `>`）**：
   $$\text{eq\_del.sequence\_number} > \text{data\_file.sequence\_number}$$
   **为什么必须是严格大于 `>`？** 正是因为在流式 `UPSERT` 的同一个事务（`seq = 50`）里，Writer 把针对旧版本的 Equality Delete（`order_id = 1001`, `seq = 50`）和代表新版本的 Data File（`order_id = 1001, status = 'PAID'`, `seq = 50`）打在同一个 Snapshot 提交。靠严格 `>` 约束：
   - 所有历史旧数据文件（`seq <= 49`）满足 $50 > \text{data.seq}$，旧版 `order_id = 1001` 被精准屏蔽；
   - 同批次刚写入的新数据文件（`seq == 50`）不满足 $50 > 50$，新版 `order_id = 1001` 完好保留！

此外，无论是 Position Delete 还是 Equality Delete，其作用域均被严格限定在**完全相同的分区元组（Partition Tuple）与相同的 `partition_spec_id` 内**（除非跨 Spec 演进后的兼容匹配规则），绝不会跨分区误删。

### 2.2 Position Delete File：物理坐标定位与读端归并源码解析

**Position Delete File**（`data_file.content = 1`）本质上是一张记录“**哪个物理文件的哪一行已经失效**”的坐标清单，其 Avro/Parquet/ORC 物理 Schema 与保留 Field ID 由 Spec V2 强制固化：

| 保留 Field ID | 列名 | 类型 | 是否必填 | 语义说明 |
| :---: | :--- | :--- | :---: | :--- |
| `2147483546` | **`file_path`** | `string` | Required | 被删除行所在的基线 Data File 完整 URI |
| `2147483545` | **`pos`** | `long` | Required | 该行在目标 Data File 内的 0-based 逻辑行号 |
| `2147483544` | **`row`** | `struct<...>` | Optional | 被删行的原始完整列值（仅需输出 CDC 删除前镜像时选填，常规省略以压低体积） |

**写入契约与代价**：
- Spec 强制要求单个 Position Delete File 内部所有行必须**严格按 `(file_path ASC, pos ASC)` 排序写出**。为什么？一是为了最大化 Parquet 对重复 `file_path` 字符串的 RLE/字典压缩率与 `pos` 的 Delta 编码压缩率；二是为了让 Manifest File 上收集的 `file_path` `lower_bounds / upper_bounds` 能迅速排除无关 Delete File；三是为了支持读端无需全量重排即可直接流式归并！
- **写端局限**：为了拿到 `(file_path, pos)`，写端在写删除记录前**必须先扫描定位受影响的 Data File**（Spark/Trino 执行 `MERGE INTO` 时通过隐藏元数据列 `_file` 和 `_pos` 直接投影拿到坐标）。因此 Position Delete 非常契合 **Spark / Trino 批式或微批 `UPDATE/DELETE/MERGE`**，却很难被无状态的 Flink CDC 直接使用。

**读端源码路径（`DeleteFileIndex` → `DeleteFilter` → `PositionDeleteIndex`）**：
在规划与执行读取时，Iceberg 通过如下流程将 Position Delete 精准注入 Parquet 扫描流水线：

```java
// 精简自 org.apache.iceberg.data.DeleteFilter & org.apache.iceberg.deletes.Deletes (Apache Iceberg 1.6+)
public CloseableIterable<T> filter(CloseableIterable<T> records) {
    // 1. 规划期 DeleteFileIndex 已为当前 DataFile 筛选出全部满足
    //    (partition 相同 && posDel.seq >= data.seq && file_path 落入 bounds 或匹配 referenced_data_file) 的删除文件
    CloseableIterable<T> remaining = applyPosDeletes(records);
    // 2. 再叠加本分区的 Equality Deletes（若存在）
    return applyEqDeletes(remaining);
}

private CloseableIterable<T> applyPosDeletes(CloseableIterable<T> records) {
    if (posDeletes.isEmpty()) {
        return records;
    }
    // 将关联到当前 filePath 的多个 Position Delete File 合并读入内存 BitmapPositionDeleteIndex
    // 底层封装 Roaring64Bitmap，实现 O(1) 行号查表跳过
    PositionDeleteIndex deleteIndex = Deletes.toPositionIndex(
        filePath,
        openPosDeletes(posDeletes)
    );
    return CloseableIterable.filter(records, record -> !deleteIndex.isDeleted(pos(record)));
}
```

**V2 Position Delete 的隐性天花板——“多删除文件扇出（Delete File Fan-out）”**：
虽然单个 Position Delete 读取比 CoW 轻得多，但在 V2 规范里并没有限制“一个 Data File 最多只能关联几个 Position Delete File”。假设每 10 分钟跑一次微批 `MERGE INTO`，连续运行 12 小时未触发 Compaction，同一个热点历史 Data File 的不同行被先后删了 72 次：
- 此时该 Data File 会关联多达 **72 个分散的 Position Delete File**，且每个共享型 Position Delete File 里还混杂着同分区另外 200 个 Data File 的删除坐标；
- 读取这 1 个 Data File 时，Executor 必须发起 **72 次额外 S3 GET**，打开 72 个 Parquet Footer，过滤跳过大量无关 `file_path` 的记录，再把 72 份行号集合归并进内存 `PositionDeleteIndex`！当高并发查询来袭时，光读这些碎 Position Delete 文件的元数据与网络 I/O 就会让 P99 延迟恶化 **3×–10×**。

### 2.3 Equality Delete File：Flink CDC 写入利器与读放大雪崩根源

针对 Flink CDC 消费 MySQL/PostgreSQL Binlog 实时流写入的场景，上游每秒推来数万条 `DELETE` / `UPDATE_BEFORE` 事件，记录里**只有主键值（例如 `order_id = 900123`）**，根本不知道该行历史数据躺在 S3 哪个 Parquet 文件的第几行。如果要求 Flink 去反查百 TB 历史表拿 `(file_path, pos)`，实时链路延迟会瞬间崩塌。

为此，Iceberg V2 祭出了 **Equality Delete File（`data_file.content = 2`）**：
- **写入端零历史查询（$O(1)$ 纯追加）**：Writer 只需把被删记录的主键列值（如仅含 `order_id` 一列）直接写成极小的 Parquet/Avro 文件，在 Manifest `data_file` 条目中标记 `content = 2` 与 `equality_ids = [1]`（指向主键列 `field_id = 1`），连同新版本数据文件一起在本次 Checkpoint 原子提交！写放大几乎接近理论极限 **$1.0\times$**。
- **读端代价——全分区反半连接（Anti-Join）与 $O(M \cdot K)$ 读放大雪崩**：

```mermaid
flowchart LR
    subgraph Partition["同一分区内的活跃文件 (未 Compaction 积累 4 小时)"]
        D1["Data File #1<br/>seq = 10 (256 MB)"]
        D2["Data File #2<br/>seq = 25 (256 MB)"]
        DM["Data File #M (M=500)<br/>seq = 200 (256 MB)"]

        E1["Eq Delete #1<br/>seq = 11 (2 MB)"]
        E2["Eq Delete #2<br/>seq = 26 (2 MB)"]
        EK["Eq Delete #K (K=240)<br/>seq = 250 (2 MB)"]
    end

    D1 -->|"匹配所有 seq > 10<br/>加载全部 240 个 EqDel"| AJ1["Task 1: Hash Anti-Join<br/>被迫读入主键列 + 构造千万级 HashSet"]
    D2 -->|"匹配所有 seq > 25<br/>加载 239 个 EqDel"| AJ2["Task 2: Hash Anti-Join"]
    DM -->|"匹配所有 seq > 200<br/>加载 50 个 EqDel"| AJM["Task M: Hash Anti-Join"]

    E1 -.-> AJ1
    E2 -.-> AJ1
    EK -.-> AJ1
    E2 -.-> AJ2
    EK -.-> AJ2
    EK -.-> AJM
```

我们来定量推演 **Equality Delete 在缺乏高频 Compaction 时的读放大雪崩**：
假设某日分区有 $M = 500$ 个基线 Data File（128 GB），Flink CDC 每 1 分钟提交 1 个包含 $R_{\text{eq}} = 50{,}000$ 条删除主键的 Equality Delete File（单文件约 $S_{\text{eq}} = 2\text{ MB}$），持续 4 小时未压实，累积了 $K = 240$ 个 Equality Delete File：
1. **文件扇出乘积爆炸**：规划器为每个 Data File 按 `eq_del.seq > data.seq` 绑定删除文件，平均每个 Data File 关联 $\approx K / 2 = 120$ 个 Equality Delete（最老的基线文件关联全部 240 个），全分区 500 个 ScanTask 累计触发的 Equality Delete 文件读取次数高达：
   $$N_{\text{eq\_reads}} \approx M \times \frac{K}{2} = 500 \times 120 = \mathbf{60{,}000\text{ 次对象存储 GET！}}$$
   即使单次读取只有 2 MB，累计重复拉取与反序列化流量也高达 **$120\text{ GB}$**——几乎与整分区基线数据等量（若引擎未开启跨 Split 共享缓存，S3 带宽直接被打爆）；
2. **Executor 堆内存 OOM 风险**：单个 Task 为了对 1 个基线 Data File 执行反半连接，必须把关联的 240 个 Equality Delete 中的 $240 \times 50{,}000 = \mathbf{1{,}200\text{ 万个}}$删除主键全部加载进 Java `StructLikeSet` 哈希表，单 Task 堆内存占用直接突破 **1.5 GB – 3 GB**，并发跑 8 个 Task 立刻 OOM！
3. **击穿列存裁剪（Column Pruning）**：假设分析查询是 `SELECT SUM(amount) FROM orders WHERE dt = '2026-12-15'`，本来只需读取 `amount` 这一列（8 字节定长，压缩后每文件仅几 MB）；但由于分区内存在基于 `order_id`（或复合主键 `(tenant_id, order_id)`）的 Equality Delete，读端**被迫额外解压并读取所有 Data File 的主键列**去做逐行哈希比对，让列存的 I/O 优势瞬间打折！
4. **未分区表的核弹效应**：如果建表时忘了设置分区（Unpartitioned Table），即便你只通过 Flink 写入了 **1 条** Equality Delete，它也会广播关联到全表几万个历史数据文件上，直接把整张表的查询速度拖垮一个数量级！

> **核心工程结论**：在 Iceberg V2 中，Equality Delete 的定位本质上是**面向流式高频写入的临时增量缓冲层（Short-lived Write Buffer）**，绝对不能长期裸奔堆积，必须依赖高频后台 Compaction 快速将其“消化”为基线 Data File 或 Position Delete / Deletion Vectors。

---

## 3 Iceberg Format V3 里程碑革命：Puffin + Roaring64 Deletion Vectors (DV)

痛定思痛，Apache Iceberg 社区在 **Format Specification V3**（随 Iceberg `1.8+` 与 Spark `3.5+/4.0` 落地）中，吸纳了 Delta Lake Deletion Vectors 与 [Apache Paimon Deletion Vectors](/2026/12/05/paimon-storage-2-lsm-deletion-vectors/) 的核心思想，正式推出了面向下一代湖仓的终极行级删除方案——**基于 Puffin 容器与 64-bit Roaring Bitmap 的 Deletion Vectors（DV）**。

### 3.1 V3 Deletion Vectors 物理布局与二进制契约

V3 Deletion Vectors 用四个极其克制且优雅的规范级约束，一举根治了 V2 Position Delete 的所有历史顽疾：

```mermaid
flowchart TB
    subgraph DM["Delete Manifest (Avro, content = 1)"]
        E1["Entry 1 (file_format = PUFFIN)<br/>referenced_data_file = data/0001.parquet<br/>content_offset = 4<br/>content_size_in_bytes = 18,432"]
        E2["Entry 2 (file_format = PUFFIN)<br/>referenced_data_file = data/0002.parquet<br/>content_offset = 18,436<br/>content_size_in_bytes = 6,144"]
    end

    subgraph Puffin["单个合并 Puffin 文件 (data/dv-9a8b7c.puffin)"]
        H["Header Magic: 'PFA1' (4B)"]
        B1["Blob #1: deletion-vector-v1<br/>(Offset 4, Length 18,432B)<br/>[Len 4B][Magic D1D33964][Roaring64Bitmap][CRC32 4B]"]
        B2["Blob #2: deletion-vector-v1<br/>(Offset 18,436, Length 6,144B)<br/>[Len 4B][Magic D1D33964][Roaring64Bitmap][CRC32 4B]"]
        F["Puffin Footer (JSON Blobs Metadata + FooterMagic)"]
    end

    subgraph Data["基线 Parquet Data Files"]
        DF1["data/0001.parquet (256 MB)<br/>严格至多绑定 1 个活跃 DV"]
        DF2["data/0002.parquet (256 MB)<br/>严格至多绑定 1 个活跃 DV"]
    end

    E1 == "单次精准 Range GET (4..18435)" ==> B1
    E2 == "单次精准 Range GET (18436..24579)" ==> B2
    B1 -. "O(1) 位图过滤行号" .-> DF1
    B2 -. "O(1) 位图过滤行号" .-> DF2
```

逐条拆解这套设计的四大内核突破：

#### 突破一：Puffin 容器 + `deletion-vector-v1` Roaring64 二进制编码
- **Puffin 文件格式**：Iceberg 原生设计的轻量级索引/统计 Blob 容器（最初用于存放 Theta Sketch NDV 统计），允许把同一次事务影响到的 500 个 Data File 对应的 500 个小 DV **打包进单个 Puffin 文件里顺序写出**，一次 `PUT` 搞定，彻底避免在对象存储上制造海量几 KB 的小删除文件！
- **`deletion-vector-v1` Blob 内部二进制布局**：
  ```text
  +--------------------+------------------------+-----------------------------------+--------------------+
  | Blob Length (4B BE)| Magic (4B): 0xD1D33964 | Roaring64Bitmap Portable Bytes    | CRC-32 Checksum(4B)|
  +--------------------+------------------------+-----------------------------------+--------------------+
  ```
  底层采用 **64-bit Roaring Bitmap（`Roaring64Bitmap`）** 存储被删除的 0-based 行号集合：高 32 位作为有序桶键，低 32 位自适应在三种容器间动态切换——稀疏删除（< 4,096 行/64K 块）用紧凑有序 16-bit `ArrayContainer`（每删 1 行仅占 **2 字节**！），稠密删除自动切换为 8 KB `BitmapContainer`（每行仅 **1 bit = 0.125 字节**），连续段删除则压缩为 `RunContainer`（仅存 `[start, len]`）。相比 Parquet 存储 `(string file_path, long pos)`，空间缩小 **5×–20×**，且反序列化耗时降到**亚毫秒级**。

#### 突破二：Manifest 级精确字节偏移（$O(1)$ Range GET 直读）
注意看上方 Delete Manifest Entry 中 V3 启用的三个关键字段：
- `referenced_data_file`：**强制必填**，将一条 DV 元数据与唯一一个基线 Data File 精确锁定，彻底省去规划期按 `file_path` 上下界模糊扫描的开销；
- `content_offset` 与 `content_size_in_bytes`：直接把该 Data File 专属 DV Blob 在 Puffin 文件内部的**精确字节起点和长度**记录在 Delete Manifest 里！
- **结果**：读端扫描 `data/0001.parquet` 时，**连 Puffin 文件的 Footer 都不需要读**，直接拿着 Manifest 给出的 `(offset, size)` 向 S3/OSS 发**唯一一次精准 `Range GET`**，只拉回属于自己这一个数据文件的那十几 KB 位图字节，零冗余流量、零过滤开销！

#### 突破三：严格的 1:1 预合并契约（At Most One Active DV per Data File）
这是 V3 DV 真正封神的一条架构铁律：**Iceberg Format V3 规范硬性规定——在任意单个 Snapshot 内，同一个 Data File 至多只能关联 1 个活跃的 Deletion Vector（并且禁止与旧式 V2 File-scoped/Partition-scoped Position Delete 混存）！**

当同一份 `data/0001.parquet` 遭遇第二次甚至第一百次行级删除时，写端执行**极轻量的就地预合并（Eager DV Merging）**：
1. 写端只需通过单次 `Range GET` 读出 `data/0001.parquet` 当前关联的旧 DV（通常仅几 KB 到几十 KB，绝不触碰 256 MB 的 Parquet 主文件！）；
2. 在内存中加载为 `Roaring64Bitmap`，与本次新删除的行号集合执行位图并集：`mergedBitmap = oldDV.or(newDeletedPositions)`；
3. 将合并后的新位图追加打包进本次事务的新 Puffin 文件中；
4. 在新 Snapshot 的 Delete Manifest 中，把指向旧 DV Blob 的条目置为 `status = DELETED`，新增指向新 DV Blob 的条目（`status = ADDED`）。

```java
// Iceberg V3 写入端 DV 1:1 预合并核心逻辑示意 (基于 BaseDVFileWriter / PositionDeleteIndex)
PositionDeleteIndex existingDV = loadExistingDV(dataFile); // 单次 Range GET (数 KB)
PositionDeleteIndex mergedDV = new BitmapPositionDeleteIndex();
if (existingDV != null) {
    mergedDV.merge(existingDV);                            // 纳秒级 Roaring64 位图并集
}
for (long newlyDeletedPos : newlyDeletedPositions) {
    mergedDV.delete(newlyDeletedPos);
}
// 将 mergedDV 序列化写入本次提交共享的 Puffin 容器，返回携带精确 offset/size 的 DeleteFile 元数据
DeleteFile newDVEntry = dvWriter.write(dataFile.location(), mergedDV);
// 事务提交：atomic RowDelta -> remove(oldDVEntry) + add(newDVEntry)
```

**定量对比 V2 Position Delete vs V3 DV（百次微批更新同一 256 MB / 1 亿行文件）**：
- 假设连续 100 次微批 `UPDATE`，每次在该 256 MB 文件里随机改 100 行（累计删 10,000 行）：
  - **CoW**：重写 100 次 256 MB = **25.6 GB 写流量**；
  - **V2 Position Delete**：写 100 个 Parquet Delete File（每文件约 150 KB），读端打开该数据文件时被迫触发 **100 次 S3 GET** 并解析 100 个 Parquet Footer 与冗余 `file_path`；
  - **V3 Deletion Vectors**：每次写端仅拉取前一次几 KB 的旧 DV 做位图并集并追加进新 Puffin，累计写放大远低于 CoW 3 个数量级；而无论经过多少次更新，**读端永远恒定为 1 次 ~20 KB 的 `Range GET` + 0.2 ms Roaring64 反序列化**，读吞吐几乎追平 CoW（端到端扫描延迟差距通常 < 5%）！

#### 突破四：V2 到 V3 的平滑演进与 SQL 实战
在 Spark 3.5+/4.0 与 Iceberg 1.8+ 环境中，存量 V2 表可以直接在线升级至 Format V3 并启用 Deletion Vectors，历史未改动的旧 V2 Position Delete 会被兼容读取，而在下一次更新或 Compaction 时自动无缝转化为 V3 Puffin DV：

```sql
-- 1. 平滑升级存量表至 Format V3，并为 DELETE/UPDATE/MERGE 启用基于 DV 的 MoR 模式
ALTER TABLE catalog.dw.orders SET TBLPROPERTIES (
    'format-version'    = '3',
    'write.delete.mode' = 'merge-on-read',
    'write.update.mode' = 'merge-on-read',
    'write.merge.mode'  = 'merge-on-read'
);

-- 2. 在线诊断当前表的活跃 Delete File / DV 分布与堆积健康度
SELECT
    content,                       -- 1 = POSITION_DELETES / DV, 2 = EQUALITY_DELETES
    file_format,                   -- PARQUET (V2) vs PUFFIN (V3 DV)
    COUNT(*)                        AS delete_entry_cnt,
    COUNT(DISTINCT file_path)       AS physical_file_cnt,
    SUM(record_count)               AS total_deleted_rows,
    ROUND(SUM(file_size_in_bytes) / 1048576, 2) AS total_size_mb
FROM catalog.dw.orders.delete_files
GROUP BY content, file_format;
```

通过观察上面监控 SQL 中 `delete_entry_cnt` 与 `physical_file_cnt` 的比值，可以直观看到 Puffin 的多 DV 打包压缩效果（例如 500 条 DV 元数据物理上仅对应 2–3 个 Puffin 文件！）。这一架构也让 Iceberg V3 在 MoR 读性能维度正式与 [Paimon Primary-Key Table Deletion Vectors](/2026/12/05/paimon-storage-2-lsm-deletion-vectors/) 站在了同一起跑线。

---

## 4 四代/四维行级更新内核全景定量对照

为了帮助架构师在真实业务选型中一目了然地做出权衡，下表从写入、读取、并发、列裁剪与 Compaction 依赖五个维度，对 Iceberg 四种行级变更机制进行全景横向对比：

| 对比维度 | Copy-on-Write (CoW) | V2 MoR: Position Delete | V2 MoR: Equality Delete | V3 MoR: Deletion Vectors (DV) |
| :--- | :--- | :--- | :--- | :--- |
| **写放大倍率 ($WA$)** | **极高**（随机点改达 $10^4\times \sim 10^6\times$） | 低（仅写 `(file_path, pos)` 坐标） | **极低（接近 $1\times$）** | **极低**（仅合并重写数 KB 位图并打包 Puffin） |
| **写端是否需读历史数据** | 是（整份受影响基线 Parquet） | 是（需定位目标行 `(file_path, pos)`） | **否（纯无状态 $O(1)$ 追加）** | 是（仅定位坐标 + 读旧 DV，不重写主文件） |
| **单 Data File 关联删除数** | `0`（无删除文件） | $0 \sim d$ 个（无上限，存在扇出膨胀） | $0 \sim K$ 个（同分区所有新于己的 EqDel） | **严格 $\le 1$ 个**（1:1 预合并契约） |
| **读放大与内存/CPU 开销** | **最优（$1.0\times$，零合并）** | 中等（多 Delete 文件打开 + 过滤合并） | **极差**（$O(M \cdot K)$ 扇出 + 全分区 Anti-Join 易 OOM） | **逼近 CoW**（单次 KB 级 Range GET + $O(1)$ 位图查表） |
| **是否破坏列存裁剪** | 否 | 否（仅依赖隐式行号 `pos`） | **是**（被迫额外解压读取主键列做反连接） | 否（仅依赖隐式行号 `pos`） |
| **并发写冲突半径** | 极大（整文件级冲突） | 较小（仅当并发操作重写同一文件时冲突） | 极小（支持高并发流式追加） | 较小（仅针对同一 Data File 的 DV 合并做乐观重试） |
| **对 Compaction 强依赖度** | 无需合并删除，仅按需合并小文件 | 中（需定期将多份碎 PosDel 压回基线） | **极强（必须高频分钟级压实，否则读端雪崩）** | 低～中（单文件删除占比过高如 > 20% 再触发重写即可） |
| **核心适用引擎与场景** | T+1 批式大面积修正、读远大于写报表 | Spark/Trino V2 生态下的微批 `UPDATE/MERGE` | **Flink CDC 实时高频无状态 `UPSERT` 缓冲层** | **现代湖仓通用首选**（微批更新、合规删数、Compaction 目标层） |

**高阶工程技巧：按操作类型混合配置（Hybrid Mode）**
Iceberg 并不要求整张表的所有 DML 操作绑定同一种模式！你可以针对同一张表的不同操作粒度精细组合：

```sql
ALTER TABLE catalog.dw.orders SET TBLPROPERTIES (
    -- 零星合规删数与状态单点更新走 MoR (V3 下自动落为 Deletion Vectors)
    'write.delete.mode' = 'merge-on-read',
    'write.update.mode' = 'merge-on-read',
    -- 夜间 T+1 大批量整分区 MERGE INTO 覆盖率高，直接走 CoW 保持数据文件紧致
    'write.merge.mode'  = 'copy-on-write'
);
```

---

## 5 生产避坑与配置检查清单

1. **严禁让 Equality Delete 长期无 Compaction 裸奔**：只要 Flink CDC 作业向 Iceberg V2/V3 表写入 `UPSERT`（产出 Equality Delete），就**必须在同一天上线高频后台维护任务**（例如每 15–30 分钟通过 Spark `rewrite_data_files` 或 Flink 异步 Compaction 将 Equality Delete 压实消除），并配合监控告警规则：当单分区活跃 `equality_delete` 文件数超过 `50` 或删除行数占比超过 `10%` 时立即触发紧急压实。
2. **绝不给高频更新表建“无分区表”**：Position Delete、Equality Delete 与 V3 DV 均以分区（Partition Tuple）作为天然隔离边界。高频 CDC/更新表务必合理设计复合隐藏分区（例如 `days(create_time)` + `bucket(32, order_id)`），把单次删除文件的影响半径从全表收窄到单个分桶的数个文件以内。
3. **V2 升级 V3 前务必完成全链路引擎版本清点**：将表 `format-version` 从 `2` 升级到 `3` 是**不可逆的单向元数据升级**。执行 `ALTER TABLE ... SET TBLPROPERTIES ('format-version'='3')` 之前，必须确认读写该表的所有计算引擎（Spark / Flink / Trino / StarRocks / DuckDB / PyIceberg）均已升级到支持 V3 Specification 与 Puffin Deletion Vectors 的发行版，避免老旧下游查询引擎在解析到 `file_format = 'PUFFIN'` 时直接报错中断业务。
4. **合理设置 DV 触发重写阈值**：即便 V3 DV 让读放大微乎其微，如果某个 256 MB Data File 累计被删除了 40% 以上的行，读端扫描 Parquet 时依然要解压并丢弃 40% 的无效字节（存储空间也白白浪费）。在后台定期调度 `rewrite_data_files` 时，可配置参数 `delete-file-threshold` 与 `delete-ratio-threshold`（如单文件删除行比例超过 `0.2` 即将其纳入重写候选集），实现“低删率靠 DV 扛、高删率靠异步重写回收空间”的黄金平衡。

---

## 小结

第三篇我们完整走过了不可变对象存储上实现行级变更的三代内核演进：
1. **Copy-on-Write (CoW)** 用高达 $10^5\times$ 的随机写放大换取 $1.0\times$ 极致读性能，是离线批量集中重写的最佳拍档，却无法承受高频散点变更；
2. **Format V2 Merge-on-Read** 依托严格不对称的序列号偏序（Position Delete `>=` vs Equality Delete `>`），同时给出了面向批处理的 `Position Delete`（写需定位坐标、读有小文件扇出瓶颈）与面向 Flink CDC 无状态流写的 `Equality Delete`（写放大近 $1\times$，但读端面临 $O(M \cdot K)$ 反半连接雪崩与列裁剪失效）；
3. **Format V3 Puffin + Roaring64 Deletion Vectors** 通过“Puffin 打包 + Manifest 精准字节 `Range GET` + 每数据文件严格 1:1 预合并位图”三大突破，同时兼得近似 CoW 的读性能与远低于 CoW 的写放大，补齐了 Iceberg 存储内核的最后一块短板。

至此，单张表的元数据树（第一篇）、分区与 Schema 演化（第二篇）以及行级更新删除（第三篇）已经全部打通。接下来真正的分布式深水区扑面而来：**当实时 Flink 流、离线 Spark 修正与后台 Compaction 三个作业在同一秒钟同时向同一张 Iceberg 表提交快照时，无中心锁的乐观并发控制（OCC）如何判定哪些冲突可以安全自动重试、哪些必须中断报错？`Serializable` 与 `Snapshot Isolation` 在校验逻辑上有何本质差别？以及如何安全做 `expire_snapshots` 与 `remove_orphan_files` 绝不误删在读文件？** 下一篇我们进入事务与表维护工程深水区——见[第四篇：乐观并发控制（OCC）、隔离级别与表维护工程（Compaction 与孤儿清理）](/2026/12/15/iceberg-4-occ-transactions-and-maintenance/)。
