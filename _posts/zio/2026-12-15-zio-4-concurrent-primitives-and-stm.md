---
layout: post
title: "ZIO 2 深入解析（四）：无锁并发原语与软件事务内存（STM）——Ref、Promise、Queue、Hub 与可组合原子事务"
description: "全面剖析 ZIO 2 无锁并发状态 Ref 与 Ref.Synchronized、一次性信号 Promise、有界背压 Queue、多播广播 Hub 与 Semaphore 限流；深入拆解 ZSTM 软件事务内存原理，用 TRef/TMap/TQueue 与 STM.retry 彻底消灭跨资源死锁。"
permalink: "/2026/12/15/zio-4-concurrent-primitives-and-stm/"
keywords: ZIO 2, STM, ZSTM, Ref, Promise, Queue, Hub, Semaphore, Concurrency, Scala 3
categories: [ZIO]
tags: [ZIO, Scala, 函数式编程, 并发, STM]
mermaid: true
math: true
last_modified_at: 2026-12-15
---

在传统 JVM 并发编程里，只要多个执行流需要读写同一份共享状态，工程师很快就会被拖入 `synchronized`、`ReentrantLock`、`Condition`、`BlockingQueue` 与死锁排查的泥潭。到了轻量级纤程（Fiber）时代，传统锁的破坏力更是被成倍放大：

1. **物理阻塞 OS 线程（Carrier Thread Starvation）**：在 ZIO 2 的 Work-Stealing 线程池里，承载数十万个 Fiber 的底层 OS 线程数量通常只等于 CPU 逻辑核数（例如 8 核机器只有 8 条计算线程）。只要其中 8 个 Fiber 在临界区里调用了 `ReentrantLock.lock()` 或 `LinkedBlockingQueue.take()`，整个服务的所有协程都会瞬间饿死；
2. **中断语义割裂**：`synchronized` 根本无法响应中断，即便外层 `timeout(1.second)` 已经触发，卡在锁上的线程依旧无法撤退；
3. **锁不可组合（Non-Composability）**：两个各自线程安全的加锁模块，拼在一起几乎必然破坏原子性或触发 AB-BA 死锁。

ZIO 2.1 提供了一套**完全面向 Fiber 设计（语义挂起、绝不阻塞 OS 线程）、原生支持协作式取消与超时、并且从底层就具备代数可组合性**的并发原语工具箱。本篇沿着源码内核，依次拆解无锁状态基石 `Ref` / `Ref.Synchronized`、一次性信号 `Promise`（附 Singleflight 防缓存击穿完整工程实现）、有界背压 `Queue` 与多播 `Hub`、并发限流 `Semaphore`，最后重磅剖析 ZIO 的王牌武器——**软件事务内存 `ZSTM` 的 `Journal` 乐观日志、`Versioned` 快照校验与 `STM.retry` 零忙等挂起唤醒内核**。

---

## 1 ZIO 2 并发原语全景图：语义挂起 vs 物理阻塞

在深入单个原语前，必须先建立一个核心心智模型：**ZIO 的所有等待操作都是“语义挂起（Semantic Blocking）”，而非 OS 线程阻塞**。

当一个 Fiber 在 `Promise.await`、`Queue.take`、`Semaphore.withPermit` 或 `STM.retry` 上等待条件满足时，ZIO 2 的 `FiberRuntime` 只是把当前 Fiber 的后续计算（Continuation）封装成一个回调对象挂到原语内部的等待队列中，随即立刻把底层 Carrier Thread 让给其他就绪的 Fiber 继续执行。整个等待过程**占用零个操作系统线程**，并且一旦等待 Fiber 收到中断信号（例如外层超时或 `race` 落败），原语会立刻把回调从等待队列中摘除，释放内存并干净退出。

下表给出 ZIO 2.1 六大核心并发原语的底层实现与选型对照：

| 并发原语 | 底层核心机制 | 等待语义 | 典型适用场景 | 致命反模式 / 避坑提醒 |
| --- | --- | --- | --- | --- |
| **`Ref[A]`** | `AtomicReference[A]` + 无锁 CAS 自旋 | 无等待（纯 CPU 自旋） | 单一不可变状态原子读写：计数器、限流令牌桶、配置快照热更新、统计聚合 | `modify` 传入函数必须是**纯计算且极轻量**；严禁做副作用或重计算，否则 CAS 重试会放大副作用与 CPU 开销 |
| **`Ref.Synchronized[A]`** | 底层 `Ref[A]` + 异步 `Semaphore(1)` 互斥 | 语义挂起等待许可 | 状态更新函数内部**必须执行异步 I/O**（如查 DB、调远端 API、懒初始化连接） | **不可重入！** 在 `modifyZIO` 内再次调用同一个 `Ref.Synchronized` 会永久自锁；两个实例交叉嵌套同样会 AB-BA 死锁 |
| **`Promise[E, A]`** | `AtomicReference[State[E, A]]` 单次跃迁状态机 | 语义挂起在 `joiners` 列表 | 两个或多个 Fiber 间的一次性异步握手、事件通知、**Singleflight 请求去重** | 只能完成一次（二次 `succeed` 返回 `false`）；生产者异常/中断时必须兜底完成 `Promise`，否则所有 `await` 永久挂死 |
| **`Queue[A]`** | 2 的幂次 `RingBuffer` + `takers`/`putters` 双挂起队列 | 按策略挂起 / 丢弃 / 滑动 | 生产者-消费者**单播（点对点）**解耦、异步落库、背压削峰 | 线上严禁无思考使用 `Queue.unbounded`（慢消费者直接引爆 OOM）；优先用 `bounded` 明确背压边界 |
| **`Hub[A]`** | 单份共享 `RingBuffer` + 多订阅独立游标 `Subscription` | 慢订阅者触发全局或策略背压 | **Pub/Sub 一发多收广播**：实时事件分发、本地配置变更通知、行情扇出 | 订阅必须在 `Scope` 中创建（`hub.subscribe`）；`bounded` 模式下单个慢消费者会拖垮所有健康订阅者 |
| **`Semaphore`** | `AtomicReference` + 严格 FIFO 挂起队列 | 语义挂起等待许可 | 精确限制外部依赖并发度（DB 连接、第三方 API 配额、重型计算槽位） | 申请大额许可（`withPermits(n)`）时严格遵守 FIFO 防止饥饿；生产中务必叠加 `timeoutFail` 防止排队雪崩 |
| **`ZSTM`（`TRef` / `TMap` / `TQueue`）** | 乐观事务日志 `Journal` + `Versioned` 引用校验 + `todo` 订阅唤醒 | `STM.retry` 挂起于被读 `TRef.todo` | **跨多个可变状态的原子不变量维护**、多资源原子抢占、零死锁条件组合（`orElse`） | 事务内**绝不能执行外部不可回滚 I/O**；单变量更新别杀鸡用牛刀；避免长事务读写数百热点 `TRef` 引发活锁 |

---

## 2 无锁状态基石：`Ref[A]` 与 `Ref.Synchronized[A]` 内核拆解

### 2.1 `Ref[A]` 的 CAS 自旋内核与“纯计算铁律”

在 ZIO 2.1 的源码里，`Ref.make(initial)` 创建的核心实现类是 `Ref.Atomic[A]`，其内部极其干净——仅仅持有一个 `java.util.concurrent.atomic.AtomicReference[A]`（外加用于监控/调试的 `Trace` 信息）。

所有读写操作最终都归约到最核心的 `modify` 原语。剥离 ZIO 的 `ZIO.succeed` 包装后，`Ref.Atomic.modify` 的底层执行循环本质上就是经典的无锁 CAS（Compare-And-Swap）自旋：

```scala
// ZIO 2.1 Ref.Atomic.modify 核心逻辑还原（概念等价）
final class AtomicRefImpl[A](val value: java.util.concurrent.atomic.AtomicReference[A]) {
  def modify[B](f: A => (B, A)): UIO[B] =
    ZIO.succeed {
      var loop = true
      var b: B = null.asInstanceOf[B]
      while (loop) {
        val current = value.get()
        val tuple   = f(current)   // 注意：在竞争激烈时，f(current) 会被反复执行多次！
        b = tuple._1
        loop = !value.compareAndSet(current, tuple._2)
      }
      b
    }
}
```

看懂这 12 行代码，就彻底明白了使用 `Ref[A]` 的**三条生产铁律**：

1. **铁律一：`modify` 的转换函数 `f` 必须绝对纯（Pure），严禁掺杂任何副作用**。假设 16 个 Fiber 同时调用 `ref.modify` 更新库存，第 1 个 Fiber 的 `compareAndSet` 成功，其余 15 个 Fiber 的 `compareAndSet` 失败并进入下一轮 `while (loop)` 重试。如果你在 `f` 里偷偷写了 `println("扣减成功")`、递增外部 `AtomicLong` 指标或把对象塞入可变 `ArrayBuffer`，这段副作用就会在一次调用中被莫名其妙地**重复执行 2~16 次**！所有副作用必须借由返回值 `B` 带出 `modify`，在外部 `ZIO` 链条中执行（例如 `ref.modify(s => (event, nextState)).flatMap(emitEvent)`）。
2. **铁律二：`A` 必须是严格不可变（Immutable）数据结构**。如果把一个可变的 `scala.collection.mutable.HashMap` 塞进 `Ref` 并在 `modify` 里原地 `map.put(k, v)`，那么即便 CAS 失败，其他线程看到的底层结构也已经被原地破坏，直接导致并发数据损坏或死循环。正确做法是存储不可变 `Map` / `Vector` / `case class`。
3. **铁律三：`f` 必须足够轻量，且警惕高争用下的缓存行乒乓（Cache-Line Bouncing）**。如果 `f` 是一个耗时 5ms 的重排序或大集合全量拷贝，在高并发下所有核都会陷入“算完 5ms -> 发现过期 -> 丢弃重算 5ms”的 CPU 空转噩梦。对于只增不减的高频计数器，如果 QPS 达到千万级，应采用分片 `Vector[Ref[Long]]`（类似 JDK `LongAdder` 思想）分散写入热点。

下面看一个符合这三条铁律的**无锁滑动窗口令牌桶限流器**，整个状态跃迁纯内存无锁，零锁竞争、零线程阻塞：

```scala
import zio.*

final case class BucketState(tokens: Double, lastRefillNanos: Long)

final class TokenBucket private (
  capacity: Double,
  refillPerSec: Double,
  state: Ref[BucketState]
):
  /** 尝试获取 permits 个令牌：返回 Right(()) 表示放行，Left(waitDuration) 表示需等待的时长 */
  def tryAcquire(permits: Double = 1.0): UIO[Either[Duration, Unit]] =
    for
      now <- Clock.nanoTime
      res <- state.modify { current =>
        val elapsedSec = math.max(0L, now - current.lastRefillNanos).toDouble / 1e9
        val refilled   = math.min(capacity, current.tokens + elapsedSec * refillPerSec)
        if refilled >= permits then
          (Right(()), BucketState(refilled - permits, now))
        else
          val deficit    = permits - refilled
          val waitNanos  = ((deficit / refillPerSec) * 1e9).toLong
          // 令牌不足时不扣减，但仍推进补充时间戳避免精度漂移
          (Left(Duration.fromNanos(waitNanos)), BucketState(refilled, now))
      }
    yield res

object TokenBucket:
  def make(capacity: Double, refillPerSec: Double): UIO[TokenBucket] =
    for
      now   <- Clock.nanoTime
      state <- Ref.make(BucketState(capacity, now))
    yield TokenBucket(capacity, refillPerSec, state)
```

### 2.2 `Ref.Synchronized[A]`：允许在原子更新内执行异步 I/O 的代价与死锁陷阱

现实业务里经常出现一类 `Ref[A]` 无能为力的场景：**新状态的计算本身依赖一次异步 I/O**。例如：检查本地 `OAuthToken` 是否即将过期，如果过期就向认证中心发起一次 HTTP 请求拉取新 Token，并保证并发的 50 个业务协程里只有 1 个协程去刷新 Token，其余 49 个协程直接复用刷新后的新 Token。

`Ref.modify` 接收的 `f: A => (B, A)` 无法返回 `ZIO`，因此 ZIO 2 提供了 **`Ref.Synchronized[A]`**。它在内部将一把容量为 1 的非阻塞异步信号量（`Semaphore(1)`）与底层状态绑定在一起：

```scala
// ZIO 2.1 Ref.Synchronized.modifyZIO 核心执行骨架
def modifyZIO[R, E, B](f: A => ZIO[R, E, (B, A)]): ZIO[R, E, B] =
  semaphore.withPermit {
    for
      current     <- ref.get
      (b, next)   <- f(current) // 持异步许可执行 I/O，期间 OS 线程完全不被阻塞！
      _           <- ref.set(next)
    yield b
  }
```

这段机制优雅且安全：当 `f(current)` 发起 HTTP 请求时，当前 Fiber 语义挂起释放 OS 线程，但 `semaphore` 的唯一许可仍被逻辑持有；其他 49 个调用 `modifyZIO` 的 Fiber 会在 `semaphore.withPermit` 处语义挂起排队；一旦第 1 个 Fiber 刷新完毕写回新状态并释放许可（或者中途失败/被中断，`withPermit` 借助 `ZIO.acquireReleaseWith` 保证 100% 归还许可），后续排队 Fiber 依次进入并立刻看到已刷新的最新 Token，无需重复发请求。

然而，`Ref.Synchronized` 隐藏着两个极易在生产环境踩爆的**语义死锁（Semantic Deadlock）陷阱**：

```scala
// 陷阱 1：自重入死锁（Self Re-entrancy Deadlock）
// Semaphore(1) 不是可重入锁！同一 Fiber 在 modifyZIO 内部再次访问同一个 Ref.Synchronized 会永久卡死
val selfDeadlock: UIO[Unit] =
  for
    syncRef <- Ref.Synchronized.make(0)
    _ <- syncRef.updateZIO { current =>
      // 致命错误：外层持有了唯一许可，内层试图再次获取同一个许可 -> 永远挂起！
      syncRef.update(_ + 1).as(current + 1)
    }
  yield ()

// 陷阱 2：双 Ref.Synchronized 交叉嵌套引发经典 AB-BA 死锁
def transferDeadlock(a: Ref.Synchronized[Int], b: Ref.Synchronized[Int], n: Int): UIO[Unit] =
  a.updateZIO { balA =>
    b.updateZIO { balB =>
      ZIO.succeed(balB + n)
    }.as(balA - n)
  }
// Fiber 1 执行 transferDeadlock(acc1, acc2, 10) 持有 acc1 等待 acc2
// Fiber 2 执行 transferDeadlock(acc2, acc1, 20) 持有 acc2 等待 acc1 -> 永久死锁！
```

**工程避坑准则**：
- `Ref.Synchronized` 只能用来保护**单一独立资源的懒初始化或低频异步刷新**（如 OAuth Token 刷新、单例连接重建）；
- 绝不在 `Ref.Synchronized` 内部调用另一个 `Ref.Synchronized`，更绝不递归重入自身；
- 如果需要支持按不同 Key 并发加载（互不阻塞），不要用一个全局 `Ref.Synchronized[Map[K, V]]` 把所有 Key 串行化——应当改用下一节的 **`Ref` + `Promise` 细粒度 Singleflight 模式**；
- 如果需要跨多个状态保持原子更新，直接升级到第 5 节的 **`ZSTM`**。

---

## 3 `Promise[E, A]` 状态机与工业级 Singleflight 防击穿实战

### 3.1 `Promise[E, A]` 的底层两态转换与中断摘除

`Promise[E, A]` 是并发协作中最精致的积木：它代表一个**初始为空、至多被填充一次（成功 `A` 或失败 `Cause[E]`）、一旦填充就永久不可变**的异步变量。在 ZIO 2.1 中，`Promise` 底层维护一个 `AtomicReference[State[E, A]]`，其状态机只有两态：

- **`Pending(joiners: List[IO[E, A] => Any])`**：尚未完成，记录所有正在调用 `await` 挂起等待的 Fiber 回调；
- **`Done(value: IO[E, A])`**：已经完成，保存最终的 `Exit` / `IO` 结果。

每当生产者调用 `promise.succeed(a)`、`promise.fail(e)` 或 `promise.done(exit)` 时，底层通过一次 CAS 将状态从 `Pending(joiners)` 原子翻转到 `Done(io)`，然后遍历所有 `joiners` 逐一唤醒挂起的 Fiber。此后任何新的 `await` 调用都会直接读取 `Done(io)` 立即返回，无需挂起。

这里有两个极其关键的工程细节：
1. **`complete(io)` vs `completeWith(io)`**：
   - `promise.complete(io)` 会**先求值一次 `io`**，然后把求值后的最终结果（`Exit`）放进 `Promise`，所有等待者共享同一份结果（最常用，副作用只执行一次）；
   - `promise.completeWith(io)` 则是把**未求值的蓝图 `io` 本身**直接塞进 `Promise`，结果导致**每一个调用 `await` 的 Fiber 都会把 `io` 重新执行一遍**！除非明确想给每个等待者发放一段延迟计算，否则几乎永远应该用 `complete` / `done` / `succeed` / `fail`。
2. **中断时的 `joiners` 清理**：如果某个等待 Fiber 在 `promise.await.timeout(100.millis)` 中超时取消，`Promise` 会在中断回调里通过 CAS 把它的回调从 `Pending(joiners)` 列表中精准移除，防止高并发超时场景下的无界内存泄漏。

### 3.2 完整工业实战：`Ref` + `Promise` 实现零击穿 Singleflight 缓存

在高并发网关或微服务中，当一个热点 Key（例如秒杀商品详情、全局配置、热门用户画像）缓存刚过期的一瞬间，往往有 **10,000 个并发请求**同时穿透到后端数据库，瞬间把 DB 打挂——这就是经典的**缓存击穿（Thundering Herd / Cache Stampede）**。

如果用 `Ref.Synchronized[Map[K, V]]`，不同 Key 之间会互相串行阻塞；而结合 **`Ref`（细粒度内存登记表）+ `Promise`（单 Key 并发汇聚锚点）**，就能写出媲美 Go `singleflight` 且具备**完整异常/中断安全保障**的工业级请求合并引擎。

我们先用 Mermaid 时序图看清 10,000 个并发 Fiber 访问同一热点 Key 时的精准协作流程：

```mermaid
sequenceDiagram
    autonumber
    participant F1 as Fiber 1 (首达触发者)
    participant F2 as Fiber 2..10000 (跟班等待者)
    participant Ref as Ref[Map[K, Entry]]
    participant P as Promise[E, V]
    participant DB as 下游数据库 / RPC

    F1->>Ref: uninterruptibleMask 内原子查表
    Ref-->>F1: Miss -> 写入 InFlight(P)，返回 Leader 身份
    F2->>Ref: 并发原子查表
    Ref-->>F2: Hit InFlight(P)，返回 Follower 身份
    F2->>P: p.await (语义挂起，零 OS 线程占用)
    F1->>DB: 执行真实 loader(key) (唯一一次外部 I/O)
    alt DB 返回成功或业务失败 Exit
        DB-->>F1: Exit[E, V]
        F1->>Ref: 写入缓存条目 / 失败时移除 InFlight 占位
        F1->>P: p.done(exit) 一次性唤醒全部 Follower
        P-->>F2: 全部 9,999 个 Fiber 同时拿到结果
    else Fiber 1 自身被超时中断 (Cause.Interrupt)
        Note over F1,P: 若不保护，F2..10000 将永久挂死！<br/>工程解法：用 forkDaemon 或 onExit 兜底
    end
```

请特别留意图中最隐蔽的**三大生产级魔鬼细节**：
1. **占位与启动的原子窗口**：如果 `Fiber 1` 刚刚往 `Ref` 里塞入 `InFlight(promise)`，还没来得及进入 `try-finally`（`ensuring` / `onExit`）就被外部中断了，那么 `InFlight(promise)` 将永远留在 Map 里变成“僵尸占位符”，后续所有请求该 Key 的流量将**永久挂死**！因此必须使用 `ZIO.uninterruptibleMask` 封住占位与清理注册的原子窗口，只在真正执行外部 `loader(key)` 时调用 `restore(...)` 恢复可中断性。
2. **Leader 被单个调用方超时打断的连坐问题**：假设 `Fiber 1` 带着 50ms 的超时调用 `getOrLoad("hot-item")`，而 `Fiber 2` 允许等待 2s，下游 DB 需要 120ms。如果直接用 `Fiber 1` 自己跑 `loader`，50ms 时 `Fiber 1` 被中断，连带着把 `loader` 也杀掉了，导致本来能成功的 `Fiber 2` 也跟着失败！工业级做法是把**共享的 `loader` 放入后台受控 Fiber（或 Scope 托管 Fiber）**独立完成，而 `Fiber 1` 与 `Fiber 2` 一样只对自己这一端的 `promise.await` 施加超时。
3. **成功写入带 TTL 缓存，失败立即移除占位**：下游瞬时抖动（如 DB 超时）绝不能被永久缓存；一旦 `Exit.Failure` 发生，必须先从 `inFlight` 摘除 Key 再调用 `promise.done(exit)`，保证下一波请求能立即发起重试。

下面是完整的 Scala 3 生产级实现：

```scala
import zio.*

final case class CachedValue[V](value: V, expiresAtNanos: Long)

sealed trait CacheSlot[+E, +V]
object CacheSlot:
  final case class InFlight[E, V](promise: Promise[E, V]) extends CacheSlot[E, V]
  final case class Ready[V](entry: CachedValue[V])        extends CacheSlot[Nothing, V]

/**
 * 工业级 Singleflight + TTL 内存缓存：
 * 1. 不同 Key 完全无锁并发，互不阻塞；
 * 2. 相同 Key 缓存未命中时，仅触发 1 次底层 loader，其余请求语义挂起共享结果；
 * 3. 单个调用方超时中断不会连坐取消正在执行的共享 loader，也绝不会遗留僵尸 Promise。
 */
final class SingleflightCache[K, E, V] private (
  ttl: Duration,
  slots: Ref[Map[K, CacheSlot[E, V]]],
  loaderScope: Scope
):
  def getOrLoad(key: K)(loader: K => IO[E, V]): IO[E, V] =
    for
      now     <- Clock.nanoTime
      freshP  <- Promise.make[E, V]
      decision <- slots.modify { map =>
        map.get(key) match
          case Some(CacheSlot.Ready(entry)) if entry.expiresAtNanos > now =>
            (Right(entry.value), map)
          case Some(CacheSlot.InFlight(existingP)) =>
            (Left((existingP, false)), map) // Follower：复用已有 Promise
          case _ =>
            // Leader：抢占成功，放入新创建的 Promise
            (Left((freshP, true)), map.updated(key, CacheSlot.InFlight(freshP)))
      }
      result <- decision match
        case Right(hitValue) =>
          ZIO.succeed(hitValue)
        case Left((promise, isLeader)) =>
          if !isLeader then
            // Follower 直接语义挂起；若 Follower 自身超时，仅自身退出，不影响其他人
            promise.await
          else
            // Leader：在受控 Scope 内启动共享加载 Fiber，彻底隔离调用方超时中断
            val runSharedLoad: UIO[Unit] =
              ZIO.uninterruptibleMask { restore =>
                restore(loader(key)).exit.flatMap { exit =>
                  exit match
                    case Exit.Success(v) =>
                      Clock.nanoTime.flatMap { doneNow =>
                        val cached = CacheSlot.Ready(CachedValue(v, doneNow + ttl.toNanos))
                        slots.update(_.updated(key, cached)) *>
                          promise.succeed(v).unit
                      }
                    case failed @ Exit.Failure(_) =>
                      // 失败或 Defect 时仅在当前占位仍是自己创建的 promise 时才清理，避免误删新槽位
                      slots.update { m =>
                        m.get(key) match
                          case Some(CacheSlot.InFlight(p)) if p eq promise => m - key
                          case _                                           => m
                      } *> promise.done(failed).unit
                }
              }
            // forkIn(loaderScope) 确保服务优雅停机时自动中断在途加载并清理
            runSharedLoad.forkIn(loaderScope) *> promise.await
    yield result

object SingleflightCache:
  def make[K, E, V](ttl: Duration): ZIO[Scope, Nothing, SingleflightCache[K, E, V]] =
    for
      scope <- ZIO.scope
      slots <- Ref.make(Map.empty[K, CacheSlot[E, V]])
    yield SingleflightCache(ttl, slots, scope)
```

这段不到 60 行的纯函数式代码直接解决了分布式网关里最棘手的三个并发难题：**热点击穿、调用方超时连坐取消、以及僵尸槽位泄漏**，而且无需一把 `ReentrantLock`。

---

## 4 背压队列 `Queue`、多播 `Hub` 与公平限流 `Semaphore`

### 4.1 `Queue[A]` 的 RingBuffer 底层与四种背压策略

当系统需要用异步队列解耦生产者和消费者（例如把突发 HTTP 写入流量平滑削峰后批量落盘）时，ZIO 提供了完全 Fiber-friendly 的 `Queue[A]`（拆分为只写接口 `Enqueue[A]` 与只读接口 `Dequeue[A]`，便于通过最小权限原则暴露给上下游）。

在底层实现上，ZIO 2 为 `Queue.bounded(capacity)` 做了极致的 JVM 性能特化：
- 当 `capacity` 是 2 的幂次（例如 `1024`、`4096`）时，底层直接选用 **`RingBufferPow2`**，利用位运算 `index & (capacity - 1)` 取代昂贵的取模运算 `%`，并通过无锁序列号数组避免锁争用；非 2 的幂次则退化为 `RingBufferArb`（生产调优建议：**有界队列容量一律优先设为 2 的幂次**）。
- 队列内部除了 RingBuffer 本体，还维护着两个挂起队列：`takers: MutableConcurrentQueue[Promise[Nothing, A]]`（队列为空时挂起的消费者）和 `putters: MutableConcurrentQueue[(A, Promise[Nothing, Boolean])]`（`bounded` 队列满时挂起的生产者）。
- 当队列为空时，生产者 `offer(a)` 甚至会走**快速直通通道（Fast-Path Handoff）**：如果 `takers` 里已经有等待中的消费者，数据甚至可以跳过 RingBuffer 直接移交给唤醒的消费者 `Promise`。

四种内置策略的内核行为与选型对照：

| 策略构造方法 | 队满时 `offer(a)` 行为 | 内存上限 | 是否丢数据 | 典型工程场景 |
| --- | --- | --- | --- | --- |
| **`Queue.bounded(n)`** | **挂起生产者 Fiber**，直至消费者取走空位，返回 `true` | 严格有界 $O(n)$ | 绝不丢 | 支付订单流水、关键交易异步入库、需要端到端背压的核心链路 |
| **`Queue.dropping(n)`** | **立即丢弃新来的元素 `a`**，不挂起，返回 `false` | 严格有界 $O(n)$ | 丢弃新数据 | 高峰期保护性降级：非核心访问日志、调试埋点、可容忍采样的链路追踪 |
| **`Queue.sliding(n)`** | **原子踢掉队头最旧元素**，塞入最新元素 `a`，返回 `true` | 严格有界 $O(n)$ | 丢弃旧数据 | 实时行情报价、传感器最新遥测状态、监控大盘实时快照（只关心最新值） |
| **`Queue.unbounded`** | 永不挂起，直接扩容写入 | **无上限（OOM 风险）** | 绝不丢 | 仅用于**上游本身已被严格限流**或测试场景；严禁暴露给不受控的外部网络入口 |

**高吞吐生产技巧**：
- **批量消费远胜逐条 `take`**：如果消费者支持批量处理（如数据库 Batch Insert 或 Kafka 批量发送），优先使用 **`queue.takeBetween(min = 1, max = 500)`** 或 **`queue.takeUpTo(500)`**！它会在队列为空时语义挂起直到至少有 1 条到达，一旦有数据就一次性把最多 500 条打包成 `Chunk[A]` 取走，将 Fiber 调度与 I/O 往返开销压缩上百倍。
- **优雅关闭（`queue.shutdown`）**：调用 `queue.shutdown` 后，所有正在 `take` 或 `offer` 上挂起的 Fiber 都会收到 `Interrupt` 信号干净退出，后续操作立即中断，配合 `Scope` 轻松实现优雅停机。

### 4.2 `Hub[A]`：零拷贝多播广播与慢消费者隔离

`Queue` 是**竞争消费（点对点单播）**——一条消息只会被某一个消费者取走。如果一条订单成交事件需要同时被**风控引擎、积分服务、实时大盘、审计日志**四路订阅者各自完整消费一份，就需要 **`Hub[A]`**。

ZIO 2 的 `Hub` 并没有为每个订阅者拷贝一份独立队列，而是采用了非常精妙的**单份 RingBuffer + 多游标（`Subscription`）架构**：
- `Hub` 内部维护一份共享环形缓冲区，每条发布的消息只存储一份引用，并记录当前应消费它的订阅者引用计数（`subscribersCount`）；
- 每个消费者在 `Scope` 内调用 `hub.subscribe` 时，获得一个独立的 `Dequeue[A]` 视图，内部仅维护自己的读游标位置；当作用域结束时，`Scope` 自动触发退订并递减未消费消息的引用计数；
- 只有当所有订阅者的游标都跨过某个槽位后，该槽位才会被释放供新发布消息复用。

```mermaid
flowchart LR
    Pub["生产者 Fiber<br/>hub.publish(event)"] --> RB["Hub 共享 RingBuffer<br/>[E10, E11, E12, E13, E14]"]
    RB -->|"独立游标 pos=14 (快)"| Sub1["订阅者 1: 实时风控<br/>(Scope 托管 Dequeue)"]
    RB -->|"独立游标 pos=14 (快)"| Sub2["订阅者 2: 积分计算<br/>(Scope 托管 Dequeue)"]
    RB -->|"独立游标 pos=10 (卡顿!)"| Sub3["订阅者 3: 慢速审计落盘"]
    Sub3 -.->|"bounded 模式下滞后达容量上限<br/>反向挂起 Pub，拖累全体!"| Pub
```

这里立刻暴露了 **`Hub.bounded` 最容易引发线上雪崩的陷阱——慢消费者连坐（Head-of-Line Blocking）**：只要订阅者 3 发生卡顿，它的游标停在 `pos=10` 不动，共享 RingBuffer 很快被塞满，`hub.publish` 就会挂起整个生产者，连带着让极其健康的风控和积分订阅者一起断粮！

**生产级防连坐解法**：
1. 如果整个广播总线面向的是监控/行情这类允许丢旧数据的场景，直接使用 **`Hub.sliding(capacity)`** 或 **`Hub.dropping(capacity)`**；
2. 如果主链路（风控、积分）绝不能丢数据，而旁路（大盘、审计）允许降级，则在主 `Hub.bounded` 上为慢旁路加一层极轻量的**转发桥接 Fiber**，把事件快速 `offer` 进旁路专属的 `Queue.dropping(1024)`——只要转发桥接本身不阻塞，慢旁路就永远无法反噬主 `Hub`。

### 4.3 `Semaphore`：零线程开销的严格 FIFO 并发限流器

面对上游每秒数万个并发 Fiber 扇出，如果下游关系型数据库最大只承受 64 个并发查询，或者第三方支付网关限制单商户并发度不超过 20，传统 Java 往往不得不开一个 `Executors.newFixedThreadPool(20)` 做舱壁隔离——既浪费 OS 线程栈内存，又引入额外线程上下文切换。

ZIO 2 的 **`Semaphore.make(permits = 20)`** 仅需几个原子引用对象即可在纤程层完成精准并发控制：
- 内部状态为 `Ref[Either[ImmutableQueue[(Long, Promise[Nothing, Unit])], Long]]`：`Right(available)` 表示当前剩余可用许可数；`Left(waiters)` 表示可用许可不足时的**严格 FIFO 等待队列**；
- **防饥饿设计（Fairness）**：假设当前只剩 1 个许可，Fiber A 申请 `withPermits(5)` 排到了队头；此时 Fiber B 申请 `withPermit(1)`——ZIO 的 `Semaphore` 不会让 Fiber B 插队把最后 1 个许可抢走，而是让它排在 Fiber A 后面，彻底杜绝大额许可申请永远饥饿的问题；
- **生产最佳实践**：永远把 `Semaphore` 许可获取和排队超时绑定在一起，防止下游故障时等待队列无限堆积把请求拖死：

```scala
import zio.*

enum RateLimitError:
  case ConcurrencyWaitTimeout(timeout: Duration)
  case DownstreamFailure(cause: String)

final class BulkheadClient(sem: Semaphore, maxWait: Duration):
  def callDownstream[A](effect: IO[RateLimitError, A]): IO[RateLimitError, A] =
    // 注意：timeoutFail 必须包在 withPermit 的“获取许可阶段”还是“整段调用阶段”？
    // 若只限制排队等待超时（拿到许可后不中断业务），或限制总超时，语义截然不同！
    sem
      .withPermit(effect)
      .timeoutFail(RateLimitError.ConcurrencyWaitTimeout(maxWait))(maxWait)
```

---

## 5 重头戏：ZSTM 软件事务内存内核全剖析

前面所有的原语都有一个清晰的能力边界：**它们擅长保护“单个”容器或状态变量，却无法优雅地组合“跨多个可变状态”的原子操作**。现在，我们请出 ZIO 2 并发体系中最璀璨的皇冠——**ZSTM（Software Transactional Memory，软件事务内存）**。

### 5.1 第一性原理：为什么传统互斥锁天然“无法组合”？

思考一个最经典的金融业务场景：你已经用 `ReentrantLock` 把两个基础操作写得天衣无缝、完全线程安全：
- `withdraw(account, amount)`：加锁检查余额 -> 扣款 -> 解锁；
- `deposit(account, amount)`：加锁 -> 入账 -> 解锁。

现在业务提出一个新需求：把它们组合成一个**原子转账操作 `transfer(from, to, amount)`**。灾难立刻降临：

1. **直接顺序调用破坏原子性**：`withdraw(from, 100); deposit(to, 100)` 之间存在时间窗口，其他线程会观测到“总资金凭空少了 100 元”的非法中间态，若中途崩溃更会直接丢钱；
2. **强行在外层同时锁两个账户触发死锁**：线程 1 执行 `transfer(A, B, 100)`（先锁 A 再等 B），线程 2 同时执行 `transfer(B, A, 50)`（先锁 B 再等 A），瞬间触发经典 **AB-BA 死锁**；
3. **按账户 ID 排序加锁破坏封装且无法组合复杂条件**：即使你靠全局排序规则勉强修好了双账户转账，明天产品经理提个新需求：“**先尝试从主账户 A 扣款；若 A 余额不足则改从备用账户 B 扣款；若 A 和 B 都不够，就挂起等待，直到 A 或 B 任意一个入账够钱时立刻原子扣款**”。用 `ReentrantLock` + `Condition` 实现这个需求，锁粒度管理与条件唤醒逻辑会瞬间膨胀成无人敢动的地狱代码。

正如 Simon Peyton Jones 在经典论文 *Composable Memory Transactions* 中一针见血指出的：**显式锁从数学本质上就是不可组合的（Locks do not compose）**。

### 5.2 ZSTM 乐观事务内核源码深度拆解（ZIO 2.1.x）

ZSTM 把数据库领域的 **ACID 事务（原子性 A、一致性 C、隔离性 I，内存内无需持久化 D）**完整引入了 JVM 内存并发，并且采用**乐观并发控制（Optimistic Concurrency Control, OCC）**彻底消灭了加锁与死锁。

在 ZIO 2.1 的 `zio.stm.ZSTM.internal` 包里，支撑整个 STM 引擎运转的核心数据结构精炼到令人惊叹：

1. **`TRef[A]`（事务引用）**：每个可参与事务的内存单元，底层持有两个原子字段：
   - `versioned: AtomicReference[Versioned[A]]`：指向当前最新已提交版本的不可变包装对象 `Versioned(value: A)`。**精妙之处**：ZIO 2 甚至不需要维护一个全局自增版本号来避免整数溢出——每次提交修改时直接 `new Versioned(newValue)`，版本比对直接用 JVM 对象引用相等（`currentVersioned eq entry.expected`），单条指令完成！
   - `todo: AtomicReference[Map[TxnId, Todo]]`：当其他事务读了该 `TRef` 后因为条件不满足执行 `STM.retry` 挂起时，会把自己的唤醒回调登记在这个映射表里。
2. **`Journal`（事务私有读写日志）**：类型本质上是 `scala.collection.mutable.Map[TRef[Any], Entry]`。每个事务执行时都在线程栈/堆上独占一份全新的 `Journal`，完全不与外界共享！其中每条 **`Entry`** 记录着：
   - `tref: TRef[Any]`：对应的事务变量；
   - `expected: Versioned[Any]`：本事务**首次读取**该 `TRef` 时快照到的 `Versioned` 引用（用于提交校验）；
   - `newValue: Any`：本事务在私有日志中写入的新值；
   - `isChanged: Boolean`：是否被本事务修改过；
   - `isNew: Boolean`：是否是本事务内部刚刚 `TRef.make` 新建的（无需版本校验）。
3. **`TExit[E, A]`（事务求值四态结果）**：一个 `ZSTM[R, E, A]` 在私有的 `Journal` 上解释执行完毕后，产出四种可能结果之一：
   - `TExit.Succeed(value: A)`：事务逻辑正常跑完，准备进入提交校验阶段；
   - `TExit.Fail(error: E)`：遇到预期业务错误，**丢弃全部私有写日志（自动回滚）**，将错误 `E` 抛出给外层 `ZIO`；
   - `TExit.Die(defect: Throwable)`：遇到非预期缺陷，回滚并传播 Defect；
   - `TExit.Retry`：事务主动声明“当前状态还不满足执行前提条件，请回滚并挂起等待状态变化”。

下面通过一张完整的 Mermaid 状态流程图，把 `stm.commit` 在 `ZSTM.internal.tryCommit` 内部的全部生命周期一次看透：

```mermaid
flowchart TD
    Start(["调用 stm.commit<br/>进入 ZSTM 事务引擎"]) --> Init["分配新 TxnId<br/>初始化空私有 Journal"]
    Init --> Eval["在私有 Journal 上解释执行 ZSTM 蓝图<br/>(读 TRef 记 expected，写 TRef 仅改 Entry.newValue)"]

    Eval --> ExitSwitch{"检查 TExit 结果"}

    ExitSwitch -->|"TExit.Fail(e) / Die(t)"| AbortErr["直接丢弃 Journal (零成本回滚)<br/>向上层 ZIO 返回 Fail(e) / Die(t)"]

    ExitSwitch -->|"TExit.Succeed(a)"| Validate{"tryCommit 提交校验<br/>遍历 Journal 中所有 Entry:<br/>tref.versioned.get() eq entry.expected ?"}

    Validate -->|"任一 TRef 已被其他事务修改<br/>(版本冲突 Conflict)"| RetryNow["丢弃当前 Journal<br/>无锁立即重跑事务!"]
    RetryNow --> Init

    Validate -->|"全部匹配 (Snapshots Valid!)"| CommitWrite["原子提交:<br/>1. 对所有 isChanged=true 的 TRef 写入 new Versioned(newValue)<br/>2. 收集并清空这些 TRef.todo 上的唤醒回调"]
    CommitWrite --> Wakeup["异步触发所有被收集的 Todo 回调<br/>唤醒正在 STM.retry 挂起的 Fiber"]
    Wakeup --> Done(["返回 ZIO.succeed(a)"])

    ExitSwitch -->|"TExit.Retry (条件不满足)"| ReCheck{"二次校验:<br/>Journal 中被读过的 TRef<br/>是否刚巧已经发生变化?"}
    ReCheck -->|"已变化 (防止 Lost Wakeup!)"| RetryNow
    ReCheck -->|"仍未变化"| Register["构造当前 Fiber 的唤醒回调 Todo<br/>注册到 Journal 中所有被读 TRef.todo"]
    Register --> Suspend["语义挂起当前 Fiber<br/>(零 OS 线程占用、零 CPU 忙等)"]
    Suspend -.->|"未来某事务修改了任意已读 TRef<br/>触发 Todo 唤醒"| Cleanup["从其余 TRef.todo 清理本 TxnId<br/>防止内存泄漏"]
    Cleanup --> Init
```

### 5.3 深入理解 `tryCommit` 原子性与 `STM.retry` 防丢信号机制

细心的底层工程师一定会追问两个极其硬核的并发问题：

**问题一：如果事务修改了 3 个 `TRef`（`t1`, `t2`, `t3`），如何保证提交校验 + 批量写入 `Versioned` 本身是原子的，不会被另一个并发事务读到“改了一半”的撕裂状态？**

在 ZIO 2.1 的 `ZSTM.internal` 中，`tryCommit` 内部通过一个极短的全局 `commitLock`（仅在纯内存指针比对与指针赋值的几十纳秒临界区内短暂持有，绝不包含任何用户业务代码或 I/O）来序列化多 `TRef` 的最终校验与写入动作（而在只读事务或单 `TRef` 快速路径上可以完全绕开写提交）。具体步骤为：
1. 在极短的提交临界区内，先执行 `isValid(journal)`：遍历 `journal` 里所有非新建 `Entry`，检查 `entry.tref.versioned.get() eq entry.expected`；
2. 只要有一个不相等，立刻释放并标记冲突，外层循环丢弃 `journal` 重新执行；
3. 如果全部相等，才统一把所有 `isChanged == true` 的 `entry.tref.versioned.set(new Versioned(entry.newValue))`，并把这些 `TRef` 的 `todo` 列表摘出并清空；
4. 退出极短临界区后，再逐一执行被摘出的 `Todo` 回调去唤醒等待中的 Fiber（避免在临界区内触发回调导致锁膨胀或嵌套）。

**问题二：`STM.retry` 是如何彻底杜绝“忙等（Busy-Waiting）”与“信号丢失（Lost Wakeup）”的？**

这是软件事务内存最令人拍案叫绝的设计：
- **零忙等**：当你在事务中写下 `STM.check(balance >= amount)` 时，如果余额不够，它实际等价于 `if (balance >= amount) STM.unit else STM.retry`。引擎精准知道你在触发 `STM.retry` 之前读取过哪些 `TRef`——它们全都在你的 `Journal` 里！引擎不需要你手写任何 `Condition.signalAll()`，自动把当前 Fiber 订阅到你读取过的每一个 `TRef.todo` 上，然后彻底挂起 Fiber，CPU 占用率为 0%。
- **彻底杜绝 Lost Wakeup**：假设 Fiber A 读完 `balance = 50` 决定 `Retry`，但就在它把回调挂载到 `balance.todo` 之前的那 1 微秒，Fiber B 已经提交了一笔 100 元的存款把 `balance` 改成了 `150` 并唤醒了旧的 `todo`。如果没有二次校验，Fiber A 会挂在已经变成 150 的余额上永久睡死！ZIO 的 `addTodo` 在把回调写入 `TRef.todo` 之后（或在提交锁保护的验证窗口内）会再次检查 `isValid(journal)`：只要发现任意一个读过的 `TRef` 版本已经变了，立刻撤销挂起并重跑事务！
- **中断清理**：如果挂起在 `STM.retry` 上的 Fiber 外层触发了 `timeout(5.seconds)` 被中断，ZSTM 的中断钩子会自动拿着 `TxnId` 遍历它注册过的所有 `TRef.todo` 执行摘除，零内存泄漏。

### 5.4 `orElse` 的代数魔法：组合两个可能阻塞的事务

`ZSTM` 的另一个杀手级特性是 **`txnA orElse txnB`**。它与传统 `catchAll` 有着本质区别：
- 如果 `txnA` 返回业务错误 `STM.fail(err)`，`orElse` 会**原样传播该业务错误**（不会吞错）；
- 只有当 `txnA` 触发 **`STM.retry`**（说明条件暂未满足）时，`orElse` 会**干净回滚 `txnA` 的所有临时写入**，保留 `txnA` 的读集合，转而执行 `txnB`；
- 如果 `txnB` 成功，则整段事务以 `txnB` 的结果原子提交；
- 如果 `txnB` 也触发了 `STM.retry`，引擎会把 **`txnA` 和 `txnB` 双方读取过的所有 `TRef` 的并集**全部合并订阅！此后只要 `txnA` 或 `txnB` 依赖的**任意一个状态发生变化**，整个组合事务就会瞬间被唤醒重新尝试！

用传统锁写一个“先尝试从队列 A 取任务，队列 A 为空就从队列 B 取，两个都空就同时监听 A 和 B，谁先来消息立刻消费谁且零死锁”的程序极其痛苦；而在 ZSTM 里，它只需要 **7 个字符**：

```scala
val nextTask: STM[Nothing, Task] = queueA.take orElse queueB.take
```

---

## 6 ZSTM 并发容器全家桶与双实战工程落地

除了基础的 `TRef[A]`，ZIO 2 内置了一整套可直接在同一事务里无缝组合的事务型数据结构：

- **`TMap[K, V]`**：细粒度哈希分桶事务字典。底层是一个 `TRef[TArray[List[(K, V)]]]`，每个哈希桶是独立的 `TRef`！这意味着并发修改不同 Key 落入不同桶时**几乎零冲突**，彻底避免了把整个大 `Map` 塞进单个 `TRef[Map[K, V]]` 导致的全局写冲突风暴；
- **`TSet[A]`**：基于 `TMap[A, Unit]` 实现的事务集合；
- **`TQueue[A]`**：事务型有界/无界队列（`bounded` 队满时自动触发 `STM.retry`，队空 `take` 也自动 `STM.retry`，可与任意 `TRef`/`TMap` 放入同一个原子事务中！）；
- **`TPriorityQueue[A]`**：事务型优先级队列；
- **`TSemaphore`**：事务型信号量（`acquireN` 许可不足时自动 `STM.retry`，可与其他资源配额原子捆绑抢占！）；
- **`TReentrantLock`**：支持写锁/读锁升级与可重入语义的事务锁。

### 6.1 实战一：零死锁多账户原子转账 + 主备扣款自动降级

下面的 Scala 3 代码完整实现了零死锁银行账本核心：支持任意方向并发对冲转账（`A -> B` 与 `B -> A` 万级并发零死锁）、阻塞等待到账扣款，以及基于 `orElse` 的主备账户原子降级扣款：

```scala
import zio.*
import zio.stm.*

enum LedgerError:
  case AccountNotFound(id: String)
  case InvalidAmount(amount: BigDecimal)
  case InsufficientFunds(id: String, required: BigDecimal, actual: BigDecimal)
  case WaitPaymentTimeout(timeout: Duration)

final class TransactionalLedger private (
  // 使用细粒度分桶 TMap 存储账户余额，避免单点 TRef 冲突瓶颈
  balances: TMap[String, BigDecimal]
):
  private def debitOrFail(acc: String, amount: BigDecimal): STM[LedgerError, Unit] =
    for
      _   <- STM.fail(LedgerError.InvalidAmount(amount)).when(amount <= 0)
      bal <- balances.get(acc).someOrFail(LedgerError.AccountNotFound(acc))
      _   <- STM.fail(LedgerError.InsufficientFunds(acc, amount, bal)).when(bal < amount)
      _   <- balances.put(acc, bal - amount)
    yield ()

  /** 余额不足时不直接报错，而是触发 STM.retry 语义挂起等待资金入账 */
  private def debitWhenAvailable(acc: String, amount: BigDecimal): STM[LedgerError, Unit] =
    for
      _   <- STM.fail(LedgerError.InvalidAmount(amount)).when(amount <= 0)
      bal <- balances.get(acc).someOrFail(LedgerError.AccountNotFound(acc))
      _   <- STM.check(bal >= amount) // 余额不足 -> TExit.Retry，自动监听该桶 TRef
      _   <- balances.put(acc, bal - amount)
    yield ()

  private def credit(acc: String, amount: BigDecimal): STM[LedgerError, Unit] =
    for
      bal <- balances.get(acc).someOrFail(LedgerError.AccountNotFound(acc))
      _   <- balances.put(acc, bal + amount)
    yield ()

  /** 零死锁原子转账：即使万级 Fiber 同时对冲 A->B 与 B->A 也绝无死锁 */
  def transfer(from: String, to: String, amount: BigDecimal): IO[LedgerError, Unit] =
    if from == to then ZIO.unit
    else (debitOrFail(from, amount) *> credit(to, amount)).commit

  /**
   * 代数可组合的终极威力：
   * 1. 优先尝试从主账户扣款并入账商户；
   * 2. 主账户余额不足时，零残余回滚并立即尝试备用账户；
   * 3. 若主备账户都不足，则同时监听主备两个账户，谁先到账立刻原子扣谁；
   * 4. 若在 maxWait 内仍未到账，优雅超时中断并自动清理 todo 订阅！
   */
  def payWithFallbackOrWait(
    primary: String,
    backup: String,
    merchant: String,
    amount: BigDecimal,
    maxWait: Duration
  ): IO[LedgerError, String] =
    val tryPrimary = (debitWhenAvailable(primary, amount) *> credit(merchant, amount)).as(primary)
    val tryBackup  = (debitWhenAvailable(backup, amount) *> credit(merchant, amount)).as(backup)

    (tryPrimary orElse tryBackup).commit
      .timeoutFail(LedgerError.WaitPaymentTimeout(maxWait))(maxWait)

  def deposit(acc: String, amount: BigDecimal): IO[LedgerError, Unit] =
    (STM.fail(LedgerError.InvalidAmount(amount)).when(amount <= 0) *> credit(acc, amount)).commit

object TransactionalLedger:
  def make(initialAccounts: (String, BigDecimal)*): UIO[TransactionalLedger] =
    TMap.make(initialAccounts*).commit.map(TransactionalLedger(_))
```

### 6.2 实战二：多维资源配额原子抢占调度器（`TMap` + `TSemaphore` + `TQueue`）

在大数据调度平台或 AI 推理集群控制面中，提交一个计算作业往往需要**同时原子抢占多个维度的资源**：
1. 对应租户的 CPU 配额够用（`tenantCpu: TMap[String, Int]`）；
2. 对应租户的 GPU 配额够用（`tenantGpu: TMap[String, Int]`）；
3. 集群全局并发槽位够用（`globalSlots: TSemaphore`）；
4. 待调度任务队列未满，能立刻将作业入队（`readyQueue: TQueue[JobSpec]`）。

如果用传统锁依次申请这四类资源，一旦第 3 步失败或第 4 步队满，你必须手写极其脆弱的逆向补偿逻辑，极易在异常分支漏还配额造成“资源幽灵泄漏”。而在 ZSTM 中，这四个完全不同的并发容器可以无缝拼进**同一个原子事务**——要么四项同时扣减并成功入队，要么零副作用挂起等待任意资源释放：

```scala
import zio.*
import zio.stm.*

final case class JobSpec(jobId: String, tenant: String, cpu: Int, gpu: Int)

enum SchedulerError:
  case UnknownTenant(tenant: String)
  case AllocationTimeout(jobId: String)

final class ResourceScheduler private (
  tenantCpu: TMap[String, Int],
  tenantGpu: TMap[String, Int],
  globalSlots: TSemaphore,
  readyQueue: TQueue[JobSpec]
):
  /**
   * 原子抢占 4 维资源并入队：
   * 只要 CPU / GPU / 全局槽位 / 队列容量任意一项不足，自动整体回滚并语义挂起；
   * 一旦任一作业结束归还资源，立刻唤醒等待作业重新原子抢占！
   */
  def submitAndReserve(job: JobSpec, waitTimeout: Duration): IO[SchedulerError, Unit] =
    val reserveTxn: STM[SchedulerError, Unit] =
      for
        availCpu <- tenantCpu.get(job.tenant).someOrFail(SchedulerError.UnknownTenant(job.tenant))
        availGpu <- tenantGpu.get(job.tenant).someOrFail(SchedulerError.UnknownTenant(job.tenant))
        _        <- STM.check(availCpu >= job.cpu && availGpu >= job.gpu)
        _        <- globalSlots.acquire // 槽位不足时内部自动调用 STM.retry
        _        <- tenantCpu.put(job.tenant, availCpu - job.cpu)
        _        <- tenantGpu.put(job.tenant, availGpu - job.gpu)
        _        <- readyQueue.offer(job) // 队满时内部自动调用 STM.retry，前面扣减全部自动回滚！
      yield ()

    reserveTxn.commit
      .timeoutFail(SchedulerError.AllocationTimeout(job.jobId))(waitTimeout)

  /** 作业执行完毕（无论成功、失败还是被取消），原子归还全部资源，自动唤醒等待队列 */
  def releaseResources(job: JobSpec): UIO[Unit] =
    (for
      _ <- tenantCpu.merge(job.tenant, job.cpu)(_ + _)
      _ <- tenantGpu.merge(job.tenant, job.gpu)(_ + _)
      _ <- globalSlots.release
    yield ()).commit

  def takeNextJob: UIO[JobSpec] =
    readyQueue.take.commit

object ResourceScheduler:
  def make(
    initialCpu: Map[String, Int],
    initialGpu: Map[String, Int],
    maxGlobalJobs: Long,
    queueCapacity: Int
  ): UIO[ResourceScheduler] =
    (for
      cpuMap <- TMap.fromIterable(initialCpu)
      gpuMap <- TMap.fromIterable(initialGpu)
      slots  <- TSemaphore.make(maxGlobalJobs)
      queue  <- TQueue.bounded[JobSpec](queueCapacity)
    yield ResourceScheduler(cpuMap, gpuMap, slots, queue)).commit
```

仔细品味 `submitAndReserve` 里那行 `readyQueue.offer(job)`：如果前面的 `tenantCpu`、`tenantGpu` 和 `globalSlots` 都已经扣减，但此时 `readyQueue` 恰好满了，`offer` 会抛出 `TExit.Retry`，前面的三项扣减全都在私有 `Journal` 里被零成本瞬间回滚，绝不存在半扣减状态，也不需要一行 `try-catch` 回滚补偿代码！

---

## 7 诚实剖析 ZSTM 的性能边界与生产避坑指南

任何脱离性能边界谈架构银弹的文章都是不负责任的。ZSTM 虽然彻底消灭了死锁并带来了无与伦比的可组合性，但它绝不是免费的午餐。在将它投入核心交易或高吞吐网关之前，必须正视它的 **4 大真实性能边界与工程反模式**：

### 7.1 基准开销直觉：`Ref` vs `ZSTM`

| 指标维度 | `Ref[A]` | `ZSTM`（2~5 个 `TRef` 无冲突） | `ZSTM`（高争用长事务） |
| --- | --- | --- | --- |
| **堆分配开销** | 极低（仅新状态对象） | 中等（每次提交分配 `Journal` 哈希表、`Entry`、`Versioned`、`TxnId`） | 高（每次冲突重跑都重新分配 `Journal` 与临时对象，增大 Young GC 压力） |
| **无竞争单次耗时量级** | ~15–40 ns | ~300 ns – 2 µs | 随冲突重试次数呈非线性放大 |
| **全局提交同步点** | 无（单原子变量 CAS） | 极短内存指针校验与切换 | 高频多核写争用下吞吐明显低于细粒度无锁结构 |

**黄金选型律**：只要一个操作只涉及**单一独立状态变量**（且不需要 `STM.retry` 条件等待），永远首选无锁 **`Ref[A]`**；只有当你需要**跨多个变量保持原子不变量**或需要 **`STM.retry` / `orElse` 声明式条件组合**时，才请出 ZSTM。

### 7.2 边界一：高争用长事务引发活锁（Livelock / Starvation）

由于 ZSTM 是乐观并发控制，如果一个长统计事务 `auditAll` 需要扫描 `TMap` 里的 5,000 个高频变更账户求总余额，而同时每秒有 50,000 个短小的两账户转账事务在提交，那么 `auditAll` 每次跑到第 4,000 个账户时，第 1 个账户的版本号早已被短事务改掉了！结果 `auditAll` 会不断提交失败、不断回滚重试、CPU 飙升到 100% 却永远无法提交——这就是经典的 **STM 活锁（Livelock）**。

**工业化解法**：
1. **绝不把全局大集合塞进单个 `TRef[Map[K, V]]`**，务必使用内置分桶的 **`TMap[K, V]`** 把冲突面打散到桶级别；
2. **切分大事务与统计读**：严禁在高频写事务的 `TMap` 上跑全表强一致长扫描；统计汇总应当采用**异步事件流（`Queue`/`Hub`）维护只读近似视图**，或者用分片计数器（`TArray[Long]`）写入、低频聚合读；
3. **热点单字段去中心化**：如果所有事务都要累加同一个 `globalSeq: TRef[Long]`，那所有事务都会在这一行上串行冲突！把非强事务依赖的自增 ID 改为外部 `AtomicLong` 或无锁 `Ref` 生成后再传入事务。

### 7.3 边界二：严禁在 `ZSTM` 内部执行任何不可回滚的外部副作用

初学者最容易犯的致命错误，是在 `STM.succeed { ... }` 里塞进副作用代码：

```scala
// 灾难反模式！绝对禁止！
val brokenTxn: STM[Nothing, Unit] =
  for
    bal <- account.get
    _   <- account.set(bal - 100)
    // 如果本事务在 commit 阶段因冲突重试了 4 次，下面这行会被真实执行 4 次！
    _   <- STM.succeed(println("扣款成功，准备发送短信"))
    _   <- STM.succeed(externalMetricsCounter.incrementAndGet())
  yield ()
```

编译器只阻止了你在 `ZSTM` 里直接 `flatMap` 一个 `ZIO`（因为类型不同），但它无法阻止你把不纯的 Scala 语句塞进 `STM.succeed(...)`。一旦发生冲突重试或 `STM.retry` 回滚，内存里的 `TRef` 回滚了，但发出去的短信、打印的日志、修改的外部变量**永远无法回滚**！

**铁律**：`ZSTM` 内部只做**纯内存状态演算**，把需要执行的外部动作封装成不可变事件（`DomainEvent`）作为返回值带出 `.commit`，在外部 `ZIO` 层执行 I/O：

```scala
// 正确模式：事务内纯演算返回事件，事务成功提交后再执行外部 I/O
val safeWorkflow: IO[LedgerError, Unit] =
  computeAndMutateInSTM.commit.flatMap { domainEvent =>
    ZIO.logInfo(s"账本事务已提交: $domainEvent") *>
      notificationClient.sendSms(domainEvent)
  }
```

### 7.4 边界三：警惕 `STM.retry` 的“惊群唤醒（Thundering Herd）”

如果 2,000 个 Fiber 都在 `STM.retry` 上监听同一个 `TRef`（例如一个共享的全局令牌余额），当余额增加 1 个单位时，`tryCommit` 会把挂载在这个 `TRef.todo` 上的全部 2,000 个 Fiber **同时唤醒**！结果只有 1 个幸运儿抢到了这 1 个单位，其余 1,999 个 Fiber 冲突重跑完后再次集体挂起，造成严重的 CPU 尖峰抖动。

**工程化解法**：对于多消费者争抢同一种同质资源的场景，优先使用 **`TQueue`** 或 **`Semaphore`**（内部维护有序 FIFO 唤醒，每次释放 1 个许可只精准唤醒队头的 1 个 Fiber），而不是让数千个 Fiber 直接在同一个 `TRef` 上盲目 `STM.check`。

---

## 小结

第四篇我们彻底打通了 ZIO 2 的内存并发原语内核与边界选型：
- **单点无锁用 `Ref[A]`**：依托 `AtomicReference` CAS 自旋实现纳秒级读写，死守“纯计算、不可变、轻量级”三条铁律；
- **带异步 I/O 的单点串行用 `Ref.Synchronized[A]`**：用异步 `Semaphore(1)` 避免阻塞 OS 线程，同时严防自重入与交叉嵌套死锁；
- **一次性握手与并发去重用 `Promise[E, A]`**：结合 `Ref` 与 `uninterruptibleMask` 构建出零击穿、抗超时连坐的 Singleflight 引擎；
- **单播削峰用 `Queue`、零拷贝广播用 `Hub`、纤程并发控流用 `Semaphore`**：优先采用 2 的幂次有界容量，明确背压策略并隔离慢消费者；
- **跨多状态原子不变量与零死锁条件组合用 `ZSTM`**：吃透 `Journal`、`Versioned` 快照引用校验与 `TRef.todo` 零忙等挂起唤醒内核，同时敬畏高争用长事务活锁与副作用红线。

当并发处理的对象不再是零散的内存状态，而是源源不断涌入的 50GB 大文件、千万行数据库游标或百万级实时事件流时，如何用恒定内存实现端到端背压、零装箱批处理与断点自愈？下一篇我们进入[第五篇：ZStream 拉模式背压流内核——Chunk 批处理、ZPipeline、窗口聚合与故障恢复](/2026/12/15/zio-5-zstream-backpressure-and-pipelines/)。
