---
layout: post
title: "Apache Iceberg 内核剖析（五）：湖仓双雄架构对决——Apache Iceberg vs Apache Paimon 底层取舍与选型指南"
description: "深度联动《Paimon 存储内核解析（5 篇）》，从第一性原理全面对决 Apache Iceberg 与 Apache Paimon：无主键文件树 vs 主键 LSM-Tree、流式 UPSERT 与 Changelog 生成、多引擎生态开放度、V3 Deletion Vectors 趋同，以及企业级湖仓分层选型矩阵。"
permalink: "/2026/12/15/iceberg-5-iceberg-vs-paimon-architecture/"
keywords: Apache Iceberg, Apache Paimon, Lakehouse, LSM-Tree, Deletion Vectors, Flink, Spark, 湖仓选型
categories: [Iceberg]
tags: [Iceberg, Lakehouse, 湖仓一体, Paimon, 架构对比, 选型指南]
mermaid: true
math: true
last_modified_at: 2026-12-15
---

[专栏总目录](/iceberg-series/) · [01. 四层元数据与 Catalog](/2026/12/15/iceberg-1-metadata-tree-and-catalog/) · [02. 隐藏分区与 Schema 演进](/2026/12/15/iceberg-2-hidden-partitioning-and-schema-evolution/) · [03. CoW/MoR 与 V3 DV](/2026/12/15/iceberg-3-cow-mor-and-deletion-vectors/) · [04. OCC 事务与表维护](/2026/12/15/iceberg-4-occ-transactions-and-maintenance/) · [05. Iceberg vs Paimon 对决](/2026/12/15/iceberg-5-iceberg-vs-paimon-architecture/) · [Paimon 存储内核](/paimon-storage-series/) · [Pekko CDC 专栏](/pekko-cdc-series/)

在2026年的开源湖仓一体版图里，架构师最常被问到的终极难题莫过于：**“Apache Iceberg 和 Apache Paimon 都在做对象存储上的开放表格式，到底有什么本质区别？我们公司新搭湖仓一体平台，该选 Iceberg、选 Paimon，还是两个一起用？”**

很多横向对比文章只停留在“Iceberg 偏离线分析、Paimon 偏 Flink 实时”的表层标签，却没有把两者的**底层数据结构基因差异**讲透。本篇结合本专栏前四篇的 Iceberg 内核剖析，深度联动本站已验证的[《Apache Paimon 存储内核解析（5 篇）》](/paimon-storage-series/)，从第一性原理拆解两大湖仓表格式的根本取舍，并给出可直接落地的企业选型矩阵。

---

## 1 第一性基因差异：无主键文件树 vs 原生主键 LSM-Tree

Iceberg 与 Paimon 绝大多数行为差异，都可以向上追溯到**诞生时的第一性数据结构假设**：

- **Apache Iceberg 的基因是「面向大吞吐分析的不可变文件集合（Table Format）」**：
  - 核心抽象是表级元数据树（`metadata.json → Manifest List → Manifest → Parquet`），**表本身默认不强绑定主键物理排序与分桶结构**；
  - 写入极其自由，任意引擎（Spark/Trino/DuckDB/Snowflake/Flink）都可以并发往不同分区里吐 Parquet 文件，不需要维护重量级的有状态写缓存；
  - 行级更新是后来通过 V2 Delete Files / V3 Deletion Vectors **外挂叠加上去的**，表格式自身并不维护按主键全局有序的层级合并树。

- **Apache Paimon 的基因是「构建在对象存储上的分布式流式 LSM-Tree（Streaming Lakehouse Storage）」**：
  - 核心抽象是 **Partition + Fixed/Dynamic Bucket 内的经典 LSM-Tree**（详见[Paimon 第二篇：LSM 多路归并、S3 随机 Seek 与 Deletion Vectors](/2026/12/05/paimon-storage-2-lsm-deletion-vectors/)）；
  - 每张主键表在写入时强制按主键哈希落入确定分桶，在 Writer 本地内存里按主键排序后刷盘为 `L0` Sorted Run，后台按 `L0 → L1 → ... → L5` 持续做层级 Compaction；
  - 正因为每个桶内天然按主键有序分层，Paimon 可以原生支持 **部分列更新（`partial-update`）**、**预聚合合并引擎（`aggregation`）**、**`first-row` 去重** 与 **毫秒级主键 Lookup**——这些在 Iceberg 原生表格式里都无法零开销实现。

```mermaid
flowchart LR
    subgraph ICE["Apache Iceberg (无主键不可变文件树)"]
        direction TB
        IC1["任意计算引擎<br/>(Spark / Trino / Snowflake / Flink)"]
        IC2["Catalog CAS 指针 + 4层元数据树<br/>Hidden Partitioning / Field ID"]
        IC3["Parquet Data Files +<br/>V2 Eq/Pos Delete 或 V3 Puffin DV"]
        IC1 --> IC2 --> IC3
    end

    subgraph PAI["Apache Paimon (桶内主键 LSM-Tree)"]
        direction TB
        PA1["Flink / 流式 CDC 写入器<br/>(MergeTreeWriter + 本地有序刷盘)"]
        PA2["Snapshot 原子提交 + 锁契约<br/>(详见 Paimon 第一篇 / 第四篇)"]
        PA3["Bucket 0..N 内部 LSM 分层<br/>L0..L5 Sorted Runs + DV + Changelog"]
        PA1 --> PA2 --> PA3
    end
```

---

## 2 七大核心内核维度全景对决

| 维度 | Apache Iceberg (V2 / V3) | Apache Paimon (1.2.x+) | 胜负手 |
| --- | --- | --- | --- |
| **存储组织** | 分区下扁平 Parquet，按需 `sort/zorder` 压实 | 主键表为 **Bucket 级 LSM-Tree**（`L0..Ln`） | 宽表自由演化 Iceberg 胜；主键高频改/聚 Paimon 胜 |
| **流式 CDC UPSERT** | Flink 写 V2 **Equality Delete**，读端反连接重，极依赖高频外部压实 | `MergeTreeWriter` 按主键落 `L0` + 异步 Compaction，支持 **`partial-update` / `aggregation`** | **Paimon 绝对主场**：天生适配多流宽表拼接与 CDC 入湖 |
| **流式 Changelog** | 仅支持 Append 增量读，难廉价产出完整 `-U/+U` 流 | 原生 `input` / `lookup` / `full-compaction` 四种 Producer（[Paimon 第三篇](/2026/12/05/paimon-storage-3-changelog-merge-engine/)） | **Paimon 完胜**：可取代 Kafka 串联 ODS→DWD→DWS 流式链路 |
| **删除读性能 (DV)** | **V3 Puffin + Roaring64 DV** 实现 1:1 位图直查 | `deletion-vectors.enabled=true` 免去 `SortMergeReader` 多路归并 | **殊途同归**：双方均借 Roaring DV 逼近 CoW 读速 |
| **演进与治理** | Hidden Partitioning + 多 Spec 演进 + Field ID + WAP | 显式分区为主，主键表分桶数演进约束较强 | **Iceberg 领先**：PB 级长周期数据湖治理体验最佳 |
| **多引擎生态** | **REST Catalog** 全球标准；Spark/Trino/Snowflake/StarRocks/DuckDB 全一等公民 | Flink 一等公民，Spark/StarRocks 读佳，跨引擎并发写生态偏弱 | **Iceberg 压倒性胜出**：跨云跨引擎零厂商锁定 |
| **维护闭环** | 需独立编排 `rewrite_data_files` / `expire` / `orphan` | 支持流写内嵌 Compaction + `Consumer` 租约护慢查（[Paimon 第五篇](/2026/12/05/paimon-storage-5-lifecycle-orphan-clean/)） | Paimon 流写自维护省心；Iceberg 需成熟调度平台 |

---

## 3 V3 Deletion Vectors 的架构趋同与未消弭的鸿沟

2025–2026 年社区最引人注目的趋势，是 **Iceberg V3 与 Paimon 1.x 在 Deletion Vectors 上的殊途同归**：
- 在 Paimon 早期版本，主键表不开启 DV 时，读端必须拉起 `SortMergeReader` 对 `L0` 多个 Sorted Run 做多路归并，导致 OLAP 引擎（StarRocks / Trino）无法直接利用 Parquet 向量化谓词下推与延迟物化；引入 **Paimon DV** 后，写端借助本地磁盘 `lookup` 提前定位旧行并打上位图标记，读端得以全速向量化直扫基线 Parquet；
- 在 Iceberg V2 时代，MoR 的多删除文件扇出拖垮了分析查询；**Iceberg V3 Puffin DV** 同样通过 1:1 预合并的 Roaring64 位图把读端拉回向量化快车道。

**但两者之间有一条永远不会因为 DV 而彻底消失的鸿沟**：
> **DV 解决的是“读端如何快速跳过被删行”，却并没有改变“写端如何高效定位旧行”以及“如何生成下游所需的 `-U/+U` 完整变更流”。**

- 要在写入时直接产出 DV，写端必须拥有**按主键快速定位旧行位置**的能力：Paimon 依靠固定分桶 + 本地 RocksDB/Lookup 缓存把这项开销控制在毫秒级并顺带产出 `lookup` Changelog；
- 而 Iceberg 的无主键自由布局决定了无状态写端（如 Flink 流写）无法直接零开销定位旧行生成 DV，依然需要先写 Equality Delete 或借助外部维护服务（如 Apache Amoro）异步转换，更无法在存储层原生支持多流 `partial-update` 拼宽表。

---

## 4 真实企业数仓选型矩阵：什么时候怎么选？

抛开社区站队情绪，站在企业真实落地成本与 ROI 视角，决策极其清晰：

| 企业核心场景 | 推荐方案 | 核心选型理由 |
| --- | --- | --- |
| **纯流式实时数仓 / 万表 CDC 入湖 / 多流主键拼宽表（Flink 主导）** | **全选 Apache Paimon** | 主键 LSM、`partial-update`、`lookup` Changelog 与流写自带 Compaction 完胜；上游配合 [Pekko CDC](/pekko-cdc-series/) 可去 Kafka 化。 |
| **跨云多引擎开放分析 / AI 数据湖 / 离线批处理（Spark + Trino + Snowflake/DuckDB）** | **全选 Apache Iceberg** | REST Catalog 开放标准 + Hidden Partitioning + 原地分区演进 + WAP 门禁，所有主流分析/AI 引擎原生一等公民直连。 |
| **中大型混合数仓（秒级 CDC 加工 + 百人多引擎即席查询与数据共享）** | **「ODS/DWD 用 Paimon + DWS/ADS 用 Iceberg」** | 实时层吃满 Paimon 的 `partial-update` 与 Changelog；分析与共享层通过 Iceberg 对接 Snowflake/StarRocks/DuckDB 全生态。 |

### 4.1 经典双层融合落地范式（Flink SQL 示例）

```sql
-- 1. DWD 实时明细层：Paimon 主键表承接多流 CDC 拼宽表，开启 DV 与 lookup Changelog
CREATE TABLE paimon_cat.dwd.order_wide (
    dt         STRING,
    order_id   BIGINT,
    user_id    BIGINT,
    pay_amount DECIMAL(18, 2),
    ship_state STRING,
    PRIMARY KEY (dt, order_id) NOT ENFORCED
) PARTITIONED BY (dt) WITH (
    'bucket'                   = '16',
    'merge-engine'             = 'partial-update',
    'changelog-producer'       = 'lookup',
    'deletion-vectors.enabled' = 'true'
);

-- 2. DWS/ADS 开放分析层：Iceberg V3 隐藏分区表供 Spark / Trino / StarRocks / DuckDB 直查
CREATE TABLE iceberg_cat.dws.order_metrics (
    metric_ts  TIMESTAMP,
    region     STRING,
    order_cnt  BIGINT,
    gmv        DECIMAL(18, 2)
) PARTITIONED BY (days(metric_ts)) WITH (
    'format-version'           = '3',
    'write.update.mode'        = 'merge-on-read'
);
```

---

## 5 落地架构演进建议清单

1. **避免用 Iceberg V2 硬扛高频多流 `partial-update`**：如果业务需要把 5 张上游 MySQL 订单子表通过 CDC 实时拼成一张宽表，强行用 Iceberg Equality Delete 会让你陷入无休止的 Compaction 追赶与读端 OOM 泥潭——这一层请毫不犹豫交给 Paimon 主键表。
2. **避免在重 Spark/BI/多云共享场景下全盘押注非标能力**：如果你的下游团队深度依赖 Snowflake、BigQuery、DuckDB、Ray/PyTorch 数据加载器，坚持输出标准 **Iceberg（V2/V3）+ REST Catalog** 表，能省下 80% 的生态胶水开发工作量。
3. **关注元数据互通层（Paimon Iceberg Compatibility / Apache XTable）**：Paimon 1.x 已开始提供面向 Iceberg 元数据的兼容层输出（在提交 Paimon Snapshot 时同步生成 Iceberg 兼容元数据），未来“一份 Parquet 数据、双表格式元数据暴露”将成为降低双层架构存储冗余的重要演进方向。

---

## 全系列结语

从第一篇拆解 Hive 目录扫描之痛与 Iceberg 四层元数据树，到第二篇的隐藏分区与 Field ID 安全演进，第三篇的 CoW/MoR/V3 DV 时空博弈，第四篇的 OCC 事务与表维护红线，再到本篇与 [《Apache Paimon 存储内核解析（5 篇）》](/paimon-storage-series/) 的架构终极对决，相信你已经建立起一套直抵存储引擎底层的湖仓判断坐标系。

**没有银弹表格式，只有匹配读写访问模式与生态边界的理性取舍。** 欢迎回到[《Apache Iceberg 内核剖析与 Paimon 架构对决总目录》](/iceberg-series/)查阅任意章节，或继续深入对照阅读[《Apache Paimon 存储内核解析》](/paimon-storage-series/)与[《Pekko CDC 内核剖析》](/pekko-cdc-series/)。
