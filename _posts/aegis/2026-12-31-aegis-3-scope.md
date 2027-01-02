---
layout: post
title: "Aegis 内核剖析（三）：ZIO Fiber 已中断，为什么远端任务还在跑？"
description: "剖析分布式 Agent 运行时中最隐蔽的取消错觉：ZIO 2 并发失败传播边界（foreachPar 与 .either 位置差异）、ZIO.acquireRelease 最小作用域武装、Aegis v6.1 OpenSandboxManager 租约心跳与 Orphan Reaper 孤儿回收机制，以及基于 Promise 的确定性取消验证。"
permalink: "/2026/12/31/aegis-3-scope/"
keywords: Aegis, ZIO 2, Fiber, Scope, acquireRelease, OpenSandbox, 协作式取消, 孤儿容器回收
categories: [AI, ZIO]
tags: [Aegis, ZIO 2, 并发, 沙箱隔离, 取消语义]
mermaid: true
math: true
last_modified_at: 2027-01-02
---

第 12 秒，用户在工作台点击「停止生成」。第 13 秒，Runtime 实时监控面板显示当前会话的活跃 ZIO Fiber 数量已归零，前端灰掉了加载动画。第 30 秒，远端文档解析服务与代码沙箱依然跑完了整份 80 页的 PDF 分析，并在你的账单里实打实地扣掉了一笔算力费。

这三件事可以在同一场事故里**同时为真**。

很多熟悉 ZIO 2 或 Kotlin Coroutines 的工程师容易陷入一种危险的自信：既然用了结构化并发（Structured Concurrency）和 `ZIO.scoped`，只要父 Fiber 被中断，所有子任务和资源就会自动清理干净。**这在单机 JVM 内存边界内几乎是对的，但一旦任务跨越了网络套接字进入远端微服务或容器沙箱，本地 Fiber 中断与远端作业终止就是两条彻底不同的协议。**

这一篇我们把日报采集拆成两段——本地并发抓源 + 远端沙箱/解析作业，结合 `aegis-zio` 的 `TeamToolDecorator` 与 `OpenSandboxManager` 真实源码，彻底理清 Agent 运行时的并发失败隔离、最小作用域清理与远端取消状态机。

> **本篇工程不变量速览**
> 1. **`.either` 放进分支内部**：只把可预期业务失败折叠成数据、隔离单源超时，同时绝不吞掉外部协作式中断（Interrupt）；
> 2. **本地 Scope 管不住远端进程**：容器/外部作业必须叠加「`acquireRelease` 最小作用域 + 数据库租约心跳 + `Orphan Reaper` 孤儿回收」三道防线；
> 3. **零 `sleep` 确定性测试**：用 ZIO `Promise` 精确卡住并发偏序点，20ms 内稳定复现取消与回收不变量。

---

## 1 并发采集：一个 `.either` 的位置，决定整期日报的成败语义

假设一期日报需要并发抓取 10 个技术信源（`urls`），其中第 7 个博客临时 503 不可用。看下面两段几乎一模一样的 Scala 3 / ZIO 2 代码：

```scala
// 写法 A：.either 在 foreachPar 之外（Fast-Fail 全员中断）
val allOrError: UIO[Either[FetchError, List[Article]]] =
  ZIO.foreachPar(urls)(fetch).withParallelism(4).either

// 写法 B：.either 在每个分支内部（逐源故障隔离）
val bySource: UIO[List[(SourceUrl, Either[FetchError, Article])]] =
  ZIO.foreachPar(urls)(u => fetch(u).either.map(u -> _)).withParallelism(4)
```

两者的运行时行为天差地别：
- **写法 A** 一旦在任意分支捕获到类型化失败（`FetchError`），ZIO 的并行组合子会立即向其余仍在运行中的 Fiber 发出协作中断信号，最终调用者只能拿到一个 `Left(FetchError)`，另外 9 个本来已经快抓完的信源全部陪葬。
- **写法 B** 在每个分支内部把可预期的业务/网络失败折叠为数据 `Either`，因此第 7 个信源超时绝不会波及另外 9 个分支；同时注意：`.either` **只会吸收类型化失败 `E`，不会吞掉致命缺陷（Defect）和外部主动中断（Interrupt）**——当用户在第 12 秒点击停止时，整组 `foreachPar` 依然能被干脆利落地中断。

在 Aegis 的多专家并行协作模块（`TeamToolDecorator`）中，采用的正是**写法 B 的隔离范式**：当 3 位专家（例如数据库调研、AI 调研、竞品调研）并行跑在 `ZIO.foreachPar` 中时，单个专家超时或报错会被收敛为局部失败报告，保留其余专家的完整产物，而不是把整场会议全部掀翻。

但写法 B 之后还必须补上一道**确定性验收门禁**：
1. 9/10 成功**不等于**可以发日报——必须把每个成功结果与 `sourceId` 绑定，核对 `requiredSources` 集合是否全部满足。如果唯一失败的正是必选官方安全通告，依然必须降级为草稿。
2. `.withParallelism(4)` 只限制当前这一次循环的局部并发度，**绝不能充当全局限流器**。如果 20 个用户的日报在同一分钟触发，全局将瞬间产生 `20 × 4 = 80` 并发，跨会话限流必须由共享的 `Semaphore` 或令牌桶承担。

---

## 2 `ZIO.scoped` 管得住什么，管不住什么？

看一段标准的 ZIO 资源管理代码：

```scala
ZIO.scoped {
  for
    client <- ZIO.acquireRelease(openClient)(_.close.orDie)
    result <- client.parse(document).timeout(20.seconds)
  yield result
}
```

这里潜伏着两个在生产环境反复踩坑的误区：

1. **关闭本地 Socket ≠ 撤销远端作业**：当 `timeout(20.seconds)` 触发或外部中断到达时，`Scope` 确实会以 LIFO 顺序确定性执行 `client.close`，释放本地文件描述符和 TCP 连接。但只要远端服务已经把你的 PDF 推进了内部异步队列，关闭客户端连接只会让远端少一个等待回包的对象，**远端 GPU/CPU 依然会把这份作业跑完并照常记账**。
2. **`timeout(20.seconds)` 并不承诺「调用方一定在 20 秒整收到返回」**：ZIO 的中断是协作式的，而且 `release` 终结器本身不可被普通中断打断——如果 `client.close` 或沙箱销毁 HTTP 请求卡在网络黑洞里耗时 8 秒，整个 `ZIO.scoped` 块要到第 28 秒才会返回。对前端交互来说，正确的体验协议是：**先把「已收到停止请求」落盘并立即向 UI 返回确认，再异步推进并推送清理进度。**

---

## 3 源码直击：Aegis `OpenSandboxManager` 的三道防泄漏防线

在 Agent Harness 中，代码执行沙箱（Docker / MicroVM / OpenSandbox 容器）是最昂贵、也最容易泄漏的远端状态资源。打开 `modules/adapters-sandbox/src/main/scala/io/aegis/harness/adapters/sandbox/OpenSandboxManager.scala`，可以看到 Aegis v6.1 针对容器生命周期布下的**三道纵深防线**：

```scala
// 摘自 modules/adapters-sandbox/src/main/scala/io/aegis/harness/adapters/sandbox/OpenSandboxManager.scala (v6.1.2)
override def acquire(principal: Principal, sessionId: SessionId): ZIO[Scope, HarnessError, SandboxHandle] =
  for
    // 防线 1：最小作用域 acquireRelease —— 一旦远端分配成功，立即武装 DELETE 清理！
    // 即使在后续 waitUntilRunning / endpoint 解析期间被用户中断，也绝不泄漏容器。
    created <- ZIO.acquireRelease(
                 acquire = createSandbox(principal, sessionId)
               )(
                 release = { case (sid, _) =>
                   deleteSandbox(sid).ignore *> leaseStore.markReleased(sid, "RELEASED").ignore
                 }
               )
    (sid, initialState) = created
    ep      <- connectAllocatedSandbox(principal, sessionId, sid, initialState)
    (execdBaseUrl, execdHeaders) = ep
    // 防线 2：作用域绑定的租约续期心跳 Fiber，随 Scope 退出自动停止
    _       <- (for
                 now    <- Clock.instant
                 newExp  = now.plusSeconds(config.initialTimeoutSeconds.toLong)
                 _      <- renewExpiration(sid, newExp).ignore
                 _      <- leaseStore.renewLease(sid, newExp).ignore
               yield ())
                 .repeat(Schedule.spaced(config.heartbeatInterval))
                 .forkScoped
  yield makeHandle(sid, execdBaseUrl, execdHeaders)

/** 防线 3：独立孤儿回收器 —— 即使 Aegis Pod 被 K8s OOMKill (SIGKILL) 导致所有 finalizer 失灵，
  * 重启后的 Orphan Reaper 仍会扫描 DB 中已过期的活跃租约并强制销毁远端容器。
  */
def reapOrphansOnce: IO[HarnessError, Int] =
  for
    now     <- Clock.instant
    expired <- leaseStore.findExpiredLeases(now)
    _       <- ZIO.foreachDiscard(expired) { lease =>
                 deleteSandbox(lease.sandboxId).ignore *>
                   leaseStore.markReleased(lease.sandboxId, "REAPED").ignore
               }
  yield expired.size
```

这三道防线精准对应了三种不同级别的故障：
- **最小作用域武装（防线 1）**：很多人习惯把 `createSandbox` + `waitUntilRunning` + `fetchEndpoint` 全部包进同一个 `acquire` 块里。一旦用户在容器刚创建好、正在等 `Running` 的第 3 秒点了取消，整个 `acquire` 在未完成前被中断，导致 `release` 根本没机会执行，容器直接变成僵尸！把 `acquireRelease` 精确收窄到 `createSandbox` 这一步，彻底封死了启动期中断泄漏。
- **CoW 隔离与热池钉住（`WarmSandboxPool`）**：为了避免每次执行命令都冷启动容器，Aegis 在 `ProjectWorkspaceService` 中引入了内容寻址缓存 + 写时复制隔离（`cp -a --reflink=auto` 降级 `cp -al`），同时用 `Scope` 钉住正在运行的 `inFlight` 引用，防止热池驱逐线程误杀正在跑测试的容器；遇到 `exit 124` 命令超时则直接销毁脏容器而不回池。
- **进程硬崩溃兜底（防线 3）**：再优雅的 `ZIO.acquireRelease` 和 `ensuring` 都敌不过 Linux 内核的一记 `SIGKILL`（节点掉电、K8s OOMKill）。把 `SandboxLeaseInfo` 持久化进 `sandbox_leases` 表，配合 60 秒轮询的 `Orphan Reaper` 与远端 OpenSandbox 自身的 TTL，才能做到进程炸了容器也必死。

---

## 4 给远端取消建一张「诚实的五态真值表」

对于无法秒级销毁的长耗时外部作业（例如远端 PDF 解析、异步视频渲染、第三方批处理 API），运行时绝不能在本地 Fiber 一停就向用户谎报「远端已取消」。正确做法是在发起请求前先持久化一个**客户端请求号（`clientRequestId`）**，拿到远端 `remoteJobId` 后立即建立映射，并把取消过程拆成五个诚实的状态：

```mermaid
stateDiagram-v2
    [*] --> Running: 持久化 clientRequestId -> 获得 remoteJobId
    Running --> CancelRequested: 用户点击停止（阻止新派生任务）
    CancelRequested --> LocalStopped: 本地 Fiber 退出 + 发远端 Cancel 请求
    LocalStopped --> RemoteCancelling: 远端返回 202 Cancel Accepted
    LocalStopped --> CompletedBeforeCancel: 远端查询返回 Completed（取消晚于完成）
    LocalStopped --> RemoteCancelled: 远端查询确认 Cancelled
    LocalStopped --> RemoteUnknown: 无 remoteJobId 且远端不支持按 requestId 反查
```

| 观测到的事实 | 允许向 UI / 账本报告的结论 | 禁止越界声称的内容 |
| --- | --- | --- |
| 停止指令已落库 | `CancelRequested`（已请求停止） | 不能说已经停掉 |
| 本地执行 Fiber 退出 | `LocalStopped`（本地已停止） | 不能说远端不再计费 |
| 远端受理取消 API | `RemoteCancelling`（远端取消中） | 不能立刻释放全部预算预留 |
| 远端状态机显示完成 | `CompletedBeforeCancel`（取消晚于完成） | 不能掩盖已产生的外部副作用或费用 |
| 提交后、回执前进程崩溃 | `RemoteUnknown`（远端状态未知，待对账） | 不能当作从未提交过而盲目重跑 |

---

## 5 零 `Thread.sleep` 的确定性取消测试法

测试「本地取消 vs 远端完成竞态」最忌讳写 `ZIO.sleep(300.millis)`——机器负载一波动测试就成片闪烁。用 ZIO 的两个 `Promise` 闩锁，可以把竞态时序控制到 100% 确定：

1. **路径一（取消晚于完成）**：构造一个运行在独立后台作用域中的假远端服务。收到作业后先完成 `enqueuedLatch.succeed(())`，再阻塞等待 `releaseWorkerLatch.await`。测试协程等 `enqueuedLatch` 就绪后立刻 `fiber.interrupt` 中断客户端，断言本地 Fiber 已退出，随后放行 `releaseWorkerLatch` 让远端作业跑完，最后断言界面/事件流呈现的是 **`CompletedBeforeCancel`** 而绝非伪造的「远端已取消」。
2. **路径二（远端确认取消）**：同一套闩锁，但在释放工作线程前先让远端处理取消指令并回写 `Cancelled`，再放行工作线程，验证状态机精确收敛到 **`RemoteCancelled`**。

这种测试跑完只需要不到 **20 毫秒**，测的不是机器今天跑得有多快，而是分布式事件偏序关系的真实逻辑。

讲完了「主动取消」时的跨边界鸿沟，**[下一篇：SMTP 超时之后，为什么不能直接 retry？](/2026/12/31/aegis-4-unknown/)**，我们直面分布式系统里最著名、也最难缠的幽灵：**当你并没有按停止，而是发完邮件正文后突然撞上了 `SocketTimeoutException`——为什么此时直接 `retry` 几乎注定制造生产事故？**

---
**系列导航**：[← 上一篇：纯状态重放](/2026/12/31/aegis-2-replay/) · [九篇总览](/aegis-series/) · [下一篇：提交结果未知 (CommitUnknown) →](/2026/12/31/aegis-4-unknown/)
