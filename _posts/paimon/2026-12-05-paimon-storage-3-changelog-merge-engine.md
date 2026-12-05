---
layout: post
title: "Paimon 存储内核（三）：批查询相等不代表变更流正确——lookup Changelog 与 MergeEngine 边界"
description: "通过 Paimon 1.2.0 实机实验对比 none / input / lookup 三种 Changelog 机制、row-deduplicate 默认值陷阱，以及 partial-update 乱序重放静默回退旧值的根因。"
permalink: /2026/12/05/paimon-storage-3-changelog-merge-engine/
keywords: Apache Paimon, Changelog Producer, Lookup, MergeEngine, partial-update, sequence.field, row-deduplicate
categories: [Paimon]
tags: [Paimon, Changelog, MergeEngine, 流批一体, 源码分析]
mermaid: true
math: true
last_modified_at: 2026-12-05
---

在湖仓流批一体架构里，最容易让研发团队踩坑的一个错觉是：**“我用 SQL 网关查出来的最终表数据完全正确，那下游流作业读这张 Paimon 表算实时指标也一定正确。”**

事实恰恰相反。批查询（Batch Read）看的是某一时刻主键合并折叠后的**状态截面（State Snapshot）**；而流式增量消费（Stream Read）看的是跨快照演进的**状态微分（Changelog：`+I / -U / +U / -D`）**。即便三张表的状态截面逐字节相等，只要写端没有落盘完整的撤回前像（`-U`），或者合并引擎（`MergeEngine`）在失败重放时遇到了乱序记录，下游流式聚合与宽表拼接就会在零报错下算出错误结果。

本文基于 **Apache Paimon `1.2.0`** 源码与 `RustFS 1.0.0 + MySQL JdbcCatalog + pekko-query-server` 实机实验（**EXP-3A** 与 **EXP-3B**），拆解两个核心边界：
1. 上游只发 Upsert（`+U`，不含 `-U`）且存在幂等重复投递时，`none`、`input`、`lookup` 三种 `changelog-producer` 在 `RustFS` 上分别写了什么、吐出什么？
2. `merge-engine = partial-update` 遭遇跨流乱序或作业回滚重放时，为什么会静默把已完成状态回退成旧状态？

## 1. 状态截面 vs 状态微分：为什么只发 `+U` 会算错下游聚合？

假设订单表里有两笔订单：
- **Commit 1（初始写入）**：`+I(id=1, amt=100, status=CREATED)`，`+I(id=2, amt=200, status=CREATED)`；
- **Commit 2（上游业务库/接口幂等推送，无前像 `-U`）**：
  - `id = 1` 支付改价：`+U(id=1, amt=150, status=PAID)`（真实发生变更）；
  - `id = 2` 消息重试投递：`+U(id=2, amt=200, status=CREATED)`（字段值与之前完全一致）。

如果下游只按同一个主键 `(dt, order_id)` 做覆盖写，那有没有 `-U` 似乎无所谓；但如果下游流作业执行的是**非同主键聚合**——例如实时统计各状态的订单总金额 `SELECT status, SUM(amount) FROM orders GROUP BY status`：
- 若 Paimon 流读只吐出 `+U(id=1, amt=150, PAID)` 而没有吐出 **`-U(id=1, amt=100, CREATED)`**，下游 `CREATED` 分组的累加器就永远扣不掉那 `100` 元，总金额凭空多出 `100`！

```mermaid
flowchart TD
    UP["上游 Upsert 输入: +U(1, 150, PAID), +U(2, 200, CREATED)"] --> NONE["producer = none"]
    UP --> INPUT["producer = input"]
    UP --> LOOKUP["producer = lookup"]

    NONE -->|"不写 changelog 文件, 直接读增量 DataFile"| E1["流输出: +U(1,150), +U(2,200) (缺 -U!)"]
    INPUT -->|"双写原样输入到 changelog-* 文件"| E2["流输出: +U(1,150), +U(2,200) (上游无 -U 则仍缺 -U!)"]
    LOOKUP -->|"Compaction 点查高层旧值合成变更"| E3["流输出: -U(1,100), +U(1,150) + 默认还会吐出 id=2 的冗余 -U/+U!"]
```

## 2. 实机实验 EXP-3A：`none`、`input`、`lookup` 三方对账与隐藏陷阱

我们在 `bigdata-lab` 的 `lab_storage_kernel_p35` 库中分别创建 `orders_chg_none`、`orders_chg_input`、`orders_chg_lookup` 三张表，按上述两步写入完全相同的记录，同时检查：
1. 最新 Snapshot JSON 中的 `changelogManifestList` 指针是否非空；
2. `RustFS` 表目录下实际生成的 `changelog-*.parquet` 对象个数；
3. Paimon `StreamTableScan` 增量读取吐出的完整 `RowKind` 事件序列；
4. `pekko-query-server` 批查询读回的最终行数（完整代码见 [`LabPart3To5.java`](/assets/paimon-storage-series/probes/LabPart3To5.java)，输出见 [`part3-5-evidence.txt`](/assets/paimon-storage-series/part3-5-evidence.txt)）。

实机运行结果如下表所示：

| `changelog-producer` | `latestSnap` | `Snapshot.changelogManifestList` | `RustFS` 上 `changelog-*` 文件数 | `pekko-query-server` 批查询行数 | 增量流扫描实测事件序列 |
|---|---|---|---|---|---|
| **`none`** | `2` | `false` (`null`) | `0` | **`2` 行** | `+U(1,150,PAID)`, `+U(2,200,CREATED)` |
| **`input`** | `2` | `true` | `2` | **`2` 行** | `+U(1,150,PAID)`, `+U(2,200,CREATED)` |
| **`lookup`** | **`4`** | `true` | `2` | **`2` 行** | `+I(1,100,CREATED)`, `+I(2,200,CREATED)` (来自 snap-2 COMPACT),<br/>**`-U(1,100,CREATED)`, `+U(1,150,PAID)`**,<br/>**`-U(2,200,CREATED)`, `+U(2,200,CREATED)`** (来自 snap-4 COMPACT) |

把这张实测表和 Paimon `1.2.0` 源码对照起来看，三个极易踩坑的内幕一目了然：

### 发现一：`input` 模式绝不会替你“无中生有”补齐 `-U`
`input` 模式只是在 Writer 刷写 L0 `data-*` 文件的同时，把上游喂进来的 `InternalRow` 原封不动双写一份到 `changelog-*` 文件，并在 Snapshot 中挂上 `changelogManifestList`。它只在**上游本身就是携带完整 `UPDATE_BEFORE / UPDATE_AFTER` 的 CDC 流（如 MySQL Debezium / Pekko CDC）**时才成立；如果上游是业务 API、Kafka 普通事件流或幂等 Upsert，开 `input` 既浪费了一倍 S3 存储写入，又拿不到 `-U`。

### 发现二：为什么 `lookup` 的快照号翻倍到了 `4`？
在 [`LookupMergeTreeCompactRewriter.java`](https://github.com/apache/paimon/blob/release-1.2.0/paimon-core/src/main/java/org/apache/paimon/mergetree/compact/LookupMergeTreeCompactRewriter.java)（行号 106–144）中，完整的 `-U / +U` 并不是在写 L0 时生成的，而是在 **L0 向高层做 Compaction 期间**，通过 `LookupLevels` 去高层基线文件点查主键旧值、交给 `LookupChangelogMergeFunctionWrapper` 前后比对合成的！
因此：
- 第 1 批写入先产生 `snapshot-1 (APPEND)`（仅含 L0 新文件，无 `changelog`），紧接着同步 Compaction 产生 **`snapshot-2 (COMPACT)`**（将 L0 压入高层，同时写出含两条 `+I` 的第 1 个 `changelog-*` 文件）；
- 第 2 批写入产生 `snapshot-3 (APPEND)`，Compaction 点查到高层里的 `(1, 100, CREATED)`，合成 `-U(1,100,CREATED)` 与 `+U(1,150,PAID)` 写入第 2 个 `changelog-*` 文件，发布 **`snapshot-4 (COMPACT)`**。
- 流读端在 `lookup` 模式下会自动跳过未压缩的 `APPEND` 快照，专门紧跟 `COMPACT` 快照的 `changelogManifestList` 消费——这也意味着如果写端把 Compaction 关掉（`write-only = true`）且没有外部 Compaction 作业，`lookup` 表的下游流消费者会一直卡住等不到新数据！

### 发现三（极易忽略的默认值陷阱）：`id = 2` 明明没变，为什么 `lookup` 还是吐出了 `-U(2,200)` 和 `+U(2,200)`？
仔细看上面实机输出的最后两项：对于幂等重发的 `+U(id=2, amt=200, st=CREATED)`，`lookup` 默认依然生成了一对一模一样的撤回与重发事件 `-U(2,200,CREATED), +U(2,200,CREATED)`！

原因在于 Paimon `CoreOptions` 中参数 **`changelog-producer.row-deduplicate` 默认值为 `false`**（为避免默认逐列二进制比对消耗 CPU）。在高频幂等重试或定时全量对账写入场景下，如果不显式开启：

```sql
'changelog-producer' = 'lookup',
'changelog-producer.row-deduplicate' = 'true'
```

这批毫无变化的重发记录就会变成海量的无效 `-U / +U` 风暴穿透整个下游 Flink 拓扑，白白击穿下游算子的 RocksDB 状态与外部 Sink！

## 3. 源码与实机实验 EXP-3B：`partial-update` 乱序重放为何静默回退旧值？

另一个高频使用场景是多流宽表拼接（`merge-engine = partial-update`）：支付流负责写 `pay_amount`，物流流负责更新 `ship_status`，非 `NULL` 字段按主键局部合并成一行宽表，避免流流双端大状态 `JOIN`。

我们来看 [`PartialUpdateMergeFunction.java`](https://github.com/apache/paimon/blob/release-1.2.0/paimon-core/src/main/java/org/apache/paimon/mergetree/compact/PartialUpdateMergeFunction.java)（行号 126–177）中 `add(KeyValue kv)` 的合并逻辑：

```java
// PartialUpdateMergeFunction#add 核心分支逻辑提炼 (Paimon 1.2.0)
if (fieldSeqComparators.isEmpty()) {
    // 分支 A：未配置 sequence-group，直接按输入记录的到达/序列顺序，只要新记录某列非 NULL 就无条件覆盖！
    for (int i = 0; i < getters.length; i++) {
        Object field = getters[i].getFieldOrNull(kv.value());
        if (field != null) {
            row.setField(i, field);
        }
    }
}
```

注意分支 A 的危险之处：在默认没有配置 `sequence.field` 或 `sequence-group` 时，`_SEQUENCE_NUMBER` 是由 Writer 按**记录写入内存缓冲区的先后次序自增分配**的！一旦发生以下任意一种真实生产情况：
1. 物流流先投递了 `v2 (ship_status = 'SHIPPED', event_ver = 2)`，而上游另一个支路或补偿任务稍后重放了延迟的旧事件 `v1 (ship_status = 'PENDING', event_ver = 1)`；
2. 某条上游链路从较早的位点失败重启，把历史非空旧字段重新写了一遍 Paimon。

由于后到达的旧事件拿到了**更大的内部自增 `_SEQUENCE_NUMBER`**，它的非空旧值 `'PENDING'` 会直接把已经推进到 `'SHIPPED'` 的最新状态**静默覆盖倒退回去**！

我们在 `bigdata-lab` 上实机对比了不配 `sequence.field`（`orders_partial_noseq`）与配置 `'sequence.field' = 'event_ver'`（`orders_partial_seq`）两张表。两张表都先提交 `v2: (order_id=10, pay_amount=500, ship_status='SHIPPED', event_ver=2)`，随后收到一条乱序重放的旧版本 `v1: (order_id=10, pay_amount=500, ship_status='PENDING', event_ver=1)`，再用 `pekko-query-server` 查询最终表状态：

```text
[EXP-3B] partial-update Out-of-Order Replay (without vs with sequence.field):
  * orders_partial_noseq -> [Vector(10, 500, PENDING, 1)]   <-- 已被迟到的 v1 静默回退成 PENDING！
  * orders_partial_seq   -> [Vector(10, 500, SHIPPED, 2)]   <-- 依据 event_ver=2 > 1 拦截旧值，保持 SHIPPED！
```

### 更进一步：多流各自带独立时钟时，不能只配全局 `sequence.field`！

这里还要补上一道关键的架构边界：如果 `pay_amount` 来自支付库（携带 `pay_ts`），`ship_status` 来自物流库（携带 `ship_ts`），**千万不要把其中某一个流的列配成全局 `sequence.field`**——否则一旦 `ship_ts = 10:05` 写进去了，晚一点到达但属于支付域的合法更新 `pay_ts = 10:04` 就会因为整行序列号小于 `10:05` 而把本该更新的 `pay_amount` 也一并丢弃！

在多源异构拼宽表场景下，必须使用 Paimon 的**字段级序列组（`sequence-group`）**：

```sql
'merge-engine' = 'partial-update',
'fields.pay_ts.sequence-group' = 'pay_amount',
'fields.ship_ts.sequence-group' = 'ship_status'
```

这样 `PartialUpdateMergeFunction` 中的 `fieldSeqComparators` 就会为支付列组与物流列组分别独立比较水位，既防住单流内部的重放倒退，又绝不跨流误杀合法字段更新。

## 4. 本篇小结与验证边界

1. **批对不等于流对**：当上游缺少完整 `-U` 前像时，必须开启 `changelog-producer = lookup` 让 Compaction 通过本地 `LookupLevels` 合成真实变更流；若上游存在幂等重试，务必同步打开 `'changelog-producer.row-deduplicate' = 'true'` 拦截无变化的 `-U / +U` 噪音。
2. **局部更新必须绑定单调业务水位**：无序列号保护的 `partial-update` 只在严格单调有序且永不回滚重放的理想流下成立；单源乱序用 `sequence.field`，多源拼宽表用 `fields.<seq>.sequence-group`。
3. **验证边界说明**：EXP-3A 与 EXP-3B 在单分桶（`bucket = 1`）确定性提交序列下验证了 `none / input / lookup` 与 `partial-update` 的精确行为；未覆盖 `full-compaction` 模式与 `aggregation` 合并引擎在无撤回流下的回撤补偿边界。

在前面两篇中，我们看到无论是 `lookup` 还是 `deletion-vectors`，背后都高度依赖频繁的 `COMPACT` 提交。而在生产环境（包括我们的 `bigdata-lab`）中，为了不阻塞流写吞吐，我们往往把流写设成 `write-only = true`，再由外部独立的维护作业并发执行 Compaction。**当两个毫无共享内存的进程同时向同一个分桶提交快照时，`FileStoreCommitImpl` 到底什么时候能自动和解、什么时候必须抛异常挂掉？** 下一篇我们用 4 组确定性并发矩阵把 OCC 冲突检测拆到底。
