---
layout: post
title: "Paimon 存储内核（四）：流写遇上独立 Compaction——FileStoreCommitImpl 的乐观并发冲突矩阵"
description: "结合 Paimon 1.2.0 字节码与 RustFS + JdbcCatalog 四组确定性并发实验，拆解 FileStoreCommitImpl 自动 rebase 边界、文件重复删除中止异常与 Deletion Vectors 多写者禁忌。"
permalink: /2026/12/05/paimon-storage-4-occ-conflict-matrix/
keywords: Apache Paimon, OCC, 乐观并发控制, FileStoreCommitImpl, noConflictsOrFail, Compaction, Deletion Vectors
categories: [Paimon]
tags: [Paimon, OCC, Compaction, 并发控制, 源码分析]
mermaid: true
math: true
last_modified_at: 2026-12-05
---

在 `bigdata-lab` 这类典型的流批一体生产拓扑中，为了避免重度 Compaction 拖慢实时入湖的 Checkpoint 延迟，工程上普遍采用**读写/维护解耦部署**：
- 常驻 Flink 流写作业开启 `'write-only' = 'true'`，每分钟只管把增量数据刷成 L0 Parquet 文件并快速提交 `APPEND` 快照；
- K8s 定时任务（如 `bigdata-paimon-maintenance`）或独立 Compaction 作业在另一个 Pod 里周期性拉起，对同一张表执行 `COMPACT` 提交。

这两个进程运行在不同的容器里，**没有任何共享内存，在耗时的文件读写阶段也绝不持有数据库锁**（第 1 篇已证实，`JdbcCatalogLock` 只包裹最后几毫秒的 `snapshot-N` JSON 落盘）。那么问题来了：**当独立 Compactor 花了 20 秒把 `snapshot-3` 的旧文件合并完准备提交时，流写作业已经抢先发布了 `snapshot-4`；Paimon 凭什么判断这次过期的合并“可以自动嫁接（rebase）到 `snapshot-4` 上”，还是“必须抛异常中止”？如果开启了 Deletion Vectors，两个写者同时触发局部 Compaction 又会发生什么？**

本文深入 **Apache Paimon `1.2.0`** 的 [`FileStoreCommitImpl`](https://github.com/apache/paimon/blob/release-1.2.0/paimon-core/src/main/java/org/apache/paimon/operation/FileStoreCommitImpl.java) 与 [`IndexManifestFileHandler`](https://github.com/apache/paimon/blob/release-1.2.0/paimon-core/src/main/java/org/apache/paimon/manifest/IndexManifestFileHandler.java) 源码及字节码，并在 `MySQL 8.4 JdbcCatalog + RustFS 1.0.0` 上构造 **4 组确定性并发交错矩阵（EXP-4A～4D）**，把 Paimon 的乐观并发控制（OCC）边界逐一定位。

## 1. `FileStoreCommitImpl` 的两层防线：锁内抢号与锁外 rebase

先看一次 `TableCommit.commit()` 在 [`FileStoreCommitImpl.tryCommit`](https://github.com/apache/paimon/blob/release-1.2.0/paimon-core/src/main/java/org/apache/paimon/operation/FileStoreCommitImpl.java) 内部走过的完整状态机：

```mermaid
flowchart TD
    START["进入 tryCommit 循环 (最多 commitMaxRetries 次)"] --> SNAP["1. 读取当前 latestSnapshot (锁外)"]
    SNAP --> DEDUP["2. 幂等去重检查 (commitUser + commitIdentifier 已提交则直接跳过)"]
    DEDUP --> OCC["3. 冲突检测 noConflictsOrFail(baseEntries, deltaChanges)"]
    OCC -->|"违反文件存活或 LSM 区间不变量"| FAIL["立即抛出 RuntimeException 中止提交!"]
    OCC -->|"校验通过"| MAN["4. 写出本次增量 Manifest / ManifestList / IndexManifest (锁外)"]
    MAN --> LOCK["5. 进入 JdbcCatalogLock 尝试发布 snapshot-(N+1)"]
    LOCK -->|"snapshot-(N+1) 尚未被占用"| OK["发布成功，返回 COMMITTED"]
    LOCK -->|"被并发写者抢先占用 (返回 false)"| CLEAN["6. 清理步骤 4 临时 Manifest，回到步骤 1 基于新快照重算!"]
    CLEAN --> SNAP
```

这套乐观并发循环有两个极高明的工程细节：
1. **重活全部在锁外完成**：读取历史 Manifest、执行 `noConflictsOrFail` 校验、向 `RustFS` 上传新的 `manifest-*` 和 `manifest-list-*` 全部在 `JdbcCatalogLock` 之外并发执行；只有最后落盘 `500B` 的 `snapshot-(N+1)` 时才进锁检查。如果抢号失败，调用 `cleanUpTmpManifests` 删掉刚写的临时清单，立即读取对方刚发布的最新快照重跑下一轮校验。
2. **故障恢复天然幂等**：每个流写算子实例绑定固定的 `commitUser`（UUID），每次 Checkpoint 对应单调递增的 `commitIdentifier`。若进程在步骤 5 写完 `snapshot-(N+1)` 后崩溃，重启恢复再次提交同一批 `CommitMessage` 时，`filterCommitted` 对比快照头里的 `commitUser -> watermark` 发现已经生效，直接安全跳过。

## 2. `noConflictsOrFail` 到底校验哪两条数学不变量？

并不是所有并发抢号失败都能靠“重读最新快照再加一层增量”救回来。在 `FileStoreCommitImpl.noConflictsOrFail` 中，Paimon 会把目标分区在最新基线快照下的存活文件集合 $B$（`List<SimpleFileEntry>`），与当前待提交的增删文件集合 $\Delta = \Delta^+ \cup \Delta^-$ 合并，严格检查两条核心不变量：

### 不变量一：删除存在性（No Double-Delete）

$$
\forall f \in \Delta^-, \quad f \in B
$$

每一次 `COMPACT` 提交的本质都是一个原子替换事务：**标记删除一组旧输入文件 $\Delta^- = \{f_1, f_2, f_3\}$，同时标记新增合并后的输出文件 $\Delta^+ = \{f_{out}\}$**。
如果在你压缩期间，另一个写者已经先把 $f_1$ 删掉了（$f_1 \notin B$），而系统居然还放行你把 $f_{out}$ 加进去，那么 $f_1$ 里的同一批数据就会既存在于对方合并出的新文件里，又存在于你的 $f_{out}$ 里——**整批主键数据直接发生翻倍重影或版本错乱**！因此一旦发现 $f \notin B$，内核必须立刻抛错熔断：

```text
java.lang.RuntimeException: File deletion conflicts detected! Give up committing.
Caused by: java.lang.IllegalStateException: Trying to delete file data-...parquet for table ... which is not previously added.
```

### 不变量二：高层 LSM 键区间互不重叠（Key-Range Disjointness for $L \ge 1$）

将合并后的存活文件集 $B' = (B \setminus \Delta^-) \cup \Delta^+$ 按 `(partition, bucket, level)` 分组。对于任何 $L \ge 1$ 的层级，将该层内所有文件按 `minKey` 排序后，相邻文件 $a, b$ 必须满足：

$$
\text{keyComparator.compare}(a.\text{maxKey}, b.\text{minKey}) < 0
$$

而 `Level 0` 不受此限制（允许任意键区间重叠）。这直接解释了为什么两个并发 `APPEND` 写 `L0` 永远不会触发键区间冲突，而两个写者同时往同一个 `L5` 层塞入键区间交叉的文件就会被当场拦截。

## 3. 实机验证 EXP-4A～4D：四组并发交错矩阵逐一过堂

我们在 `bigdata-lab` 的 `MySQL 8.4 JdbcCatalog + RustFS 1.0.0` 上，通过在 `prepareCommit()` 与 `commit()` 之间精确编排交错顺序，实测了生产中最典型的 4 种并发场景（完整探针见 [`LabPart3To5.java`](/assets/paimon-storage-series/probes/LabPart3To5.java)，日志与输出见 [`part3-5-evidence.txt`](/assets/paimon-storage-series/part3-5-evidence.txt)）：

| 场景编号 | 并发交错拓扑（同一分区 `bucket-0`） | 实机提交结果 | 快照演进轨迹与根因解释 |
|---|---|---|---|
| **EXP-4A** | 流写 `uA` (`L0 Append`) $\parallel$ 流写 `uB` (`L0 Append`) | **`SUCCESS`** | `uA -> snap-1 (APPEND)`；`uB` 锁竞争失败后自动 rebase 到 `snap-1` 发布 `snap-2 (APPEND)`，因 $\Delta^- = \emptyset$ 且均在 `L0`，零冲突 |
| **EXP-4B** | 独立 Compactor 基于 `snap-3` 压缩 `[f1,f2,f3] -> L5` 期间，流写抢先提交新文件 `f4` (`snap-4`) | **`SUCCESS`（自动 Rebase）** | 流写发布 `snap-4 (APPEND)`；Compactor 重读 `snap-4` 发现 $f_1,f_2,f_3 \in B_{\text{snap4}}$ 依然全部存活，且流写的 `f4` 位于 `L0` 不影响 `L5` 区间，成功发布 `snap-5 (APPEND)` + `snap-6 (COMPACT)`，`pekko-query-server` 核验 **`4/4` 行完整无损** |
| **EXP-4C** | 独立 `comp1` $\parallel$ 独立 `comp2` 同时基于 `snap-3` 挑中重叠输入文件 `[f1,f2,f3]` | **`REJECTED`（精确熔断）** | `comp1` 先发布 `snap-4 (APPEND)` + `snap-5 (COMPACT)` 将 `f1..f3` 从存活集移除；`comp2` 提交完空 `APPEND` (`snap-6`) 后在 `COMPACT` 步命中 `Trying to delete file data-944d5298-...-0.parquet ... which is not previously added` 中止 |
| **EXP-4D** | 开启 DV 表上，`dv1` 与 `dv2` 并发更新同一份 `L5` 基线文件中的不同行并各自触发局部 `compact(full=false)` | **`COMMITTED`（潜伏高危陷阱！）** | `dv1` 发布 `snap-3/4`，`dv2` 发布 `snap-5/6`，**未抛任何异常**——原因与风险见下方字节码深挖！ |

### 重点深挖 EXP-4B：为什么“流写 + 单一外部 Compaction”如此丝滑？

在 `EXP-4B` 的真实运行日志中，快照序列如下：

```text
Successfully commit snapshot 1..3 to table occ_4b_append_vs_compact by user seed with kind APPEND.
Successfully commit snapshot 4 to table occ_4b_append_vs_compact by user stream with identifier 4 and kind APPEND.
Successfully commit snapshot 5 to table occ_4b_append_vs_compact by user compactor with identifier 10 and kind APPEND.
Successfully commit snapshot 6 to table occ_4b_append_vs_compact by user compactor with identifier 10 and kind COMPACT.
```

> 注：使用 `StreamTableWrite.prepareCommit(waitCompaction = true, id)` 提交独立压缩时，`FileStoreCommitImpl` 会先为批次本身走一次空数据检查（或元数据对齐）并推进快照，紧接着提交真正的 `COMPACT` 快照 `snapshot-6`。

为什么基于旧快照 `snapshot-3` 算出来的压缩结果，可以直接贴到 `snapshot-4` 上而不用重新读 Parquet 重压缩？
因为流写设置 `write-only = true` 时**只向 L0 做加法（$\Delta^+ = \{f_4\}$，$\Delta^- = \emptyset$）**！Compactor 要删的旧文件 $\{f_1, f_2, f_3\}$ 在 `snapshot-4` 中毫发无损，要新增的 `{f_L5}` 在 L5 层也没有任何对手盘；`snapshot-6` 提交后的物理状态等价于“旧的 1～3 号数据沉入了 L5，新的 4 号数据安稳留在 L0 等待下一轮压缩”，`pekko-query-server` 打开 `SortMergeReader(f_L5, f_4)` 精准读回全部 `4` 条记录。

### 重点深挖 EXP-4D：字节码揭秘为什么“DV 表绝不允许两个写者同时开 Compaction”！

最让人警觉的是 **EXP-4D**。在这组实验里，我们先往 `occ_4d_dv_conflict`（开启 `deletion-vectors.enabled = true`）压入一份含 `id = 1..10` 的 L5 基线文件（`snapshot-2`）；随后两个写者 `dv1` 和 `dv2` **同时基于 `snapshot-2`** 分别更新 `id = 1` 和 `id = 2`，各自在本地生成了针对那份 L5 基线文件的 Deletion Vector，并先后调用 `commit()`。结果 `dv1` 和 `dv2` **双双提交成功（`COMMITTED`）**！

为什么 `noConflictsOrFail` 没有拦住 `dv2`？我们反编译 `paimon-bundle-1.2.0.jar` 中的 `FileStoreCommitImpl` 与 `IndexManifestFileHandler$BucketedCombiner` 找到了确切原因：

1. **数据文件层无删除交集**：在局部 `compact(full = false)` 中，那份 10 行的 L5 基线文件并没有被物理删除，`dv1` 只删除了自己刚刷出的 L0 临时文件并升入中间层，`dv2` 也只删除了自己的 L0 文件。两者的 `SimpleFileEntry` 删除集 $\Delta^-_{dv1} \cap \Delta^-_{dv2} = \emptyset$，且输出文件落在不同层级或互不重叠的主键区间（`id=1` vs `id=2`），因此 `noConflictsOrFail` 顺利放行！
2. **桶级 DV 索引清单在 `BucketedCombiner` 中是按桶整体替换的！** 看 `IndexManifestFileHandler$BucketedCombiner.combine` 的字节码逻辑（Paimon `1.2.0`）：

```java
// 反编译还原自 org.apache.paimon.manifest.IndexManifestFileHandler$BucketedCombiner (Paimon 1.2.0)
// BucketIdentifier 由 (partition, bucket, indexType="DELETION_VECTORS") 三元组构成
Map<BucketIdentifier, IndexManifestEntry> map = new HashMap<>();
for (IndexManifestEntry prev : previousIndexEntries) {
    map.put(identifier(prev), prev); // 放入 dv1 刚提交的 DV 索引文件 (标记了 id=1 被删)
}
for (IndexManifestEntry del : deltaDeleteEntries) {
    map.remove(identifier(del));     // 按桶键移除，未比对被覆盖前的旧 indexFile 文件名！
}
for (IndexManifestEntry add : deltaAddEntries) {
    map.put(identifier(add), add);   // 直接替换为 dv2 基于旧快照算出的 DV 索引文件 (只标记了 id=2 被删)!
}
```

看懂这段代码，冷汗就会下来：对于固定分桶表（`HASH_FIXED`），整个 `bucket-0` 的所有删除向量都打包在**同一个桶级 `DELETION_VECTORS` 索引条目**下。如果 `dv1` 和 `dv2` 两个独立进程同时关闭了 `write-only`（即两个进程都各自跑本地 `Lookup` 生成 DV 位图），后提交的 `dv2` 由于规划时没看见 `dv1` 对 L5 基线文件的位图修改，提交时会直接把 `bucket-0` 的 `DELETION_VECTORS` 索引条目替换成只含 `id=2` 删除位的新索引文件——导致 L5 基线文件里本已被 `dv1` 屏蔽掉的 `id=1` 旧行**死灰复燃**，破坏 `rawConvertible = true` 的单值假设！

这也从底层字节码证明了 Paimon 官方文档反复强调但很少有人讲清根因的部署红线：
> **同一张主键表的同一个分桶，在任意时刻只能有唯一一个 Writer（或唯一一个 Dedicated Compaction 作业）负责执行 Compaction 与 DV 维护；其余所有并发写入端必须严格设置 `'write-only' = 'true'`！**

## 4. 生产运维准则与实验边界

把 EXP-4A～4D 收束成三条可直接落地的 `bigdata-lab` 调度准则：
1. **流写永远配 `'write-only' = 'true'` + 单实例独立 Compaction**：这样流写与 Compaction 之间永远处于 **EXP-4B** 象限，乐观并发 100% 自动 rebase，既不丢数也不报错。
2. **禁止为同一张表调度重叠周期的双 Compaction CronJob**：例如 K8s CronJob 必须配置 `concurrencyPolicy: Forbid`，防止上一轮慢压缩未结束时拉起第二个 Pod 掉进 **EXP-4C** 冲突中止白白浪费 I/O。
3. **DV 表严禁多路写者各自开内联 Compaction**：多源写入同一张 DV 表时，一律令所有写作业 `write-only = true`，交由唯一的外部 Compaction 作业串行维护桶级 `DELETION_VECTORS` 索引。

**验证边界说明**：本文 4 组实验固定在 Paimon `1.2.0` 的固定分桶主键表（`bucket = 1`，`BucketMode.HASH_FIXED`）上验证；无分桶 Append 表（`BUCKET_UNAWARE`，走 `GlobalCombiner`）与动态分桶表（`HASH_DYNAMIC`）的索引合并器分支不同，不在本组证据直接外推范围内。

至此，写入、合并、变更流与并发提交四块内核拼图已经齐备。最后一篇，我们回到查询网关 `pekko-query-server` 面对的终极生命周期难题：**当慢查询正在流式读取 `snapshot-1` 时，后台维护任务执行了 `expire_snapshots` 和 `remove_orphan_files`，如何保证在线读取永不报 `NoSuchKey`，且孤儿清理绝不误杀刚刚上传但还没来得及提交的在途 Parquet 文件？**
