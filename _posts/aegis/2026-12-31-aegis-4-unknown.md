---
layout: post
title: "Aegis 内核剖析（四）：SMTP 超时之后，为什么不能直接 retry？"
description: "从 RFC 5321 DATA 结束阶段的经典两难出发，剖析为什么指数退避无法消除外部副作用的未知态（CommitUnknown），结合 Aegis v6.1 EmailImapSmtpOps、ToolOutcome、ToolExecutionEvidence 与 OutputBounds 源码，拆解协议阶段翻译、业务键与尝试号解耦以及故障注入验证法。"
permalink: "/2026/12/31/aegis-4-unknown/"
keywords: Aegis, CommitUnknown, SMTP, RFC 5321, 幂等性, Transactional Outbox, ToolOutcome, 重试策略
categories: [AI, ZIO]
tags: [Aegis, 分布式系统, 幂等性, SMTP, 容错]
mermaid: true
math: true
last_modified_at: 2027-01-02
---

如果生产事故排障时只允许你保留一条发送日志，千万别选「已自动重试 3 次，均超时」，而要选**「最后一次确定看到了协议的哪一步」**。

同一个 `java.net.SocketTimeoutException`，发生在 TCP 三次握手建立连接之前，和发生在邮件正文结束标记 `\r\n.\r\n` 写出之后，对应的恢复策略截然相反：前者可以放心重连，后者只要盲目重试，就等于亲手打开了重复投递的大门。

这一篇我们把分布式系统里的经典命题 **CommitUnknown（提交结果未知）** 放进 Agent Harness 的工具执行层，结合 Aegis 的 `EmailImapSmtpOps` 与 `ToolPipelineLive` 源码，讲清楚为什么指数退避救不了重复发信，以及工具适配器该如何把冰冷的 I/O 异常翻译成模型与运行时都能正确处理的权威结论。

> **本篇工程不变量速览**
> 1. **退避不产生新信息**：在 `DATA` 结束符 `\r\n.\r\n` 写出之后超时，本地字节流无法区分服务端是否已接管，指数退避重试只会放大重复投递；
> 2. **协议阶段翻译防火墙**：工具适配器必须按协议阶段把原始 `IOException` 翻译为保守结论（`NotSubmitted` / `Accepted` / `CommitUnknown`），绝不能让 LLM 看着 `"timed out"` 自行重发；
> 3. **双键解耦**：用「业务幂等键」锁定同一期稿件、用「尝试号 `attemptId`」隔离单次网络请求，并在理论边界处显式裁决 At-Most-Once vs. At-Least-Once。

---

## 1 两段在客户端本地「信息论不可区分」的历史

以单收件人、标准 TLS SMTP `DATA` 提交流程为例（即 Aegis `modules/tools/.../EmailImapSmtpOps.scala` 中的 `sendSmtpTls` 所实现的纯 JDK 17 线协议）。客户端在发送完 `EHLO -> AUTH LOGIN -> MAIL FROM -> RCPT TO -> DATA` 并写出正文及结束行 `.` 之后，阻塞在 `readReply()` 上等待服务端最终的 `250 OK`（Aegis 默认设置了 `sock.setSoTimeout(20000)`）。

此时网络突然抖动，20 秒后客户端读到了 `SocketTimeoutException` 或 `EOF`。请看此时外部世界可能发生过的两段历史：

```mermaid
sequenceDiagram
    participant C as Aegis 客户端 (EmailImapSmtpOps)
    participant S as SMTP 邮件服务器

    C->>S: DATA 正文 + CRLF . CRLF (提交边界)
    alt 历史 A：服务端已接受，回执在半路丢失
        S->>S: 写入投递队列，接管投递责任
        S--xC: 250 OK 响应丢包 / 连接被中间网关重置
        Note over C: 读到 SocketTimeoutException
    else 历史 B：服务端接受前连接已断
        Note over S: 未收到完整结束符，丢弃草稿
        Note over C: 同样读到 SocketTimeoutException
    end
```

从信息论角度看，**历史 A 与历史 B 在客户端本地留下的比特序列完全相同**：
- 如果你的恢复逻辑选择**自动重试**，在历史 A 里就必然发出两封一模一样的日报；
- 如果你的恢复逻辑选择**永不重试**，在历史 B 里今天的日报就会静默漏发；
- 如果你套上一个优雅的 **ZIO `Schedule.exponential(1.second) && Schedule.recurs(3)`**，退避十分钟再发一次——**等待时间变长了，但你对历史 A/B 的信息增量严格等于零！** 指数退避只能保护下游不被打垮，永远不能凭空补回丢失的确认回执。

事实上，[**RFC 5321 第 4.5.3.2.6 节（DATA Termination）**](https://www.rfc-editor.org/rfc/rfc5321#section-4.5.3.2.6) 在二十多年前就白纸黑字警告过这个窗口的重复投递风险，甚至专门把 DATA 结束阶段的建议超时定得远高于其他命令。直接看 Aegis 纯 JDK 17 线协议实现的这段关键代码，可以一眼定位 `CommitUnknown` 究竟诞生在哪一行：

```scala
// 摘自 modules/tools/src/main/scala/io/aegis/harness/tools/EmailImapSmtpOps.scala
val sock = factory.createSocket(host, port).asInstanceOf[SSLSocket]
sock.setSoTimeout(20000) // 20s 读超时
// ... EHLO -> AUTH LOGIN -> MAIL FROM -> RCPT TO -> DATA (354) ...
val mime =
  s"From: Aegis ZIO <$from>\r\nTo: <$to>\r\nDate: $dateStr\r\nSubject: $encSubj\r\n" +
    s"MIME-Version: 1.0\r\nContent-Type: $contentType\r\n" +
    "Content-Transfer-Encoding: base64\r\n\r\n" + b64Body + "\r\n.\r\n"

out.write(mime)
out.flush()
// ⚠️ 临界点：字节已经离开本机缓冲；若下一行 readReply() 触发 SocketTimeoutException 或 EOF，
//    客户端本地无法区分服务端是否已接管队列 —— 这就是标准的 CommitUnknown 窗口！
val (dataCode, dataResp) = readReply()
if dataCode != 250 then throw new IllegalStateException(s"SMTP DATA failed ($dataCode): $dataResp")
```

同时还要盯紧回复所处的协议阶段：`MAIL FROM` 或 `RCPT TO` 返回的 `250` 只表示地址被接受，**绝不能替代正文结束符之后的最终 `250`**。

---

## 2 把原始异常翻译成协议结论：别让大模型去猜 SMTP 错误码

许多脆弱的 Agent 框架把工具执行写得很薄：捕获一个 `Throwable`，把 `e.getMessage`（例如 `"Read timed out"`）直接塞进 `role: tool` 消息里扔回给大模型。结果大模型看到 `"timed out"`，出于「努力完成用户任务」的训练偏好，下一轮立刻自己发起第二次 `send_email`——**最危险的盲目重试，往往不是代码里的 `while` 循环，而是大模型自己驱动的下一轮 ReAct 思考！**

在 Aegis 的领域契约中，`ToolOutcome`（`Success` / `ObservationError` / `Denied`）与 `ToolExecutionEvidence` 负责在工具适配器与 `AgentLoopLive` 之间立起一道翻译防火墙。针对一切产生外部副作用的写工具（邮件、支付、工单、Git Push、Webhook），适配器必须在内部跟踪**协议阶段状态机**，再向外输出保守的语义判定：

| 适配器内部确知的协议阶段 | 输出给运行时的权威结论 | 允许的下一步动作 |
| --- | --- | --- |
| DNS 解析失败 / TCP 建连前拒绝 / `AUTH` 认证失败 | **明确未提交（NotSubmitted）** | 在预算与步数内安全重试，或切换备用通道 |
| `DATA` 结束后明确收到 `4xx` 临时拒收 | **暂时拒绝（TransientRejected）** | 标记延迟重试（非立即死循环），保留同一业务键 |
| `DATA` 结束后明确收到 `5xx` 永久拒收 | **永久拒绝（PermanentRejected）** | 立即终止重试，向模型/人工返回明确根因（如收件箱不存在） |
| `DATA` 结束后明确收到最终 `250` | **已接受（Accepted + Receipt）** | 落盘回执证据，状态机跃迁终态，封锁后续重发 |
| 正文写出后发生 `Timeout` / `EOF` / 未知 `IOException` | **提交结果未知（CommitUnknown）** | **严禁自动重试！** 转入查询对账（如查发件箱/API 幂等表）或挂起等待人工核验 |

注意一条铁律：**如果底层三方 SDK 只抛了一个模糊的 `IOException`，无法在代码层面证明字节一定没离开过本机，适配器就必须保守地归类为 `CommitUnknown`。** 在 Aegis 的 `ToolPipelineLive` 中，外层还会统一套上 `ToolPostHook`（含 `SecretRedactorHook` 自动脱敏 SMTP 密码/API Key/Bearer Token）与 `OutputBounds(maxBytes = 32 * 1024)` 的 UTF-8 安全字节截断，确保回传给状态机和大模型的观测既不会泄密，也不会被超长协议栈撑爆上下文。

---

## 3 为什么「事务发件箱（Transactional Outbox）」本身依然不够？

熟悉分布式事务的同学读到这里可能会问：*「我用 MySQL/PostgreSQL 同库事务，把日报归档行和 `outbox_emails` 待发记录一起提交，再由后台 Worker 扫描发送，不就解决了吗？」*

**Transactional Outbox 只解决了前半程，没有消灭后半程的重复窗口。**
- Outbox 解决的是：「日报草稿已生成，但任务没入队」的**漏发原子性**问题；
- 但后台 Worker 捞出 `outbox` 任务、写出 `DATA` 结束符、SMTP 服务器已经接受、**Worker 在回写 `outbox.status = 'SENT'` 之前突然 OOM 崩溃**——30 秒后租约过期，另一个 Worker 重新捞起这条记录，重复投递照样发生！

要把这个窗口关紧，必须把两个经常被混用的标识符彻底拆开：

1. **业务幂等键（Business Idempotency Key）**：由 `(subscriptionId, bizDate, revision, recipientsHash)` 唯一确定。同一次发送故障后的重试**必须复用同一个业务键**，防止变身成新一期；而编辑发现错别字后重新发布的 `revision + 1` 更正版则生成新的业务键，不会被旧记录误杀。
2. **网络尝试号（Attempt ID）**：每次真正发起网络连接时生成全新的 `attemptId`，用于在 `AgentStateMachine`（第二篇）和服务端日志中精准绑定单次请求与回执，防止延迟到达的旧回执串台。

再往深一层看外部依赖的能力边界：
- 如果接入的是支持 `Idempotency-Key` 的 HTTP 邮件/通知 API（如 Resend、SendGrid 或企业内部网关），务必核对三个细则：**键的保留窗口多长、作用域是全局还是按账户隔离、同一键换了正文载荷时服务端是报错还是静默返回旧结果**。
- 如果接入的是纯传统 SMTP，协议本身并**不强制**所有收件服务器按 `Message-ID` 去重（尽管它能极大方便你在 IMAP `Sent` 已发送文件夹里做反查对账）。当外部系统既无强幂等键又无权威查询接口时，技术手段已经到达理论边界——此时必须在产品层做显式架构裁决：**对这份通知而言，我们选择允许偶发重复（At-Least-Once），还是宁可挂起为 `PendingReconcile` 等人点一下确认（At-Most-Once）？** 绝不能把这份取舍藏在框架默认配置里。

---

## 4 让 `CommitUnknown` 变成每天 CI 都能复现的确定性测试

只测「Mock SMTP 返回 `250 OK`」的单元测试，对生产容错几乎毫无价值。在 Aegis 风格的测试里，应当用一个可控的假 SMTP 服务端精确切开两道断点：

1. **断点 A（落盘后断连）**：假服务端收到 `\r\n.\r\n` 后，先将邮件业务键写入内存 `acceptedLedger`，随后**主动 `socket.close()` 而不返回 `250`**。重启客户端并触发恢复逻辑，断言两件事：① `acceptedLedger` 中该业务键的计数严格为 **1**（没有发生盲目重试）；② 状态机呈现为 `PendingReconcile`（而非伪造成功）。
2. **断点 B（落盘前断连）**：把 `socket.close()` 移到写入 `acceptedLedger` 之前。在**没有**外部查询对账接口时，两轮故障在本地观测完全等价，系统必须给出相同的保守状态 `PendingReconcile`；只有接入了可信的发件箱/API 状态反查后，两轮才允许分别收敛到 `Submitted`（断点 A 查到了）与「安全重试一次」（断点 B 确认未入队）。

解决完「发出去不知道成没成」，**[下一篇：用户批准的是哪一版日报？](/2026/12/31/aegis-5-approval/)**，我们把时间拨回发送前的两秒钟：**编辑在手机上明明批准了第 7 版日报，为什么最后发给老板的却是刚被后台任务覆盖掉的第 8 版？**

---
**系列导航**：[← 上一篇：Fiber 取消与沙箱隔离](/2026/12/31/aegis-3-scope/) · [九篇总览](/aegis-series/) · [下一篇：审批与制品冻结 →](/2026/12/31/aegis-5-approval/)
