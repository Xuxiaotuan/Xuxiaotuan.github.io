---
layout: post
title: "Pekko CDC 内核剖析（一）：共享 Binlog 怎样支撑多表常驻"
description: "从 orders_06 的在线接入出发，解释 Capture 选主、按表消费、钝化与多表资源上限。"
permalink: "/2026/10/18/pekko-cdc-1-resident-tasks/"
categories: [Pekko]
tags: [CDC, Pekko, MySQL, 源码分析]
mermaid: true
math: true
last_modified_at: 2026-12-10
---

[系列导读](/pekko-cdc-series/) · [源码 @16701a4](https://github.com/Xuxiaotuan/pekko-reference/tree/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60) · [验证档案](/pekko-cdc-series/verification/)

`orders_01` 到 `orders_05` 已经在同步。现在要把有历史数据的 `orders_06` 加进来。第六张表要扫描源库，前五张表还在收增量。这个需求先决定了执行模型。快照可以排队，已有订阅要能继续推进，读取 MySQL binlog 的连接也应该继续工作。

## 一条 binlog，多个独立消费进度

MySQL binlog 按源实例产生，项目用 `captureId` 标识捕获域。当前 MySQL 配置中的 Reader 覆盖 `source.database` 对应数据库的表，订阅规则再决定哪些变更写进共享日志 `L`。一个实例若配置多个捕获域，应按捕获域计算活跃 Reader 数。快照 JDBC 连接另外受 Worker 准入控制。 [Reader 过滤配置](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/capture/src/main/scala/cn/xuyinyin/magic/cdc/capture/mysql/SharedCaptureStartupSupport.scala#L290-L307)

每个 Capture Pod 通过 `LocalCaptureDomains` 为已配置的捕获域建立本地候选。获得数据库租约的候选启动 `SharedMySQLCapture`。MySQL 路径在**状态库会话**持有 owner 锁，接管时检查旧 owner 的租约、会话及源端事务状态。候选已经在备用 Pod 上运行，捕获端选主不需要等待 Worker 侧的表分片搬迁。租约接管、Debezium 启动、目标重新可见，各占一段时间。 [本地候选](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/capture/src/main/scala/cn/xuyinyin/magic/cdc/capture/runtime/LocalCaptureDomains.scala#L13-L57) · [接管判断](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/capture/src/main/scala/cn/xuyinyin/magic/cdc/capture/runtime/CdcCaptureRuntime.scala#L135-L202)

```mermaid
flowchart LR
    M["MySQL binlog"] --> R["当前 owner 的 SharedMySQLCapture"]
    R --> L["状态库 L"]
    L --> W1["Worker 内已运行的表实体"]
    L --> W2["Worker 内 orders_06 表实体"]
    S["源表分片扫描"] --> W2
    W1 --> T1["旧表目标"]
    W2 --> T2["orders_06 目标"]
    A["备用 Capture 本地候选"] -.-> R
```

## 新表从哪一刻开始算

提交接口先持久化任务，再尝试派发唤醒。Capture 调和任务与订阅，源库专用控制表中的 `SUBSCRIBE` marker 随 binlog 到达，路由器将它绑定为订阅起点 `B`。因此“请求已受理”“已具备捕获条件”“全量初始化完成”是连续的三个时刻。`STOP` marker 建立取消后的捕获边界 `K`。旧表的订阅记录和消费进度各自保留。 [任务登记](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/capture/src/main/scala/cn/xuyinyin/magic/cdc/capture/api/CdcCaptureControlService.scala#L260-L268) · [订阅调和](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/capture/src/main/scala/cn/xuyinyin/magic/cdc/capture/runtime/CaptureSubscriptionReconciler.scala) · [B/K 绑定](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/capture/src/main/scala/cn/xuyinyin/magic/cdc/capture/mysql/SharedCaptureCallbackRouter.scala#L230-L261)

Capture 持久化已路由的数据后，可以推进原始回调的连续确认前缀。Worker 按各表进度读取 `L`。只要日志和数据库仍有余量，某个 Sink 慢下来时，其他表可以先走。积压会把压力转移到日志容量、状态库和回收水位。代码还有订阅配额处理，所以慢表保护与系统能为该表保留多长的恢复区间是同一个问题。 [共享日志回收与配额](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/capture/src/main/scala/cn/xuyinyin/magic/cdc/capture/runtime/CaptureGarbageCollector.scala#L71-L169)

## 常驻成本由哪些量决定

目录规模、已激活实体数、并发 JDBC 工作数应分别统计。Worker 的 `TableActor` 驱动一张表的状态转换和执行会话，通过 Cluster Sharding 路由。空闲后的钝化可以结束实体及其实时流，后续工作再唤醒。持久任务索引、Schema 缓存、共享日志和数据库连接仍然计入总资源。大规模目录的主要价值在于让少量活跃表按需获得资源。 [表级 Sharding](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/worker/src/main/scala/cn/xuyinyin/magic/cdc/worker/stream/TableCdcSharding.scala) · [表实体](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/worker/src/main/scala/cn/xuyinyin/magic/cdc/worker/stream/TableActor.scala) · [Worker HPA](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/support/deploy/kubernetes/cdc-runtime/worker-hpa.yaml)

12 月 10 日的集群实验实际建了 1 万张源表和 1 万张目标镜像。一次批量注册在 20 秒处超时，服务端约 251 秒后登记完 1 万条任务。最终观测到 9,992 条排队、8 条暂停。此次试验暴露了批量 API 等待和准入成本。另有 70 万条任务记录的分页实验，其指标是元数据访问。活跃表规模、数据库连接上限和初始化排空时间需要独立测量。 [万表现场记录](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/docs/zh/research/2026-12-10-cold10k-control-plane.md) · [目录与实体实验](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/docs/zh/articles/01-why-pekko-for-resident-cdc.md#L277-L292)

`orders_06` 获得 `B` 之后，Reader 需要把它的行变更送到下游。下一篇从一次会改变主键的 UPDATE 开始，看看记录为什么必须先组成一个完整事件组。

[下一篇 · 一条主键 UPDATE 怎样跨回调确认](/2026/10/18/pekko-cdc-2-recovery-contract/)
