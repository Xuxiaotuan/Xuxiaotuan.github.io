---
layout: page
title: "从 Flink CDC 到 Pekko：一张新表如何批转流"
description: "五篇围绕 orders_06 的源码文章，解释 Shared Reader、事件身份、T/J/D、LOW/HIGH/F 和 Flink CDC 责任边界。"
permalink: /pekko-cdc-series/
last_modified_at: 2026-11-30
mermaid: true
math: true
---

一个 MySQL 实例有 70 多万张表，今天同步五张，明天再增加两张。已有表继续追实时，新表先同步已有数据，再接入实时，过程中不重启 Shared Reader。

这五篇文章只沿着一张表 `orders_06` 展开。每篇只回答一个问题，源码调用链和实验结果放在对应机制之后，版本日志、失败材料和完整矩阵集中在[独立验证档案](/pekko-cdc-series/verification/)。

## 主线架构

```mermaid
flowchart LR
    M["一个 MySQL 实例"] --> R["SharedMySQLCapture"]
    R --> L["持久日志 L"]
    L --> W["有限 Worker"]
    W --> A["表级状态 / TableActor"]
    A --> C["LOW/HIGH/F + Checkpoint"]
    C --> T["T/J/D 与目标 ledger"]
```

目录规模、Reader 数量和活动执行资源分别由三层表示：

```text
目录 N：可以很大
已订阅 S：按业务需要变化
活动 A(t)：受 snapshot / tail worker 上限约束
```

70 万是目录规模背景。本系列的机制验证使用一到三张表和固定故障窗口，不把样本外推为 70 万张真实活跃表容量证明。

## 五篇文章

| 篇目 | 核心问题 | 读完应得到的判断 |
|---|---|---|
| [一：一个 MySQL 实例为什么只需要一个 Shared Reader](/2026/10/18/pekko-cdc-1-resident-tasks/) | 目录、Reader 和活动任务如何分离 | 为什么新增和取消表不需要重启已有 Reader |
| [二：一条 UPDATE 如何获得可恢复身份](/2026/10/18/pekko-cdc-2-recovery-contract/) | SourceRecord 如何穿过 L、T、J、D | 为什么 offset 本身不足以支持重放 |
| [三：提交结果未知时，为什么只能暂停或重放](/2026/10/18/pekko-cdc-3-mysql-journal-experiment/) | T/J/D、Journal receipt 和 owner fence | 为什么 UNKNOWN 不能被普通重试覆盖 |
| [四：LOW、HIGH、F 如何把一张新表接入实时流](/2026/10/18/pekko-cdc-4-protocol-design/) | 分页快照、窗口回填和全量转流 | 什么条件满足后才允许进入 STREAMING |
| [五：同一张 orders_06，Pekko 与 Flink CDC 如何完成批转流](/2026/10/18/pekko-cdc-5-flink-comparison/) | 两套运行时分别承载哪些状态 | 哪些差异属于架构责任，哪些不能写成性能结论 |

## 阅读顺序

```text
资源模型
  ↓
事件身份
  ↓
提交结果未知与恢复
  ↓
LOW/HIGH/F 批转流
  ↓
Pekko 与 Flink CDC 的责任边界
```

## 验证档案

[查看源码版本、真实实验、失败证据和未验证边界](/pekko-cdc-series/verification/)

当前文章源码基线是 `pekko-reference` 的 `main` 分支提交 [`b342a5b`](https://github.com/Xuxiaotuan/pekko-reference/commit/b342a5b)。Flink CDC 对照固定为 `release-3.6.0`。文章正文保留机制和结论，实验档案负责保存版本差异和历史失败。
