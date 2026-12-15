---
layout: post
title: "ZIO 2 深入解析（一）：Effect System 哲学与 ZIO[R, E, A]——为什么函数式效应能根治异常与副作用失控？"
description: "从 Scala Future 的急切求值、不可取消与缺乏类型错误痛点出发，深入拆解 ZIO 2 的 Lazy Blueprint 哲学、ZIO[R, E, A] 三参数模型与核心别名、Fail/Die/Interrupt 与 Cause[E] 无损错误树，附 Scala 3 业务错误处理完整实战。"
permalink: "/2026/12/15/zio-1-effect-system-and-error-model/"
keywords: ZIO 2, Effect System, Scala 3, Cause, Typed Error, Defect, Future, Lazy Blueprint
categories: [ZIO]
tags: [ZIO, Scala, 函数式编程, 并发, 错误模型]
mermaid: true
math: true
last_modified_at: 2026-12-15
---

在传统的 JVM 后端工程中，我们习以为常地写下这样的方法签名：

```scala
def charge(userId: Long, amount: BigDecimal): Receipt
// 或异步化之后的 Future 签名
def charge(userId: Long, amount: BigDecimal)(using ec: ExecutionContext): Future[Receipt]
```

乍看简洁，但一旦进入高并发、多下游 RPC、超时熔断与资金强一致性的真实生产战场，这类签名的**信息盲区**就会集中爆发：仅凭签名，你无法判断它是否偷偷发起了网络调用、写库还是读时钟；无法得知它会抛出哪些预期业务错（余额不足、风控拦截）与哪些底层异常（`SocketTimeoutException`、`SQLException`）；不知道它需要哪些外部连接池依赖；更致命的是，当网关 200ms 超时决定放弃调用时，你甚至没有可靠协议通知下游正在执行的任务立刻停下。

**函数式效应系统（Functional Effect System）**的核心使命极其务实：**把藏在方法体黑盒里的隐式依赖、异步副作用、资源生命周期与多维失败通道，全部显式提升到编译期类型系统之中，让编译器成为并发正确性的第一道防线。**

本文以 **ZIO 2.1.x + Scala 3** 为基准，从 `Future` 与传统 `try-catch-finally` 的失控现场切入，深入拆解 `ZIO[-R, +E, +A]` 的代数模型与 6 大类型别名边界，剖析 ZIO 2 最具辨识度的**三分错误模型（Fail / Die / Interrupt）与无损代数树 `Cause[E]`**，最后给出一套可直接用于生产的电商支付域分层错误架构。

---

## 1 为什么 `Future` 与传统 `try-catch` 会在高并发微服务里系统性失控？

许多资深 JVM 工程师认为，只要规范编写 `Future`、`CompletableFuture` 与 `try-catch-finally`，就能驾驭并发。但在真实的大规模线上事故复盘中，以下四大结构性缺陷反复出现，且**无法靠代码规范根除**——因为它们源于抽象模型本身的硬伤：

| 失控维度 | `Future[A]` / 命令式 `try-catch` 的本质行为 | 生产环境引发的典型故障 |
| --- | --- | --- |
| **急切求值（Eager）** | `Future(callApi())` 构造瞬间即提交线程池执行，破坏引用透明性 | 提取表达式为 `val` 后，重试组合子反复读取第一次失败的缓存句柄，重试静默失效 |
| **取消失控（Non-Cancellable）** | 启动后无标准协作取消协议；超时只是放弃等待，底层任务继续空转 | 网关 200ms 超时并重试，下游慢 SQL 与三方扣款继续执行 30s，引发双倍扣款与连接池雪崩 |
| **错误盲区与异常吞噬** | 失败通道擦除为单一 `Throwable`；`try-finally` 后发异常覆盖先发异常 | `recover { case _ => ... }` 误吞 `OutOfMemoryError` 或 SQL 语法 Bug；主异常被清理 `IOException` 彻底吞没 |
| **隐式上下文传染** | 每次组合被迫透传 `ExecutionContext`，难以隔离计算池与阻塞池 | 少量同步 JDBC 混入全局计算池，8 个慢查询即可在毫秒级饿死整个服务的健康探活 |

### 1.1 反例一：引用透明性破坏导致的“重试静默失效”

**引用透明性（Referential Transparency）**的工程定义极其朴素：如果把表达式 `expr` 提取为 `val x = expr` 并用 `x` 替换所有 `expr` 出现处，程序行为必须完全等价。但在 `scala.concurrent.Future` 中，这条 IDE 重构的基本前提彻底破裂：

```scala
import scala.concurrent.{ExecutionContext, Future}

// 场景 A：内联构造 —— 真正发起了 2 次并行扣款调用
def chargeTwiceInline(using ExecutionContext): Future[(Receipt, Receipt)] =
  Future(gateway.charge(100)).zip(Future(gateway.charge(100)))

// 场景 B：仅做一次标准的 "Extract Variable" 重构
def chargeTwiceExtracted(using ExecutionContext): Future[(Receipt, Receipt)] =
  val task = Future(gateway.charge(100)) // 构造瞬间即提交线程池执行！
  task.zip(task)                         // 只是把同一份已执行 Future 的结果复制了两遍！
```

这在线上会直接导致灾难性的重放 Bug。例如一个通用重试函数：

```scala
// 致命陷阱：strict 参数 fa 是已启动的 Future 句柄，永远只会读到第一次的 Failure！
def retry[A](times: Int)(fa: Future[A])(using ExecutionContext): Future[A] =
  fa.recoverWith { case _ if times > 0 => retry(times - 1)(fa) }
```

哪怕将参数改为传名参数 `fa: => Future[A]`，只要调用方在外部先写了 `val req = httpClient.post(order)` 再传给 `retry(3)(req)`，重试依然静默失效，且**编译器毫无察觉**。根因在于：**`Future` 是“正在运行的计算句柄”，把“描述做什么”与“立刻执行”强耦合在了一起。**

### 1.2 反例二：幽灵请求（Zombie Requests）与连接池雪崩

在 `Future` 中实现 300ms 超时通常依赖定时器 + `Promise` 竞态：

```scala
def withTimeout[A](f: Future[A], timeout: FiniteDuration): Future[A] =
  val p = Promise[A]()
  scheduler.scheduleOnce(timeout)(p.tryFailure(new TimeoutException("Timed out")))
  f.onComplete(p.tryComplete)
  p.future
```

**生产事故复盘**：某次大促期间，下游清结算库出现偶发锁等待（耗时 12 秒）。网关 300ms 触发 `p.tryFailure(TimeoutException)` 后立即向客户端返回超时，前端和上游微服务随即发起重试。然而原 `f` 没有任何取消通道，仍死死占着数据库连接与 HTTP 连接继续空转 12 秒——重试把流量瞬间放大 3 倍，30 秒内积压的“幽灵请求”打满全部 128 个数据库连接，不仅拖垮所有正常接口，更导致部分超时的扣款请求在 12 秒后静默扣款成功，引发大面积资金对账不平。

### 1.3 反例三：JVM 字节码级的 `try-finally` 异常吞噬（Exception Masking）

传统命令式异常模型的另一处致命盲区是**单异常槽位**。看这段常见资源清理代码：

```scala
def processOrder(conn: Connection): Unit =
  try executeOrderSql(conn) // 1. 主逻辑抛出 SQLException("Deadlock detected")
  finally conn.close()      // 2. 数据库闪断，close() 抛出 IOException("Broken pipe")
```

从 JVM 字节码异常表（Exception Table）视角看，`javac`/`scalac` 会为 `try` 块生成一条 `any` 捕获项指向 `finally` 处理器：先将原异常 `SQLException` 用 `astore_2` 暂存到局部变量槽，接着调用 `conn.close()`；正常情况下清理完成后再 `aload_2; athrow` 重新抛出原异常。但一旦 `conn.close()` 自身抛出了 `IOException`，控制流立刻跳出当前方法帧并执行新的 `athrow`——**局部变量槽 2 中的 `SQLException` 被彻底丢弃！**

即便 Java 7 的 `try-with-resources` 在同步块里引入了 `Throwable.addSuppressed`，一旦进入异步回调（`Future.andThen`）或并发聚合（`Future.sequence` 只保留首个失败异常，其余并发异常全部丢弃），异常失真依然无解。

```mermaid
flowchart LR
    subgraph Imperative["传统单异常槽位模型"]
        A1["主任务失败：SQLException"] --> B1["finally 清理失败：IOException"]
        B1 --> C1["上层仅收到 IOException，原始死锁异常被吞噬"]
    end

    subgraph ZIO["ZIO 2 Cause 无损代数树"]
        A2["主任务失败：Fail(DbDeadlock)"] --> B2["终结器失败：Die(BrokenPipe)"]
        B2 --> C2["Cause.Then(Fail(DbDeadlock), Die(BrokenPipe))"]
    end
```

---

## 2 `ZIO[-R, +E, +A]` 代数模型与 6 大类型别名精确边界

### 2.1 Lazy Blueprint 哲学：程序即不可变虚拟指令树

在 ZIO 2 中，一个 `ZIO[R, E, A]` 值**不是**运行中的线程或异步句柄，而是一张**描述计算步骤的不可变蓝图（Lazy Blueprint）**：

```scala
import zio.*

// 仅在堆上分配一个极轻量的不可变 AST 对象，零 I/O 执行！
val logStep: UIO[Unit] = Console.printLine("Charging user...").orDie

// 引用透明性完全恢复：提取为 val 后组合两次，严格执行两次
val runTwice: UIO[Unit] = logStep *> logStep
```

只有在程序入口（`ZIOAppDefault` 的 `def run` 或外部集成边界的 `Unsafe.unsafe`）将蓝图交给 ZIO Runtime 解释执行时，副作用才真正发生。语义上，`ZIO[-R, +E, +A]` 等价于一个支持异步、并发与中断的纯函数模型：

$$
\text{ZIO}[-R, +E, +A] \;\approx\; \text{ZEnvironment}[R] \;\longrightarrow\; \text{Async/Interruptible}\Big(\text{Either}[\text{Cause}[E],\, A]\Big)
$$

> **堆与栈开销真相**：ZIO 2 并不是低效的嵌套闭包（`Kleisli[EitherT[...]]`）。在 ZIO 2.1.x 内部，`ZIO` 是一组紧凑的尾调用 AST 指令（如 `ZIO.Sync`、`ZIO.OnSuccessAndFailure`、`ZIO.Async`），由 `FiberRuntime` 借助堆上数组延续栈以 `while` 循环迭代求值——哪怕嵌套 100 万层 `flatMap`，JVM 调用栈深度恒定为 `O(1)`，彻底免疫 `StackOverflowError`。

### 2.2 三型变参数（Variance）的类型论直觉与工程威力

```mermaid
flowchart LR
    R["-R 环境依赖（逆变）：组合自动求交集 R1 & R2"] --> ZIO["ZIO[-R, +E, +A]"]
    ZIO --> E["+E 预期业务错误（协变）：组合自动求并集 E1 | E2"]
    ZIO --> A["+A 成功结果（协变）：纯函数流转"]
```

1. **`-R`（Environment，逆变 Contravariant）**：
   - 含义：运行此效应所需的外部环境集合。因为 `OrderRepo <: Any`，由逆变性质可得：
     $$\text{OrderRepo} <: \text{Any} \implies \text{ZIO}[\text{Any}, E, A] <: \text{ZIO}[\text{OrderRepo}, E, A]$$
   - 工程价值：在 `for`-comprehension 中组合需要 `OrderRepo` 和需要 `PaymentGateway` 的两个效应时，Scala 3 编译器自动推导出**交集类型 `OrderRepo & PaymentGateway`**，零手动透传。
2. **`+E`（Typed Error，协变 Covariant）**：
   - 含义：可预期业务错误通道。组合不同子模块时自动收束到公共父类或 Scala 3 **联合类型 `E1 | E2`**。
   - **底类型 `Nothing` 的数学证明力**：因为 $\forall T,\; \text{Nothing} <: T$ 且运行时不存在 `Nothing` 实例，签名 `ZIO[R, Nothing, A]` 由编译器严格证明**该效应绝不可能通过 Typed Error 通道失败**。
3. **`+A`（Success Value，协变 Covariant）**：
   - 含义：成功产出值类型。若某个常驻消费循环永不正常终止（只能靠外部中断结束），其返回类型可精确标为 `UIO[Nothing]`。

### 2.3 六大核心类型别名的精确使用边界

| 类型别名 | 展开定义 | 语义含义 | 精确适用边界与工程反模式 |
| --- | --- | --- | --- |
| **`UIO[+A]`** | `ZIO[Any, Nothing, A]` | 无依赖、永不业务失败 | `Ref` 读写、`Clock.instant`、兜底日志、资源终结器（Finalizer 强制 `UIO[Any]`）。**反模式**：用 `ZIO.succeed` 强包抛异常的 IO 伪装 `UIO` |
| **`URIO[-R, +A]`** | `ZIO[R, Nothing, A]` | 有环境依赖、永不业务失败 | 注入内存指标服务、已将所有错误转为响应对象的最外层 HTTP 处理器 |
| **`IO[+E, +A]`** | `ZIO[Any, E, A]` | 无环境依赖、精确业务错 `E` | **领域服务接口（Service Trait）首选返回类型**！把依赖收敛在构造服务的 `ZLayer` 中，避免依赖污染接口签名 |
| **`Task[+A]`** | `ZIO[Any, Throwable, A]` | 无依赖、宽泛 `Throwable` | **仅限最外层基础设施适配器**（包裹 JDBC / Java SDK / Netty），绝不直接渗透进核心业务层 |
| **`RIO[-R, +A]`** | `ZIO[R, Throwable, A]` | 有依赖、宽泛 `Throwable` | 快速脚本或批处理原型；生产核心链路应尽快提纯为精确 `E` |
| **`TaskLayer[+ROut]`** | `ZLayer[Any, Throwable, ROut]` | 无上游依赖、可抛 `Throwable` 的装配层 | 读取配置、初始化 HikariCP/Kafka/Redis 等根基础设施层（对称家族含 `ULayer`、`RLayer`、`URLayer`） |

### 2.4 四大构造器与堆/栈防坑辨析

```scala
import zio.*

// 1. ZIO.succeed(expr): 承诺绝不抛异常、不阻塞。
// 陷阱：若内部意外抛出 RuntimeException，它会直接进入 Die 通道，绕过一切 catchAll 与 retry！
val okPure: UIO[Int]   = ZIO.succeed(42)
val trapDie: UIO[Int]  = ZIO.succeed(1 / 0) // 运行时产生 Cause.Die(ArithmeticException)

// 2. ZIO.attempt(expr): 捕获 NonFatal 异常进入 E = Throwable；Fatal(OOM/VME) 仍走 Die
val safeParse: Task[Int] = ZIO.attempt("bad".toInt)

// 3. ZIO.attemptBlocking(expr): 自动切入专用阻塞池执行同步 JDBC/文件 IO，避免饿死计算池
val safeJdbc: Task[Int] = ZIO.attemptBlocking(stmt.executeUpdate())

// 4. ZIO.suspendSucceed(zioExpr): 惰性延迟构造 ZIO 蓝图本身，杜绝递归建图阶段 JVM 栈溢出
def pollLoop(counter: Ref[Long]): UIO[Nothing] =
  ZIO.suspendSucceed(counter.update(_ + 1) *> pollLoop(counter))
```

注意第 4 点的栈行为差异：如果不加 `ZIO.suspendSucceed` 直接写严格求值的递归构造，JVM 还没进入 `FiberRuntime` 解释器，在构建 AST 树阶段就会立即 `StackOverflowError`；加上 `suspendSucceed` 后，AST 仅存放一个轻量 thunk 节点，执行时由虚拟栈机逐轮展开，堆与栈开销完全受控。

---

## 3 ZIO 2 核心亮点：三分错误模型与无损代数树 `Cause[E]`

### 3.1 为什么“成功 vs 异常”二分模型注定失败？

Java 的 Checked Exception 之所以在工程界溃败，是因为它把可预期业务错与基础设施故障硬塞进同一套繁琐语法，且无法与高阶函数组合，最终迫使整个生态退回无类型检查的 `RuntimeException`。而纯 `Either[E, A]` 又缺乏对程序 Bug 和并发取消的原生表达——把空指针、OOM 和取消信号全塞进 `E` 会让签名彻底失控。

ZIO 2 提出清晰正交的**三分错误模型（Three-Channel Error Model）**：

| 失败维度 | `Cause` 节点 | 出现在静态类型 `E`？ | 被 `catchAll` / `retry` 捕获？ | 工程定位与处理法则 |
| --- | --- | :---: | :---: | --- |
| **预期错误（Typed Error）** | `Cause.Fail[E]` | **是** | **是** | 领域契约内的正常分支（余额不足、库存不足、下游限流）。编译器倒逼调用方显式决策 |
| **程序缺陷（Untyped Defect）** | `Cause.Die` | **否** | **否** | 代码 Bug（NPE、SQL 语法错、断言违背）或致命故障（OOM）。遵循 Erlang *Let It Crash* 哲学，由局部穿透至最外层统一高危告警 |
| **协作中断（Interruption）** | `Cause.Interrupt` | **否** | **否** | 外部取消信号（超时、父 Fiber 退出、`race` 败北）。绝不能被业务 `catchAll` 拦截，但仍严格触发 `ensuring` / `Scope` 清理 |

这套正交设计带来立竿见影的工程红利：当你写 `callGateway.retry(Schedule.recurs(3))` 时，网络超时（`Fail`）会自动重试；代码 NPE（`Die`）立刻中止重试向上冒泡；网关取消（`Interrupt`）瞬间打断等待并安全释放连接——**全程无需手写任何脆弱的 `if (e.isInstanceOf[InterruptedException])` 判断！**

### 3.2 深入 `Cause[+E]` 无损代数树源码结构

在 ZIO 2.1.x 运行时中，任何 Fiber 的最终退出结果都是 `Exit[+E, +A]`：

```scala
enum Exit[+E, +A]:
  case Success(value: A)
  case Failure(cause: Cause[E])
```

而 `Cause[+E]` 是一棵由 **7 个代数构造子**构成的**完全无损错误树**：

```scala
// ZIO 2.1.x Cause[+E] 核心代数定义（精简关键字段）
sealed trait Cause[+E]

object Cause:
  // 1. 单位元：无任何失败
  case object Empty extends Cause[Nothing]

  // 2. 预期失败：携带业务值 E 与编译期生成的轻量异步 StackTrace（不触发昂贵 JVM fillInStackTrace！）
  final case class Fail[+E](value: E, trace: StackTrace) extends Cause[E]

  // 3. 不可预期缺陷：携带 Throwable 与异步 StackTrace
  final case class Die(value: Throwable, trace: StackTrace) extends Cause[Nothing]

  // 4. 外部中断：精确记录发起中断的源头 FiberId 与位置
  final case class Interrupt(fiberId: FiberId, trace: StackTrace) extends Cause[Nothing]

  // 5. 无栈标记优化：高频控制流失败关闭异步追踪采集，将构造开销压至零
  final case class Stackless[+E](cause: Cause[E], stackless: Boolean) extends Cause[E]

  // 6. 串行组合（Sequential）：主逻辑先因 left 失败，随后终结器清理又因 right 失败——永不吞噬！
  final case class Then[+E](left: Cause[E], right: Cause[E]) extends Cause[E]

  // 7. 并发组合（Parallel）：zipPar/foreachPar 中双路同时失败——以二叉树无损留存全部并发异常！
  final case class Both[+E](left: Cause[E], right: Cause[E]) extends Cause[E]
```

看一棵在极端故障现场（并行双错 + 超时中断 + 释放锁时 Redis 断连）生成的完整 `Cause` 树：

```mermaid
flowchart TD
    Root["Cause.Then（主逻辑失败后，终结器清理再次失败）"]
    Root --> Left["Cause.Both（zipPar 左右并发分支同时失败）"]
    Root --> Right["Cause.Die（终结器释放 Redis 锁抛出 IOException）"]

    Left --> L1["Cause.Fail(InsufficientBalance)"]
    Left --> L2["Cause.Then（风控分支超时中断叠加关流异常）"]
    L2 --> L2A["Cause.Interrupt(FiberId=42)"]
    L2 --> L2B["Cause.Die(SocketClosedException)"]
```

### 3.3 `Cause[E]` 的代数定律与异步栈追踪性能真相

在代数结构上，`Cause` 的两个二元组合算子 `++`（`Then`）与 `&&`（`Both`）构成带单位元 `Empty` 的半环式幺半群结构：

$$
\text{Empty} \mathbin{++} c = c \mathbin{++} \text{Empty} = c, \qquad (c_1 \mathbin{\&\&} c_2) \mathbin{\&\&} c_3 \equiv c_1 \mathbin{\&\&} (c_2 \mathbin{\&\&} c_3)
$$

在性能与排障体验上，`Cause[E]` 还有两项极易被忽略的底层优势：
1. **告别昂贵的 `Throwable.fillInStackTrace()`**：JVM 构造一次异常遍历深度 60 的栈帧可能耗时 2–5 微秒；而 ZIO 2 通过 Scala 3 `inline` / 宏机制在**编译期**就把每个 ZIO 调用点物化为静态字符串常量 `Trace`（如 `com.shop.LedgerRepo.debit(LedgerRepo.scala:64)`）。运行期 `Cause.Fail` 只需记录轻量 Fiber 追踪环形缓冲区的快照，既比 JVM 异常快一个数量级，又能跨越线程池切换还原完整的异步因果链！
2. **`Cause.Stackless` 零开销逃生舱**：在高频流处理或解析器内部，如果把 `Cause.stackless` 包装在高频控制流错误上，连轻量级异步追踪采集也可彻底跳过。

调用 `cause.prettyPrint` 时，你会直接看到媲美分布式链路追踪的清晰现场，而非一团无意义的 `ForkJoinPool` 线程栈：

```text
Exception in thread "zio-fiber-1042"
  Fail(InsufficientBalance(userId=9527, need=500.00))
    at com.shop.payment.LedgerRepo.debit(LedgerRepo.scala:64)
    at com.shop.payment.PaymentService.charge(PaymentService.scala:112)
  Suppressed (Sequential failure in finalizer):
    Die(java.io.IOException: Redis connection reset while releasing lock)
      at com.shop.lock.RedisLock.release(RedisLock.scala:47)
```

| 故障场景 | Java `try-finally` | Java `try-with-resources` | Scala `Future` | ZIO 2 `Cause[E]` |
| --- | --- | --- | --- | --- |
| 主逻辑失败 + 清理失败 | **主异常彻底丢失** | 同步块通过 `Suppressed` 保留 | 回调中极易丢失其一 | **100% 保留（`Cause.Then`）** |
| 并发多任务同时失败 | N/A | N/A | **仅留首个，其余丢弃** | **100% 保留（`Cause.Both`）** |
| 失败与外部中断叠加 | 互相覆盖 | 互相覆盖 | 无标准取消模型 | **100% 保留（含源 `FiberId`）** |
| 跨线程池调用栈还原 | 断裂 | 断裂 | 断裂（仅剩线程池栈） | **完整异步父子 Fiber 因果链** |

---

## 4 错误通道的精密手术：组合子响应矩阵与实战陷阱

操作 ZIO 错误通道时，最核心的心智判断只有一句话：**这个算子只看 `Fail`，还是同时能看到 `Die` 与 `Interrupt`？**

### 4.1 核心错误组合子三维响应矩阵

| 组合子 | 响应 `Fail[E]` | 响应 `Die` | 响应 `Interrupt` | 错误通道类型变换 | 典型工程场景 |
| --- | :---: | :---: | :---: | --- | --- |
| `mapError` | 是 | 透传 | 透传 | `E => E2` | 底层异常转译为领域 ADT |
| `refineToOrDie[E2]` | 匹配留 `E2`，其余转 `Die` | 透传 | 透传 | `E => E2` | 从 `Throwable` 提纯已知可预期异常 |
| `catchAll` | 是 | 透传 | 透传 | `E => E2`（可至 `Nothing`） | 全量处理业务错误并收窄类型 |
| `catchSome` | 部分匹配 | 透传 | 透传 | `E => E \| E2` | 仅对部分业务错误降级，其余原样上抛 |
| `orElse` | 是 | 透传 | 透传 | 切换备选错误 `E2` | 主备切换（如缓存失败切数据库） |
| `orDie` / `orDieWith` | 升格为 `Die` | 透传 | 透传 | `E => Nothing` | 不可恢复错误显式转系统 Defect |
| `sandbox` | 暴露至 `E` | 暴露至 `E` | 暴露至 `E` | `E => Cause[E]` | 升维！统一观察/处理完整故障树 |
| `unsandbox` | 还原通道 | 还原通道 | 还原通道 | `Cause[E] => E` | 降维！与 `sandbox` 成对恢复三通道 |
| `foldCauseZIO` | 全量进入 | 全量进入 | 全量进入 | 统一收敛为目标类型 | 服务协议最外层（HTTP/gRPC）状态码映射 |
| `absorb` | 保留 `E <: Throwable` | **复活为 `Fail(t)`** | 透传 | `E => Throwable` | 对接不支持 `Cause` 的外部 Java/Scala 边界 |

### 4.2 四个最关键的工程实战细节与 Scala 3 陷阱

#### 细节 1：`refineOrDie` / `refineToOrDie` —— 守住领域边界的安检门

不要把适配器层的 `Task[A]`（`Throwable`）直接传入业务层，务必在边缘用 `refineOrDie` 做一次精准分流：

```scala
import java.sql.{SQLException, SQLTransientException}
import zio.*

enum DbError:
  case TransientTimeout(msg: String)
  case DuplicateKey(key: String)

def queryOrderSafe(id: Long, rawQuery: Task[Option[String]]): IO[DbError, Option[String]] =
  rawQuery.refineOrDie {
    case e: SQLTransientException =>
      DbError.TransientTimeout(e.getMessage)
    case e: SQLException if e.getSQLState == "23505" =>
      DbError.DuplicateKey(s"order-$id")
    // SQL 语法错误（42601）、列不存在或映射空指针不在此列，自动转为 Die 触发 P1 告警！
  }
```

若仅按子类型过滤而不改结构，直接写 `rawTask.refineToOrDie[SocketTimeoutException]` 即可将 `Task[A]` 收窄为 `IO[SocketTimeoutException, A]`。

#### 细节 2：Scala 3 Union Type 下 `catchSome` 无法收窄静态类型的陷阱！

这是 Scala 3 工程中极易踩中的类型推导坑：

```scala
enum AuthError:
  case TokenExpired, InvalidSig

enum OrderError:
  case NotFound, OutOfStock

val combined: IO[AuthError | OrderError, String] = ???

// 陷阱：catchSome 接收 PartialFunction，编译器无法静态证明 AuthError 已全部处理，
// 返回类型依然停留在宽泛的 AuthError | OrderError！
val stillWide: IO[AuthError | OrderError, String] =
  combined.catchSome {
    case AuthError.TokenExpired => ZIO.succeed("guest")
  }

// 正解：需要静态消去某一类错误分支时，用 catchAll + 穷尽模式匹配！
val narrowed: IO[OrderError, String] =
  combined.catchAll {
    case _: AuthError => ZIO.succeed("guest")
    case e: OrderError => ZIO.fail(e)
  }
```

#### 细节 3：`orElse` 在主备双败时的错误保留行为

`primary.orElse(fallback)` 只有在 `primary` 发生 **`Fail`** 时才会触发 `fallback`（遇到 `Die` 或 `Interrupt` 立刻短路穿透）。注意当两者皆败时，`orElse` 默认只返回右侧 `fallback` 的错误；若需要排查主备双挂原因，应使用 `primary.catchAll(e1 => fallback.mapError(e2 => DualFailure(e1, e2)))` 显式保留两侧诊断上下文。

#### 细节 4：`sandbox` / `unsandbox` 编写零侵入可观测性中间件

利用 `sandbox` 临时升维观察完整 `Cause[E]`，打完指标后立即 `unsandbox` 原样还原，绝不破坏 `Die` 与 `Interrupt` 的传播语义：

```scala
def observeService[R, E, A](name: String)(eff: ZIO[R, E, A]): ZIO[R, E, A] =
  eff.sandbox
    .tapError { cause =>
      if cause.isInterruptedOnly then ZIO.logInfo(s"[$name] cancelled by caller")
      else if cause.isDie        then ZIO.logErrorCause(s"[$name] CRITICAL DEFECT", cause)
      else                            ZIO.logWarning(s"[$name] domain error: ${cause.failureOption}")
    }
    .unsandbox
```

---

## 5 生产实战：电商订单支付域的分层 ADT 错误架构（Scala 3 + ZIO 2.1.x）

下面通过一个真实电商支付链路，演示如何把前面所有原理落地为**基础设施层 → 核心领域层 → 协议边界层**三层清晰解耦的生产代码：

```mermaid
flowchart LR
    Edge["协议边界层（HTTP Router）：foldCauseZIO 映射状态码与分级告警，输出 UIO[HttpResponse]"]
    Domain["核心领域层（PaymentService）：精确 ADT 区分 Retryable/Terminal，输出 IO[PaymentError, Receipt]"]
    Infra["基础设施层（Gateway/Ledger/Lock）：attemptBlocking + refineOrDie 隔离 SDK 异常与 Defect"]

    Edge --> Domain --> Infra
```

### 5.1 领域错误 ADT：将“重试策略决策”编码进类型系统

```scala
package com.shop.payment

import zio.*

sealed trait RetryableError
sealed trait TerminalError

enum PaymentError:
  // 终态业务错：重试无意义，直接映射 4xx
  case InvalidAmount(amount: BigDecimal)                       extends PaymentError, TerminalError
  case OrderAlreadyPaid(orderId: String, receiptId: String)    extends PaymentError, TerminalError
  case InsufficientBalance(userId: Long, need: BigDecimal)     extends PaymentError, TerminalError
  case RiskRejected(orderId: String, ruleCode: String)         extends PaymentError, TerminalError

  // 瞬态故障：幂等前提下指数退避重试，耗尽后映射 503
  case GatewayTimeout(channel: String, elapsedMs: Long)        extends PaymentError, RetryableError
  case GatewayRateLimited(channel: String, retryAfterSec: Int) extends PaymentError, RetryableError
  case LedgerVersionConflict(orderId: String)                  extends PaymentError, RetryableError

final case class ChargeRequest(orderId: String, userId: Long, amount: BigDecimal, idempotencyKey: String)
final case class Receipt(receiptId: String, orderId: String, chargedAtMs: Long)
```

### 5.2 服务接口与基础设施安检门

```scala
import java.net.SocketTimeoutException

trait DistributedLock:
  def acquire(key: String, ttl: Duration): IO[PaymentError, String]
  def release(key: String, token: String): UIO[Unit] // 终结器必须为 UIO，意外异常自然走 Die

trait LedgerRepository:
  def findReceipt(orderId: String): UIO[Option[Receipt]]
  def recordCharge(req: ChargeRequest, receipt: Receipt): IO[PaymentError, Unit]

trait PaymentGateway:
  def submitCharge(req: ChargeRequest): IO[PaymentError, Receipt]

final class StripeGatewayLive(sdk: RawStripeSdk) extends PaymentGateway:
  override def submitCharge(req: ChargeRequest): IO[PaymentError, Receipt] =
    ZIO
      .attemptBlocking(sdk.chargeSync(req.idempotencyKey, req.amount.bigDecimal))
      .refineOrDie {
        case _: SocketTimeoutException =>
          PaymentError.GatewayTimeout("stripe", 2000L)
        case e: RawStripeHttpException if e.statusCode == 429 =>
          PaymentError.GatewayRateLimited("stripe", e.retryAfterSec)
        case e: RawStripeHttpException if e.code == "insufficient_funds" =>
          PaymentError.InsufficientBalance(req.userId, req.amount)
        case e: RawStripeHttpException if e.code == "risk_blocked" =>
          PaymentError.RiskRejected(req.orderId, e.ruleCode)
        // HTTP 400（参数拼错）或反序列化崩坏自动成为 Die，绝不伪装成可重试错误！
      }
      .map(r => Receipt(r.id, req.orderId, r.createdAt))
```

### 5.3 核心支付编排：选择性重试、锁释放与 `Cause.Then` 现场保真

```scala
final class PaymentServiceLive(
  lock: DistributedLock,
  ledger: LedgerRepository,
  gateway: PaymentGateway
):
  // 仅对 RetryableError 做带抖动的指数退避（最多 3 次）；TerminalError / Die / Interrupt 立即停止！
  private val retryTransient: Schedule[Any, PaymentError, (PaymentError, Long)] =
    Schedule.recurWhile[PaymentError](_.isInstanceOf[RetryableError]) &&
      (Schedule.exponential(100.millis).jittered && Schedule.recurs(3))

  def charge(req: ChargeRequest): IO[PaymentError, Receipt] =
    for
      _ <- ZIO.fail(PaymentError.InvalidAmount(req.amount)).when(req.amount <= 0)

      // acquireReleaseWith 保证无论成功、Fail、Die 或超时 Interrupt，release 必执行；
      // 若主逻辑失败后 release 也抛异常（Die），Cause.Then 无损保留全部两处现场！
      receipt <- ZIO.acquireReleaseWith(
                   acquire = lock.acquire(s"pay:${req.orderId}", 15.seconds)
                 )(
                   release = token => lock.release(s"pay:${req.orderId}", token)
                 )(_ => chargeIdempotently(req))
    yield receipt

  private def chargeIdempotently(req: ChargeRequest): IO[PaymentError, Receipt] =
    ledger.findReceipt(req.orderId).flatMap {
      case Some(existing) =>
        ZIO.fail(PaymentError.OrderAlreadyPaid(req.orderId, existing.receiptId))

      case None =>
        for
          receipt <- gateway
                       .submitCharge(req)
                       .timeoutFail(PaymentError.GatewayTimeout("stripe", 2000L))(2.seconds)
                       .retry(retryTransient)
          // 外部扣款成功后，账本写库遇到乐观锁冲突仅局部重试写库，绝不重复扣款！
          _       <- ledger
                       .recordCharge(req, receipt)
                       .retry(Schedule.recurWhile[PaymentError] {
                         case _: PaymentError.LedgerVersionConflict => true
                         case _                                     => false
                       } && Schedule.recurs(2))
        yield receipt
    }
```

### 5.4 协议边界层：基于 `foldCauseZIO` 的高信噪比 HTTP 映射与分级告警

```scala
final case class HttpResponse(status: Int, code: String, message: String)

object PaymentHttpBoundary:
  def handleCharge(service: PaymentServiceLive, req: ChargeRequest): UIO[HttpResponse] =
    service.charge(req).foldCauseZIO(
      failure = cause =>
        if cause.isInterruptedOnly then
          // 客户端主动断连/上游超时取消 -> 记 INFO，绝不轰炸值班告警！
          ZIO.logInfo(s"Charge cancelled by caller, order=${req.orderId}") *>
            ZIO.succeed(HttpResponse(499, "CLIENT_CLOSED", "Request cancelled"))
        else if cause.dieOption.isDefined then
          // 含系统 Defect 或终结器二次崩溃 -> 输出完整无损 Cause 树 + P1 告警 + 脱敏 500
          ZIO.logErrorCause(s"[ALERT-P1] System defect in charge order=${req.orderId}", cause) *>
            ZIO.succeed(HttpResponse(500, "INTERNAL_ERROR", "Internal system error"))
        else
          cause.failureOption match
            case Some(err) => mapDomainError(req.orderId, err)
            case None =>
              ZIO.logErrorCause(s"[ALERT-P1] Composite failure order=${req.orderId}", cause) *>
                ZIO.succeed(HttpResponse(500, "INTERNAL_ERROR", "Unexpected failure"))
      ,
      success = r =>
        ZIO.succeed(HttpResponse(200, "OK", s"receipt=${r.receiptId}"))
    )

  private def mapDomainError(orderId: String, err: PaymentError): UIO[HttpResponse] =
    err match
      case PaymentError.InvalidAmount(a) =>
        ZIO.succeed(HttpResponse(400, "INVALID_AMOUNT", s"Invalid amount: $a"))
      case PaymentError.OrderAlreadyPaid(_, rid) =>
        ZIO.succeed(HttpResponse(409, "ALREADY_PAID", s"Receipt: $rid"))
      case PaymentError.InsufficientBalance(_, _) =>
        ZIO.succeed(HttpResponse(422, "INSUFFICIENT_BALANCE", "Balance is insufficient"))
      case PaymentError.RiskRejected(_, rule) =>
        ZIO.logWarning(s"Risk rejected order=$orderId rule=$rule") *>
          ZIO.succeed(HttpResponse(403, "RISK_REJECTED", "Rejected by risk control"))
      case _: RetryableError =>
        ZIO.logWarning(s"Transient error exhausted retries order=$orderId err=$err") *>
          ZIO.succeed(HttpResponse(503, "SERVICE_UNAVAILABLE", "Channel temporarily unavailable"))
```

这一层边界映射彻底解决了传统微服务的“告警疲劳”难题：余额不足（422）与客户端断连（499）永远不会在凌晨三点叫醒值班工程师；但任何代码缺陷或终结器清理故障（`Die`）都会带着 `Cause.Then` / `Cause.Both` 的完整现场瞬间触发精准告警。

---

## 6 生产避坑清单：五条铁律

1. **严禁用 `ZIO.succeed` 包装任何可能抛异常、做 I/O 或依赖外部状态的表达式**——否则异常直接进入 `Die` 通道绕过全部 `catchAll` 与重试策略。
2. **严禁在 `map` / `flatMap` 中塞入裸副作用（如 `println`、`slf4j.info`）**——裸副作用脱离 ZIO 中断与 `FiberRef` 上下文，请统一用 `tap(_ => ZIO.logInfo(...))`。
3. **不要全链路透传 `Task[A]`（`Throwable`）**——在适配器边缘第一时间用 `refineOrDie` 提纯领域 ADT，否则你只发挥了 ZIO 2 一半的编译期安全威力。
4. **切勿在业务中间层滥用 `catchAllCause` 或 `resurrect`**——强吞所有 `Cause` 会顺带吞掉 `Cause.Interrupt` 取消信号，亲手制造出“杀不死的僵尸 Fiber”。
5. **切勿拿 `ZIO.fail` 当高频 `if/else` 控制流**——例如循环解析百万行数据时，正常的数据缺失应用 `UIO[Option[A]]` 表达；极少数必须用错误通道做高频控制流的框架内部代码应标记 `Cause.stackless`。

---

## 小结与下一篇预告

本篇我们奠定了 ZIO 2 的类型与错误处理地基：**通过 Lazy Blueprint 恢复引用透明性，用 `ZIO[-R, +E, +A]` 的逆变依赖与协变错误打造编译期契约，并凭借 `Fail / Die / Interrupt` 三分模型与无损代数树 `Cause[E]` 终结传统 JVM 并发中的异常吞噬与告警失真。**

下一个硬核问题随之而来：**既然 `ZIO` 蓝图只是一棵堆上 AST 指令树，运行时究竟如何在零 JVM 栈溢出的前提下同时驱动百万级纤程，并实现微秒级调度、阻塞 I/O 隔离、无侵入 `TraceId` 透传与绝对安全的协作式中断？**

下一篇《ZIO 2 深入解析（二）：Fiber 纤程内核解剖》，我们将直接深入 `zio.internal.FiberRuntime` 虚拟栈机与 `ZScheduler` 源码机制，并与 JDK 21 Virtual Threads 展开正面深度对照。
