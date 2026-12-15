---
layout: page
title: "Apache Iceberg 内核剖析与 Paimon 架构对决（五篇全集）"
description: "从第一性原理深入拆解 Apache Iceberg（Format V2/V3）四层元数据树、Catalog 原子提交、隐藏分区与 Field ID Schema 演进、CoW/MoR 与 V3 Deletion Vectors、OCC 并发事务与表维护工程，并与 Apache Paimon 1.2.0 展开底层架构对决。"
permalink: /iceberg-series/
last_modified_at: 2026-12-15
mermaid: true
math: true
---

这是一套面向数仓架构师与存储引擎研发者的**五篇深度内核专栏**，聚焦 **Apache Iceberg（Format V2 与 V3 演进）** 的表格式底层设计，并与本站已有的[《Apache Paimon 存储内核解析（5 篇）》](/paimon-storage-series/)深度联动，从第一性原理回答湖仓一体演进中最核心的架构问题：

1. **Iceberg 凭什么终结了统治十年的 Hive 目录式表格式？** 四层不可变元数据树如何把对象存储上 O(N) 的 `LIST` 扫描压缩为 O(1) 指针读取与两级列统计剪枝？
2. **为什么隐藏分区（Hidden Partitioning）与基于 Field ID 的 Schema 演化，能让百 TB 级数据湖在不重写历史文件的前提下平滑演进？**
3. **在不可变对象存储上做行级更新与删除，CoW、MoR（Position/Equality Delete）与 V3 Deletion Vectors 之间究竟在做怎样的时空置换？**
4. **多引擎并发写入与后台 Compaction 碰撞时，OCC 乐观并发控制如何守住 ACID 边界？生产表维护（压实、快照过期、孤儿清理）有哪些致命误区？**
5. **Iceberg 与 Paimon 到底该如何选型？** 为什么两者的底层数据结构（无主键不可变文件树 vs 主键 LSM-Tree）注定了各自的绝对主场与互补融合格局？

---

## 全系列知识全景图

```mermaid
flowchart TB
    subgraph L1["基石层：元数据模型与演进机制"]
        P1["01. 四层元数据树与 Catalog 原子指针<br/>metadata.json -> Manifest List -> Manifest -> DataFile"]
        P2["02. 隐藏分区、分区演进与 Field ID Schema<br/>Transform 自动推导 / 多 Spec 共存 / 告别僵尸列"]
    end

    subgraph L2["内核层：行级变更与事务运维"]
        P3["03. 行级更新与删除内核<br/>CoW vs MoR (Pos/Eq Delete) & V3 Puffin Roaring DV"]
        P4["04. OCC 并发控制与表维护工程<br/>冲突校验矩阵 / WAP Branch / Compaction & 孤儿清理"]
    end

    subgraph L3["架构层：湖仓双雄终极对决"]
        P5["05. Apache Iceberg vs Apache Paimon<br/>文件树 vs LSM-Tree / 生态开放度 / 企业分层选型矩阵"]
    end

    L1 --> L2 --> L3
```

---

## 五篇总目录与核心看点

| 篇目 | 核心聚焦 | 读完收获的工程判断 |
| --- | --- | --- |
| **[第一篇：四层元数据树与 Catalog 原子指针——彻底告别 Hive 目录扫描](/2026/12/08/iceberg-1-metadata-tree-and-catalog/)** | 对象存储痛点与元数据树 | 看懂 `metadata.json` → `snap-*.avro` → `*-m0.avro` → Parquet 两级统计剪枝，以及 REST / HMS / JDBC / Nessie Catalog 如何用 CAS 实现原子指针交换 |
| **[第二篇：隐藏分区、分区演进与 Field ID Schema 演进原理](/2026/12/10/iceberg-2-hidden-partitioning-and-schema-evolution/)** | 无痛演进的元数据抽象 | 掌握 `days/hours/bucket/truncate` Transform 自动下推、多 `partition-spec-id` 共存的 In-Place 演进，以及全局单调递增 Field ID 彻底杜绝列错位与僵尸列 |
| **[第三篇：行级更新与删除内核——CoW、MoR（Position/Equality Delete）与 V3 Deletion Vectors](/2026/12/12/iceberg-3-cow-mor-and-deletion-vectors/)** | 不可变存储上的 CDC 与 UPSERT | 量化对比 CoW 写放大与 MoR 读放大，拆解 `Position Delete` 与 `Equality Delete` 的序列号可见性语义，以及 V3 Puffin + Roaring Bitmap DV 的读性能跃迁 |
| **[第四篇：乐观并发控制（OCC）、隔离级别与表维护工程（Compaction 与孤儿清理）](/2026/12/14/iceberg-4-occ-transactions-and-maintenance/)** | 并发事务边界与生产运维 | 吃透 `Serializable` 与 `Snapshot Isolation` 的冲突校验矩阵、WAP（Branch/Tag）质量门禁，以及 `rewrite_data_files` / `expire_snapshots` / `remove_orphan_files` 防事故红线 |
| **[第五篇：湖仓双雄架构对决——Apache Iceberg vs Apache Paimon 底层取舍与选型指南](/2026/12/15/iceberg-5-iceberg-vs-paimon-architecture/)** | 第一性原理横评与选型落地 | 全面对比存储组织、CDC Changelog、V3 DV 趋同与多引擎开放度，给出「全选 Paimon / 全选 Iceberg / Paimon 实时层 + Iceberg 分析层」的企业级选型矩阵 |

---

## 与本站其他技术专栏的联动脉络

- **深度对照阅读**：[《Apache Paimon 存储内核解析（5 篇）》](/paimon-storage-series/)——同样聚焦对象存储与湖仓内核，涵盖 Paimon 1.2.0 在 RustFS + MySQL JdbcCatalog 上的 Snapshot 原子提交、LSM 与 Deletion Vectors、`lookup` Changelog、OCC 冲突矩阵与生命周期保护实机验证。第五篇将逐项与该系列结论交叉印证。
- **上游实时采集链路**：[《Pekko CDC 内核剖析（5 篇）》](/pekko-cdc-series/)——如果你关心上游 MySQL 万表 Binlog 如何以极低资源开销稳定抽入湖仓（Paimon / Iceberg），可联动阅读上游采集引擎的背压、位点一致性与快照切换设计。
