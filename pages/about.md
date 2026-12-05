---
layout: page
title: 关于
description: 关于作者与本站的写作原则。
keywords: xxt, Xuxiaotuan, 梦洛河, 许小团, 数据工程, Flink, Pekko, CDC
comments: true
toc: false
menu: 关于
permalink: /about/
---

你好，我是 **Xuxiaotuan**，常驻广州，专注于**分布式数据同步（CDC）、流式计算内核与云原生数据基础设施**。

## 关注方向

- **高可靠数据同步与状态恢复**：MySQL binlog 采集、无锁增量快照（DBLog / LOW-HIGH 水位）、故障切点幂等恢复协议（Apache Pekko / Flink CDC）。
- **流批计算与湖仓生态**：Apache Flink、Apache Paimon、Apache SeaTunnel、Spark on Kubernetes。
- **控制面工程与元数据治理**：基于 Scala 3 / ZIO 与 Pekko Cluster Sharding 构建可观测、可恢复的多副本控制面，以及 Planner 级字段血缘（OpenLineage）。

## 写作约定

本站长文尽量遵循三个习惯：

1. **绑定固定源码提交**：分析机制时明确源码分支与 commit SHA，避免跨版本概念混淆；
2. **区分机制推导与实验边界**：测试、MiniCluster 探针与 K8s 实机观测分别计数，明确写出“现有证据能证明什么、还不能外推什么”；
3. **按问题主线成组写作**：核心研究均整理在 [系列专栏]({{ '/series/' | relative_url }}) 中，便于按顺序阅读与复查。

## 联系与订阅

- **GitHub**：[github.com/Xuxiaotuan](https://github.com/{{ site.github_username }})
- **Email**：[{{ site.email }}](mailto:{{ site.email }})
- **RSS 订阅**：[{{ site.subscribe_rss }}]({{ site.subscribe_rss | relative_url }})
