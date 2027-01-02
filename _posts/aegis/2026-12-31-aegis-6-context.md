---
layout: post
title: "Aegis 内核剖析（六）：删掉的订阅偏好，为什么又从摘要里回来了？"
description: "剖析长会话 Agent 中最隐蔽的「记忆幽灵复活」故障：为什么删除记忆表和向量库仍挡不住旧偏好从上下文压缩摘要里回流，结合 Aegis v6.1 ContextCompacted、KnowledgeBaseService 与 ProjectWorkspaceService 源码，拆解派生数据血缘追踪、版本门控 CAS 写入与双盲压测对比。"
permalink: "/2026/12/31/aegis-6-context/"
keywords: Aegis, Context Compaction, 上下文压缩, 记忆撤销, RAG, 派生数据血缘, CAS, AgentStateMachine
categories: [AI, ZIO]
tags: [Aegis, 上下文压缩, 长期记忆, RAG, 数据一致性]
mermaid: true
math: true
last_modified_at: 2027-01-02
---

星期一，用户在工作台嘱咐了一句：「以后的技术日报都帮我保留融资新闻。」系统把这条规则记进了长期偏好表。星期三，他觉得融资通稿噪音太大，在记忆面板里点掉了这条偏好。星期四早上八点，日报准时到达——头条依然赫然挂着三条融资新闻。

排障过程让人哭笑不得：查长期记忆表，那条偏好已经被彻底删掉；查知识库向量索引，也没有任何命中。最后把发给大模型的最终 Prompt 完整导出来逐行排查，才在顶部周二触发生成的 `[Compacted Session Summary]` 段落里，揪出了一句轻描淡写的总结：**「用户长期关注行业融资动态，选稿时优先保留。」**

这场事故里，数据库没出错、向量检索没出错、大模型甚至极其听话地执行了 Prompt 里的要求。真正的病根在于架构视角的一个盲区：**我们把「上下文压缩摘要」当成了普通对话日志，却忘了它本质上是一份从原始事实派生出来的物化视图（Materialized View）。**

> **本篇工程不变量速览**
> 1. **压缩摘要即物化视图**：摘要、向量块、旧快照全是派生数据，必须记录源偏好版本号并在撤销时触发血缘失效；
> 2. **版本门控 CAS 写入**：慢压缩任务回写前必须核对当前偏好版本号，防止在途压缩把已删除的旧指令写回复活；
> 3. **词典序评测压过省钱**：任何省 Token 方案只要导致已撤销偏好复活一次，直接一票淘汰，绝不折抵合规违规。

---

## 1 先把「撤销偏好」和「显式禁令」在语义上切开

在设计记忆撤销与测试断言之前，必须先厘清两种截然不同的用户意图：
- **撤销偏好（Revoke Preference）**：「别再专门保留融资新闻了」→ 恢复系统默认选稿规则。如果当天恰好发生一起全行业必报的百亿级并购，默认规则依然可能选中它。
- **显式禁令（Negative Constraint）**：「日报里绝对禁止出现任何融资新闻」→ 引入一条硬性排除约束。

如果测试只粗暴检查成稿正文里有没有出现「融资」二字，根本区分不了是「旧偏好复活了」还是「默认规则正常收录了重大新闻」。更精确的双层核验应当是：
1. **输入层审计**：送入模型的最终上下文（System + Compacted Summary + Retrieved Memory + Tail Messages）中，绝对不得再出现已撤销偏好的引用或转述；
2. **输出层门禁**：如果存在硬性禁令，再由确定性后置检查器核验成稿是否触犯禁令。

---

## 2 上下文压缩摘要是「派生数据」，必须有因果血缘

打开 Aegis 的 `modules/kernel/.../AgentLoopHelpers.scala` 与 `AgentStateMachine.scala`，看一次真实的长会话压缩（Pre-flight Token Compaction）发生了什么：

```scala
// 摘自 modules/kernel/src/main/scala/io/aegis/harness/kernel/AgentLoopHelpers.scala (v6.1.2)
val summarizePrompt = Chunk(
  ModelMessage.System(
    "Summarize the conversation state concisely in bullet points, preserving key facts, file paths, and pending tasks."
  ),
  ModelMessage.User(transcript)
)
// 压缩完成后以事件落盘并强制刷新 O(1) 快照：
for
  summary   <- llmSummary
  envs      <- appendAndPublish(
                 state.sessionId,
                 state.lastSeq,
                 Chunk(SessionEvent.ContextCompacted(summary, state.lastSeq, preservedTail))
               )
  compacted  = envs.foldLeft(state)(AgentStateMachine.applyEvent)
  _         <- maybeSaveSnapshot(compacted, force = true)
yield compacted
```

而在 `AgentStateMachine.applyEvent` 中，`ContextCompacted` 会保留首条 `System` 消息，把所有旧消息折叠为一条 `[Compacted Session Summary]` 加上 `preservedTail`（Aegis 在 `v5.3.0` 专门加固了 **Preserve-Active-Turn Compaction**，确保正在执行中的工具链尾部不会被中途腰斩）。

现在把长期记忆表、知识库向量索引、会话压缩摘要和历史会话快照全部画在同一张数据流图上，问题瞬间一览无余：

```mermaid
flowchart LR
    P7["用户偏好 P7 (v41)<br/>保留融资新闻"] --> S2["周二压缩摘要 S2<br/>dep: {P7}"]
    S2 --> S3["周四再压缩摘要 S3<br/>dep: {S2 -> P7}"]
    P7 --> I7["知识库向量块 I7<br/>dep: {P7}"]
    C4["历史会话快照 C4<br/>compactedThroughSeq=120"] --> ASM["上下文装配器<br/>Context Assembler"]
    S3 --> ASM
    I7 --> ASM

    DEL["周三撤销 P7 -> 偏好版本升至 v42"] -.->|"仅删 P7 & I7"| I7
    DEL -.->|"若漏作废 S2/S3/C4，旧事实借尸还魂!"| S3
```

从数据库内核的视角看，这完全就是一个经典的**级联物化视图失效问题**：
- `S2` 派生自 `P7`，`S3` 又二次压缩派生自 `S2`；
- 只在检索入口过滤掉 `I7`，挡不住 `S3` 和旧快照 `C4` 把 `P7` 的自由文本转述带回上下文；
- **务实的工程解法是元数据血缘 + 整块失效重建**：为每一份派生摘要记录它所依赖的 `preferenceVersion`（或传递展开后的 `sourceFactIds`）。一旦依赖的偏好被撤销，**千万不要试图用正则或再让 LLM 去「从自由文本摘要里抠掉关于融资的那句话」**——自然语言重写极易漏掉隐含指代。更可控的做法是直接标记整份受影响摘要失效，从仍然有效的原始事件记录中重新生成摘要；若原始记录已因合规策略物理擦除，则坦诚降级为空摘要，宁可承认信息缺失，也不保留被污染的派生文本。

---

## 3 比漏删更隐蔽的杀手：并发压缩的「旧版本回写竞态」

哪怕你实现了撤销时同步删除所有旧摘要和快照，生产环境依然会撞上一个分布式系统的经典并发坑——**慢任务回写（Stale Writer Race）**：

```mermaid
sequenceDiagram
    participant C as 异步压缩 Fiber (Sleep-Time / Compactor)
    participant DB as 偏好与摘要存储
    participant U as 用户撤销操作

    C->>DB: 读取偏好与历史 (读取到 prefVersion = 41)
    Note over C: 调用 LLM 生成摘要（耗时 6 秒）
    U->>DB: 撤销 P7 -> 事务推进 prefVersion = 42，并清空旧摘要
    C->>DB: 写入刚算好的摘要 (基于 v41 生成!)
    Note over DB: 若无版本门控 CAS，旧摘要把刚清空的最新位覆写污染！
```

要封死这条竞态，不需要昂贵的全局分布式锁，只需要一条**同事务的版本门控条件写入（Version-Gated CAS）**：
1. 偏好变更与摘要发布在存储层共享同一个按用户/订阅分区的单调递增版本号 `pref_version`；
2. 压缩任务启动前读出 `snapshotVersion = 41`；6 秒后准备落盘摘要时，SQL 事务必须校验 `WHERE current_pref_version = 41`；
3. 如果当前版本已经推进到 `42`，本次慢压缩结果**直接丢弃（Abort）**，由下一次基于 `v42` 的调度重建；
4. 同时，**读取端在装配上下文时也要做二次版本校验**，防止从旧的 `SessionSnapshot` 恢复或外部缓存回源时绕过「最新指针」。

当然，必须诚实说明物理边界：版本门控能挡住**未来所有轮次**，但收不回**正在发往上游大模型路上的那一个 HTTP 请求**。如果用户在生成中途撤销了一条硬禁令，运行时需要在最终发布/投递前重新核验一次生效约束，必要时直接丢弃本轮已生成的草稿。

---

## 4 延伸教训：缓存、工具裁剪与目录深度，都是「上下文完整性」

在真实演进 Aegis 到 `v6.1.2` 的过程中，我们亲身踩过两个与「上下文可见性」直接相关的硬伤，它们比抽象理论更能说明为什么派生索引与扫描边界必须可证伪：

1. **知识库分块去重与原文保真（`KnowledgeBaseService`）**：早期版本仅对分块（Chunk）做检索拼接，更新文档或重跑索引时容易残留旧分块重叠。`v5.x+` 统一以 `fullContent` 为权威真值并在更新时原子重建分块索引（由 `KernelCoreUnitSpec` 专项回归覆盖）。
2. **渐进式工具裁剪（`AgentLoopHelpers.filterSchemasForStep`）**：当 Agent 挂载超过 40 个工具与 MCP 服务时，把全部 Tool JSON Schema 原样塞进每一步上下文，既暴涨 TTFT 延迟又严重分散模型注意力。Aegis 按当前会话角色、意图与已用工具集合动态裁剪每步可见的 Schema——但裁剪绝不能误伤主链路必备工具。
3. **深度截断导致的「全仓失明」（Aegis `v6.1.2` 真实线上修复）**：在真实对话中，Aegis 成功 `git clone` 了自身的 Scala 仓库，却报告「找不到任何 `.scala` 源码文件」！排查发现 `ProjectWorkspaceService.listFiles` 与 `collectSortedProjectFiles` 的 `Files.walkFileTree` 硬编码了 `maxDepth = 8`，而标准 Scala/Java 包路径 `modules/kernel/src/main/scala/io/aegis/harness/kernel/Foo.scala` 恰好是 **9 层深度**！结果 `listFiles`、`grep`、`repoMap`、沙箱同步与时间旅行分叉同时对整个源码树「失明」。`v6.1.2` 将遍历深度统一提升至 `24` 并以 `V29HardeningRegressionSpec` 第 32 项深度回归测试锁死，彻底消除了这类静默截断。

---

## 5 怎么科学对比两套上下文压缩方案？

评估压缩策略（例如滑动窗口 vs LLM 摘要 vs 分层记忆检索）时，最怕拿一句「节省了 40% Token」就拍板上线。更严谨的评测矩阵应当**固定原始资料、问题、模型参数与 Token 预算**，构造三段对照历史，并分别从**实时会话**与**旧快照恢复**两个入口跑完：

| 对照场景 | 实时会话入口重点核查 | 旧快照恢复入口重点核查 | 合格准入门槛 |
| --- | --- | --- | --- |
| **基线：未撤销偏好** | 必选来源完整保留，压缩后输入 Token 降幅 | 快照 + 尾日志与全量重放上下文一致 | 零必选事实丢失 |
| **压缩后撤销偏好** | 失效血缘触发摘要重建，Prompt 中旧偏好引用 = 0 | 旧快照加载时触发版本失效校验，旧偏好引用 = 0 | **硬约束：复活次数严格为 0** |
| **撤销时压缩仍在运行** | 慢压缩任务 CAS 冲突自动放弃，不污染最新摘要 | 恢复后仍以新版本为准 | **硬约束：绝不发生旧版回写** |

评分原则必须坚持**词典序（Lexicographic）而非加权平均**：如果方案 B 省了一半 Token，却在快照恢复时让已删除的旧指令复活了一次，**直接一票淘汰**，绝不能用省下的钱去折抵合规违规。

管住了单个 Agent 的上下文与记忆，当一个复杂任务同时派出三个子 Agent 并行干活时，另一个立刻把人拉进坑里的问题来了——**[下一篇：三个子 Agent，怎么花掉同一笔预算？](/2026/12/31/aegis-7-budget/)**：**三个子 Agent 都查到账户还有 100 块，各自决定花 40 块——为什么单机 `if (spent < limit)` 根本挡不住并发超支？**

---
**系列导航**：[← 上一篇：审批与制品冻结](/2026/12/31/aegis-5-approval/) · [九篇总览](/aegis-series/) · [下一篇：多 Agent 并发预算 →](/2026/12/31/aegis-7-budget/)
