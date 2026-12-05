---
layout: page
title: 友情链接
description: 常读的技术博客与社区站点。
keywords: 友情链接
comments: true
toc: false
menu: 链接
permalink: /links/
---

## 常读站点

<ul>
{% for link in site.data.links %}
  {% if link.src == 'life' %}
  <li><a href="{{ link.url }}" target="_blank" rel="noopener">{{ link.name }}</a></li>
  {% endif %}
{% endfor %}
</ul>

{% assign www_links = site.data.links | where: 'src', 'www' %}
{% if www_links.size > 0 %}
## 友情链接

<ul>
{% for link in www_links %}
  <li><a href="{{ link.url }}" target="_blank" rel="noopener">{{ link.name }}</a></li>
{% endfor %}
</ul>
{% endif %}
