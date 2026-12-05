---
layout: page
title: "Apache Paimon 存储内核解析：对象存储、LSM 演进与并发边界"
description: "五篇基于 Apache Paimon 1.2.0、RustFS 对象存储、MySQL JdbcCatalog 与 Pekko 原生查询网关的源码与实机实验专栏。"
permalink: /paimon-storage-series/
last_modified_at: 2026-12-05
mermaid: true
math: true
---

对象存储没有 POSIX 原子 `rename`，主键表高频流写会产生多层 LSM Sorted Run，外部 Compaction 与 `expire_snapshots` 又会在毫无共享内存的前提下与实时写入和在线慢查询并发交错。

这五篇文章不罗列配置手册，只盯住同一张订单主键表 `orders`，在真实的 **`RustFS 1.0.0`（S3 兼容对象存储）+ `MySQL 8.4 JdbcCatalog` + 自研 `pekko-query-server` 原生读取引擎** 上，逐篇拆解 Apache Paimon `1.2.0` 存储内核的不变量、字节布局与故障边界。所有实验证据、版本基线与未验证边界统一归档在[独立验证档案](/paimon-storage-series/verification/)。

## 主线架构与观测切面

```mermaid
flowchart LR
    subgraph WriteSide["写入与后台维护侧 (Paimon Core 1.2.0)"]
        W1["TableWriteImpl / MergeTreeWriter"] --> C1["两阶段发布与 OCC (FileStoreCommitImpl)"]
        M1["独立维护 (Compact / Expire / OrphanClean)"] --> C1
    end

    subgraph Storage["bigdata-lab 真实存储底座"]
        LOCK[("MySQL 8.4 JdbcCatalog (表指针与分布式锁)")]
        S3[("RustFS 1.0.0 (s3://warehouse/paimon-storage-kernel)")]
    end

    subgraph ReadSide["原生读取与对账侧 (paimon-gateway)"]
        PQS["pekko-query-server (ScanPlanner + SplitSource)"]
        RDR["RecordReader (SortMerge / ApplyDeletionVector)"]
        PQS --> RDR
    end

    C1 -->|"表级分布式互斥锁"| LOCK
    C1 -->|"Parquet / DV Index / Manifest / Snapshot"| S3
    LOCK -->|"元数据解析与快照定位"| PQS
    S3 -->|"S3A Range GET / Split 流式读取"| RDR
```

贯穿全系列的表模型保持最小且贴近真实业务——按天分区、双分桶（或单分桶确定性探针）的主键表 `orders(dt, order_id, user_id, amount, status)`：

```text
存储根路径：s3://warehouse/paimon-storage-kernel/lab_storage_kernel.db/orders/
  ├── schema/schema-0
  ├── snapshot/EARLIEST, LATEST, snapshot-1 .. snapshot-N
  ├── manifest/manifest-list-*, manifest-*
  ├── index/index-*                          (Deletion Vectors 位图索引)
  └── dt=2026-12-05/bucket-0/
        ├── data-*.parquet                   (L0 .. L5 数据文件)
        └── changelog-*.parquet              (input / lookup 变更文件)
```

本系列所有实机结论仅覆盖固定隔离库下的确定性并发交错与字节级对账，不把百行级故障探针外推为大规模多节点吞吐基准。

## 五篇文章

| 篇目 | 核心问题 | 读完应得到的判断 |
|---|---|---|
| [一：对象存储没有原子 `rename`，Paimon 如何发布不可变 Snapshot？](/2026/12/05/paimon-storage-1-snapshot-atomicity/) | S3 无条件覆盖如何击穿 `RenamingSnapshotCommit`，`JdbcCatalogLock` 如何补齐CAS语义 | 为什么数据文件先落盘不会脏读，以及为什么 S3 上不能裸跑无锁 `filesystem` Catalog |
| [二：LSM 多路归并、S3 随机 Seek 与 Deletion Vectors](/2026/12/05/paimon-storage-2-lsm-deletion-vectors/) | L0 多 Sorted Run 为什么迫使读端退化为 `SortMergeReader`，DV 如何在不重写基线文件的前提下消除读放大 | 开启 `deletion-vectors.enabled` 后磁盘多了什么字节、为什么必须配本地 `IOManager` 临时盘 |
| [三：批查询相等不代表变更流正确：`lookup` Changelog 与 MergeEngine 边界](/2026/12/05/paimon-storage-3-changelog-merge-engine/) | `none`、`input`、`lookup` 产出的流事件有何本质差异，`partial-update` 乱序重放为何静默回退旧值 | 什么时候必须开 `changelog-producer.row-deduplicate`，以及 `sequence.field` 守住了什么不变量 |
| [四：流写遇上独立 Compaction：`FileStoreCommitImpl` 的乐观并发冲突矩阵](/2026/12/05/paimon-storage-4-occ-conflict-matrix/) | 外部 `compact` 与实时流写同时提交同一分桶时，何时自动 rebase、何时抛异常中止 | `noConflictsOrFail` 文件增删集合与 LSM 层级校验的精确通过/拒绝边界 |
| [五：慢查询读到一半快照被 `Expire` 了怎么办？生命周期安全门与孤儿清理](/2026/12/05/paimon-storage-5-lifecycle-orphan-clean/) | 规划完 Split 后底层快照被过期删除如何引发读失败，孤儿清理如何避免误删在途提交 | 如何用 `Consumer` 租约与 `Tag` 保护在线慢查询，以及 `older_than` 安全时间窗的工程取值 |

## 阅读顺序

```text
Snapshot 原子发布与 S3 锁契约
  ↓
桶内 LSM 组织、S3 随机 Seek 与 Deletion Vectors
  ↓
跨快照 Changelog 生成与 MergeEngine 乱序边界
  ↓
多写者 / 独立 Compaction 的 OCC 冲突检测矩阵
  ↓
在线读取生命周期保护（Expire / Consumer / Tag / OrphanClean）
```

## 从内核到实战：Paimon Gateway 开源实验台

本系列的所有存储内核结论，均已落地到配套开源项目 [**Xuxiaotuan/paimon-gateway**](https://github.com/Xuxiaotuan/paimon-gateway)（精简为 `gateway-api` 控制面+前端 + `pekko-query-server` 原生数据面 2 服务架构，直接运行在本文同款 `bigdata-lab` K8s + RustFS + MySQL 环境中）：

- **呼应第（一）（二）篇**：`TableInspector` 原生直读 `$snapshots` / `$schemas` / `$options` / `$partitions` / `$files`，实时输出 L0 文件堆积告警与 `rawConvertible` 比例；对无过滤的全局 `COUNT(*)` 在 `rawConvertible = true` 时直接命中元数据 O(1) 快速路径。
- **呼应第（三）（五）篇**：在线查询引擎内置 `SNAPSHOT_EXPIRED`（HTTP `410 Gone`）错误分级与可选 `Consumer` 租约保护，并支持通过 Snapshot ID 做一键 Time-Travel 预览。
- **查询链路实测优化**：引入不可变快照 Split LRU 缓存 + 8 线程 Split 局部哈希聚合 + Preview 内存热缓存后，在 `bigdata.market.okx_candles`（53.1 万行、RustFS）上执行 `GROUP BY inst_id ORDER BY cnt DESC LIMIT 5`，端到端耗时从冷查 `7.3s` 降至 `3.7s`。

## 验证档案与公开证据

- [查看独立验证档案：环境版本、10 组实机实验断言与未验证边界](/paimon-storage-series/verification/)
- 结构化实验汇总：[`experiment-summary.json`](/assets/paimon-storage-series/experiment-summary.json)
- 原始实机对账输出：[`part1-2-evidence.txt`](/assets/paimon-storage-series/part1-2-evidence.txt) · [`part3-5-evidence.txt`](/assets/paimon-storage-series/part3-5-evidence.txt)

当前文章源码基线固定为 Apache Paimon [`release-1.2.0`](https://github.com/apache/paimon/tree/release-1.2.0)，读取验证侧与工程实战项目为开源仓库 [`Xuxiaotuan/paimon-gateway`](https://github.com/Xuxiaotuan/paimon-gateway) 中的 `pekko-query-server`（Scala `2.13.12` + Apache Pekko `1.1.3` + Apache Calcite `1.39.0`）。
