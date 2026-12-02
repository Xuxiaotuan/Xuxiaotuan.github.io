---
layout: post
title: "Pekko CDC（三）：提交结果未知时，为什么只能暂停或重放"
description: "用 orders_06 的 T/J/D 故障窗口说明 Journal receipt、ACK proof 和 owner fence 如何共同决定恢复。"
permalink: /2026/10/18/pekko-cdc-3-mysql-journal-experiment/
keywords: Pekko, CDC, T/J/D, Journal, recovery, ACK proof
categories: [Pekko]
tags: [CDC, Pekko, MySQL, 故障恢复]
mermaid: true
math: true
last_modified_at: 2026-12-03
---

`orders_06.id=4` 的目标事务已经发出 COMMIT。此时进程退出，调用方没有收到 COMMIT 回复，Journal 也没有写入新的 receipt。

这不是普通的“重试失败”。新进程不知道目标到底提交了没有，旧 owner 是否仍持有连接，L 是否已经覆盖该 GROUP。直接继续可能重复写入，直接回滚也可能破坏已经提交的业务结果。

本文只回答一个问题：**提交结果未知时，系统如何用 T、J、D、Journal receipt 和 owner fence 决定重放、等待或暂停。**

## 1. 三种结果必须分开

```text
COMMIT_REJECTED
  数据库明确拒绝，事务结果已知

COMMIT_UNKNOWN
  网络断开、回复丢失，事务结果未知

COMMIT_CONFIRMED
  COMMIT 回复和必要的 readback 都已确认
```

明确拒绝可以进入失败处理。结果未知不能直接消耗普通重试预算，因为它可能已经改变了目标库。

## 2. T/J/D 的故障窗口

以 `orders_06.id=4` 为例：

| 切点 | 已知事实 | 恢复动作 |
|---|---|---|
| T 未提交，J 未写，D 未推进 | 目标没有业务效果的证据 | 从上一条安全边界重放 |
| T 已提交，J 未写，D 未推进 | 目标可能已有业务效果 | 用 ledger 查询同一 GROUP |
| T 已提交，J 已写，D 滞后 | Journal 有 receipt，Source 前缀未确认 | 补验证 ACK ancestry 后推进 |
| COMMIT 回复丢失 | 数据库结果未知 | 保留 UNKNOWN，先隔离旧 owner |
| 旧 owner 事务未排空 | 新 owner 可能与旧事务重叠 | 禁止接管，进入安全暂停 |

恢复许可必须绑定执行身份、generation、source fence 和 guardian attempt。只读一个 offset 不足以得到许可。

## 3. 恢复状态机

```mermaid
stateDiagram-v2
    [*] --> ACTIVE
    ACTIVE --> COMMIT_UNKNOWN: reply lost / connection break
    COMMIT_UNKNOWN --> RECOVERY_PENDING: persist unknown grant
    RECOVERY_PENDING --> PAUSED: owner isolation or drain unproven
    RECOVERY_PENDING --> REPLAYING: ledger and receipt allow replay
    REPLAYING --> ACTIVE: T/J/D verified
    REPLAYING --> PAUSED: proof or target conflict
    ACTIVE --> STOPPED: planned stop and release confirmed
```

`RECOVERY_PENDING` 不是重试中的临时变量。它是 Journal 和控制存储中的恢复状态。旧 owner 未隔离时，状态不能直接跳到 `REPLAYING`。

## 4. 为什么必须先证明旧 owner 已经结束

一次真实排空实验出现过以下顺序：

```text
连接列表为空
↓
5 秒窗口内仍发现一条未归属事务
↓
后续查询事务消失
```

因此，`Connection.close()` 返回和“可以安全接管”是两个事实。guardian 需要同时观察：

```text
旧 owner 被隔离
source 连接消失
source 事务排空
恢复许可已持久化
```

任何一项未知都保持暂停。

## 5. Journal receipt 的作用

Journal receipt 记录一次执行对某个表级状态的接受。它不能替代目标 ledger，也不能替代 L 的 ACK ancestry。

恢复时需要重新检查：

```text
receipt.executionId == current execution
receipt.generation == current generation
receipt.deltaAfter 不回退
目标 ledger 能识别 GROUP identity
D 能证明 L 前缀
```

这组检查形成一个可重放的恢复许可，而不是一句“上次应该成功了”。

## 6. ACK proof 为什么需要分页

L 中的 ACK proof 可能包含大量父引用和 GROUP 引用。系统不能把整个 proof 一次性装入内存，当前实现按页读取并检查父引用、digest 和 sequence 连续性。

```text
page_0 -> page_1 -> ... -> page_n
  每页有 digest
  相邻页有边界
  最终 manifest 有总 digest
```

删除 proof 之前，慢表 pin、实际 D 和受保护恢复点必须共同确认。GC 失败时保留 L 和 proof，不能为了让任务变绿而删除证据。逻辑删除完成后，`CdcGcCoordinator` 在批次进入 `DONE` 时联动 `CaptureLogPhysicalReclaimer` 做物理表空间碎片评估：仅当无活跃逻辑 GC、冷却期已过且逻辑回收量与 `DATA_FREE` 碎片率同时达标时，才触发在线 `ALTER TABLE pekko_capture_log ENGINE=InnoDB, ALGORITHM=INPLACE, LOCK=NONE` 并将前后空间指标写入 `pekko_capture_gc_compactions_v1` 审计表。

## 7. 真实结果与未验证边界

真实 MySQL、Actor Journal 和 MySQL Sink 的固定窗口验证支持：

- 目标先提交、Journal 后推进时可以用目标 ledger 幂等重放。
- 明确拒绝和结果未知可以分开处理。
- 旧 owner 排空未证明时，新 owner 保持暂停。
- 指定切点可以完成逐字段对账。

当前边界仍然存在：在 v2 Pekko 原生化瘦身中，原本手工在 MySQL 控制表里堆砌的 source fence v2 与独立 guardian 体系已归档保留在 git tag `v1-full-fence`，主干 `main` 交由 Pekko Cluster + `SplitBrainResolver` + `ClusterSharding` 原生承接集群选主与防脑裂。跨进程 L floor GROUP 删除仍不能由 namespace ready 代替。

验证版本、失败材料和矩阵索引见[独立验证页](/pekko-cdc-series/verification/)。

下一篇把同一张表放回初始化过程，具体说明 LOW、HIGH、F 和全量转流的关系。

## 源码入口

- [`TableActor.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/d3d07fd/common/src/main/scala/cn/xuyinyin/magic/cdc/stream/TableActor.scala)
- [`BootstrapJournal.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/d3d07fd/common/src/main/scala/cn/xuyinyin/magic/cdc/bootstrap/BootstrapJournal.scala)
- [`CdcTaskStore.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/d3d07fd/common/src/main/scala/cn/xuyinyin/magic/cdc/platform/CdcTaskStore.scala)
- [`CdcRecoveryCoordinator.scala` (`v1-full-fence` 归档)](https://github.com/Xuxiaotuan/pekko-reference/blob/v1-full-fence/common/src/main/scala/cn/xuyinyin/magic/cdc/platform/CdcRecoveryCoordinator.scala)
- [`CaptureAckPaging.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/d3d07fd/common/src/main/scala/cn/xuyinyin/magic/connectors/mysql/source/capture/CaptureAckPaging.scala)
- [`CaptureGcRetention.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/d3d07fd/common/src/main/scala/cn/xuyinyin/magic/connectors/mysql/source/capture/CaptureGcRetention.scala)
- [`CaptureLogPhysicalReclaimer.scala`](https://github.com/Xuxiaotuan/pekko-reference/blob/d3d07fd/common/src/main/scala/cn/xuyinyin/magic/connectors/mysql/source/capture/CaptureLogPhysicalReclaimer.scala)
