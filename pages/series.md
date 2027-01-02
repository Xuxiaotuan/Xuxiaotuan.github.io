---
layout: page
title: 技术专栏与架构路线图
description: 按语言基础、并发运行时、数据库与 CDC 内核、湖仓存储与分布式方法论组织的体系化长文专栏中心。
keywords: 专栏, 系列文章, Scala, ZIO, Apache Pekko, MySQL, Pekko CDC, Flink CDC, Apache Paimon, Apache Iceberg, 分布式系统, SeaTunnel
comments: false
menu: 专栏
toc: false
mermaid: true
permalink: /series/
last_modified_at: 2026-12-15
---
{% assign total_series_posts = 0 %}
{% assign cdc_count = 0 %}
{% assign runtime_count = 0 %}
{% assign lakehouse_count = 0 %}
{% assign ai_count = 0 %}
{% for s in site.data.series %}
  {% assign total_series_posts = total_series_posts | plus: s.posts.size %}
  {% if s.track == 'cdc' %}{% assign cdc_count = cdc_count | plus: 1 %}{% endif %}
  {% if s.track == 'runtime' %}{% assign runtime_count = runtime_count | plus: 1 %}{% endif %}
  {% if s.track == 'lakehouse' %}{% assign lakehouse_count = lakehouse_count | plus: 1 %}{% endif %}
  {% if s.track == 'ai' %}{% assign ai_count = ai_count | plus: 1 %}{% endif %}
{% endfor %}

<div class="series-hub-summary">
  <div class="series-hub-stat">
    <span class="series-hub-stat-num">{{ site.data.series | size }}</span>
    <span class="series-hub-stat-label">套深度专栏</span>
  </div>
  <div class="series-hub-stat">
    <span class="series-hub-stat-num">{{ total_series_posts }}</span>
    <span class="series-hub-stat-label">篇体系化长文</span>
  </div>
  <div class="series-hub-stat">
    <span class="series-hub-stat-num">4</span>
    <span class="series-hub-stat-label">大核心主轴</span>
  </div>
</div>

<div class="series-hub-toolbar" id="series-hub-toolbar">
  <div class="series-tabs" role="tablist" aria-label="按领域筛选专栏">
    <button type="button" class="series-tab is-active" role="tab" aria-selected="true" data-hub-track="all">
      全部 <span class="series-tab-count">{{ site.data.series | size }}</span>
    </button>
    <button type="button" class="series-tab" role="tab" aria-selected="false" data-hub-track="cdc">
      CDC 与数据库 <span class="series-tab-count">{{ cdc_count }}</span>
    </button>
    <button type="button" class="series-tab" role="tab" aria-selected="false" data-hub-track="runtime">
      Scala / Pekko / ZIO <span class="series-tab-count">{{ runtime_count }}</span>
    </button>
    <button type="button" class="series-tab" role="tab" aria-selected="false" data-hub-track="lakehouse">
      湖仓与架构 <span class="series-tab-count">{{ lakehouse_count }}</span>
    </button>
    <button type="button" class="series-tab" role="tab" aria-selected="false" data-hub-track="ai">
      AI 与 Agent <span class="series-tab-count">{{ ai_count }}</span>
    </button>
  </div>
  <div class="series-hub-controls">
    <input type="search" id="series-hub-search" class="series-hub-search" placeholder="筛选专栏或篇目标题（如 MySQL、ZIO、Paimon）..." aria-label="筛选专栏" autocomplete="off" />
    <button type="button" id="series-toggle-all" class="series-toggle-all-btn" data-expanded="false">展开全部目录</button>
  </div>
</div>

<details class="series-roadmap-drawer" id="series-roadmap-drawer">
  <summary class="series-roadmap-summary">
    <span class="series-roadmap-title">全站五层架构师学习路线图 &amp; 按角色阅读建议</span>
    <span class="series-roadmap-hint">点击展开 / 收起</span>
  </summary>
  <div class="series-roadmap-body" markdown="1">

```mermaid
flowchart TB
    subgraph L1["第一层：语言与函数式底座"]
        S1["Scala 2.13 vs Scala 3（6 篇）"]
        S2["ZIO 2 原理与并发（6 篇）"]
        S3["ZIO 与 Flink 控制面（3 篇）"]
    end
    subgraph L2["第二层：分布式 Actor 并发运行时"]
        P1["Apache Pekko 原理与架构（8 篇）"]
        P2["Pekko 源码实战教材（5 篇）"]
    end
    subgraph L3["第三层：数据库内核与实时 CDC / 集成引擎"]
        C0["MySQL InnoDB 与 Binlog（5 篇）"]
        C1["Pekko CDC 内核剖析（5 篇）"]
        C2["Flink CDC 深入解析（6 篇）"]
        C3["字段血缘 (3) · SeaTunnel (6)"]
    end
    subgraph L4["第四层：开放湖仓存储引擎"]
        H1["Apache Paimon 存储内核（5 篇）"]
        H2["Apache Iceberg 与 Paimon 对决（5 篇）"]
    end
    subgraph L5["第五层：分布式数据系统与 AI Agent 运行时方法论"]
        D1["一致性 · 精准一次 · 背压 QoS · 公平压测 · K8s 混沌（5 篇）"]
        A1["Aegis Agent Harness 内核剖析（9 篇）"]
    end
    L1 --> L2 --> L3 --> L4
    C0 --> C1
    C0 --> C2
    L1 -.-> A1
    L2 -.-> L5
    L3 -.-> L5
    L4 -.-> L5
```

| 读者目标 | 推荐阅读路径 |
| --- | --- |
| **生产级 AI Agent 运行时研发** | [ZIO 2（6 篇）](/zio-series/) → [Aegis Agent Harness 内核（9 篇）](/aegis-series/) → [分布式工程（5 篇）](/distributed-systems-series/) |
| **JVM / Scala 现代工程体系** | [Scala 2/3（6 篇）](/scala-series/) → [Pekko 原理（8 篇）](/pekko-internals-series/) / [ZIO 2（6 篇）](/zio-series/) → [Pekko 实战（5 篇）](/pekko-practice-series/) |
| **实时同步 / CDC 引擎研发** | [MySQL 复制内核（5 篇）](/mysql-internals-series/) → [Flink CDC（6 篇）](/flink-cdc-series/) + [Pekko CDC（5 篇）](/pekko-cdc-series/) → [分布式工程（5 篇）](/distributed-systems-series/) |
| **湖仓一体存储内核研发** | [Paimon 存储内核（5 篇）](/paimon-storage-series/) → [Iceberg 与 Paimon 对决（5 篇）](/iceberg-series/) → [分布式工程（5 篇）](/distributed-systems-series/) |
| **流计算平台与数据治理** | [ZIO 与 Flink 控制面（3 篇）](/2026/10/14/zio-flink-control-plane-1/) → [Flink 字段血缘（3 篇）](/2026/09/25/01-flink-column-lineage-background/) → [SeaTunnel Spark（6 篇）](/2025/07/20/seatunnel-spark-sourcecode/) |

  </div>
</details>

<div class="series-hub-grid" id="series-hub-grid">
{% for s in site.data.series %}
<section class="series-hub-card" data-track="{{ s.track }}" data-search="{{ s.title | downcase | escape }} {{ s.short_title | downcase | escape }} {{ s.baseline | downcase | escape }} {{ s.summary | downcase | escape }} {% for item in s.posts %}{{ item.title | downcase | escape }} {% endfor %}">
  <div class="series-hub-card-top">
    <div class="series-card-eyebrow">
      <span class="series-badge">{{ s.badge }}</span>
      {% if s.track_label %}<span class="series-track-tag">{{ s.track_label }}</span>{% endif %}
    </div>
    <h2 class="series-hub-card-title">
      <a href="{{ s.overview_url | relative_url }}">{{ s.title }}</a>
    </h2>
    {% if s.baseline %}
    <div class="series-hub-baseline">{{ s.baseline }}</div>
    {% endif %}
    <p class="series-hub-card-desc">{{ s.summary }}</p>
  </div>

  <div class="series-hub-card-bottom">
    <div class="series-card-actions">
      <a href="{{ s.overview_url | relative_url }}">系列导读 →</a>
      {% if s.posts.first and s.overview_url != s.posts.first.url %}
      <a href="{{ s.posts.first.url | relative_url }}">从第 1 篇读起</a>
      {% endif %}
      {% if s.evidence_url %}
      <a href="{{ s.evidence_url | relative_url }}">{{ s.evidence_label }}</a>
      {% endif %}
      {% if s.source_url %}
      <a href="{{ s.source_url }}" target="_blank" rel="noopener">{{ s.source_label }}</a>
      {% endif %}
    </div>

    <details class="series-toc-drawer">
      <summary class="series-toc-summary">展开目录（共 {{ s.posts | size }} 篇）</summary>
      <ol class="series-toc-list">
        {% for item in s.posts %}
        <li>
          <a href="{{ item.url | relative_url }}">{{ item.title }}</a>
        </li>
        {% endfor %}
      </ol>
    </details>
  </div>
</section>
{% endfor %}
</div>

<div class="series-hub-empty is-hidden" id="series-hub-empty">
  没有匹配当前筛选条件的专栏，试试切换上方分类或清空关键词。
</div>
