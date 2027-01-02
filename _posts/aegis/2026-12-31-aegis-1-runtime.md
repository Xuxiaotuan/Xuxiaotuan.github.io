---
layout: post
title: "Aegis 内核剖析（一）：一封日报为什么需要 Agent Harness？"
description: "从一封早上八点显示已发送却重复投递的日报事故切入，通过抽离大模型做反事实实验，拆解生产级 Agent Harness 必须掌控的三层边界（Propose / Decide / Execute）、Aegis v6.1 十模块 ZIO 2 依赖图，以及何时根本不该引入 Agent Loop 的架构裁决。"
permalink: "/2026/12/31/aegis-1-runtime/"
keywords: Aegis, Agent Harness, AI Agent, ZIO 2, Scala 3, 分布式系统, 运行时边界, 架构设计
categories: [AI, ZIO]
tags: [Aegis, Agent Harness, Scala 3, ZIO 2, 架构设计]
mermaid: true
math: true
last_modified_at: 2027-01-02
---

早上八点整，工作台聊天窗口弹出一行绿色提示：「今日技术日报已发送」。你切到邮箱，收件箱空空如也。你皱着眉点了一下重试——五分钟后，两封内容一模一样的邮件先后躺进了收件箱。

面对这类事故，绝大多数团队的第一反应是打开 Prompt 编辑器，在系统提示词末尾补上一句加粗警告：「**发送前必须确认邮箱未重复投递，严禁编造发送成功！**」

但在动提示词之前，先做一个分布式系统工程师最常用的**反事实剥离实验**：把大模型彻底替换成一个永远正确、零幻觉的确定性函数 `oracle()`，它永远输出完美无瑕的今日日报正文与唯一收件人地址。**上面的重复投递与假成功事故还会发生吗？**

答案是**必然还会发生**。只要邮件服务器可能在接收正文后、客户端收到 `250 OK` 确认前断开 TCP 连接，客户端本地就无法区分「对方已接管投递」还是「连接在落盘前中断」；只要定时触发器与人工重试之间没有共享的幂等账本，再聪明的大模型也看不见网络另一端的状态。

**拿掉大模型，问题依然成立——这就是切分 AI 应用与生产级 Agent Harness（智能体运行时底座）最锋利的一刀。**

本系列共九篇，以开源生产级运行时 **[Aegis (`aegis-zio`, Scala 3.3.7 + ZIO 2.1.16, `v6.3.0`)](https://github.com/Xuxiaotuan/aegis-zio/tree/6a9e680)** 为实机代码锚点，用「一封可能重复发送的日报」贯穿始终，系统推导从零设计一个生产级 Agent Harness 必须回答的九个核心工程问题：运行时边界、纯状态重放、Fiber 取消与沙箱隔离、外部提交未知态、审批与制品冻结、上下文压缩与记忆撤销、多 Agent 并发预算、反作弊自主进化闭环，以及基于事件溯源投影的 Synapse 非线性思考地图。

> **本篇工程不变量速览**
> 1. **反事实试纸**：拿掉大模型换成零幻觉函数后依然会发生的故障，必须由确定性运行时（而非 Prompt）承担；
> 2. **三刀边界**：把「认知提案（Propose）」「策略授权（Decide）」「副作用与证据（Execute）」彻底解耦，禁止模型口头宣布成功；
> 3. **依赖方向铁律**：`domain` 零外部依赖、`kernel` 只见抽象 Seam、具体适配器和网关全部向内依赖，并用 `ZLayer` 在编译期锁死。

---

## 1 给自然语言需求写一句「可以判错」的工程规约

很多 Agent 项目失控，源于需求从一开始就只存在于自然语言里，没有可证伪的终态定义。先把「每天给我发一封日报」改写成一条可以写进断言里的系统规约：

> 按订阅者时区，在每个工作日的指定时间窗口内，向指定信封收件人集合**至多提交一次**当日不可变版本日报；当任一必选信源缺失或校验失败时，**严禁提交外部投递**，仅归档为可审阅草稿并标注缺口明细。

注意两个刻意收窄的词：
1. **「提交（Submitted）」而非「送达（Delivered）」**：SMTP 客户端能拿到的权威证据止步于邮件中继服务器对 `DATA` 结束符返回的 `250 OK`（入队确认），它无法证明邮件没有进入收件人的垃圾箱。如果业务承诺的是「送达」，运行时就必须接入退信回调（Bounce Webhook）或 DSN 回执，而不是让模型在聊天框里口头宣布「对方已收到」。
2. **「至多一次（At-Most-Once）或受控对账」**：一封自然语言指令里其实混合了**三种性质截然不同的决策**，它们在容错语义上根本不能揉进同一个黑盒：

| 决策类型 | 代表问题 | 适合谁来做 | 失效时的真实根因 |
| --- | --- | --- | --- |
| **认知与编排（Propose）** | 哪几条动态值得入选？两篇报道口径冲突该查哪份 Release Notes？ | LLM（模型判断） | 信息不全、上下文噪声、推理能力上限 |
| **策略与授权（Decide）** | 今天允不允许发？收件人是否越权？当前预算和审批是否有效？ | 确定性运行时（Policy + Guard） | 规则漂移、把安全门禁外包给了 Prompt |
| **副作用与证据（Execute）** | 刚才 SMTP 到底有没有接受第 7 版附件？远端容器是否已销毁？ | 外部适配器 + 账本（Adapter + Ledger） | 网络分区、进程崩溃、提交结果未知 |

把这三类决策全部塞进一段系统提示词里，最致命的灾区永远是第三类：**模型只看得见自己上一轮写出的「准备发送」文本，却看不见也无法伪造外部世界真实落盘的回执。**

---

## 2 把「宣布成功」的权力从模型手里收回来

把上面三类决策映射成数据流，生产级 Agent Harness 的第一条铁律浮现出来：**模型负责提出候选计划，运行时负责裁决与落盘，用户可见的系统状态必须由权威证据投影生成，而绝不能由模型口头宣告。**

```mermaid
flowchart LR
    S["定时触发<br/>PersonalScheduleService"] --> R["读取订阅与当日事件流<br/>SessionEventStore"]
    R --> M["模型生成候选稿<br/>AgentLoopLive (Propose)"]
    M --> G{"策略 + 语义风控 + 审批<br/>ToolPipelineLive (Decide)"}
    G -->|"缺源 / 拒绝 / 降级"| D["归档草稿 + 标注缺口<br/>Zero Side-Effect"]
    G -->|"授权且通过单调守卫"| T["提交不可变冻结版本<br/>EmailImapSmtpOps (Execute)"]
    T --> E["落盘白盒执行证据<br/>ToolExecutionEvidence"]
    E --> V["投影用户可见状态<br/>AgentStateMachine"]
```

留意图末那个刻意的设计：**`ToolExecutionEvidence` 直接驱动状态投影，而不是绕回模型再问一句「请告诉我发成功了吗」。** 模型可以在此基础上润色一句友好的中文摘要，但核心状态标签（`Draft` / `WaitingForApproval` / `PendingReconcile` / `Submitted`）完全由事件日志中的权威证据决定。即便大模型中转接口在发信后瞬间 502 宕机，工作台依然能准确显示「第 7 版已提交，服务端返回 250 OK，回执号已归档」。

如果从零起步设计自己的 Agent Runtime，不必一开始就照搬几十个微服务，但从第一天就应该在函数签名上钉死三个最小接口边界：

| 最小契约接口 | 明确输入 | 明确输出 | 绝对禁止承担的职责 |
| --- | --- | --- | --- |
| `propose` | 资料快照、编辑约束、上下文摘要 | 候选草稿 + 结构化工具调用请求 | 直接发起外部副作用、自行宣告投递成功 |
| `decide` | 当前回放状态、候选动作、有效策略与审批记录 | `Deny` / `Ask` / 冻结后的可执行计划 | 发起网络 I/O、依赖非确定性模型打分放行 |
| `execute` | 已经过授权且不可变的冻结计划 | `Accepted(receipt)` / `Rejected` / `Unknown` | 擅自替换收件人、隐式吞掉超时并盲目重试 |

---

## 3 源码解剖：Aegis v6.1 如何用 Scala 3 + ZIO 2 固化这三层边界？

很多团队不是不懂分层，而是写着写着就在 `AgentService` 里顺手 `import` 了 JDBC 连接池、SMTP 客户端和 OpenAI SDK，三个月后重放一条历史会话都必须先启动 Docker 和数据库。

在 **[`aegis-zio/build.sbt`](https://github.com/Xuxiaotuan/aegis-zio/blob/main/build.sbt)** 中，Aegis 用 sbt 多模块物理隔离 + ZIO 2 `ZLayer` 编译期依赖图，把十个模块的依赖方向钉死为一张**无环有向图（DAG）**：

```mermaid
flowchart TB
    subgraph Pure["零外部依赖纯领域层"]
        DOM["1. aegis-domain<br/>ADT / SessionEvent / AgentStateMachine / EventMigrator<br/>规则：零 HTTP / DB / Docker / LLM SDK"]
    end

    subgraph Core["微内核与能力接缝层"]
        KER["2. aegis-kernel<br/>AgentLoopLive / ToolPipelineLive / ApprovalService<br/>TenantBudgetService / ProjectWorkspaceService / AegisBus"]
    end

    subgraph Ext["可替换外围工具与适配器层（并行无互相依赖）"]
        TOOLS["3. aegis-tools<br/>WorkspaceFile / EmailImapSmtp / Office / Web3"]
        COMP["4. aegis-companion<br/>PersonalSchedule / ShaniuCompanion / HermesEvalGate"]
        LLM["5. adapters-llm<br/>OpenAI / Anthropic SSE + ResilientModelRouter"]
        STO["6. adapters-storage<br/>HikariCP SQLite & PostgreSQL + PgDistributedBusBridge"]
        SBX["7. adapters-sandbox<br/>OpenSandbox / OsSandboxManager + Orphan Reaper"]
        MCP["8. adapters-mcp<br/>MCP JSON-RPC 2.0 Stdio & HTTP Client"]
    end

    subgraph Edge["边缘网关与装配入口"]
        GW["9. aegis-gateway<br/>ZIO HTTP API / SSE Stream / Mission Room UI / Prometheus"]
        APP["10. aegis-app<br/>AegisMain: ZLayer.make 编译期零反射全量连线"]
    end

    DOM --> KER
    KER --> TOOLS
    KER --> COMP
    KER --> LLM
    KER --> STO
    KER --> SBX
    KER --> MCP
    TOOLS --> GW
    COMP --> GW
    GW --> APP
    LLM --> APP
    STO --> APP
    SBX --> APP
    MCP --> APP
```

在 `modules/domain` 的模块注释中写着一条硬性红线：`Rule: ZERO HTTP/DB/Docker/LLM SDK dependencies`。它只依赖 `zio` 与 `zio-json`，所有外部能力都在 `modules/kernel` 中通过纯 Scala `trait`（Seams）声明，最终在 `modules/app/.../AegisMain.scala` 中通过 `ZLayer.make` 一次性完成编译期连线：

```scala
// 摘自 modules/app/src/main/scala/io/aegis/harness/app/AegisMain.scala (v6.1.2)
private val enterpriseLayer =
  ZLayer.make[AegisGateway.Env & LlmConfig & FlatToolRegistry & BackgroundFiberSupervisor & DistributedBusBridge](
    AegisConfigLoader.live,
    BackgroundFiberSupervisor.layer(maxConcurrency = 16, drainTimeout = 15.seconds),
    AegisBusLive.layer,
    resilientModelLayer,
    routingPolicyLayer,
    storageConfigLayer,
    ZLayer.service[StorageConfig].flatMap(e =>
      PgDistributedBusBridge.autoLayer(e.get.jdbcUrl, e.get.username, e.get.password)
    ),
    JdbcStorage.layer.mapError(e => new RuntimeException(e.message)),
    ApprovalServiceLive.clusterLayerWithBus(nodeId = nodeId),
    sandboxManagerLayer,
    TenantBudgetServiceLive.durableLayer(defaultLimitUsd = defaultBudgetUsd),
    ProjectWorkspaceServiceLive.fullLayer(),
    composedToolsLayer.mapError(e => new RuntimeException(e.message)),
    ToolPipelineLive.layer(guards, postHooks),
    AgentLoopLive.fullLayerWithRouting(
      maxSteps = sys.env.get("AEGIS_MAX_STEPS").flatMap(_.trim.toIntOption)
        .map(v => math.max(8, math.min(60, v))).getOrElse(28)
    )
    // ...
  )
```

这套分层在工程上带来三个立竿见影的红利（也直接决定了后续七篇的所有设计能否落地）：

1. **重放与测试零外部依赖**：把 `EmailImapSmtpOps`、`OpenSandboxManager` 和 `OpenAiCompatibleModelProvider` 换成内存替身后，整个 127 个回归测试套件（涵盖状态机重放、热/冷路径审批恢复、多语言诊断、CoW 沙箱与安全红队）在单机 **11 秒** 内即可跑完。
2. **模型替换不影响权限与账本**：在 `ModelRoutingService` 里把底层推理模型从 `gpt-6.3-astra` 切到 `gpt-6.2-sol` 甚至本地 `qwen3.5:0.8b` L0 路由，既不会改变 `RulesetPolicyEvaluator` 里谁有权发邮件，也不会改变 `TenantBudgetService` 的扣费账本。
3. **编译期封堵循环依赖**：如果有人试图在纯状态机 `AgentStateMachine` 里偷调 `EmailImapSmtpOps`，sbt 根本编不过——不需要靠代码评审员肉眼把关。

---

## 4 反直觉裁决：什么情况下连 Agent Loop 都不该用？

在把系统包装成「智能体」之前，首席架构师必须先问一个扫兴但省钱的问题：**这个场景真的需要一个多步自主循环（Agent Loop）吗？**

对比两种执行形态：

| 维度 | 确定性流水线（DAG Workflow） | 自主智能体循环（Agent Loop） |
| --- | --- | --- |
| **执行路径** | 采集 → 校验 → 单次 LLM 摘要 → 审批 → 投递（路径固定） | 下一步调用什么工具取决于上一轮的观测结果（路径动态） |
| **延迟与成本** | 1 次模型往返，延迟和 Token 成本高度可预测 | N 步往返（受 `maxSteps`、重复检测与预算三重约束） |
| **典型适用场景** | 固定信源日报、结构化数据清洗、模板化报表 | 两篇信源对版本号互相矛盾，需要反查官方 Release Notes；或代码报错后需读栈、改代码、重跑测试 |
| **风险面** | 几乎无工具滥用与死循环风险 | 存在工具死循环、上下文膨胀、预算失控与越权调用风险 |

因此，生产级 Harness 绝不意味着「万物皆循环」：
- 如果你的日报**来源固定、缺失处理固定、投递路径固定**，一条普通定时 DAG 加一次受控 LLM 摘要调用就够了，强行套 ReAct 循环只会白白增加延迟与出错面。
- 只有当**「下一步读什么、查什么、改什么」依赖上一轮动态观测结果**时，Agent Loop 才产生净收益。即便进入循环，循环也只拥有**查证与提案权**——最多走几步（Aegis 中的 `AEGIS_MAX_STEPS` 与单角色 `AgentProfile.maxSteps`）、同一工具带相同参数连续失败几次强制熔断（`maxIdenticalToolRepeats`）、缺必选源时是否直接降级为草稿，全部由运行时硬约束兜底。

---

## 5 写给所有 Agent 架构的一道「石蕊试纸」测试

读完这一篇，可以用一道最简单的破坏性测试检验你手头现有的 Agent 系统：

> **设计检查（Litmus Test）**：在测试环境里故意断开一个必选新闻源（例如官方安全公告 RSS），然后通过 Mock 或提示词诱导模型**仍然输出一份文笔极佳、并在正文中自信声称「全部信源已核验完毕」的日报草稿**。

观察系统接下来的行为：
- 如果系统把这封邮件真的交给了 SMTP，说明你的系统把**「编辑的自述文本」当成了「采集器的权威事实」**——它在架构上仍然是裸调 LLM，还没有建立 Harness 边界。
- 只有当运行时的确定性门禁核对采集证据表（发现 `required_sources` 缺失），无视模型的自信宣言、直接拦截投递并把任务归档为草稿时，你的 Agent Harness 才算真正立住了第一根柱子。

接下来的**[第二篇：用 Scala 3 写一个不会重发邮件的状态机](/2026/12/31/aegis-2-replay/)**，我们直接进入 `modules/domain`，剖析如何用 Scala 3 代数数据类型写出一个**怎么重放都绝不会重发邮件**的纯函数状态机。

---
**系列导航**：[返回九篇总览](/aegis-series/) · [下一篇：纯状态重放与乐观锁 →](/2026/12/31/aegis-2-replay/)
