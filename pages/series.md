---
layout: page
title: 系列专栏
description: 按问题主线、固定版本源码与实验边界组织的长文专栏索引。
keywords: 专栏, 系列文章, Apache Paimon, Pekko CDC, Flink CDC, ZIO, SeaTunnel, 字段血缘
comments: false
menu: 专栏
toc: true
permalink: /series/
---

按研究主题组织的完整系列文章。每个系列围绕一条核心工程主线展开，固定源码基线与实验版本，方便按顺序系统阅读或对照排查问题。

{% for s in site.data.series %}
## {{ s.title }}

> **{{ s.badge }}**{% if s.baseline %} · 基线：`{{ s.baseline }}`{% endif %}{% if s.overview_url and s.overview_url != s.posts.first.url %} · [系列导读]({{ s.overview_url | relative_url }}){% endif %}{% if s.evidence_url %} · [{{ s.evidence_label }}]({{ s.evidence_url | relative_url }}){% endif %}

{{ s.summary }}

{% for item in s.posts %}
{{ forloop.index }}. [{{ item.title }}]({{ item.url | relative_url }})
{% endfor %}

{% endfor %}
