---
layout: page
title: "从零设计生产级 Agent Harness：Aegis 内核剖析（九篇全集）"
description: "以开源 Scala 3 + ZIO 2 智能体运行时 Aegis (v6.3.0) 为实机源码锚点，用「一封可能重复发送的日报」贯穿九篇长文，系统推导运行时边界、纯事件重放、Fiber 取消与沙箱孤儿回收、CommitUnknown 幂等边界、热/冷双路径审批与单调守卫、上下文压缩血缘撤销、多 Agent 原子并发预算、OpenAI-Style 自进化闭环评测与 Synapse 非线性思考地图。"
permalink: /aegis-series/
last_modified_at: 2027-01-02
mermaid: true
math: true
---

这是一套面向生产工程的 **AI Agent Harness（智能体运行时底座）设计方法论与内核源码剖析九篇长文专栏**。

大模型能力的飞跃让很多团队误以为「写个 ReAct 循环 + 挂十个工具」就能把智能体推上生产。但只要把一个看似简单的真实业务——**每天早上八点自动采集、核验、审批并投递一封技术日报**——放到网络抖动、进程重启、并发子任务与用户中途撤销规则的真实环境里，你会发现：**即使把大模型替换成一个零幻觉的完美函数，重复发信、僵尸容器、TOCTOU 越权、旧记忆复活与并发超支照样会悉数爆发。**

本专栏以自研生产级运行时 **[Aegis (`aegis-zio`, Scala 3.3.7 + ZIO 2.1.16, `v6.3.0`)](https://github.com/Xuxiaotuan/aegis-zio)** 为真实源码与回归测试锚点，沿「一封日报」走完生产级 Agent Harness 必须回答的九个核心工程决策。

---

## 全系列知识架构图

```mermaid
flowchart TB
    subgraph L1["第一层：执行边界与状态确定性"]
        P1["01. 运行时边界<br/>Propose / Decide / Execute 三刀切分 · 十模块 ZLayer DAG"]
        P2["02. 纯状态重放<br/>AgentStateMachine · DSH 失败隔离 · (session_id, seq) 乐观锁"]
    end

    subgraph L2["第二层：并发取消与外部副作用边界"]
        P3["03. Fiber 取消与沙箱隔离<br/>foreachPar 故障隔离 · OpenSandbox acquireRelease & Orphan Reaper"]
        P4["04. 提交结果未知 (CommitUnknown)<br/>RFC 5321 DATA 窗口 · 协议阶段翻译 · 业务键 vs 尝试号"]
    end

    subgraph L3["第三层：人类授权、记忆血缘与成本治理"]
        P5["05. 审批、风控与制品冻结<br/>TOCTOU 防护 · L1->L2 语义升级 · 热/冷恢复 · Monotonic Guards"]
        P6["06. 上下文压缩与记忆撤销<br/>ContextCompacted 派生血缘 · 版本门控 CAS · 扫描完整性"]
        P7["07. 多 Agent 并发预算<br/>C + H + q <= B 预留演算 · PostgreSQL 原子累加 · 分层路由"]
    end

    subgraph L4["第四层：反作弊自主进化、反馈闭环与非线性交互"]
        P8["08. 自主进化与评测门禁 (v6.3.0)<br/>HermesEvalGate · 人工纠偏 Diff · 永久错题回归库 · 聚类分流 · L5 PR"]
        P9["09. Aegis Synapse 思考地图 (v6.2.1)<br/>只读事件投影 · forkedAtSeq 切片 · :sub: 委托边 · 零 KV-Cache 破坏"]
    end

    L1 --> L2 --> L3 --> L4
```

---

## 九篇总目录与核心源码映射

| 篇目 | 核心定位 | 对应 Aegis v6.3.0 真实源码与核心机制 |
| --- | --- | --- |
| **[第一篇：一封日报为什么需要 Agent Harness？](/2026/12/31/aegis-1-runtime/)** | 运行时边界与模块依赖方向 | `build.sbt` 十模块无环 DAG、`AegisMain.scala` `ZLayer.make` 编译期装配、何时不该用 Agent Loop |
| **[第二篇：用 Scala 3 写一个不会重发邮件的状态机](/2026/12/31/aegis-2-replay/)** | 事件溯源、纯重放与乐观锁 | `AgentStateMachine.scala`、`EventMigrator.scala`、`JdbcEventStoreOps.scala`、DSH 失败隔离与白盒证据 |
| **[第三篇：ZIO Fiber 已中断，为什么远端任务还在跑？](/2026/12/31/aegis-3-scope/)** | 并发隔离、最小作用域与孤儿回收 | `OpenSandboxManager.scala`、`WarmSandboxPool.scala`、`TeamToolDecorator`、`sandbox_leases` 孤儿清理 |
| **[第四篇：SMTP 超时之后，为什么不能直接 retry？](/2026/12/31/aegis-4-unknown/)** | 外部副作用未知态与幂等键 | `EmailImapSmtpOps.scala`、`ToolOutcome`、`ToolExecutionEvidence`、`OutputBounds(32KB)` 与故障注入 |
| **[第五篇：用户批准的是哪一版日报？](/2026/12/31/aegis-5-approval/)** | TOCTOU、语义风控与热/冷审批 | `ToolPipelineLive`、`SemanticRiskScorer`、`ApprovalServiceLive`、`JdbcGovernanceOps`、`MonotonicGuard` |
| **[第六篇：删掉的订阅偏好，为什么又从摘要里回来了？](/2026/12/31/aegis-6-context/)** | 派生数据血缘与版本门控 CAS | `AgentLoopHelpers.scala` (`ContextCompacted` / `filterSchemasForStep`)、`KnowledgeBaseService`、`ProjectWorkspaceService` |
| **[第七篇：三个子 Agent，怎么花掉同一笔预算？](/2026/12/31/aegis-7-budget/)** | 并发预留账本与分层成本路由 | `TenantBudgetServiceLive`、`JdbcGovernanceOps.incrementUsage`、`ModelPricing`、`LocalDeciderService` (L0) |
| **[第八篇：一次自主进化，怎样证明它不是学会了考试？](/2026/12/31/aegis-8-eval/)** | 纠偏 Diff、永久回归库、聚类分流与 L5 PR | `HermesEvalGate.scala`、`EvolutionFeedbackLoop.scala`、`TrueEvolutionEngine.scala`、PR `#9`/`#10` |
| **[第九篇：从线性对话到非线性思考地图（Aegis Synapse）](/2027/01/02/aegis-9-synapse/)** | 只读事件投影、精确分叉切片与 DAG 画布 | `SynapseRoutes.scala`、`06-synapse-map.js`、`forkedAtSeq` 切片、`:sub:` 子树投影与内联流式分支 |

---

## 生产实机界面一览（Aegis `v6.3.0` on K8s）

![Aegis v6.3.0 双源进化战报与安全守卫面板](/assets/images/aegis/aegis-v63-evolution.png)

![Aegis Synapse 非线性思考地图与分支画布](/assets/images/aegis/aegis-v62-synapse.png)

---

## 与本仓其他专栏的联动阅读路线

1. **函数式并发底座**：本专栏第 2、3、5、7 篇大量运用了 ZIO 2 的 `ZLayer`、`Scope`、`Promise`、`Ref` 与协作式中断原语，配合[《ZIO 2 原理与函数式并发（六篇全集）》](/zio-series/)阅读可将类型签名背后的运行机制完全打通；
2. **分布式一致性方法论**：第 2、4、6、7 篇讨论的乐观锁、`CommitUnknown`、物化派生视图与背压限流，与数据基础设施共享同一套第一性原理，推荐对照阅读[《分布式数据系统工程（五篇架构总纲）》](/distributed-systems-series/)；
3. **源码与测试基准**：全系列引用的类路径与测试断言均对应 **[`Xuxiaotuan/aegis-zio` (`v6.3.0` @ `6a9e680`)](https://github.com/Xuxiaotuan/aegis-zio/tree/6a9e680)**（Scala 3.3.7 · ZIO 2.1.16 · 137 个自动化单测与回归用例全绿）。
