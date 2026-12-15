---
layout: page
title: 系列专栏与全站架构路线图
description: 按语言基础、并发运行时、数据库与 CDC 内核、湖仓存储引擎与分布式系统方法论组织的 13 套深度长文专栏总导航。
keywords: 专栏, 系列文章, Scala, ZIO, Apache Pekko, MySQL, Pekko CDC, Flink CDC, Apache Paimon, Apache Iceberg, 分布式系统, SeaTunnel
comments: false
menu: 专栏
toc: true
mermaid: true
permalink: /series/
last_modified_at: 2026-12-15
---

{% assign total_series_posts = 0 %}{% for s in site.data.series %}{% assign total_series_posts = total_series_posts | plus: s.posts.size %}{% endfor %}
全站共收录 **{{ site.data.series | size }} 套深度技术专栏（{{ total_series_posts }} 篇体系化长文）**，围绕 **「JVM/Scala 并发运行时 → 数据库与实时 CDC 同步 → 湖仓存储引擎 → 分布式一致性与工程方法论」** 五层主轴构建。

---

## 全站架构师专栏路线图（Roadmap）

```mermaid
flowchart TB
    subgraph L1["第一层：语言与函数式底座"]
        S1["Scala 2.13 vs Scala 3 深度精讲<br/>6 篇 · /scala-series/"]
        S2["ZIO 2 原理与函数式并发精讲<br/>6 篇 · /zio-series/"]
        S3["ZIO 与 Flink 控制面实战<br/>3 篇 · 多副本租约与 Savepoint"]
    end

    subgraph L2["第二层：分布式 Actor 并发运行时"]
        P1["Apache Pekko 原理与架构精讲<br/>8 篇 · /pekko-internals-series/"]
        P2["Pekko 生产级 CDC 源码实战教材<br/>5 篇 · /pekko-practice-series/"]
    end

    subgraph L3["第三层：源端数据库内核与实时 CDC / 集成引擎"]
        C0["MySQL InnoDB 与 Binlog 复制内核<br/>5 篇 · /mysql-internals-series/"]
        C1["Pekko CDC 内核设计与源码剖析<br/>5 篇 · /pekko-cdc-series/"]
        C2["Flink CDC 深入解析与故障实验<br/>6 篇 · /flink-cdc-series/"]
        C3["Flink 原生字段血缘 (3 篇)<br/>SeaTunnel Spark 源码 (6 篇)"]
    end

    subgraph L4["第四层：开放湖仓存储引擎"]
        H1["Apache Paimon 存储内核解析<br/>5 篇 · /paimon-storage-series/"]
        H2["Apache Iceberg 内核与 Paimon 对决<br/>5 篇 · /iceberg-series/"]
    end

    subgraph L5["第五层：分布式数据系统横切方法论"]
        D1["一致性光谱 · 精准一次 · 背压 QoS · 公平压测 · K8s 混沌高可用<br/>5 篇 · /distributed-systems-series/"]
    end

    L1 --> L2
    L2 --> L3
    C0 --> C1
    C0 --> C2
    L3 --> L4
    L2 -.-> L5
    L3 -.-> L5
    L4 -.-> L5
```

### 按角色推荐阅读路径

| 读者目标 | 推荐阅读顺序 |
| --- | --- |
| **JVM / Scala 现代工程体系进阶** | [Scala 2/3（6 篇）](/scala-series/) → [Pekko 原理（8 篇）](/pekko-internals-series/) / [ZIO 2（6 篇）](/zio-series/) → [Pekko 实战教材（5 篇）](/pekko-practice-series/) |
| **实时数据同步 / CDC 引擎研发** | [MySQL 复制内核（5 篇）](/mysql-internals-series/) → [Flink CDC（6 篇）](/flink-cdc-series/) + [Pekko CDC（5 篇）](/pekko-cdc-series/) → [分布式一致性与压测工程（5 篇）](/distributed-systems-series/) |
| **湖仓一体存储内核研发** | [Paimon 存储内核（5 篇）](/paimon-storage-series/) → [Iceberg 内核与 Paimon 对决（5 篇）](/iceberg-series/) → [分布式一致性与容错（5 篇）](/distributed-systems-series/) |
| **流计算平台与数据治理** | [ZIO 与 Flink 控制面（3 篇）](/2026/10/14/zio-flink-control-plane-1/) → [Flink 原生字段血缘（3 篇）](/2026/09/25/01-flink-column-lineage-background/) → [SeaTunnel Spark 源码（6 篇）](/2025/07/20/seatunnel-spark-sourcecode/) |

---

{% for s in site.data.series %}
## {{ s.title }}

> **{{ s.badge }}**{% if s.baseline %} · 基线：`{{ s.baseline }}`{% endif %}{% if s.overview_url and s.overview_url != s.posts.first.url %} · [系列导读]({{ s.overview_url | relative_url }}){% endif %}{% if s.evidence_url %} · [{{ s.evidence_label }}]({{ s.evidence_url | relative_url }}){% endif %}{% if s.source_url %} · [{{ s.source_label }}]({{ s.source_url }}){% endif %}

{{ s.summary }}

{% for item in s.posts %}
{{ forloop.index }}. [{{ item.title }}]({{ item.url | relative_url }})
{% endfor %}

{% endfor %}
