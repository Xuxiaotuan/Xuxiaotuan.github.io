---
layout: post
title: "Aegis 内核剖析（七）：三个子 Agent，怎么花掉同一笔预算？"
description: "剖析多 Agent 并发场景下的预算超支与账本丢失问题：从三子代理并发预留演算 C + H + q <= B 与超时冻结原则出发，深入源码拆解 Aegis v6.1 TenantBudgetServiceLive 的原子 SQL 累加、attemptId 幂等防重、分层模型路由与单步/单轮双硬顶治理。"
permalink: "/2026/12/31/aegis-7-budget/"
keywords: Aegis, 多 Agent, 预算控制, 成本治理, PostgreSQL 原子累加, ZIO STM, ModelRouting, 幂等计费
categories: [AI, ZIO]
tags: [Aegis, 多 Agent, 成本治理, 并发账本, PostgreSQL]
mermaid: true
math: true
last_modified_at: 2027-01-02
---

给今日日报任务分配了 **100 个计费单位** 的总预算。主控 Agent 把工作并行派给三个子专家：数据库组、AI 组、交叉核验组。三个人在同一毫秒查询根账户余额，各自都读到了 `available = 100`，各自在心里默算「我这趟最多花 40，稳稳够用」——三次判断单独看全对，合并起来却瞬间烧出 **120**。

如果把并行度从 3 降到 1 串行执行，能根治这个问题吗？**依然不能。** 只要子 Agent 启动时只是把父任务的「初始限额 100」拷贝了一份作为自己的独立限额，而不是从共享根账本原子扣减，串行跑三个子任务照样能花出 300。

这一篇从「预算准入与事后归集」的本质区分切入，逐笔演算并发预留账本，并结合 `aegis-zio` 的 `TenantBudgetServiceLive`、`JdbcGovernanceOps`、`ModelPricing` 与分级路由架构，讲透生产级多 Agent 系统的成本与步数治理。

> **本篇工程不变量速览**
> 1. **准入在发请求之前**：靠共享根账本原子校验 $C + H + q \le B$，而非事后看板统计或子任务各自拷贝限额；
> 2. **原子增量 + 幂等去重**：PostgreSQL `ON CONFLICT DO UPDATE` 原子累加彻底消灭多 Pod 覆盖丢账，`attemptId` 有界去重防止重试双记；
> 3. **分级路由 + 三道协同护栏**：L0 零成本短路 + 旗舰/高速分层路由压降成本，配合重复工具熔断与单角色/租户双硬顶。

---

## 1 「能看见花了多少」与「发请求前拦住超支」是两套系统

许多 Agent 监控面板擅长做**事后归集（Observability Ledger）**：等整个任务树跑完，把根会话和所有 `:sub:` 子会话的 Token 账单汇总成一张漂亮的饼图。但事后报表拦不住一次失控的递归调用或并发风暴——**准入控制必须在发出下一次大模型 HTTP 请求之前，在共享账本上做出原子裁决。**

把单棵根任务树的预算状态定义成四个整数（在账本核心层统一采用最小整数计费单位或定点 `BigDecimal`，彻底杜绝浮点误差与币种混算）：
- $B$：总预算上限（Ceiling）；
- $C$：已确认结算的真实支出（Confirmed Spend）；
- $H$：所有在途请求（In-Flight）占用的最大预留上界之和（Held）；
- $q$：本次待发起请求预估的最大消耗上界。

新请求获准发出的**充要准入条件**为：

$$C + H + q \le B$$

下面逐笔演算数据库组、AI 组、核验组争夺 `B = 100` 的真实时间线：

| 步骤 | 动作 | 已确认 $C$ | 在途预留 $H$ | 剩余可预留 $B - C - H$ | 裁决结果 |
| --- | --- | ---: | ---: | ---: | --- |
| 0 | 任务初始化 | 0 | 0 | 100 | — |
| 1 | 数据库组申请预留 $q = 40$ | 0 | 40 | 60 | 批准 |
| 2 | AI 组申请预留 $q = 40$ | 0 | 80 | 20 | 批准 |
| 3 | 核验组申请预留 $q = 40$ | 0 | 80 | 20 | **拒绝**（$0 + 80 + 40 > 100$） |
| 4 | 数据库组完成，实付 17，释放差额 23 | 17 | 40 | 43 | 结算成功 |
| 5 | 核验组重新申请预留 $q = 40$ | 17 | 80 | 3 | 批准（$17 + 40 + 40 \le 100$） |
| 6 | **AI 组超时，账单状态未知** | 17 | **80** | **3** | **严禁释放 AI 组的 40 预留！** |

最反直觉、也最容易写错的是**第 6 行**：客户端明明已经因为超时停止等待 AI 组了，为什么不立刻把这 40 块退回可用余额？道理和第三篇、第四篇一脉相承——**客户端断开连接，不代表上游大模型供应商没有把那 8,000 个输出 Token 算完并计入你的账单！** 如果你此刻提前释放了 40 块并放行了新任务，五分钟后迟到的账单就会把真实余额打成负数。

---

## 2 把「检查 + 预留 / 累加」焊进同一条原子 SQL

单进程内存里可以用 ZIO STM（`TRef` + `STM.check`）优雅地表达 $C + H + q \le B$，但一旦进入 K8s 多副本集群，JVM 内存里的 `Ref`/`TRef` 无法跨 Pod 共享——**更严禁把大模型网络请求塞进可能反复重执行的 STM 事务体里。**

多副本集群下的标准做法，是把准入与结算下沉到关系数据库的单行原子写：

```sql
-- 1. 强上限场景：原子检查 + 预留（仅返回更新行时才允许发起上游调用）
UPDATE root_budget
SET held = held + :q
WHERE root_id = :root
  AND :q > 0
  AND spent + held + :q <= ceiling
RETURNING held;
```

而在真实的 `aegis-zio` (`v6.1.2`) 生产代码中，我们同样踩过一个经典的多副本并发覆盖坑：早期版本先在内存计算新的 `spentUsd`，再用 `INSERT OR REPLACE` 全量覆盖写回数据库——当两个 Pod 同时跑完一轮推理时，后写者会直接把先写者的费用静默抹掉，甚至在重启瞬态读失败时把累计账单重置为 `$0.00`！

打开 `modules/adapters-storage/src/main/scala/io/aegis/harness/adapters/storage/JdbcGovernanceOps.scala` 与 `GovernanceServices.scala`，看 `v6.x` 如何用 **PostgreSQL 原生原子累加 + 有界幂等去重集** 根治这两类故障：

```scala
// 摘自 modules/adapters-storage/src/main/scala/io/aegis/harness/adapters/storage/JdbcGovernanceOps.scala (v6.1.2)
override def incrementUsage(
  tenantId: TenantId,
  defaultLimitUsd: BigDecimal,
  deltaUsd: BigDecimal,
  usage: TokenUsage
): IO[HarnessError, TenantSpendSnapshot] =
  withWriteGuard(withTransaction { conn =>
    dialect match
      case SqlDialect.Postgres =>
        val sql =
          s"""INSERT INTO tenant_usage ($UsageCols) VALUES (?, ?, ?, ?, ?, ?)
             |ON CONFLICT (tenant_id) DO UPDATE SET
             |  spent_usd     = CAST(CAST(tenant_usage.spent_usd AS NUMERIC) + CAST(EXCLUDED.spent_usd AS NUMERIC) AS TEXT),
             |  input_tokens  = tenant_usage.input_tokens  + EXCLUDED.input_tokens,
             |  output_tokens = tenant_usage.output_tokens + EXCLUDED.output_tokens,
             |  cached_tokens = tenant_usage.cached_tokens + EXCLUDED.cached_tokens
             |RETURNING $UsageCols""".stripMargin
        queryOne(conn, sql, ...)(decodeUsageRow).getOrElse(fallback)
      // ... SQLite 分支在单写锁事务内增量更新 ...
  })
```

同时在 `TenantBudgetServiceLive` 中配备了三项精细护栏：
1. **重试防双记（`recordUsageIdempotent`）**：使用容量 10,000 的有界 FIFO `seenAttempts` 映射按 `tenantId:attemptId` 去重，绝不因网络重试重复记账，也不会因为无界 `Set` 造成长期内存泄漏或整表清空悬崖。
2. **统一计价口径（`ModelPricing`）**：`TenantBudgetService` 与 `RuntimeLiveService` 共用同一份 `ModelPricing.computeCostForModel(modelId, tier, usage)`，确保实时看板展示的费用与预算熔断阈值严格一致，不会出现「看板显示花了 \$0.80，熔断器却按默认价算成 \$2.10」的分裂。
3. **跨副本同步与初始化重试**：启动时若数据库出现短暂抖动，通过 `Schedule.spaced(250.millis) && Schedule.recurs(2)` 重试加载历史账单，即便仍失败也依赖后续原子 `incrementUsage` 增量同步回真实值，**永不把存量账单归零**。

---

## 3 省钱不止靠熔断：分层路由与步数硬顶的协同

光靠账本熔断只能做到「不破产」，真正把生产成本压低一个数量级，靠的是**按难度分层路由 + 异构角色预算隔离**：

```mermaid
flowchart LR
    REQ["用户请求 / 子任务"] --> L0{"L0 本地零成本决策<br/>qwen3.5:0.8b ($0)"}
    L0 -->|"寒暄 / 简单问答"| OUT0["直接回复 · $0 成本"]
    L0 -->|"工程 / 调研 / 规划"| RT{"ModelRoutingEvaluator<br/>Orchestrator 分级路由"}
    RT -->|"首步规划 / 架构审查 / 红队"| TOP["旗舰模型 gpt-6.3-astra<br/>受 AgentProfile.maxTurnBudgetUsd 约束"]
    RT -->|"批量读写 / 编码 / 摘要"| FAST["高速主力 gpt-6.2-sol<br/>成本压降 70%+"]
    TOP --> LEDGER["TenantBudgetServiceLive<br/>原子 SQL 增量记账 + 熔断"]
    FAST --> LEDGER
```

同时，在 Aegis `v6.1.2` 的实战调优中，我们也直面了一个极具代表性的工程权衡——**步数上限（`maxSteps`）设太紧 vs 太松**：
- 早期版本在 `AegisMain.scala` 中硬编码了主会话 `maxSteps = 12`，结果在「克隆仓库 → 检索源码 → 撰写 8 篇技术文章」这类合法的复杂长任务上，频繁在第 12 步撞上 `max_steps_synthesized` 被强行截断；
- 反过来如果彻底取消步数限制，一旦模型陷入工具死循环，就会瞬间把整日预算烧穿。
- 因此 `v6.1.2` 将主/子循环步数拆成可配环境变量（`AEGIS_MAX_STEPS` 默认 `28`、`AEGIS_CHILD_MAX_STEPS` 默认 `20`，UI 侧单角色上限放宽至 `60`），同时保留 **三道协同护栏**：① 相同工具参数连续重复熔断（`maxIdenticalToolRepeats`）；② 单角色预算硬顶（`AgentProfile.maxTurnBudgetUsd`）；③ 租户总账本原子熔断（`TenantBudgetService`）。**正常复杂任务走得完，异常死循环刹得住。**

---

## 4 两个常被忽略的账本边界

1. **$q$ 真的是硬上界吗？** 如果上游服务商只提供「平均估算成本」，或者一个 Agent 工具内部还会在供应商侧按量派生额外收费调用（如深度搜索/图像生成），那么本地预估的 $q$ 只是**软上界**。真实账单超出预留时必须如实入账、立刻触发熔断并打上 `overage` 偏差标记，绝不能为了报表好看而截断真实花费。
2. **绝不重复叠加父子树费用**：如果父任务上报的总额里已经包含了子 Agent 账单，聚合报表就不能把子项再加一遍；每一笔账单必须标明统计口径（`self_only` 还是 `subtree_inclusive`），口径未知时单列待核，绝不拿 0 去填空。

最后留一个架构师的省钱追问：**你真的需要派出第三个子 Agent 吗？** 在日报场景里，把「第三个核验 Agent」换成几条确定性规则（核查 URL 是否 200、发布日期是否在 24 小时内、必选信源集合是否齐全），往往零 Token 就能拦下 80% 的硬伤；只有真正需要判断「两篇报道说的是不是同一次版本发布」的语义冲突时，独立核验模型才物有所值。**并行缩短的是墙钟等待时间，绝不会自动降低总价。**

七篇下来，我们把运行时的边界、重放、取消、未知态、审批、记忆与预算全部立住了。**[下一篇：一次自主进化，怎样证明它不是学会了考试？](/2026/12/31/aegis-8-eval/)**，我们走向 Agent Harness 最前沿、也最容易滑向「自欺欺人」的领域：**当你的 Agent 具备了自主复盘和自我进化能力——你如何证明它真的变强了，而不是学会了应付你那套评测题？**

---
**系列导航**：[← 上一篇：上下文压缩与记忆撤销](/2026/12/31/aegis-6-context/) · [九篇总览](/aegis-series/) · [下一篇：自主进化与评测门禁 →](/2026/12/31/aegis-8-eval/)
