---
layout: post
title: "ZIO 2 精讲（四）：无锁并发原语与软件事务内存（STM）——Ref、Promise、Queue、Hub 与可组合原子事务"
description: "全面剖析 ZIO 2 无锁并发状态 Ref 与 Ref.Synchronized、一次性信号 Promise、有界背压 Queue、多播广播 Hub 与 Semaphore 限流；深入拆解 ZSTM 软件事务内存原理，用 TRef/TMap/TQueue 与 STM.retry 彻底消灭跨资源死锁。"
permalink: "/2026/12/15/zio-4-concurrent-primitives-and-stm/"
keywords: ZIO 2, STM, ZSTM, Ref, Promise, Queue, Hub, Semaphore, Concurrency, Scala 3
categories: [ZIO]
tags: [ZIO, Scala, 函数式编程, 并发, STM]
mermaid: true
math: true
last_modified_at: 2026-12-15
---

[专栏总目录](/zio-series/) · [01. Effect 与错误模型](/2026/12/15/zio-1-effect-system-and-error-model/) · [02. Fiber 与结构化并发](/2026/12/15/zio-2-fiber-runtime-and-structured-concurrency/) · [03. ZLayer 与 Scope](/2026/12/15/zio-3-zlayer-and-resource-scope/) · [04. 并发原语与 STM](/2026/12/15/zio-4-concurrent-primitives-and-stm/) · [05. ZStream 背压流](/2026/12/15/zio-5-zstream-backpressure-and-pipelines/) · [06. Pekko vs ZIO 架构决策](/2026/12/15/zio-6-pekko-vs-zio-architecture-decision/) · [Scala 深度精讲](/scala-series/) · [Pekko 原理精讲](/pekko-internals-series/)

在 Java 并发编程里，一旦需要跨多个执行流共享可变状态，我们很快就会被拉入 `ReentrantLock`、`Condition`、`AtomicReference` 乃至死锁排查的泥潭。更糟的是，**传统阻塞锁会直接卡死底层 OS 线程**，彻底破坏轻量级 Fiber 的调度吞吐。ZIO 2 提供了一整套**完全非阻塞（Fiber-friendly）、可中断、可组合**的并发原语家族，尤其是它的王牌——**软件事务内存（ZSTM）**。

---

## 1 ZIO 2 五大核心并发原语全景速查

ZIO 的所有并发原语在等待条件满足时都只**挂起轻量级 Fiber（语义阻塞，绝不占用 OS 线程）**，并且天然支持协作式超时与取消：

| 并发原语 | 底层机制 | 核心能力与适用场景 | 避坑提醒 |
| --- | --- | --- | --- |
| **`Ref[A]`** | 无锁 `AtomicReference` + CAS 自旋循环 | 单一不可变状态的原子读写（`update` / `modify`），如计数器、限流令牌桶、只读快照热切换 | `modify` 内部函数**必须是纯计算且轻量**，竞争激烈时会被 CAS 重试多次 |
| **`Ref.Synchronized[A]`** | `Ref` + 异步 `Semaphore(1)` 串行互斥 | 允许在状态更新函数里**执行副作用（如查库/发 HTTP）**的串行状态容器（`updateZIO` / `modifyZIO`） | 吞吐低于纯 `Ref`，仅当状态变更确实依赖外部 I/O 时使用 |
| **`Promise[E, A]`** | 单次写入的原子状态机 | 两个 Fiber 之间的**一次性异步握手信号**（完成后永久可读，支持 `succeed` / `fail` / `await`） | 不可重复赋值（第二次 `succeed` 返回 `false`），类似单发 Latch |
| **`Queue[A]`** | 环形数组 / 无锁并发队列 + 等待挂起队列 | 生产者-消费者**单播（点对点）**异步解耦，每条消息仅被一个消费者取走 | 生产环境强烈推荐有界队列，明确背压策略（`bounded` / `dropping` / `sliding`） |
| **`Hub[A]`** | 环形缓冲区 + 多游标订阅机制 | **发布-订阅（Pub/Sub）多播广播**：每条消息会被所有当前订阅者各自完整收到一份 | 订阅必须在 `Scope` 中创建（`hub.subscribe`），消费慢的订阅者可能拖慢全体 |
| **`Semaphore`** | 无锁原子计数 + FIFO 挂起队列 | 异步非阻塞许可限流器（`withPermit` / `withPermits(n)`），精准控制外部依赖最大并发度 | 相比固定线程池隔离，纤程信号量几乎零内存开销且支持超时中断 |

### `Queue` 的三种有界背压策略

在高吞吐接入层，无界队列（`Queue.unbounded`）往往是 OOM 的元凶。ZIO `Queue` 原生提供三种有界策略：
- **`Queue.bounded(capacity)`（背压挂起）**：队满时挂起生产者 Fiber，直到消费者腾出空位——适合绝不能丢数据的核心交易链路；
- **`Queue.dropping(capacity)`（丢弃新来）**：队满时直接丢弃新写入元素并返回 `false`——适合高峰期降级非核心日志/埋点；
- **`Queue.sliding(capacity)`（淘汰最旧）**：队满时踢掉队头最旧元素、塞入最新元素——适合实时行情报价、传感器最新状态展示。

---

## 2 为什么传统锁“无法组合”？——引出 ZSTM 软件事务内存

假设我们已经用 `Ref` 或互斥锁写好了两个各自完全线程安全的操作：
1. `withdraw(from, amount)`：如果 `from` 余额足够则扣款，否则等待余额到账；
2. `deposit(to, amount)`：向 `to` 账户入账。

现在需求来了：**把两者组合成一个原子的“跨账户转账” `transfer(from, to, amount)`**。
- 如果用 `Ref`：两次独立的 `from.update` 和 `to.update` 之间存在瞬间空窗——旁观者会观测到“钱凭空消失了”（违反一致性），且若 `to` 失败无法自动回滚 `from`；
- 如果用锁：你无法直接组合两个已经加了内部锁的方法！如果线程 1 按 `lock(A) -> lock(B)` 转账，线程 2 同时按 `lock(B) -> lock(A)` 反向转账，瞬间**死锁（Deadlock）**。为了防死锁，程序员不得不打破封装，引入脆弱的全局锁排序约定。

这就是计算机科学家提出 **STM（Software Transactional Memory，软件事务内存）** 的根本原因：**像写数据库 ACID 事务一样写内存并发代码，且任意小事务都能通过 `for` 推导式无损组合成大事务**！

---

## 3 ZSTM 底层工作机理：乐观并发控制（OCC）与 `STM.retry`

ZIO 2 内置的 **`ZSTM[R, E, A]`** 是一套基于**乐观多版本校验（Optimistic Concurrency Control）**的内存事务引擎。事务内部只能操作事务型数据结构（`TRef`、`TMap`、`TSet`、`TQueue`、`TSemaphore`、`TArray`），绝对禁止直接执行外部 I/O（编译期由类型 `STM` vs `ZIO` 强力隔离，彻底避免重试时重复发 HTTP/扣费）。

```mermaid
flowchart LR
    START["进入 stm.commit<br/>分配本地 Journal (读写日志)"] --> EXEC["顺序读取/写入 TRef/TMap<br/>所有修改仅暂存在私有 Journal"]
    EXEC --> CHECK_RETRY{"执行中遇到<br/>STM.retry ?"}
    CHECK_RETRY -->|"是（条件不满足）"| SUSPEND["将当前 Fiber 注册到已读 TRef 的监听列表并挂起<br/>绝不忙等自旋！"]
    SUSPEND -->|"任意已读 TRef 被其他事务提交修改"| START
    CHECK_RETRY -->|"否（逻辑结束）"| VALIDATE{"原子校验阶段：<br/>所有已读 TRef 版本号未变？"}
    VALIDATE -->|"校验通过"| COMMIT["批量原子写入主内存<br/>唤醒监听相关 TRef 的挂起 Fiber"]
    VALIDATE -->|"发生写冲突"| START
```

看清这个状态机的两大奇迹：
1. **天然零死锁（Deadlock-Free）**：事务执行期不持有任何排他锁，仅在私有 `Journal` 记录读集版本号与写集缓冲；提交时发现版本冲突则直接丢弃草稿自动重试；
2. **声明式条件等待（`STM.retry`）**：当业务前置条件不满足（例如余额不足或队列为空），调用 `STM.retry` 并不是盲目死循环重试，而是由运行时精确分析当前事务的 **读集（Read Set）**，把当前 Fiber 挂起到那些 `TRef` 的观察者集合里。只有当**其他事务真正修改了这几个变量之一**时，运行时才精准唤醒当前事务重跑！

---

## 4 Scala 3 实战：用 ZSTM 实现零死锁跨账户转账与多资源原子抢占

```scala
import zio.*
import zio.stm.*

enum BankError:
  case InsufficientFunds(account: String, balance: BigDecimal, needed: BigDecimal)
  case AccountNotFound(account: String)

final class Ledger(accounts: TMap[String, TRef[BigDecimal]]):

  // 1. 独立的原子子事务：扣款（非阻塞快速失败版）
  private def withdraw(id: String, amount: BigDecimal): STM[BankError, Unit] =
    for
      ref <- accounts.get(id).someOrFail(BankError.AccountNotFound(id))
      bal <- ref.get
      _   <- STM.fail(BankError.InsufficientFunds(id, bal, amount)).when(bal < amount)
      _   <- ref.set(bal - amount)
    yield ()

  // 2. 独立的原子子事务：入账
  private def deposit(id: String, amount: BigDecimal): STM[BankError, Unit] =
    for
      ref <- accounts.get(id).someOrFail(BankError.AccountNotFound(id))
      _   <- ref.update(_ + amount)
    yield ()

  // 3. 完美组合为大事务：要么全成，要么全回滚，A->B 与 B->A 并发执行永不死锁
  def transfer(from: String, to: String, amount: BigDecimal): IO[BankError, Unit] =
    (withdraw(from, amount) *> deposit(to, amount)).commit

  // 4. 条件阻塞等待：余额不足时自动挂起 Fiber，待有外部入账后立刻原子唤醒扣款
  def waitAndTransfer(from: String, to: String, amount: BigDecimal): IO[BankError, Unit] =
    val txn: STM[BankError, Unit] =
      for
        fromRef <- accounts.get(from).someOrFail(BankError.AccountNotFound(from))
        bal     <- fromRef.get
        _       <- STM.check(bal >= amount) // 等价于 if (bal < amount) STM.retry else STM.unit
        _       <- fromRef.set(bal - amount)
        _       <- deposit(to, amount)
      yield ()
    txn.commit

  // 5. 高级组合：orElse 实现“主账户不够就原子切备用账户扣款，两账户都不足则挂起等待任意一账户到账”
  def payWithFallback(primary: String, backup: String, merchant: String, amount: BigDecimal): IO[BankError, Unit] =
    def tryPay(acc: String): STM[BankError, Unit] =
      for
        ref <- accounts.get(acc).someOrFail(BankError.AccountNotFound(acc))
        bal <- ref.get
        _   <- STM.check(bal >= amount)
        _   <- ref.set(bal - amount)
        _   <- deposit(merchant, amount)
      yield ()

    // orElse 仅在左侧触发 STM.retry 时无缝回滚左侧并尝试右侧！
    (tryPay(primary) orElse tryPay(backup)).commit
```

请重点品味最后那句 `(tryPay(primary) orElse tryPay(backup)).commit`：用传统锁想要实现“**先尝试从主账户扣，不够就立刻从备用账户扣，两个都不够就同时监听两个账户、谁先到账立刻原子扣谁**”，需要极度复杂的条件变量与防死锁协议；而在 ZSTM 里，它只是**一行可组合的代数表达式**。

---

## 5 生产避坑清单（Production Pitfalls）

1. **大事务与热点 `TRef` 活锁（Livelock / Starvation）**：STM 是乐观并发控制，如果一个长事务同时读取了 500 个高频变更的 `TRef`，它可能每次提交都因冲突被迫回滚重试，造成 CPU 飙升。**黄金准则**：把事务粒度保持在最小必需状态集合内，不要把全局共享大 `Map` 塞进单个 `TRef[Map[K, V]]`（应当使用细粒度分桶的 **`TMap[K, V]`**）。
2. **`STM` 里绝对不能藏副作用**：由于冲突重试会重复执行事务体，千万不要在 `STM.succeed(...)` 中偷偷打日志、发指标或改外部 `var`。所有 I/O 必须留在 `.commit` 之后由外层 `ZIO` 执行。
3. **单一状态更新别杀鸡用牛刀**：如果只需要原子更新一个独立状态变量，直接用无锁 **`Ref`** 性能远高于 `TRef`（零 Journal 分配开销）；只有当需要**跨多个状态变量保持原子不变量**或需要**`STM.retry` / `orElse` 条件组合**时，才请出 ZSTM。

---

## 小结

第四篇我们构建了 ZIO 2 的内存并发工具箱：**单点无锁用 `Ref`，带效应串行用 `Ref.Synchronized`，一次性握手用 `Promise`，解耦背压与广播用 `Queue` / `Hub`，跨多资源原子协调与零死锁条件等待用 `ZSTM`**。

当数据不再是零散的单个状态，而是源源不断涌入的百万级事件流、日志流或数据库变更流时，如何用恒定内存实现端到端背压处理？下一篇我们进入[第五篇：ZStream 拉模式背压流内核](/2026/12/15/zio-5-zstream-backpressure-and-pipelines/)。
