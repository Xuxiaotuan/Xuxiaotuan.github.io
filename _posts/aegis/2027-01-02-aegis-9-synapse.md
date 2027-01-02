---
layout: post
title: "Aegis 内核剖析（九）：从线性对话到非线性思考地图——基于事件溯源构建 Synapse DAG 画布"
description: "为什么长对话探索在传统线性聊天窗里总会失焦？剖析 Aegis v6.2/v6.3 如何零侵入地将事件溯源日志（SessionEventStore）投影为可分支、可内联追问、可透视多智能体委托边的非线性思考地图（Aegis Synapse），涵盖 forkedAtSeq 精确切片、callId 工具配对、KV-Cache 零破坏原则与画布排版防重叠算法。"
permalink: "/2027/01/02/aegis-9-synapse/"
keywords: Aegis, Synapse, 思考地图, 非线性对话, 事件溯源, DAG, Session Fork, 多智能体可视化
categories: [AI, ZIO]
tags: [Aegis, 交互架构, 事件溯源, DAG, Agent Harness]
mermaid: true
math: true
last_modified_at: 2027-01-02
---

前面八篇我们一直在讨论后端内核：事件溯源、乐观锁、Fiber 取消、沙箱租约、预算与反作弊评测。但只要你真拿自己的 Agent 去干重度研发或深度调研，很快就会撞上第九个极其真实的工程痛点——**线性聊天窗口本身，就是反人类复杂思考的。**

想象一个再常见不过的场景：你正在第 3 轮讨论 Aegis 的架构方案，突然对其中两个分支都想深挖：
- 分支 A：顺着第 3 轮继续拆解 PostgreSQL RLS 与乐观锁细节；
- 分支 B：从第 3 轮的某一句结论「另起一条线」，对比下如果换成 SQLite WAL 会丢掉哪些能力；
- 同时，第 3 轮背后还悄悄派生了两个 `:sub:` 子智能体（`Architect` 与 `Security Reviewer`）各自跑了十几步工具调用。

在传统的线性聊天流里，你只能一条路往下滚：问完分支 A，再问分支 B 时，分支 A 产生的几万 Token 噪声已经牢牢污染了上下文窗口；滚回去找第 3 轮的某个表格，得像考古一样向上翻 20 屏。

**真正的问题在于：大多数人以为“把对话变成画布”是个前端 UI 需求，其实它首先是个事件溯源（Event Sourcing）的数据投影问题。**

本篇结合 `aegis-zio` (`v6.2.1` → `v6.3.0`) 的 **[SynapseRoutes.scala](https://github.com/Xuxiaotuan/aegis-zio/blob/main/modules/gateway/src/main/scala/io/aegis/harness/gateway/SynapseRoutes.scala)** 与前端画布引擎，拆解如何**零侵入、零破坏 Prompt KV-Cache** 地把后端事件日志投影成一张生产级的非线性思考地图——**Aegis Synapse**。

> **本篇工程不变量速览**
> 1. **Strict Projection-Only**：画布是 `SessionEventStore` 的纯只读投影，坐标与折叠状态独立存 `StateKvStore`，零破坏 Prompt 前缀 KV-Cache；
> 2. **零重复精确切片**：父子会话同时在图时按 `SessionCreated.forkedAtSeq` 切掉继承前缀，按 `callId` 严格配对工具调用与回执；
> 3. **Preview-First 渐进水合**：首屏只下发闭合安全的 Markdown 预览（1800 字符），点击详情再按需拉取全量正文与工具证据。

---

## 1 第一性原则：Strict Projection-Only（只读投影，绝不污染内核）

在设计 Aegis Synapse（受 `dsh-synapse` 启发并针对 Aegis 多智能体内核原生重构）时，我们立下了第一条不可妥协的架构铁律：

> **画布只是 `SessionEventStore` 的纯只读投影（Read Model）+ 独立视觉布局层；它绝不修改任何 System Prompt、绝不往事件日志里塞 UI 坐标、绝不破坏大模型的 Prompt Prefix KV-Cache。**

为什么这条铁律至关重要？
1. **单事实源（Single Source of Truth）**：聊天视图和思考地图读的是同一份 PostgreSQL / SQLite 事件日志。你在聊天窗新发一轮、或在画布卡片右侧点 `+` 续写、或点 `⑂` 分叉，底层走的都是同一套 `AgentLoop` 与 `SessionEventStore.fork`，两边状态天然强一致。
2. **零缓存破坏**：很多“画布式 AI 工具”喜欢把节点拓扑或位置摘要塞进 System Prompt，结果用户拖一下卡片，整段前缀哈希全变，KV-Cache 命中率瞬间跌回 0%。Aegis 把视觉坐标、折叠子树与快捷追问短语彻底隔离在独立的 `StateKvStore`（命名空间 `synapse-layout`）中，与 LLM 推理上下文物理绝缘。

```mermaid
flowchart LR
    subgraph CORE["唯一事实源（内核层 · 零 UI 耦合）"]
        ES["SessionEventStore<br/>SessionCreated(parentId, forkedAtSeq)<br/>UserMessage / AssistantMessage / ToolCall / ToolResult"]
        KV["StateKvStore<br/>namespace = synapse-layout<br/>(坐标 / 折叠状态 / 快捷短语)"]
    end

    subgraph PROJ["只读投影网关（SynapseRoutes.scala）"]
        G["GET /api/synapse/graph<br/>轻量预览图 + Markdown 切片 + DAG 边"]
        D["GET /api/synapse/turn/:sid/:endSeq<br/>按需懒加载完整正文与 callId 工具明细"]
        L["GET / PUT /api/synapse/layout<br/>持久化画布坐标（无本地文件锁）"]
    end

    subgraph UI["Aegis Synapse 画布（06-synapse-map.js）"]
        CANVAS["无限画布 + 卡片内 Markdown 渲染<br/>右侧圆形 + / ⑂ 端口 + 内联流式草稿卡"]
        SPLIT["右侧分屏全量阅读器 + 全局划词引用追问"]
    end

    ES --> G
    ES --> D
    KV <--> L
    G --> CANVAS
    D --> SPLIT
    L <--> CANVAS
```

---

## 2 源码解剖：四个最容易写歪的投影边界

把线性事件流投影成一棵干净的 DAG，看似简单，实际藏着四个极易踩坑的边界问题。打开 `modules/gateway/src/main/scala/io/aegis/harness/gateway/SynapseRoutes.scala`，看 Aegis 是怎么逐个击破的：

### 2.1 分叉去重：`SessionCreated.forkedAtSeq` 精确切片

在 Aegis 第二篇里讲过，当你在第 3 轮点击「分叉」时，后端 `forkSession` 会把父会话 `seq <= forkedAtSeq` 的历史事件完整复制到子会话里，保证子会话拥有独立且完整的重放上下文。

但如果画布投影直接把父会话和子会话的全部轮次都画出来，就会灾难性地把前 3 轮**重复画两遍**！

`SynapseRoutes.buildGraph` 通过两趟遍历彻底解决这个问题：
- **第一趟切片**：当子会话存在 `forkedAtSeq` 且父会话也在当前图中时，**只发射 `userSeq > cutSeq` 的新增轮次**（如果刚分叉还没发新消息，保留最后一轮作为占位锚点，让新分支立即可见）；
- **第二趟挂接**：在父会话已发射的卡片里，倒序找到 `userSeq <= cutSeq` 的精确那一轮，拉出一条 `kind = "fork"` 的分支边；对 `:sub:` 子智能体，则按时间戳匹配父会话里触发委托的那一轮，拉出 `kind = "subagent"` 的委托边。

```scala
// 摘自 modules/gateway/src/main/scala/io/aegis/harness/gateway/SynapseRoutes.scala (v6.2.1)
val visibleTurns: Chunk[InternalTurn] =
  (ps.forkedAtSeq, parentExists) match
    case (Some(cutSeq), true) if !ps.isSubagent =>
      val postFork = ps.turns.filter(_.userSeq > cutSeq)
      if postFork.nonEmpty then postFork else ps.turns.takeRight(1)
    case _ =>
      ps.turns

// 第二趟：精确把分叉分支与 :sub: 多智能体子树锚定回父会话的具体那一轮！
val anchorOpt =
  if ps.isSubagent then
    val childTs = childFirst._1.timestamp
    parentCards.reverse.find(_._1.timestamp.compareTo(childTs) <= 0).orElse(parentCards.lastOption)
  else
    ps.forkedAtSeq match
      case Some(cutSeq) =>
        parentCards.reverse.find(_._1.userSeq <= cutSeq).orElse(parentCards.headOption)
      case None =>
        parentCards.lastOption
```

### 2.2 工具调用配对与上下文压缩过滤

一个真实轮次内部往往包含多步 ReAct 循环：中间穿插并行发出的多个 `ToolCallLogged` 与乱序返回的 `ToolResultCommitted`，还可能包含系统自动注入的 `[Compacted Session Summary]` 压缩摘要和 `<system-reminder>`。

`extractSessionProjection` 做了两件干净的过滤与归一化：
1. **忽略系统注入伪轮次**：`isSystemInjectedUserTurn` 直接过滤掉压缩摘要与系统提醒，画布上只呈现真正由人类发起的思考节点；
2. **按 `callId` 严格配对工具**：以 `curCallsOrder` 保序、以 `callId` 键值把参数、执行结果、`ToolExecutionEvidence`（耗时/退出码）精确合拢，哪怕同一步并发调用 5 个文件读取工具，卡片里也绝不张冠李戴。

### 2.3 预览优先 + 代码块闭合安全裁剪

如果一个工作区有 50 个会话、几百张卡片，一次性把每轮上万字的正文全塞进 `/api/synapse/graph`，首屏 JSON 会瞬间膨胀到十几 MB。

Aegis 采用 **Preview-First + Lazy Hydration** 两级接口：
- `/api/synapse/graph` 每张卡片只返回截断到 `1800` 字符的 `assistantMarkdown`，并在截断处自动检查围栏代码块计数（`fenceCount % 2 == 1` 时自动补全闭合 ```` ``` ````），防止卡片内 Markdown 渲染器被半截代码块撑爆；
- 点击卡片「详情」打开右侧分屏阅读器时，再按需请求 `/api/synapse/turn/:sessionId/:endSeq` 懒加载完整正文与全部工具入参/出参证据。

---

## 3 真实线上实拍：从“工具报表感”到可呼吸的思考画布

写完后端投影只是前半场。初版 `v6.2.0` 上线时，卡片只放了两行纯文本截断摘要，点一下就弹一个全屏大模态窗，实际用起来还是觉得「像看监控拓扑图，不像在思考」。

于是在 `v6.2.1` 中，我们参照优秀思维画布的交互细节做了一次彻底的人机工学重构：
- **卡片内直接渲染完整 Markdown 与表格**：支持滚轮在卡片内部原生滚动，不用反复弹窗就能横向对照两条分支的结论表格；
- **右侧边缘悬浮圆形 `+` / `⑂` 端口 + 画布内联流式草稿卡**：从任意一轮点 `+`（追问）或 `⑂`（分叉），直接在右侧空位生成虚线草稿卡片，**实时接入 SSE 流式吐字**，并在布局算法里自动计算同父节点下最低兄弟卡片的底部坐标，确保新分支绝不与旧分支重叠；
- **全局划词引用**：无论在原生对话还是 Synapse 画布里，选中 AI 回复中的任意一句话，立刻浮出快捷栏一键「引用追问」或「基于此句分叉」。

![Aegis Synapse 非线性思考地图线上实拍：卡片内直接渲染 Markdown 表格、右侧圆形端口与多轮分支追踪](/assets/images/aegis/aegis-v62-synapse.png)

---

| 对比维度 | 传统线性聊天窗 | 侵入式 AI 画布工具 | Aegis Synapse (`Strict Projection-Only`) |
| --- | --- | --- | --- |
| **唯一事实源** | 单条线性消息数组 | 画布节点表与对话记录双写，易漂移 | 唯一只读投影自 `SessionEventStore`，与对话窗强一致 |
| **Prompt KV-Cache** | 线性追加，命中率高 | 把拓扑/坐标拼进 System Prompt，拖动即失效 | 视觉布局隔离在 `StateKvStore`，**KV-Cache 零破坏** |
| **分叉探索体验** | 污染主上下文，翻屏考古 | 常出现继承历史重复渲染 | 按 `forkedAtSeq` 精确切片，零重复卡片 + 原位分叉 |
| **多 Agent 协同透视** | 黑盒藏在折叠日志里 | 通常不支持后端子代理树 | 原生投影 `:sub:` 子会话为 `subagent` 委托边 |
| **并发与重启恢复** | 刷新易丢中间态 | 依赖本地 JSON 文件锁，多实例冲突 | 复用后端事件流与关系型 `StateKvStore`，刷新不丢态 |

---

## 4 回到全系列：为什么“好画布”一定长在“好内核”上？

如果回看这九篇专栏，会发现 Aegis Synapse 之所以能用不到 550 行后端投影代码零侵入落地，靠的正是前面八篇提前埋好的所有内核不变量：
- 因为第 2 篇坚持了 **只追加事件日志 + `(session_id, seq)` 严格单调序号**，`forkedAtSeq` 才能一刀切准分叉点、绝不重复渲染历史卡片；
- 因为第 3 篇把多智能体委托统一收口为 **`:sub:` 层次化会话树**，思考地图天然就能把后端看不见的子专家协同透视成一棵可读的 DAG；
- 因为第 4、5 篇把工具执行结果封装进了 **`callId` + `ToolExecutionEvidence`**，前端阅读器无需猜测就能精确展示每一步的真实耗时、权限裁决与失败原因；
- 因为第 6 篇把上下文压缩标记成独立的派生事件，画布才能一眼过滤掉系统噪声，只保留人类真正关心的思考脉络。

**顶级的交互体验从来不是靠前端硬堆状态管理糊出来的，而是把后端领域模型与事件边界设计到极致之后，自然生长出来的只读视图。**

---

### `v6.4.0`–`v6.22.0` 生产级加固与性能跃升纪要（2027-01-02）

在 Synapse 上线之后，我们围绕全栈 10 个模块开展了持续 1 小时的系统性自主演进与压力审计（现已滚动发布至 **`v6.22.0`**，全量 145 个自动化回归测试 100% 通过，K8s 线上 55/55 JAR 溯源校验全绿）：
- **热路径实测性能跃升**：
  - `ProvenanceVerifier.verifyCached(60s)` + 启动预热将 `/api/health` 耗时从 **`295ms → 8.9ms`（33× 提速）**，并彻底消除版本号与 `gitCommit` 的环境变量漂移；
  - `SynapseRoutes.cachedSessionProjection` 基于不可变事件序号 `(lastSeq, title, groupName, status)` 实现 O(1) 投影缓存，叠加 `ZIO.filterPar(8)` 与 `jsonOkGzip`（>4KB 自动压缩），将 `/api/sessions` 线上传输从 **`37KB → 6.9KB`（5.4× 瘦身，热响应 `7.9ms`）**，`/api/synapse/graph?limit=50` 热响应压低至 **`132ms`**；
  - OPC 作战室 `handleTeamTimeline` 与 `handleTeamLivePanes` 升级为 6 路并行读取，大幅降低多专家并行监控延迟。
- **并发一致性与全链路 OOM 防线**：
  - 全仓 11 个持久化服务统一切换至锁内采样 `StatePersistence.saveLatest` + 紧凑 JSON，彻底根治并发写入导致的 ABA 状态覆盖竞态；
  - `WarmSandboxPool` 全状态迁移收口至 `stateLock`，`TeamBoardServiceLive` 与 `approvalResumeContexts` 全部加上界淘汰；NATS `DistributedBusBridge` 切换为 `Queue.sliding(512)` 防止远端断联死锁；
  - `GatewaySupport.readBoundedBody` 为全站 40+ JSON 接口加上 20MB 流式体积上限；`GET /api/media/*` 与 `GET /api/projects/:id/archive.zip` 全部升级为 `ZStream.fromPath` 零峰值流式传输；`WorkspaceFileTools` 补齐 ReDoS 防护、10 秒超时、2MB 读写上限与二进制 NUL 嗅探；`EmailImapSmtpOps` 堵住 SMTP CRLF 头注入与 16MB IMAP 字面量 OOM；`WebAndMediaTools` / `Web3IntelTools` / `EmailAndDigestTools` 修复重复 `User-Agent` 头并补齐 403 浏览器头重试。
- **零阻塞控制台与交互韧性**：
  - 实现主题自适应的异步弹窗 `aegisConfirm()` 与多行输入弹窗 `aegisPrompt()`，全量清零原生 `window.confirm` / `window.prompt`，不再冻结实时 SSE 流；
  - 引入不抛异常的 `fetchJsonSafe()` 覆盖控制台核心操作与路由/模型/OPC/Synapse 交互，`ModelRoutingService` 在运行时强校验白名单模型；线上经 Playwright 三视口（`1440×900` / `1280×720` / `1024×768`）全量验收 `0 JS 错误`、`0 HTTP 4xx/5xx`、`0 横向溢出`。

---

### 全系列九篇收官：给团队的 5 条最小落地清单

如果你正准备从零构建或重构一套生产级 Agent Harness，可以直接按以下顺序对照验收（完整代码与 145 个回归测试见 **[`Xuxiaotuan/aegis-zio` (`v6.22.0`)](https://github.com/Xuxiaotuan/aegis-zio/tree/3212df8)**）：
1. **先画边界再写 Loop**：把「提案 / 授权 / 副作用」拆成独立模块，确保拿掉 LLM 后核心状态机仍能单测；
2. **所有副作用皆可追责**：事件流只追加、工具异常按协议阶段翻译、审批绑定不可变 SHA-256 制品；
3. **默认假设会超时、会重启、会并发**：`ZIO.acquireRelease` + 租约孤儿回收 + 原子 SQL 预算预留；
4. **把人工纠偏铸成永久防线**：拒绝“凭感觉改 Prompt”，建立不可刷分的永久错题回归库与 Clear-Cut / Ambiguous 分流；
5. **交互永远做内核的只读投影**：把状态一致性留给事件日志，把呼吸感与探索自由还给人类。

---
**系列导航**：[← 上一篇：自主进化与评测门禁](/2026/12/31/aegis-8-eval/) · [返回九篇全集总览](/aegis-series/) · [全部技术专栏](/series/)
