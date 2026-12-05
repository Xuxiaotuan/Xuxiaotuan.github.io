---
layout: post
title: "Paimon 存储内核（二）：LSM 多路归并、S3 随机 Seek 与 Deletion Vectors"
description: "从现网 RustFS S3AInputStream 随机 Seek 日志出发，深入 Paimon 1.2.0 源码与实机字节布局，对比 6 路 L0 Merge-on-Read 与 19 字节 RoaringBitmap 删除向量。"
permalink: /2026/12/05/paimon-storage-2-lsm-deletion-vectors/
keywords: Apache Paimon, LSM-Tree, Deletion Vectors, RoaringBitmap, Merge-on-Read, S3AInputStream, Pekko
categories: [Paimon]
tags: [Paimon, LSM-Tree, DeletionVectors, S3, Pekko, 源码分析]
mermaid: true
math: true
last_modified_at: 2026-12-05
---

在摸底 `bigdata-lab` 集群上每 10 分钟运行一次的 `bigdata-paimon-maintenance` 任务日志时，我们在短短 `400ms` 窗口内抓到了连续 30 条一模一样的 S3A 客户端日志：

```text
INFO org.apache.hadoop.fs.s3a.S3AInputStream - Switching to Random IO seek policy
```

很多人第一次把主键表放到 S3 / `RustFS` 对象存储上并用查询网关直连时都会困惑：**表里明明只有几百上千行热点数据，为什么查询延迟比同等体积的普通 Parquet Hive 表高出一截，且对象存储侧监控到密集的小范围 HTTP `Range GET` 请求？开启 `'deletion-vectors.enabled' = 'true'` 之后，为什么不仅读取路径变了，连写端的本地磁盘要求也跟着变了？**

本文沿着 **Apache Paimon `1.2.0`** 的读写源码与 `RustFS 1.0.0 + pekko-query-server` 实机对照实验（**EXP-2**），把主键表桶内 LSM 树、S3 随机 Seek 放大以及 Deletion Vectors（DV）的真实字节结构彻底拆开。

## 1. 为什么主键表在对象存储上容易触发随机 Seek 与读放大？

先看那条 `Switching to Random IO seek policy` 是怎么来的。`S3AInputStream` 默认以顺序流模式（`normal`）打开对象；一旦上层 Reader 执行反向跳转或跨块跳跃 `seek()`（比如先跳到文件末尾读 Parquet Footer，再跳回文件头部按列块读取需要的 Column Chunk，中间跳过未投影的列），`S3AInputStream` 就会自动中止当前长连接流并切换为 `random` 策略，后续按块发起独立的 HTTP `Range: bytes=start-end` 请求。

对于单张不可变 Parquet 表，1 个文件只需打开 1 次；但在 Paimon 主键表中，每个分桶（`bucket-k`）内部都是一棵独立的 **LSM-Tree（`MergeTree`）**：

- **`Level 0`（L0）**：每次流式 Checkpoint 刷盘直接生成新的 L0 Parquet 文件。**不同 L0 文件之间的主键区间完全重叠**，每个单独的 L0 文件就是一个 `SortedRun`；
- **`Level 1 .. Level 5`（高层）**：经后台 Compaction 归并下沉后，同一层级内部各文件的主键区间互不重叠，整层合起来构成一个 `SortedRun`。

设某个分桶当前有 $K$ 个主键区间存在交集的 `SortedRun`（例如连续 6 次流式提交尚未完成 Compaction，产生 6 个 L0 文件），读端要为 `pekko-query-server` 返回去重后的最新主键行，代价是什么？

1. **必须同时打开全部 $K$ 个 Parquet 文件**：因为同一个 `order_id = 42` 的插入、三次改价和最终删除可能散落在 6 个文件里；
2. **强制带上主键列与序列号列做堆归并**：哪怕用户的 SQL 只查 `SELECT amount FROM orders`，底层也必须额外读出 `_KEY_dt`、`_KEY_order_id`、`_SEQUENCE_NUMBER` 和 `_VALUE_KIND` 四个系统元数据列送进最小堆（[`SortMergeReaderWithMinHeap`](https://github.com/apache/paimon/blob/release-1.2.0/paimon-core/src/main/java/org/apache/paimon/mergetree/compact/SortMergeReaderWithMinHeap.java)），边按主键有序归并边调用 `MergeFunction` 折叠旧版本；
3. **`DataSplit.rawConvertible()` 退化为 `false`**：无法把底层 Parquet 文件直接交给向量化批式原语直通扫描，所有行都必须逐条穿过键比较器。

也就是说，列存随机跳转遇上 $K$ 路重叠 Sorted Run，会把对象存储的 `HEAD / Range GET` 请求数和 CPU 键比较开销同步放大 $O(K)$ 倍——这就是传统 **Merge-on-Read（MOR）** 在对象存储交互式查询场景下的核心瓶颈。

## 2. Deletion Vectors（删除向量）改写了什么契约？

如果既不想承受 Copy-on-Write（COW）每次改几行就重写整份几百 MB L5 Parquet 基线文件的写放大，又想让读端像读普通单文件 Parquet 一样**零归并直读（Read-Optimized）**，唯一的办法就是**把“谁覆盖了谁”从读时推迟计算前移到 Compaction / Lookup 时计算，并用一份极小的外部位图标记基线文件里失效的行号（Row Position）**。

```mermaid
flowchart LR
    subgraph MOR["传统 MOR (deletion-vectors.enabled = false)"]
        L0_1["L0 文件 1 (+I 200 行)"] --> SM["SortMergeReader (6 路最小堆归并)"]
        L0_2["L0 文件 2..5 (+U 覆盖 100 行)"] --> SM
        L0_6["L0 文件 6 (-D 删除 20 行)"] --> SM
        SM --> OUT1["输出 180 条存活行 (rawConvertible = false)"]
    end

    subgraph DV["Deletion Vectors (deletion-vectors.enabled = true)"]
        BASE["L5 基线文件 (200 物理行)"] --> ADV["ApplyDeletionVectorReader"]
        BM["index/index-* (19B RoaringBitmap 屏蔽 20 行)"] --> ADV
        ADV --> OUT2["按行号位图跳过失效行 -> 180 行 (rawConvertible = true)"]
    end
```

### 源码里的隐藏门槛：为什么开启 DV 必须配置本地 `IOManager`？

在编写本次实机探针时，如果我们直接对开启了 `deletion-vectors.enabled = true` 的表调用 `table.newStreamWriteBuilder().newWrite()` 而不挂载 `IOManager`，Paimon `1.2.0` 会在第一条数据写入时立即抛出异常：

```text
java.lang.RuntimeException: Can not use lookup, there is no temp disk directory to use.
    at org.apache.paimon.operation.KeyValueFileStoreWrite.createLookupLevels(KeyValueFileStoreWrite.java:392)
```

这行报错直接揭示了 DV 在写端的工作原理：
1. 开启 DV 后，Paimon 强制将 L0 下沉机制绑定到 **`LookupLevels`**（与 `changelog-producer = lookup` 共用同一套本地点查底座）；
2. 当新一批 L0 更新（例如 `+U(order_id=5)` 或 `-D(order_id=181)`）触发 Compaction 时，Rewriter 需要知道 `order_id=181` 之前究竟躺在哪一个高层（如 L5）Parquet 文件的第几行（Row Position）；
3. 远端 `RustFS` 上的 Parquet 文件本身没有按主键随机点查行号的毫秒级索引，因此 `LookupLevels` 会按需把涉及的高层文件拉取到本地 `IOManager` 管理的临时磁盘目录中，构建带 **BloomFilter + 块级索引的本地持久化键值缓存文件（包含物理行号位置信息）**；
4. 一旦在 L5 文件 `data-73ef2222...-1.parquet` 的第 `180..199` 号位置查到旧记录，Paimon **完全不需要重写这份 L5 Parquet 文件**，只需在内存里把该文件对应的 [`BitmapDeletionVector`](https://github.com/apache/paimon/blob/release-1.2.0/paimon-core/src/main/java/org/apache/paimon/deletionvectors/BitmapDeletionVector.java)（底层封装 32 位 `RoaringBitmap`）第 `180..199` 位置 `1`，再把序列化后的紧凑位图追加写成 `index/index-*` 文件即可！

> **工程启示**：在自研流写程序或嵌入式同步服务中直调 Paimon Core API 写入 DV 表（或 `lookup` 表）时，必须显式为 `TableWrite` 绑定带充足本地 NVMe/SSD 空间的 `IOManager.create(localTmpDir)`，并在关闭写器时释放目录；Flink / Spark 连接器之所以无感，是因为引擎框架默认把 TaskManager / Executor 的本地临时盘传给了 `withIOManager`。

### 读端如何消费 DV？看 `ApplyDeletionVectorReader.java`

我们核对 `paimon-bundle-1.2.0.jar` 中的 [`ApplyDeletionVectorReader`](https://github.com/apache/paimon/blob/release-1.2.0/paimon-core/src/main/java/org/apache/paimon/deletionvectors/ApplyDeletionVectorReader.java)（行号 38–60）：

```java
// org.apache.paimon.deletionvectors.ApplyDeletionVectorReader (Paimon 1.2.0)
public class ApplyDeletionVectorReader implements FileRecordReader<InternalRow> {
    private final FileRecordReader<InternalRow> reader;
    private final DeletionVector deletionVector;

    @Override
    public FileRecordIterator<InternalRow> readBatch() throws IOException {
        FileRecordIterator<InternalRow> batch = reader.readBatch();
        if (batch == null) {
            return null;
        }
        return batch.filter(deletionVector); // 利用 batch.returnedPosition() 按物理行号 O(1) 过滤！
    }
}
```

对比 `SortMergeReader`，`ApplyDeletionVectorReader` 连主键列都不需要强制读取和比较！底层 Parquet `FileRecordIterator` 每吐出一行自带该行在文件内的从 0 开始递增偏移 `returnedPosition()`，只需在内存中的 `RoaringBitmap` 里做一次位测试 `!deletionVector.isDeleted(pos)` 即可过滤掉被更新或删除的旧行。

## 3. 实机对账 EXP-2：6 个 L0 Run vs 19 字节删除位图

我们在 `bigdata-lab`（`JdbcCatalog` + `RustFS 1.0.0`）上建立两张单分桶（`bucket = 1`）对照表 `orders_mor` 与 `orders_dv`，灌入完全相同的 **6 批次混合负载**：
- **批次 1**：插入 `order_id = 1..200` 共 200 行（在 `orders_dv` 上先压入 L5 基线层）；
- **批次 2～5**：分 4 轮交叉更新 `order_id = 1..100` 的金额与状态（共 100 次 `UPDATE_AFTER`）；
- **批次 6**：删除 `order_id = 181..200` 共 **20 行**（`DELETE`），并在 `orders_dv` 上触发增量 `compact(full = false)`（不强制全量重写 L5 基线文件）。

理论存活真值为 **`180` 行**（`1..100` 为更新后新值，`101..180` 为初始值，`181..200` 已删除）。我们同时在探针中检查 Paimon `ReadBuilder` 为两张表规划出的 `DataSplit` 内部属性、运行时实际实例化的 `RecordReader` 类名、字节级 `DeletionFile` 切片，以及 `pekko-query-server` 跨网络读回的逐字段对账结果（见 [`part1-2-evidence.txt`](/assets/paimon-storage-series/part1-2-evidence.txt)）：

| 实机观测指标 | `orders_mor` (`deletion-vectors.enabled = false`) | `orders_dv` (`deletion-vectors.enabled = true`) |
|---|---|---|
| **生成快照总数** | `6`（每次流式提交 1 个 `APPEND` 快照） | `12`（6 次 `APPEND` + 6 次 `COMPACT` 快照对） |
| **`DataSplit.dataFiles` 数量与层级** | **`6` 个文件**（`L0 L0 L0 L0 L0 L0`） | **`1` 个文件**（`L5`，物理行数 `200`） |
| **`DataSplit.rawConvertible()`** | **`false`**（存在重叠键，禁止原始文件直读） | **`true`**（全分片无重叠键，允许直读裁剪） |
| **`pekko-query-server` 打开的 `RecordReader`** | `org.apache.paimon.table.source.KeyValueTableRead$1`（内部包装多路 `SortMergeReader`） | **`org.apache.paimon.deletionvectors.ApplyDeletionVectorReader`** |
| **RustFS 上的 `DeletionFile` 字节切片** | 无 | `index-9f66f8bc-961e-46c9-9ab2-a4822293753c-4`<br/>`offset = 1, length = 19B, cardinality = 20, verifiedBits = 20` |
| **`pekko-query-server` 对账结果** | **`180` 行，`0` 字段误差** | **`180` 行，`0` 字段误差** |

重点看 `orders_dv` 那行硬核证据：

```text
dataFile=data-73ef2222-727c-484c-ae9d-04f904333555-1.parquet (level=5, rows=200)
  -> dvIndex=index-9f66f8bc-961e-46c9-9ab2-a4822293753c-4
     [offset=1, len=19, cardinality=20, verifiedBits=20]
```

当批次 6 删除了 `order_id = 181..200` 时，那份存有 `200` 行数据的 L5 Parquet 文件 `data-73ef2222...-1.parquet` **连一个字节都没有被重写**！Paimon 只在 `index/` 目录下生成了一个索引文件，其中从 `offset = 1` 开始、长度仅 **`19` 字节** 的 RoaringBitmap 载荷就精确编码了 `20` 个被删掉的行号（我们逐位遍历 `dv.isDeleted(0..199)` 校验 `verifiedBits == 20`）。

### 对 `pekko-query-server` 架构的直接收益

再看本地网关 `pekko-query-server` 的 `PaimonSplitSource.scala`（行 96 `reader = builder.newRead().createReader(split)`）：
- 网关本身**一行代码都不用改**，`DataSplit` 内部已经序列化携带了 `deletionFiles` 列表；
- 当 `rawConvertible == true` 时，不仅单个 Split 内省掉了多文件 `S3AInputStream` 打开与堆排序归并，如果一个分桶内有多个互不重叠的 L5 大文件，查询引擎甚至可以把同一个分桶进一步拆成多个细粒度 Split 并行拉取，打破传统 MOR 主键表“一个分桶最多只能单线程串行归并读”的并行度天花板！

## 4. 工程取舍矩阵与实验边界说明

不要把 Deletion Vectors 当成零成本银弹。结合源码与实机表现，两者的工程权衡非常明确：

| 维度 | 默认 MOR（无 DV） | 开启 Deletion Vectors (`true`) |
|---|---|---|
| **流写端开销** | 极低，只管向 S3 顺序刷 L0 文件，无需本地缓存盘 | 较高，Compaction 需在本地 SSD 维护 `LookupLevels` 缓存并计算旧行偏移，每次产生 `APPEND + COMPACT` 双快照 |
| **S3 读端开销** | 随未合并 Run 数线性恶化，强制读主键列并堆归并 | 接近 Append 表直读，只额外读几字节至几 KB 的 `index-*` 位图文件 |
| **最佳适用场景** | 写多读少、下游以批式全量 ETL 为主的宽表底座 | 挂载类似 `paimon-gateway`（Pekko / Trino / StarRocks）面向低延迟交互式点查与看板分析的主键表 |

**实验边界诚实声明**：在 [`part1-2-evidence.txt`](/assets/paimon-storage-series/part1-2-evidence.txt) 中，`orders_mor` 与 `orders_dv` 在 `pekko-query-server` 下的单次端到端查询耗时分别为 `524 ms` 与 `600 ms`。这里**绝不能拿几百行微型样本的毫秒数去做吞吐性能对比**——因为 200 行数据只有 2KB，单次查询的耗时几乎完全被 Calcite SQL 解析、MySQL Catalog 元数据往返与首次 S3 HTTP 连接建立主导；DV 省掉多路归并与冗余列扫描的吞吐收益，只有在单文件数十万至数百万行、多列宽表投影裁剪的规模下才会拉开数量级差距。

解决了“当前快照怎么读得快且准”之后，下一篇我们将揭开流批一体里最隐蔽的一道裂缝：**为什么三张表用 `pekko-query-server` 跑批查询结果一模一样，下游流式消费者读到的变更流（Changelog）却会算错聚合指标，甚至在故障重放时把订单状态静默回退到旧版本？**
