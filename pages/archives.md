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

{% assign count = 1 %}
{% for post in site.posts reversed %}
    {% assign year = post.date | date: '%Y' %}
    {% assign nyear = post.next.date | date: '%Y' %}
    {% if year != nyear %}
        {% assign count = count | append: ', ' %}
        {% assign counts = counts | append: count %}
        {% assign count = 1 %}
    {% else %}
        {% assign count = count | plus: 1 %}
    {% endif %}
{% endfor %}

{% assign counts = counts | split: ', ' | reverse %}
{% assign i = 0 %}
{% assign thisyear = 1 %}

{% for post in site.posts %}
    {% assign year = post.date | date: '%Y' %}
    {% assign nyear = post.next.date | date: '%Y' %}
    {% if year != nyear %}
        {% if thisyear != 1 %}
            </ol>
        {% endif %}
<h2>{{ post.date | date: '%Y' }} 年（{{ counts[i] }} 篇）</h2>
        {% if thisyear != 0 %}
            {% assign thisyear = 0 %}
        {% endif %}
        <ol class="posts-list">
        {% assign i = i | plus: 1 %}
    {% endif %}
<li class="posts-list-item">
  <span class="posts-list-meta">{{ post.date | date:"%m-%d" }}</span>
  <a class="posts-list-name" href="{{ post.url | relative_url }}">{{ post.title }}</a>
</li>
{% endfor %}
</ol>
