---
layout: post
title: "Pekko CDC 内核剖析（二）：一条主键 UPDATE 怎样跨回调确认"
description: "沿 MySQL SourceRecord、事件组、共享日志、目标账本和 Journal 追踪同一条主键变更。"
permalink: "/2026/10/18/pekko-cdc-2-recovery-contract/"
categories: [Pekko]
tags: [CDC, Pekko, MySQL, 源码分析]
mermaid: true
math: true
last_modified_at: 2026-12-10
---

[系列导读](/pekko-cdc-series/) · [源码 @16701a4](https://github.com/Xuxiaotuan/pekko-reference/tree/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60) · [验证档案](/pekko-cdc-series/verification/)

应用把 `orders_06` 的主键从 `30` 改成 `130`。Debezium 可能在回调 A 交付旧键删除，在回调 B 交付新键创建。若第一批回调完成就推进位点，恢复时可能只看到删除的结果。要解这个问题，得先给一次物理行变更一个跨回调、跨重分批仍然稳定的身份。

## 一个组身份，两个成员身份

`(file, pos)` 定位到 binlog 事件。同一事件内的多行共享这两个值，所以组身份还要带 `row`。`MySQLCdcGroup.id` 用协议身份、库表和 `(file, pos, row)` 计算组哈希。组内成员再使用角色派生身份，普通变更是 `single.<op>`，改主键时是有序的 `pk.d`、`pk.c`。同一个组按不同批大小重放，成员身份仍然可以对上。目标端还比对内容证据，避免同一身份对应两个不同载荷。 [事件组结构与身份](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/common/src/main/scala/cn/xuyinyin/magic/cdc/model/MySQLCdcGroup.scala#L40-L78)

`SharedCaptureCallbackRouter` 把组交给 `appendBatchWithMeta`，在持久追加完成后才扣减原始回调的未覆盖计数。`SharedMySQLCapture` 只确认队首连续完成的回调。A 的句柄可以晚一点确认，回调处理本身先返回，让 B 进入装配器。确认调用返回后，还要等 Debezium 写入可用于重启的 offset。这两个时刻在故障实验里分别记录。 [持久追加与回调计数](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/capture/src/main/scala/cn/xuyinyin/magic/cdc/capture/mysql/SharedCaptureCallbackRouter.scala#L70-L89) · [原始 ACK 前缀](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/capture/src/main/scala/cn/xuyinyin/magic/cdc/capture/mysql/SharedMySQLCapture.scala#L353-L364) · [延迟确认探针](/pekko-cdc-series/deferred-ack/)

```mermaid
sequenceDiagram
    participant E as Debezium
    participant C as Capture
    participant L as 共享日志
    E->>C: A 交付 DELETE 30
    C-->>E: 回调返回，保留句柄
    E->>C: B 交付 CREATE 130
    C->>L: 追加完整事件组及覆盖证据
    L-->>C: 持久覆盖完成
    C->>E: 按回调前缀确认 A、B
```

确认循环里，`pending.headOption` 决定能否推进，`references` 把回调绑定到实际落入日志的帧。保留关键调用顺序如下。

```scala
while (pending.headOption.exists(_.remaining == 0)) {
  val ready = pending.head
  assertOwner()
  val ack = store.coverSequence(ready.offset, ready.references.toVector)
  ready.handle.markProcessedAndFinished()
  confirmedAckSequence = ack
  pending.dequeue()
}
```

这解释了两个原始 ACK 之间崩溃的恢复边界。即使后一个回调已经覆盖，源端恢复位置仍由实际持久化的 `D` 决定。它引用的前缀内容应当可以在 `L` 校验。

## 直推如何接回持久日志

Capture 写完 `L` 后，可以经 Artery 推送已经写入的组。Worker 用 `prevSubscriptionSeq` 检查这条组的表内前驱是否等于当前期望位置。全局序号可以因为其他表或控制帧而跳号，表消费连续性应按订阅前驱判断。发现缺口、推送超时或缓存失效时，读取器从持久日志接回。实时批次在 Schema 变化处切开，让后续写入按相应的 Schema 处理。 [推拉读取器](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/common/src/main/scala/cn/xuyinyin/magic/cdc/sharedlog/client/CaptureTableGraphAccess.scala)

## 目标在哪个瞬间有了判重资格

MySQL 的单事务路径先尝试批量插入组账本，碰到重复键才回滚到 JDBC Savepoint 后查询已有摘要。新组的业务 DML 和对应账本由同一目标事务提交。Graph 收到结果后持久化 `J`，再确认消费进度。合并 Journal 刷写会增加可能重放的尾部，因此必须由目标端的组证据覆盖这段尾部。这里的 JDBC Savepoint 是同一连接内的局部回滚位置。 [目标账本](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/worker/src/main/scala/cn/xuyinyin/magic/cdc/worker/sink/mysql/GroupLedgerStore.scala#L65-L101) · [写入及进度确认](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/worker/src/main/scala/cn/xuyinyin/magic/cdc/worker/stream/TableCdcGraph.scala#L174-L243)

源码里还有两种容易混淆的并发。`SubSpanBatchPipeline` 在表内拆分和调度批次。启用多 SubSpan 或目标有二级唯一键时，会话工厂将 MySQL Sink 的 `applyParallelism` 设为 1。另一条独立的 Sink 分桶路径在 `applyParallelism > 1`、至少 16 个新组且都为单成员时，先提交主连接上的账本，再由其他连接写业务行。若分桶未全部提交，后续重放可能把有账本、缺业务写入的组跳过。**这是这一版本的源码推演，故障窗口尚待用真实 MySQL 注入核实。** [会话配置](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/worker/src/main/scala/cn/xuyinyin/magic/cdc/worker/kernel/CdcTableSessionFactory.scala#L200-L241) · [分桶提交顺序](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/worker/src/main/scala/cn/xuyinyin/magic/cdc/worker/sink/mysql/MySQLCdcApplyEngine.scala#L244-L313)

真实 SourceRecord 探针记录了多行事件、主键迁移和跨回调确认的结果。集群里的写入归因又给出另一个尺度：这组 6,000 行实验中，`L` 和目标账本各对应约一条逻辑记录每业务行，Journal 约 `0.006–0.009`。目标账本的净行数受清理影响，不能直接用作插入计数。 [事件身份探针](/pekko-cdc-series/source-record-identity/) · [写入归因](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/docs/zh/research/2026-12-10-p2-write-attribution.md)

现在可以追问，目标收到 COMMIT、进程却没收到结果时，恢复者能依据哪一份状态继续。

[上一篇 · 共享 Binlog 怎样支撑多表常驻](/2026/10/18/pekko-cdc-1-resident-tasks/) · [下一篇 · 目标提交后崩溃，怎样恢复消费进度](/2026/10/18/pekko-cdc-3-mysql-journal-experiment/)
