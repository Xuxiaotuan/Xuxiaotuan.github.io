---
layout: page
title: 开源项目
description: 围绕流式数据同步、控制面与数据集成的开源仓库与实验工程。
keywords: 开源, open-source, GitHub, Pekko, Flink, ZIO
comments: false
toc: false
menu: 开源
permalink: /open-source/
---

## 核心研究仓库

- **[pekko-reference](https://github.com/Xuxiaotuan/pekko-reference)**：基于 Apache Pekko 1.1、Cluster Sharding 与 Pekko Streams 构建的表级自治 MySQL CDC 引擎（含 Shared Reader、确定性身份、T/J/D 恢复与在线 DDL）。配套阅读：[Pekko CDC 系列导读]({{ '/pekko-cdc-series/' | relative_url }})。
- **[zio-flink-operator-lab](https://github.com/Xuxiaotuan/zio-flink-operator-lab)**：使用 Scala 3 与 ZIO 2 探索 Kubernetes 上 Flink 异步控制面的职责拆解、多副本租约与 Savepoint 恢复验证。配套阅读：[ZIO 与 Flink 控制面系列]({{ '/2026/10/14/zio-flink-control-plane-1/' | relative_url }})。
- **[Xuxiaotuan.github.io](https://github.com/Xuxiaotuan/Xuxiaotuan.github.io)**：本站源码与公开验证材料归档（含 [Flink CDC 实验证据包]({{ '/flink-cdc-series/#公开材料怎样使用' | relative_url }})）。

{% if site.github.public_repositories %}
## GitHub 公开仓库（按 Star 排序）

<div class="repo-list">
{% assign sorted_repos = site.github.public_repositories | sort: 'stargazers_count' | reverse %}
{% for repo in sorted_repos %}
  <div class="repo-list-item">
    <h3 class="repo-list-name">
      <a href="{{ repo.html_url }}" target="_blank" rel="noopener">{{ repo.name }}</a>
    </h3>
    {% if repo.description %}
    <p class="repo-list-description">{{ repo.description }}</p>
    {% endif %}
    <p class="repo-list-meta">
      <span class="meta-info"><span class="octicon octicon-star"></span> {{ repo.stargazers_count }}</span>
      <span class="meta-info"><span class="octicon octicon-git-branch"></span> {{ repo.forks_count }}</span>
      <span class="meta-info"><span class="octicon octicon-clock"></span> {{ repo.updated_at | date: '%Y-%m-%d' }}</span>
    </p>
  </div>
{% endfor %}
</div>
{% else %}
> 更多公开仓库可直接访问 [GitHub @{{ site.github_username }}](https://github.com/{{ site.github_username }})。
{% endif %}
