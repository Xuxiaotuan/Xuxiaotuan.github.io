---
layout: page
title: "Scala 2.13 与 Scala 3 深入解析（六篇全集）"
description: "系统讲解 Scala 核心语言范式与 Scala 2.13 vs Scala 3 底层演进对照：OOP+FP 哲学、DOT/TASTy、ADT 与 enum/Union/Opaque、函数式与集合内核、型变与 Match Types、implicit 到 given/using/extension/derives、Future/Quoted 宏与生产迁移。"
permalink: /scala-series/
last_modified_at: 2026-12-15
mermaid: true
math: true
---

学 Scala 时最容易遇到的困惑是：**网上大量生产代码和经典大数据/分布式框架（Spark、Flink、Apache Pekko、Kafka 早期模块）仍是 Scala 2.13，而官方文档与新一代工程已经全面迈向 Scala 3（Dotty）**——光看一套版本，读另一套代码就像看外语。

本系列六篇专栏把 **Scala 核心语言范式** 与 **Scala 2.13 vs Scala 3 逐项底层演进对照** 拧成一股绳：每章都从语言设计动机讲起，附带同逻辑的 **Scala 2 / Scala 3 并排代码对照**、JVM 字节码与编译器真相，以及真实工程迁移避坑清单。

---

## 全系列知识路线图

```mermaid
flowchart LR
    P1["01. 语言哲学与语法演进<br/>OOP+FP / 缩进语法 / DOT & TASTy"]
    P2["02. ADT 与模式匹配<br/>sealed trait vs enum / Union / Opaque"]
    P3["03. 函数式与集合内核<br/>@tailrec / 集合架构 / for 脱糖 / Eta"]
    P4["04. 类型系统与多态<br/>型变 / 路径依赖 / Type Lambda / Trait 参数"]
    P5["05. 上下文抽象大重构<br/>implicit vs given / using / extension / derives"]
    P6["06. 并发、元编程与迁移<br/>Future / Scala 3 宏 / 2.13↔3 二进制互操作"]

    P1 --> P2 --> P3 --> P4 --> P5 --> P6
```

---

## 六篇目录与 Scala 2 vs Scala 3 核心差异索引

| 篇目 | 核心知识点 | Scala 2.13 vs Scala 3 重点对比 |
| --- | --- | --- |
| **[第一篇：Scala 语言哲学与语法演进——从 2.13 到 Scala 3 的底层变革](/2026/12/15/scala-1-philosophy-and-syntax/)** | OOP + FP 融合、表达式导向、不可变优先、JVM 编译产物 | 大括号 vs 可选缩进、`package object` vs 顶层定义、`extends App` vs `@main`、传统字节码 vs **DOT 演算 + TASTy** |
| **[第二篇：代数数据类型（ADT）与模式匹配——从 `sealed trait` 到 `enum` 与零开销类型](/2026/12/15/scala-2-adt-and-pattern-matching/)** | 积类型/和类型、穷尽性检查、`Option / Either / Try` | `sealed trait` vs **`enum`**、`Either` 嵌套 vs **Union (`A \| B`) / Intersection (`A & B`)**、`AnyVal` vs **Opaque Type** |
| **[第三篇：函数式编程与现代集合库——高阶函数、尾递归、`for` 推导与集合性能](/2026/12/15/scala-3-fp-and-collections/)** | 高阶函数、柯里化、By-Name、`@tailrec`、2.13 不可变集合底层 | 手动 `foo _` vs 自动 Eta-expansion、`Stream` → `LazyList`、**多态函数类型**与**上下文函数 (`?=>`)** |
| **[第四篇：Scala 类型系统深潜——型变、边界、路径依赖、Type Lambda 与 Match Types](/2026/12/15/scala-4-type-system-and-variance/)** | 协变 `+A` / 逆变 `-A`、上下界、抽象类型成员、路径依赖 | 匿名结构投影 vs 原生 **`[X] =>> F[X]`**、早初始化 vs **Trait 参数**、**Match Types** 与 `open / inline` |
| **[第五篇：上下文抽象大重构——告别 `implicit` 魔法，拥抱 `given / using / extension`](/2026/12/15/scala-5-implicits-to-given-using/)** | Type Class（类型类）设计模式、特设多态、隐式解析作用域 | `implicit` 一词多义 vs **`given` / `using` / `extension` / `Conversion`** 正交拆分、`summon` 与 **`derives` 自动派生** |
| **[第六篇：并发、元编程宏与生产工程迁移——`Future`、Quoted 宏与 2.13 ↔ 3 互操作](/2026/12/15/scala-6-concurrency-macros-migration/)** | `Future` 并发陷阱、阻塞隔离、编译期元编程与跨版本构建 | `scala.reflect` 黑盒宏 vs **`inline` + `'{}`/`${}` Quoted 宏**、**TASTy 双向二进制兼容**与 `-rewrite` 迁移实战 |

---

## 与站内 Apache Pekko 专栏的完整学习路径

这套 **6 篇 Scala 2/3 深入解析** 与站内三套 Apache Pekko 专栏共同构成 **24 篇 JVM 并发与分布式数据系统知识体系**：

1. **语言地基**：先通读本专栏 **6 篇 Scala 2.13 vs Scala 3 深入解析**，打通 ADT、不可变集合、型变、上下文抽象（`implicit` / `given`）与并发底层；
2. **分布式框架原理**：进入[《Apache Pekko 原理与架构（8 篇）》](/pekko-internals-series/)，建立 Actor、Artery、Cluster/SBR、Sharding/CRDT、Persistence 与 Streams 完整心智模型；
3. **生产源码实战**：跟着[《用生产级 CDC 项目学透 Apache Pekko（5 篇实战教材）》](/pekko-practice-series/) 逐章对照 `pekko-reference` 源码与单测跑通真实工程；
4. **存储引擎与压测对决**：精读[《Pekko CDC 内核剖析（5 篇）》](/pekko-cdc-series/)，看 Pekko-Native CDC v2 如何在万表复制与 Flink CDC 深度对撞中演进。

> 仓库原始文档同步归档于 [`Xuxiaotuan/pekko-reference` (`a6888c8`)](https://github.com/Xuxiaotuan/pekko-reference/blob/a6888c8/docs/zh/scala-guide/README.md)。
