---
layout: page
title: "Apache Paimon 存储内核系列：独立验证档案"
description: "源码基线、bigdata-lab 实机拓扑、10 组存储内核实验结果与未验证边界的独立索引。"
permalink: /paimon-storage-series/verification/
last_modified_at: 2026-12-05
---

这页保存《Apache Paimon 存储内核解析》系列引用的组件版本、隔离实验拓扑、原始对账证据与明确未覆盖的边界。文章正文负责讲清存储机制与源码调用链，这页负责回答**“在哪个版本、什么真实环境、跑了什么探针、哪些结论有实机证据、哪些不能外推”**。

## 1. 源码与运行环境基线

| 维度 | 固定版本 / 配置 | 说明 |
|---|---|---|
| **Paimon 内核基线** | [`apache/paimon @ release-1.2.0`](https://github.com/apache/paimon/tree/release-1.2.0) | `paimon-bundle:1.2.0` + `paimon-s3:1.2.0`，与查询网关版本严格对齐 |
| **对象存储底座** | `RustFS 1.0.0` (`docker.io/rustfs/rustfs:1.0.0`) | K8s `bigdata-lab` 命名空间，挂载 `50Gi` Longhorn 卷，`s3.path.style.access = true` |
| **Catalog 与分布式锁** | `MySQL 8.4` (`metastore = jdbc`) | 独立 `catalog-key = lab-storage-kernel`，对应 `paimon_tables` 与 `paimon_distributed_locks` |
| **原生查询引擎** | `paimon-gateway-mvp / pekko-query-server 1.0.0` | Scala `2.13.12` · Pekko `1.1.3` · Calcite `1.39.0` · OpenJDK `21` |
| **实验隔离命名空间** | `s3://warehouse/paimon-storage-kernel` / `...-nolock` | 仅操作 `lab_storage_kernel` 与 `lab_storage_kernel_p35` 测试库，零触碰现网业务表 |

> **环境版本错位说明**：实机摸底时发现 `bigdata-lab` 集群内常驻的 `flink-paimon-120` Deployment 实际挂载的是 Flink `1.20.1` + `paimon-flink-1.20-1.0.0.jar`（即 Paimon `1.0.0`），而 `pekko-query-server` 运行在 Paimon `1.2.0`。为避免跨大版本类路径污染或干扰现网 `market.okx_candles` 流作业，本系列全部实验均使用 Paimon `1.2.0` 独立探针直连集群 `RustFS 1.0.0` 与 `MySQL 8.4` 执行。

## 2. 证据等级定义

| 标记 | 含义 |
|---|---|
| **源码/字节码核实** | 在 `paimon-bundle-1.2.0.jar` 行号表与 `release-1.2.0` 源码树中逐行核实的确定性逻辑 |
| **实机实验（RustFS + MySQL + Pekko）** | 真实写入 `RustFS` 对象存储、经 MySQL `JdbcCatalog` 提交、并由 `pekko-query-server` 读回对账的结果 |
| **现网运行日志** | `bigdata-lab` 集群常驻维护任务（如 `bigdata-paimon-maintenance` CronJob）的真实观测日志 |
| **未验证边界** | 超出本次隔离探针范围的场景，正文中显式声明不做外推 |

## 3. 公开归档材料

- 结构化实验指标汇总：[`/assets/paimon-storage-series/experiment-summary.json`](/assets/paimon-storage-series/experiment-summary.json)
- 第 1～2 篇实机输出归档：[`/assets/paimon-storage-series/part1-2-evidence.txt`](/assets/paimon-storage-series/part1-2-evidence.txt)
- 第 3～5 篇实机输出归档：[`/assets/paimon-storage-series/part3-5-evidence.txt`](/assets/paimon-storage-series/part3-5-evidence.txt)
- 实验探针源码（从外部环境文件注入连接参数，零硬编码凭据）：
  - [`/assets/paimon-storage-series/probes/LabPart1And2.java`](/assets/paimon-storage-series/probes/LabPart1And2.java)
  - [`/assets/paimon-storage-series/probes/LabPart3To5.java`](/assets/paimon-storage-series/probes/LabPart3To5.java)

## 4. 十组核心实验与实机断言索引

| 实验编号 | 对应文章 | 验证问题 | 实机关键结果 |
|---|---|---|---|
| **EXP-1A** | 第 1 篇 | `prepareCommit` 后、`commit` 前，已上传至 S3 的 Parquet 文件是否会被读到？ | 提交前 `RustFS` 已有 2 个 Parquet 文件（`2144B`、`2087B`），`pekko-query-server` 读回 `0` 行；写完 Manifest 与 `snapshot-1` 后读回 `10/10` 行 |
| **EXP-1B** | 第 1 篇 | 在 S3 上使用无锁 `filesystem` Catalog 并发提交会发生什么？`JdbcCatalogLock` 如何修复？ | 5 轮 × 双写者并发（预期 50 行）：`filesystem` Catalog **零报错但最新快照停在 `5`，静默丢失 `25/50` 行**；`JdbcCatalog` 推进至 `snapshot-10`，`50/50` 行完整保留 |
| **EXP-2** | 第 2 篇 | 6 个 L0 Sorted Run 的 MOR 合并读 vs 开启 Deletion Vectors 后的物理结构与 Reader 差异 | MOR 表 `rawConvertible=false`，6 个 L0 文件走 `KeyValueTableRead$1` 多路归并；DV 表压缩为 1 个 L5 文件 + `19B` RoaringBitmap（精确标记 20 个删除位），`rawConvertible=true`，切换为 `ApplyDeletionVectorReader`，两端对账 `180` 行零误差 |
| **EXP-3A** | 第 3 篇 | 上游仅发 `+U`（含幂等重复行）时，`none` / `input` / `lookup` 流读输出差异 | 三张表批查询均为 `2` 行；流读侧 `none` 与 `input` 均缺失 `-U` 旧值，`lookup` 通过本地缓存补齐 `-U(100) / +U(150)`，但默认 `row-deduplicate=false` 下对未变化的 `id=2` 仍输出冗余 `-U/+U` |
| **EXP-3B** | 第 3 篇 | `partial-update` 遭遇乱序重放（`v2 SHIPPED` 先到、延迟 `v1 PENDING` 后到） | 无 `sequence.field` 时状态被旧事件静默覆盖回 `PENDING`；配置 `sequence.field = event_ver` 后保持 `(10, 500, SHIPPED, 2)` |
| **EXP-4A** | 第 4 篇 | 双流写并发向同一 `bucket-0` 追加 L0 文件 | 无锁竞争数据文件删除，OCC 自动基于新快照重试合并，推进至 `snapshot-2` |
| **EXP-4B** | 第 4 篇 | 独立 Full Compaction 基于 `snapshot-3` 压缩期间，流写抢先提交 `snapshot-4 (APPEND)` | Compactor 在 `tryCommit` 循环中捕获快照前进，自动 rebase 至 `snapshot-4` 并提交 `snapshot-5 (APPEND)` 与 `snapshot-6 (COMPACT)`，`4/4` 行完整保留 |
| **EXP-4C** | 第 4 篇 | 两个独立 Compactor 同时挑中重叠的 L0 输入文件集 `[f1, f2, f3]` | 后提交者在 `noConflictsOrFail` 精确命中 `IllegalStateException: Trying to delete file ... which is not previously added`，外层抛出 `RuntimeException: File deletion conflicts detected! Give up committing.` |
| **EXP-4D** | 第 4 篇 | 开启 DV 时两个写者并发更新同一 L5 基线文件中的不同主键并各自触发局部 `compact(full=false)` | 因各自规划时挑选的 L0 输入不重叠或未删除对方刚移除的基线文件，依次提交至 `snapshot-6`（正文同时给出基线/DV 文件重叠时的冲突边界） |
| **EXP-5A** | 第 5 篇 | `PaimonScanPlanner` 固定 `snapshot-1` 后、读取 Split 前触发 `expireSnapshots(retainMax=1)` | 未保护表过期 9 个快照，延迟读取抛出 `EngineExecutionException: Paimon split reader could not be opened`；注册 `Consumer("pekko-gateway-lease", 1L)` 期间过期数为 `0`，`pekko-query-server` 正常读回 `2` 行，释放租约后正常回收旧快照且 `audit-tag-s2` 继续保留 |
| **EXP-5B** | 第 5 篇 | 崩溃 Pod 遗留未提交 Parquet 与活跃 Pod 在途 Parquet 并存时执行 `LocalOrphanFilesClean` | 以两者之间的时间戳作为 `olderThanMillis` 安全水位：精确删除崩溃遗留的 `1` 个孤儿文件（`1908B`），完整保留活跃写者在途文件并随后成功提交 `snapshot-1` |

## 5. 当前验证边界（明确不外推的范围）

| 领域 | 已验证事实 | 明确未验证 / 不外推边界 |
|---|---|---|
| **对象存储一致性与性能** | 单实例 `RustFS 1.0.0`（Longhorn 卷）上的 S3 PUT/GET/LIST、非原子 `rename` 竞态与 `S3AInputStream` 随机 Seek 行为 | 未测试多可用区对象存储的跨区域复制延迟，也不将 `524ms / 600ms` 的百行级探针耗时作为吞吐或延迟基准（该数字包含 JVM 冷连接与元数据开销） |
| **分布式锁实现** | MySQL 8.4 `JdbcCatalogLock` 在双线程 `CyclicBarrier` 并发下的互斥与重试正确性 | 未压测百并发写者抢锁下的 MySQL 锁表尾延迟，也未在 Hive Metastore / REST Catalog 锁实现上重复实验 |
| **孤儿文件清理器** | `LocalOrphanFilesClean` 的引用集合构建与 `olderThanMillis` 过滤边界 | 生产大表通常使用分布式 `FlinkOrphanFilesClean` 或 `SparkOrphanFilesClean`；两者的引用判定契约一致，但本次未压测百万级对象列表的分布式扫描耗时 |
| **网关与常驻 Flink 协同** | `pekko-query-server`（Paimon `1.2.0`）直连 `JdbcCatalog + RustFS` 的规划、读取与异常处理链路 | 尚未把集群内常驻的 `flink-paimon-120` 从 Paimon `1.0.0` 升级至 `1.2.0` 做长稳联合压测 |

## 文章入口

1. [对象存储没有原子 `rename`，Paimon 如何发布不可变 Snapshot？](/2026/12/05/paimon-storage-1-snapshot-atomicity/)
2. [LSM 多路归并、S3 随机 Seek 与 Deletion Vectors](/2026/12/05/paimon-storage-2-lsm-deletion-vectors/)
3. [批查询相等不代表变更流正确：`lookup` Changelog 与 MergeEngine 边界](/2026/12/05/paimon-storage-3-changelog-merge-engine/)
4. [流写遇上独立 Compaction：`FileStoreCommitImpl` 的乐观并发冲突矩阵](/2026/12/05/paimon-storage-4-occ-conflict-matrix/)
5. [慢查询读到一半快照被 `Expire` 了怎么办？生命周期安全门与孤儿清理](/2026/12/05/paimon-storage-5-lifecycle-orphan-clean/)
