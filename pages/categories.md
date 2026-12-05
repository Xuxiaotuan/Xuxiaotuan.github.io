---
layout: categories
title: 文章分类
description: 按技术主题浏览全部文章。
keywords: 分类
comments: false
menu: 分类
permalink: /categories/
---

{% assign sorted_categories = site.categories | sort %}
{% for category in sorted_categories %}
{% assign cat_name = category[0] %}
{% if cat_name != 'cate1' and cat_name != 'cate2' %}
<h2 id="{{ cat_name }}">{{ cat_name }}</h2>
<ol class="posts-list">
{% for post in category.last %}
<li class="posts-list-item">
  <span class="posts-list-meta">{{ post.date | date:"%Y-%m-%d" }}</span>
  <a class="posts-list-name" href="{{ post.url | relative_url }}">{{ post.title }}</a>
</li>
{% endfor %}
</ol>
{% endif %}
{% endfor %}
