---
layout: post
title: "Pekko CDC 内核剖析（三）：目标提交后崩溃，怎样恢复消费进度"
description: "从目标 COMMIT 回复丢失出发，解释 D/L/J/T 四份证据、恢复许可与共享日志回收。"
permalink: "/2026/10/18/pekko-cdc-3-mysql-journal-experiment/"
categories: [Pekko]
tags: [CDC, Pekko, MySQL, 源码分析]
mermaid: true
math: true
last_modified_at: 2026-12-10
---

[系列导读](/pekko-cdc-series/) · [源码 @16701a4](https://github.com/Xuxiaotuan/pekko-reference/tree/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60) · [验证档案](/pekko-cdc-series/verification/)

`orders_06` 的一批行已经交给 MySQL Sink。客户端发出 `COMMIT`，收到响应之前连接断开。目标可能已经提交，也可能回滚。重启的 Worker 看到的是一个旧消费游标和一个未知的提交结果。它必须知道该重放什么，以及哪些变化已经在目标生效。

## 四份状态各证明一件事

| 状态 | 证明对象 | 恢复时的用途 |
|---|---|---|
| `D` | Debezium 持久化的源端恢复位置 | 捕获进程从哪里重读 |
| `L` | 持久事件组、控制边界及 ACK 覆盖信息 | 重新交付尚未消费的组，校验源恢复前缀 |
| `J` | 表级 Actor Journal 进度、阶段及相关证据 | Worker 从哪里恢复，当前允许进行哪个步骤 |
| `T` | 目标业务状态与目标端写入证据 | 判定待重放事件组是否已经提交 |

消费侧排序是 `T → J → L 的消费确认`。捕获侧排序是 `L 持久覆盖 → 原始 ACK → D 持久化`。两个箭头链通过共享日志连接，故障时应分别读证据。若目标与账本采用同一事务，重放遇到同摘要账本即已覆盖，缺少账本的组可以再提交。第二篇所述先提交账本的分桶分支超出这个推理的成立条件。 [Graph 确认](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/worker/src/main/scala/cn/xuyinyin/magic/cdc/worker/stream/TableCdcGraph.scala#L174-L198) · [MySQL 提交结果分类](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/worker/src/main/scala/cn/xuyinyin/magic/cdc/worker/sink/mysql/MySQLCdcApplyEngine.scala#L385-L399)

```mermaid
sequenceDiagram
    participant W as Worker
    participant T as 目标事务
    participant J as Journal
    participant L as 共享日志
    W->>T: 写业务行和组账本
    T--xW: COMMIT 回复丢失
    W->>J: 重启读取旧游标
    W->>L: 重读游标之后的组
    alt 同一事务的账本已经存在
        W->>T: 校验同组摘要
    else 账本缺失
        W->>T: 提交业务行和账本
    end
    W->>J: 持久化新进度
    W->>L: 确认已消费前缀
```

早期真实实验恰好停在目标已提交、Journal 未持久化的位置。同批重放能追平，把同一输入从 16 条拆成每批 1 条时，旧批次协议却未能恢复，留下了逐字段差异。这是保留旧失败材料的原因。稳定的组身份正是为了解开“重放的一组数据”和“某次运行如何分批”的绑定。在另一个切点，C1 丢弃的是**源端 B marker 的 COMMIT 回复**。旧记录停在 `RECOVERY_PENDING/local_release_unconfirmed`。复跑记录了旧 owner 排空、Journal 绑定、新 Reader 准入、两窗口扫描与持续流转。该次对账比较了 384 个字段值，缺行、多行和字段差异均为空。 [早期 COMMIT 窗口实测](/pekko-cdc-series/experiment/) · [C1 含失败记录](https://github.com/Xuxiaotuan/pekko-reference/blob/14476fe/support/docs/experiments/2026-11-22-graph-fence-v2/k8s-v2-reader-20261122/README.md)

## 旧 Worker 的进度凭什么有效

Worker 更换后，旧实例可能还有一个迟到的消费水位写入。`BootstrapJournalProgressVerifier` 使用凭证内的持久化标识和序号，针对 Journal 数据库核对事件及后续状态。当前验证读会锁住相关记录，并检查所读的凭证事件仍对应最新可接受状态。这个检查给 Journal 投影提供事务内的依据。源码同样区分 `RECOVERY_PENDING`、凭证校验以及许可消费后的下一步，避免将未知结果直接当作恢复授权。 [Journal 进度校验](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/common/src/main/scala/cn/xuyinyin/magic/cdc/journal/BootstrapJournalProgressVerifier.scala) · [许可与凭证状态转换](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/common/src/main/scala/cn/xuyinyin/magic/cdc/journal/BootstrapJournal.scala#L229-L280)

捕获端接管还需要自己的证据。MySQL 的 owner 会话锁位于状态库，源库事务排空另行观察。`CdcCaptureRuntime` 检查旧租约及会话状态后，结合源端事务排空结果尝试接管。单靠进程重启、租约已超时或新 Pod Ready，均无法复述旧源连接的所有结果。证据不足时，暂停位应保留原始原因。12 月的缺陷复盘记录了一个实际例子：`capture_not_ready` 被后续重试覆盖成恢复预算错误，修复后集群复验重获了原始诊断。 [接管条件](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/capture/src/main/scala/cn/xuyinyin/magic/cdc/capture/runtime/CdcCaptureRuntime.scala#L135-L202) · [恢复诊断复盘](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/docs/zh/research/2026-12-10-defect-recovery-cause-overwritten.md)

查 Journal 的语句用 `persistence_id` 精确指定实体，再从凭证序号向后读取最多两条记录。第一条用于验证凭证对应的事件，第二条用于拒绝已被后续事件超越的凭证。

```sql
SELECT sequence_number, deleted, event_payload, event_ser_id, event_ser_manifest
FROM event_journal
WHERE persistence_id = ? AND sequence_number >= ?
ORDER BY sequence_number
LIMIT 2 FOR SHARE
```

## 回收空间就会缩小可恢复区间

GC 给 `L` 的可删范围设上界。对 MySQL RANGE 分区，代码逐域取 ACK checkpoint、活动订阅消费者水位和已分配序号的最小值，再从各捕获域取最小值。某域缺少 ACK checkpoint，或仍有 `B_PENDING`，上界退回 0。历史分区回收前要处理后续恢复还会用到的控制帧。按订阅删除已消费 GROUP、折叠 ACK 锚点，以及按时间裁剪目标账本，是三种不同的操作。重新启用旧恢复点时，它所需的事件与判重证据也要在各自的保留范围内。 [安全上界与控制帧归档](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/common/src/main/scala/cn/xuyinyin/magic/cdc/sharedlog/store/CaptureLogPartitionManager.scala#L208-L261) · [GC 调度](https://github.com/Xuxiaotuan/pekko-reference/blob/16701a4700566e7f807eb8b8d83b2dfb1a0e3f60/capture/src/main/scala/cn/xuyinyin/magic/cdc/capture/runtime/CaptureGarbageCollector.scala#L133-L170) · [历史 GC 故障矩阵](https://github.com/Xuxiaotuan/pekko-reference/blob/14476fe/support/docs/experiments/2026-11-23-rg02-lg-current/README.md)

对持续同步的表，恢复起点来自已经接受的进度。对于刚提交的 `orders_06`，还需先证明扫描和捕获覆盖了同一个源时间区间。下一篇用 LOW、HIGH 和 F 做这个推导。

[上一篇 · 一条主键 UPDATE 怎样跨回调确认](/2026/10/18/pekko-cdc-2-recovery-contract/) · [下一篇 · 从 LOW/HIGH 到 F，一张新表怎样转入实时](/2026/10/18/pekko-cdc-4-protocol-design/)
