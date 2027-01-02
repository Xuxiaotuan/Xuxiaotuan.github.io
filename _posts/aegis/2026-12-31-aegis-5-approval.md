---
layout: post
title: "Aegis 内核剖析（五）：用户批准的是哪一版日报？"
description: "拆解 Agent 工具审批中最隐蔽的 TOCTOU 漏洞：为什么审批记录不能只存可变 reportId，深入源码剖析 Aegis v6.1 ToolPipelineLive 的 L1->L2 语义风控升级、ApprovalServiceLive 热纤程/冷重启双路径恢复、不可绕过的 Monotonic Guards 以及 Session Fork 权限剥离不变量。"
permalink: "/2026/12/31/aegis-5-approval/"
keywords: Aegis, Human-in-the-Loop, TOCTOU, ToolPipelineLive, ApprovalService, Monotonic Guard, 语义风控, 制品冻结
categories: [AI, ZIO]
tags: [Aegis, 安全治理, Human-in-the-Loop, ZIO 2, 审批系统]
mermaid: true
math: true
last_modified_at: 2027-01-02
---

编辑在手机上点开日报预览，逐行核对完第七版正文与 PDF 附件，点了「批准发送」。两秒钟后，后台排版任务因为一个延迟到达的补丁重建了同名附件，覆盖生成了第八版。发送工具收到的参数只有一个 `reportId: "daily-2026-12-31"`，它顺理成章地读取了磁盘上最新的第八版并完成了投递。

事后审计日志里，每一项都「合乎规范」：有审批号、有审批人、有通过时间戳、有 250 回执。但一个致命问题悬在半空：**那位编辑，到底有没有批准过发出去的这份附件？**

这是操作系统安全领域经典 **TOCTOU（Time-of-Check to Time-of-Use，检查与使用时间差）** 在 AI Agent 世界的翻版。更隐蔽的是，哪怕你把工具调用的原始 JSON 参数原样落盘进审批表，依然防不住它——因为两次调用的 `reportId` 字符串一模一样，发生变异的是它背后指向的可变对象。

这一篇结合 `aegis-zio` 的 `ToolPipelineLive`、`ApprovalServiceLive` 与 `JdbcGovernanceOps` 真实源码，拆解生产级 Human-in-the-Loop（人在回路）审批系统必须守住的四条硬防线：**冻结不可变执行计划、L1→L2 语义风控自动升级、跨重启的热/冷双路径审批恢复，以及用户点击同意也绝不能绕过的单调守卫（Monotonic Guards）。**

> **本篇工程不变量速览**
> 1. **内容寻址防 TOCTOU**：审批必须绑定不可变制品的 SHA-256 摘要与最终信封收件人，严禁只存可变 `reportId`；
> 2. **热纤程 + 冷重放双恢复**：未重启走内存 `Promise` 毫秒唤醒，重启后从事件流冷重放自动续跑，无需重复审批；
> 3. **单调守卫不可绕过**：人工点击「批准」绝不能跳过底层安全边界（SSRF、密钥脱敏、Tier 3 锁死），且 `Session Fork` 自动剥离父会话通配预授权。

---

## 1 把可变引用冻结成不可变 `DeliveryPlan`

要彻底消除 TOCTOU，第一步是在**发起审批之前**把所有可变指针（`reportId`、`latest.pdf`、动态邮件组）物化并冻结为一份携带内容哈希的不可变执行计划：

```scala
final case class DeliveryPlan(
  issueId: String,
  revision: Long,
  envelopeRecipients: Set[String], // 展开后的最终 SMTP 信封收件人，而非仅邮件头 To
  bodyDigestSha256: String,        // 正文不可变对象的内容摘要
  attachmentDigests: List[(String, String)], // (filename, sha256)
  senderAccount: String
)
```

三个容易被漏掉的工程细节：
1. **底层存储必须支持不可变版本（Immutable Object / CAS）**：如果对象存储允许同名覆写且未开启版本控制，字段取名 `artifactVersion` 只是心理安慰。审批前必须把最终制品写入内容寻址路径（如 `cas/<sha256>`），预览页与最终发送适配器必须共享同一份只读摘要。
2. **锁定信封收件人（Envelope Recipients）而非显示头**：邮件头 `To:` 展示的名单不一定等于 SMTP `RCPT TO` 的真实投递名单。如果发送工具会在执行期偷偷展开动态邮件组或追加 `Bcc`，审批卡片就必须明确展示最终范围；对动态群组则需显式定义授权语义——究竟批准「审阅时刻的成员快照」，还是批准「发送时刻该群组的全体成员」？
3. **审批不是并发锁**：两个 Worker 如果同时拿着同一份已通过的审批去执行，一样会重发——审批通过后仍需由数据库原子领取（`claimAndSettle`）保证单次消费。

---

## 2 源码直击：Aegis `ToolPipelineLive` 五级受控执行链

在 `modules/kernel/src/main/scala/io/aegis/harness/kernel/ToolPipeline.scala` 中，Aegis 把所有工具调用——无论来自主控 Agent、子专家还是 MCP 远端工具——全部收口到同一条五级受控管道：

```mermaid
flowchart TB
    IN["ToolCallRequest"] --> L1["1. RulesetPolicyEvaluator<br/>静态规则: Allow / Ask / Deny"]
    L1 -->|"Deny"| OUT_D["立即拦截 + ToolExecutionEvidence"]
    L1 -->|"Allow"| L2{"2. SemanticRiskScorer<br/>L1 -> L2 语义风控评分"}
    L2 -->|"高风险 >= 0.70 或 Critical >= 0.80"| ASK["3. ApprovalServiceLive<br/>写库 pending_approvals + SSE 推送审批卡"]
    L1 -->|"Ask"| ASK
    ASK -->|"Hot: Promise <1ms / Cold: DB 重水合"| SETTLE{"审批结果"}
    SETTLE -->|"Reject / Expired / Unattended"| OUT_R["Fail-Closed 拒绝"]
    SETTLE -->|"Approve / AllowForSession"| MG["4. Monotonic Guards (单调守卫)<br/>路径禁区 / 反 Shell 注入 / 凭据阻断"]
    L2 -->|"低风险放行"| MG
    MG -->|"Guard Hit"| OUT_G["无视人工批准，强制阻断!"]
    MG -->|"Pass"| EXEC["5. ToolExecutor + PostHooks + OutputBounds(32KB)"]
    EXEC --> OUT_OK["ToolOutcome + ToolExecutionEvidence"]
```

这段核心逻辑直接体现在 `ToolPipelineLive.executeGuardedWithEvidence` 源码中：

```scala
// 摘自 modules/kernel/src/main/scala/io/aegis/harness/kernel/ToolPipeline.scala (v6.1.2)
case PolicyDecision.Allow =>
  val assessment   = SemanticRiskScorer.assess(principal, call)
  val scoreRounded = math.rint(assessment.score * 100.0) / 100.0
  // L1 -> L2 两级语义风控自动升级：
  // 即使静态策略原本放行，语义风险 >= 0.70 仍自动升级人工审批；
  // 极高风险 (>= 0.80) 即便用户在当前会话点过 AllowForSession 也绝不跳过审批！
  if (!detail.sessionPermitted && assessment.score >= 0.70) || assessment.score >= 0.80 then
    approval.requestAndAwaitDetailed(
      principal, sessionId, turnId, stepId, call, effectiveRisk, escalatedReason, onPending = onApprovalPending
    ).flatMap { case (aprId, decidedBy, reply) =>
      executeAfterApprovalCore(..., reply = reply)
    }
  else
    runMonotonicGuardsThenExecute(principal, sessionId, call)
```

把这条管道拆开看，最值得借鉴的是**三项反直觉的安全设计**：

### 2.1 单调守卫（Monotonic Guards）永远在审批**之后**再跑一遍

很多人误以为「人工点过批准，就可以直接执行了」。但在生产环境，用户往往在手机上快速扫一眼就点了同意，极易中招隐蔽的 Prompt Injection（例如在一段看似正常的日报脚本里夹带 `cat /etc/shadow` 或向内网元数据 `169.254.169.254` 发请求）。

Aegis 的原则是 **单调性（Monotonicity）**：人工审批只能把风险动作从「待定」推进到「允许进入执行检查」，**绝不能削弱系统的硬安全底线**。因此 `ShellExecPolicyAnalyzer`（拦截 Fork Bomb、反弹 Shell、IPv6 IMDS SSRF、编码管道 RCE）和 `WorkspaceFileTools`（禁止越界写 `.env`、`.git`、`id_rsa` 及软链逃逸）**在审批通过后依然强制执行**，命中即硬阻断并标记 `guardDecision = "GuardBlocked"`。

### 2.2 审批后策略重验与「权限交集陷阱」

昨晚 10 点批准的计划，如果因为调度延迟到今早 8 点才执行，此时发送账户授权已被吊销，旧审批能恢复已撤销的权限吗？绝对不能。

还有一个更细微的陷阱：假设昨晚审批的收件人是 `{A, B}`，今早执行时策略只允许 `{B, C}`。两者交集是 `{B}`。能不能自作主张「那就只发给 B 吧」？**不能！** 交集只是权限上限，不是合法的新业务计划——对需要全组同步知情的合规通告而言，只发一半人反而破坏了业务一致性。正确策略是立刻中止并要求重新确认。

| 执行前检测到的变化 | 正确动作 | 核心原因 |
| --- | --- | --- |
| 仅前端展示换行调整，制品 SHA-256 不变 | 沿用原审批 | 实际产生外部副作用的对象字节完全一致 |
| 同名附件被覆盖，SHA-256 变化 | 拒绝并重新预览 | 审批人从未审阅过新字节内容 |
| 发送账户或收件人策略被收缩 | 拒绝执行 | 旧审批绝不能复活已吊销权限，也不得擅自缩水范围 |
| 无人值守定时任务触发 `Ask` | 立即 `Fail-Closed` 拒绝 | 无人值守会话（`principal.unattended`）不可无限挂起等待人工 |

---

## 3 跨 JVM 重启的审批：热纤程唤醒与冷状态重水合

人类审批的特点是**长尾延迟**：有时 3 秒就点完了，有时开完两小时会议才掏出手机审批。这两小时里，K8s 随时可能滚动重启 Aegis Pod。

打开 `modules/kernel/src/main/scala/io/aegis/harness/kernel/ApprovalService.scala` 与 `JdbcGovernanceOps.scala`，Aegis 用一套**热/冷双路径结算（`SettleResult`）**优雅地同时兼顾了毫秒级交互体验与跨重启持久性：

```scala
// 摘自 modules/kernel/src/main/scala/io/aegis/harness/kernel/ApprovalService.scala (v6.1.2)
enum SettleResult:
  case WokenHotFiber(record: PendingApprovalRecord)
  case WokenRemoteHotFiber(record: PendingApprovalRecord, ownerNodeId: String)
  case NeedsColdResume(record: PendingApprovalRecord, decidedBy: UserId, reply: ApprovalReply)
```

1. **落库先于挂起**：发起审批时，先向事件流写入 `ApprovalRequested`，再向 `pending_approvals` 表插入带 `expires_at` 的 `PENDING` 记录，随后在本地内存中创建一个 `Promise[Nothing, (UserId, ApprovalReply)]` 挂起当前 ZIO Fiber（不占任何 OS 线程）。
2. **原子防重与过期门禁**：管理员点击批准时，数据库在事务内执行 `claimAndSettle`——先检查 `!rec.expiresAt.isAfter(now)`（过期记录强制翻转为 `EXPIRED` 并返回 `None`，绝不允许批准已过期的旧请求），再用带条件 `WHERE approval_id = ? AND status = 'PENDING'` 原子更新为 `SETTLED`。
3. **热路径（< 1ms）**：如果原 Fiber 仍在当前节点（或集群其他节点）存活，直接 `promise.succeed` 瞬间唤醒挂起的纤程继续跑 `Monotonic Guards -> ToolExecutor`。
4. **冷路径（Cold Rehydration）**：如果等待期间 JVM 重启过，内存 `waiters` 表为空，`settle` 返回 `NeedsColdResume`——运行时自动从 `SessionEventStore` 重放历史恢复出 `AgentState`，调用 `ToolPipeline.executePostApproval` 完成工具执行并无缝续跑后续 Agent Step，全程**无需让用户重复审批**！
5. **分叉安全不变量**：当用户基于历史会话点击「Session Fork」探索分支时，Aegis 专门剥离了历史中的 `AllowForSession` 通配预授权（由 `V29HardeningRegressionSpec` 第 8 项回归测试严格把关），防止分叉出的新实验分支偷偷继承父会话的高危放行权限。

---

## 4 最容易漏测的验收用例：测「最后一次读取的字节」

检验审批防线的验收测试，如果只断言审批表里的 `revision == 7`，往往会完美漏掉线上 TOCTOU 事故。正确的自动化测试应当直击副作用边界：

1. 准备两份同名但内容不同的附件字节流（`v7_bytes` 与 `v8_bytes`）。
2. 发起日报发送审批，用 `Promise` 暂停执行线程；管理员批准第 7 版后、发送适配器执行前，将磁盘上的「最新附件」指针替换为 `v8_bytes`。
3. 恢复执行，在**假 SMTP 服务端直接检查实际收到的原始字节流**。
4. 验收只认可两种通过结果：要么收到的字节与 `v7_bytes` 逐字节相等（读取了冻结 CAS 制品），要么检测到摘要失配后拒绝发送且服务端收件数为 0。只要服务端收到了 `v8_bytes`，测试直接红灯失败。

防住了审批与执行之间的时间差，**[下一篇：删掉的订阅偏好，为什么又从摘要里回来了？](/2026/12/31/aegis-6-context/)**，我们转向一个同样隐蔽、却每天都在长会话 Agent 里悄悄发生的幽灵现象：**用户明明删掉了一条旧记忆偏好，为什么第二天它又从上下文压缩摘要里复活了？**

---
**系列导航**：[← 上一篇：提交结果未知 (CommitUnknown)](/2026/12/31/aegis-4-unknown/) · [九篇总览](/aegis-series/) · [下一篇：上下文压缩与记忆撤销 →](/2026/12/31/aegis-6-context/)
