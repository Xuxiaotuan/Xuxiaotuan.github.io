---
layout: post
title: "Pekko CDC 内核剖析（四）：从 LOW/HIGH 到 F，一张新表怎样转入实时"
description: "用主键跨分片迁移的例子解释 LOW/HIGH 窗口、B/F 全量收敛和可恢复的转流条件。"
permalink: "/2026/10/18/pekko-cdc-4-protocol-design/"
categories: [Pekko]
tags: [CDC, Pekko, MySQL, 源码分析]
mermaid: true
math: true
last_modified_at: 2026-12-10
---

[系列导读](/pekko-cdc-series/) · [源码 @16701a4](https://github.com/Xuxiaotuan/pekko-reference/tree/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60) · [验证档案](/pekko-cdc-series/verification/)

`orders_06` 正在初始化。一条订单在键为 `30` 时被第一个分片扫到，随后业务把主键改成 `130`，第二个分片又扫到了新键。把两个分片结果直接拼起来，目标会出现两个键。类似地，一次重启如果重新开连接，并从旧游标继续往前扫，落到游标之前的新行可能完全看不到。增量快照要同时说明主键范围和源提交时间。

## B 先于扫描，游标只在读视图内有效

在启动基线扫描前，系统先闭合订阅起点 `B`。MySQL 路径校验 InnoDB、`binlog_format=ROW`、`binlog_row_image=FULL` 和 `binlog_order_commits=1`。`BootstrapSnapshot` 以主键区间分页，复合主键使用行构造器比较。窗口内所有页使用同一 `REPEATABLE READ` 视图。读连接丢失后，需要按已封存结果或当前恢复策略处理。旧页游标能描述键的位置，单独使用它无法恢复旧读视图。 [扫描校验与区间查询](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/worker/src/main/scala/cn/xuyinyin/magic/cdc/worker/bootstrap/mysql/BootstrapSnapshot.scala#L48-L119) · [真实跨连接游标反例](https://github.com/Xuxiaotuan/pekko-reference/blob/14476fe/support/docs/experiments/2026-10-29-proof-cursor-snapshot/README.md)

以双列主键 `(tenant_id, order_id)` 为例，窗口第一行之后的分页形如以下查询。下界取上一页末行的完整主键，扫描上界仍是窗口原有上界。

```sql
SELECT tenant_id, order_id, amount
FROM orders_06
WHERE (tenant_id, order_id) > (?, ?)
  AND (tenant_id, order_id) <= (?, ?)
ORDER BY tenant_id, order_id
LIMIT ?
```

## LOW/HIGH 路径为一个窗口封存结果

`executeWindowFold` 先等 `LOW` 被覆盖，再扫描当前范围并保留 RAW 页。读事务结束后建立 `HIGH`，从 `L` 读出 `(LOW,HIGH]` 内该表的事件组。程序遍历组内成员，用键判断是否属于当前窗口，删除按旧键移除，插入或更新按新值覆盖。最后封存窗口输入页摘要、上下边界、组摘要以及回填后的结果。这个局部证据用于检查窗口结果及后续页应用。若 `LOW=110`、`HIGH=140`，序号 120 的写入会参与窗口回填，序号 150 的写入留给后续整表追赶。表级回放以各自的持久游标为准，不能用某个窗口的 HIGH 跳过其他窗口还缺的变更。 [窗口回填和封存](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/worker/src/main/scala/cn/xuyinyin/magic/cdc/worker/bootstrap/mysql/BootstrapSnapshotStrategy.scala#L207-L263)

## 并行直扫依靠 F 做整表收敛

快速路径由 Worker 在各自短事务中分页扫描，页面直接写受控目标。多个分片的读视图可以有时间差。全部基线写入之后，请求并确认 `F`，然后按日志顺序回放 `(B,F]`。把 “读到的一组基线行” 记为 `S`，单键完整后镜像写入或删除记为 `op`，则目标端计算的是下面的折叠。

```text
TargetAtF = foldInSourceOrder(applyFullImageOrDelete, S, L(B, F])
```

对 `(B,F]` 内发生变更的键，最终值由该键最后一次完整写入或删除决定。对期间未变更的键，值应来自扫描覆盖的基线。主键 `30 → 130` 会带来删除 `30` 和写入 `130`，两个成员都随日志到达后，目标只留下 `130`。这要求捕获连续、扫描范围正确、目标写入受控，而且增量按兼容的 Schema 解释。F 边界之前目标可能处于中间态。 [并行扫描策略](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/worker/src/main/scala/cn/xuyinyin/magic/cdc/worker/bootstrap/mysql/BootstrapSnapshotStrategy.scala#L35-L81) · [F 与有限回放](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/worker/src/main/scala/cn/xuyinyin/magic/cdc/worker/bootstrap/BootstrapRunner.scala#L375-L423)

```mermaid
stateDiagram-v2
    [*] --> B: 订阅边界闭合
    B --> Snapshot: 建立扫描计划
    Snapshot --> F: 所有基线写入完成
    F --> Replaying: 从 B 回放到 F
    Replaying --> Activating: 校验证据
    Activating --> Streaming: 目标激活且 Journal 接受
    Streaming --> [*]
```

## 转流之后，旧 Schema 的批次要先落完

实时 Graph 从已接受的恢复游标起步。读取器遇到新的 `schemaId` 时切批，Worker 在应用新版本的数据前调用 Schema Evolver。在支持的策略下，可以执行加列、类型拓宽等变更。破坏性变更或不可兼容的目标定义会触发拒绝，目标端表现取决于所选变更与方言。对跨重启的初始化，缺少同 owner 的干净续跑证据可能触发更保守的基线重建。这样做有重扫成本。归档分别验证了同 owner 延续，以及跨 JVM、无延续时的全量重扫。两组都对最终源目标逐字段比较，保留了 LOW/HIGH、F、目标提交和连接释放的记录。 [激活与 Journal](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/worker/src/main/scala/cn/xuyinyin/magic/cdc/worker/bootstrap/BootstrapRunner.scala#L649-L671) · [重启判断](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/worker/src/main/scala/cn/xuyinyin/magic/cdc/worker/bootstrap/BootstrapStep.scala#L66-L84) · [在线 Schema 处理](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/worker/src/main/scala/cn/xuyinyin/magic/cdc/worker/bootstrap/mysql/OnlineDdlTableGraphEvolver.scala#L46-L91) · [跨 Chunk 与重启证据](https://github.com/Xuxiaotuan/pekko-reference/blob/14476fe/support/docs/experiments/2026-11-22-cross-chunk-restart/README.md)

窗口 LOW/HIGH 给一个分片的回填定义范围，`B/F` 给一张表的初始化定义范围。Flink CDC 则把主要的快照合并放在 Source Split 内。第五篇在同一次加表操作中比较这两种安排。

[上一篇 · 目标提交后崩溃，怎样恢复消费进度](/2026/10/18/pekko-cdc-3-mysql-journal-experiment/) · [下一篇 · 同一张新表，对照 Flink CDC 与 Pekko CDC](/2026/10/18/pekko-cdc-5-flink-comparison/)
