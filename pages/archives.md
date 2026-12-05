---
layout: page
title: 文章归档
description: 按年份整理的全部历史文章。
keywords: 归档
comments: false
toc: false
menu: 归档
permalink: /archives/
---

{% assign posts_by_year = site.posts | group_by_exp: "post", "post.date | date: '%Y'" %}
{% for year_group in posts_by_year %}
<h2>{{ year_group.name }} 年（{{ year_group.items | size }} 篇）</h2>
<ol class="posts-list">
{% for post in year_group.items %}
<li class="posts-list-item">
  <span class="posts-list-meta">{{ post.date | date: "%m-%d" }}</span>
  <a class="posts-list-name" href="{{ post.url | relative_url }}">{{ post.title }}</a>
</li>
{% endfor %}
</ol>
{% endfor %}
