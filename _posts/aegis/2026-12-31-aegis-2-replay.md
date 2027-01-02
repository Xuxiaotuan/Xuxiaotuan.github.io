---
layout: post
title: "Aegis 内核剖析（二）：用 Scala 3 写一个不会重发邮件的状态机"
description: "拆解事件溯源在 Agent Harness 中的核心不变量：为什么重放函数绝不能持有网络客户端，深入源码剖析 Aegis v6.1 的 AgentStateMachine.applyEvent、DSH 失败尝试隔离、白盒证据内嵌、存储层乐观锁 (session_id, seq) 唯一约束与 EventMigrator 演进协议。"
permalink: "/2026/12/31/aegis-2-replay/"
keywords: Aegis, Event Sourcing, AgentStateMachine, Scala 3, ZIO 2, 乐观锁, 崩溃恢复, 事件迁移
categories: [AI, ZIO]
tags: [Aegis, Scala 3, Event Sourcing, 状态机, 崩溃恢复]
mermaid: true
math: true
last_modified_at: 2027-01-02
---

进程重启后，运行时从数据库里把昨天那场日报会话的事件流一条条读出来，依次交给状态恢复函数。当指针扫到 `ApprovalSettled(Approve)` 这条事件时，恢复函数应不应该顺手再发一次邮件？

如果答案是「应该」，那么每一次容器滚动升级、每一次 OOM 重启、每一次前端点击「分叉回溯（Session Fork）」，你都在给订阅者再投递一份昨天的旧报纸。

这条看似显而易见的直觉，在真实代码里却极容易被悄悄打破——只要有人在状态转移函数里顺手传入了一个 `EmailService` 或 `ToolExecutor` 依赖，或者把「历史已发生事实」与「此刻将要执行的命令」混在了同一个函数体里。

这一篇我们直接沉入 Aegis 的零依赖纯领域层 `modules/domain`，拆解事件溯源（Event Sourcing）在 Agent Runtime 里的四个关键工程决策：**纯重放与副作用隔离、多写者并发竞争下的唯一序列锁、非法历史与旧版事件的 fail-fast 演进策略，以及三条可自动化的状态机回归断言。**

> **本篇工程不变量速览**
> 1. **纯重放铁律**：`applyEvent(state, envelope)` 严禁持有任何网络/邮件/工具依赖，事件只描述过去，命令只描述将来；
> 2. **失败隔离与白盒证据**：模型失败尝试（`AssistantAttemptFailed`）绝不污染 `state.messages`，工具证据直接焊进不可变事件流；
> 3. **并发唯一序列锁**：靠数据库 `(session_id, seq)` 唯一约束与 `expectedSeq` 乐观锁把多写者冲突拦在写盘之前，演进遵循 fail-fast 迁移。

---

## 1 事件描述过去，命令描述将来：先立住最小代数模型

先把单期日报的投递生命周期压缩成一个最小 Scala 3 代数数据类型（ADT）模型，观察「状态」与「事件」的严格边界：

```scala
enum DeliveryState:
  case Draft
  case Ready
  case Pending(attemptId: String)
  case Submitted(receiptId: String)

enum DeliveryEvent:
  case Approved(revision: Long)
  case AttemptStarted(attemptId: String)
  case AttemptAccepted(attemptId: String, receiptId: String)

def evolve(s: DeliveryState, e: DeliveryEvent): Either[String, DeliveryState] =
  (s, e) match
    case (DeliveryState.Draft, DeliveryEvent.Approved(_)) =>
      Right(DeliveryState.Ready)
    case (DeliveryState.Ready, DeliveryEvent.AttemptStarted(id)) if id.nonEmpty =>
      Right(DeliveryState.Pending(id))
    case (DeliveryState.Pending(id), DeliveryEvent.AttemptAccepted(other, r))
        if id == other && r.nonEmpty =>
      Right(DeliveryState.Submitted(r))
    case _ =>
      Left(s"illegal transition: $s -> $e")

def replay(events: List[DeliveryEvent]): Either[String, DeliveryState] =
  events.foldLeft[Either[String, DeliveryState]](Right(DeliveryState.Draft)) {
    (acc, e) => acc.flatMap(s => evolve(s, e))
  }
```

留意这段代码里**没有出现的东西**——这比它写出来的东西更重要：
1. `evolve` 和 `replay` 的函数签名里**没有任何 `ZIO` 副作用、没有任何 `EmailClient`、也没有任何 `Clock` 或随机数生成器**。
2. `AttemptStarted(id)` 只代表「运行时已经把本次投递意图写入了持久化日志」，**不能据此推断 TCP 数据包已经发出了网卡**；`AttemptAccepted(id, receipt)` 则必须同时满足 `id == other`（归属匹配）与 `r.nonEmpty`（权威回执非空）。
3. `replay` 的返回值里**没有待执行的 `Command`**。把 `[Approved(7), AttemptStarted("att-1")]` 从零重放一百次，永远只得到同一个纯值 `Pending("att-1")`，外部世界收到的网络请求数严格等于 **0**。

---

## 2 源码直击：Aegis `AgentStateMachine` 的三条生产级不变量

把上面的教学模型放大到完整的生产级智能体运行时，就是 `modules/domain/src/main/scala/io/aegis/harness/domain/AgentStateMachine.scala` 的真实实现。它本质上是一个彻底无副作用的左折叠 `events.foldLeft(AgentState.empty(sessionId))(applyEvent)`：

```scala
// 摘自 modules/domain/src/main/scala/io/aegis/harness/domain/AgentStateMachine.scala (v6.1.2)
object AgentStateMachine:

  def applyEvent(state: AgentState, env: EventEnvelope): AgentState =
    val base = state.copy(lastSeq = env.seq)
    env.payload match
      case SessionEvent.StepStarted(turnId, stepId, _, _, _) =>
        base.copy(phase = SessionPhase.RunningStep(turnId, stepId))

      case SessionEvent.AssistantMessageCommitted(_, _, content, toolCalls, usage) =>
        base.copy(
          messages = base.messages :+ ModelMessage.Assistant(content, toolCalls),
          pendingToolCalls = toolCalls,
          totalInputTokens = base.totalInputTokens + usage.inputTokens,
          totalOutputTokens = base.totalOutputTokens + usage.outputTokens,
          totalCachedTokens = base.totalCachedTokens + usage.cachedInputTokens
        )

      case SessionEvent.AssistantAttemptFailed(_, _, _, _) =>
        // Audit-only: intentionally does NOT modify model history (DSH invariant)
        base

      case SessionEvent.ApprovalRequested(approvalId, turnId, stepId, call, _, _) =>
        base.copy(phase = SessionPhase.WaitingForApproval(approvalId, turnId, stepId, call))

      case SessionEvent.ApprovalSettled(_, _, _, reply) =>
        val updatedPatterns = reply match
          case ApprovalReply.AllowForSession(pattern) => base.sessionAllowedPatterns + pattern
          case _                                      => base.sessionAllowedPatterns
        val resumedPhase = base.phase match
          case SessionPhase.WaitingForApproval(_, turnId, stepId, _) =>
            SessionPhase.RunningStep(turnId, stepId)
          case other => other
        base.copy(phase = resumedPhase, sessionAllowedPatterns = updatedPatterns)

      case SessionEvent.ToolResultCommitted(_, _, callId, toolName, outcome, evidenceOpt) =>
        // ... 合并 outcome 与白盒 ToolExecutionEvidence 文本，清除对应 pendingToolCalls ...
        base.copy(
          messages = base.messages :+ ModelMessage.Tool(callId, toolName, content, isError),
          pendingToolCalls = base.pendingToolCalls.filterNot(_.callId == callId)
        )

      case SessionEvent.ContextCompacted(summary, throughSeq, preservedTail) =>
        val systemHeads = base.messages.collect { case s: ModelMessage.System => s }.take(1)
        base.copy(
          messages = (systemHeads :+ ModelMessage.User(s"[Compacted Session Summary]\n$summary")) ++ preservedTail,
          compactedThroughSeq = throughSeq
        )

      case SessionEvent.TurnEnded(_, _) =>
        base.copy(phase = SessionPhase.Idle, pendingToolCalls = Chunk.empty)

  def replay(sessionId: SessionId, events: Chunk[EventEnvelope]): AgentState =
    events.foldLeft(AgentState.empty(sessionId))(applyEvent)
```

这段不到 120 行的代码藏着三个极其关键的生产不变量（同时也是 `DomainCoreUnitSpec` 每次 CI 必测的铁律）：

1. **尝试失败隔离（Attempt-Failure Isolation）**：当上游 LLM API 超时、限流 429 或流式中断时，运行时会落盘一条 `AssistantAttemptFailed` 供审计与告警监控使用，但 `applyEvent` **刻意不把它写入 `state.messages`**。这样重试或恢复时，模型的对话历史依然干净无污染，不会把半截截断的坏 JSON 喂给下一轮推理。
2. **审批挂起与恢复显式建模**：`ApprovalRequested` 把 `phase` 精确推入 `WaitingForApproval(approvalId, turnId, stepId, call)`；哪怕 JVM 此时重启，几小时后管理员在网页上点击同意，运行时只需加载历史重放拿到 `WaitingForApproval` 状态，就能知道「哪一个 Turn、哪一步、哪一个工具调用」在等这次批准（第五篇详述热/冷路径恢复）。
3. **白盒证据不可剥离**：只要工具触发了非普通放行（`approvalStatus != "NotRequired"`、进入过沙箱 `sandboxId.isDefined`、或触发过 `Deny`/`GuardBlocked`），`ToolResultCommitted` 会自动在结果尾部拼接 `[Aegis White-Box Evidence: Guard=... | Approval=... | Sandbox=... | ExitCode=... | Duration=...]`。于是无论何时重放历史，审计员和模型看到的都是**带不可伪造证据锚点的原始结果**。

---

## 3 纯函数挡不住并发写者：存储层 `(session_id, seq)` 唯一约束

纯状态机解决了「同一份历史重放一百次不产生副作用」，但它**解决不了两个并发进程同时读到同一个 `Ready` 状态**。

假设定时触发器因为网络重试发了两次信号，或者多副本 K8s 集群里的 Pod A 和 Pod B 同时加载了同一期日报会话，两者的最新序号都是 `seq = 17`，状态都是 `Ready`。
- Pod A 在内存里算出合法转移：`AttemptStarted("att-A")`，准备以 `seq = 18` 写入；
- Pod B 在内存里算出同样合法的转移：`AttemptStarted("att-B")`，也准备以 `seq = 18` 写入。

如果存储层不设防，两条 `AttemptStarted` 都会落库，两台机器将同时向 SMTP 服务器发起投递！

```mermaid
sequenceDiagram
    participant A as Pod A
    participant B as Pod B
    participant DB as EventStore (UNIQUE session_id, seq)
    participant SMTP as 邮件服务器

    A->>DB: load(sessionId) -> lastSeq = 17 (Ready)
    B->>DB: load(sessionId) -> lastSeq = 17 (Ready)
    A->>DB: APPEND(seq=18, AttemptStarted(att-A), expectedSeq=17)
    B->>DB: APPEND(seq=18, AttemptStarted(att-B), expectedSeq=17)
    DB-->>A: COMMIT OK (赢得执行资格)
    DB-->>B: OptimisticLockConflict (唯一约束冲突!)
    B->>DB: 重新 load(sessionId) -> 看到 Pending(att-A)，放弃发送
    A->>SMTP: 仅由赢家发起唯一一次投递
```

在 Aegis 的 `JdbcEventStoreOps`（支持 SQLite 与 PostgreSQL 双实现）中，事件表强制建立 `(session_id, seq)` 联合唯一索引，所有写入都遵循 **Commit-Before-Publish（先乐观锁落库，再发布总线/执行外部动作）** 原则：
- 调用方必须显式传入 `expectedSeq`；
- 只有成功提交 `seq = expectedSeq + 1` 这条事务的赢家，才获得发起后续外部调用的资格；
- 败者收到 `HarnessError.OptimisticLockConflict` 后，**绝不允许简单把序号加一再盲写**，而必须重新 `load` 最新事件流并重新决策——在我们的场景里，它会立刻看见 `Pending("att-A")`，从而安安静静退出。

当然，必须诚实划清这道防线的边界：**数据库唯一索引只保证了「同一版本至多产生一个赢家」，它并没有让数据库与邮件服务器共享分布式事务。** 如果赢家 Pod A 在 `seq=18` 提交后、发信前崩溃，或者在发信后、写回执前崩溃，日志里留下的都是同一个 `Pending("att-A")`。这道跨系统鸿沟，我们留到第四篇专门攻破。

---

## 4 为什么绝不能静默跳过非法事件，也不能伪造历史迁移？

生产运行半年后，事件日志一定会遇到两类棘手问题：**数据损坏/序列错乱**，以及**数据结构 Schema 升级**。

### 4.1 遇到非法转移：宁可停在出错序号，也绝不静默跳过

设想日志里出现了 `AttemptStarted("att-A")` 紧跟 `AttemptAccepted("att-B", "rcpt-9")`——回执上的 `attemptId` 对不上。工程上最危险的「容错」是写一个 `case _ => state` 把它静默忽略，或者把 `att-B` 的回执硬套在 `att-A` 头上：
- 静默忽略会导致任务永久卡死在 `Pending`，无人知晓；
- 强行套用则会把另一次不相关的投递结果记到本期账本上。

正确做法是**明确阻断重放并上报结构化诊断**（带上 `sessionId`、`seq`、事件类型与 `schemaVersion`，同时避免把敏感邮件正文打进错误栈），把损坏边界锁定在可人工审计的精确位置。

### 4.2 历史 Schema 升级：绝不帮旧事件「补造不存在的证据」

在 Aegis 的 `modules/domain/.../EventMigrator.scala` 中，每条 `EventEnvelope` 都携带 `schemaVersion`。当 `v0`/`v1` 旧格式事件被读出时，`EventMigrator` 会负责无损升版，而遇到比当前二进制更新的未知版本（例如灰度回滚时读到 `v99`）时**直接 Fail-Fast 拒绝**，防止旧代码误读新语义造成状态腐化。

映射到日报系统，一条极容易踩中的陷阱是：老版本只有一条含糊的 `Sent` 事件，没有区分「已推入本地异步队列」还是「已收到 SMTP 250 确认」。升级到新状态机时，迁移器**绝不能**为了凑齐字段而把旧 `Sent` 伪造出一张 `AttemptAccepted(receipt = "migrated-ok")`！老老实实把它映射为 `LegacySentUnverified` 或保留旧语义单独展示，永远比造一段看似完美却失真的历史更可靠。

---

## 5 写进 CI 的三条状态机不变量断言

纯状态机最大的工程红利，是可以用极低成本写出**真正抓 Bug 的不变量测试**，而不是只跑一条阳光大道（Happy Path）。在 `DomainCoreUnitSpec` 及任何自研 Agent Harness 中，至少应该把以下三条断言钉死在 CI 里：

| 断言编号 | 不变量描述 | 专门捕获哪类线上顽疾 |
| --- | --- | --- |
| **断言 1：快照等价性** | `replay(0..N)` 与 `loadSnapshot(K) + replay(K+1..N)` 产出的 `AgentState` 逐字段完全相等 | `ContextCompacted`、Token 累计、或 `sessionAllowedPatterns` 漏写进快照导致恢复失真 |
| **断言 2：零副作用隔离** | 注入在任意调用时立刻抛异常的 Poison Pill 网络适配器，`replay` 全程成功且外部调用计数严格为 `0` | 有人在 `applyEvent` 或恢复钩子里误触发外部工具、通知或重发逻辑 |
| **断言 3：证据归属与失败隔离** | 随机置换两次尝试的 `attemptId` 回执必然被拒绝；插入任意条 `AssistantAttemptFailed` 后 `state.messages` 保持逐字不变 | 迟到回调串台、重试失败污染模型上下文 |

状态机守住了「本地历史的一致性」，但真实世界里用户随时可能点击「停止按钮」，而背后挂着的是远端沙箱容器与外部异步任务。**[下一篇：ZIO Fiber 已中断，为什么远端任务还在跑？](/2026/12/31/aegis-3-scope/)**，我们把目光投向 ZIO 2 并发内核：**当本地 Fiber 已经干脆利落地中断退出时，为什么远端任务还在偷偷跑并持续计费？**

---
**系列导航**：[← 上一篇：运行时边界](/2026/12/31/aegis-1-runtime/) · [九篇总览](/aegis-series/) · [下一篇：Fiber 取消与沙箱隔离 →](/2026/12/31/aegis-3-scope/)
