---
layout: page
title: 知识片段
description: 零散的技术备忘与简短工程观点。
keywords: fragments, 知识片段
comments: false
toc: false
mermaid: true
menu: 片段
permalink: /fragments/
---

{% assign tagliststr = '' %}
{% for item in site.fragments %}
{% if item.title != "Fragment Template" %}
  {% for tag in item.tags %}
    {% unless tagliststr contains tag %}
      {% if tagliststr != '' %}{% assign tagliststr = tagliststr | append: ',' %}{% endif %}
      {% assign tagliststr = tagliststr | append: tag %}
    {% endunless %}
  {% endfor %}
{% endif %}
{% endfor %}

{% assign taglist = tagliststr | split: ',' | sort_natural %}

{% if taglist.size > 0 %}
<ul class="category-pill-list">
  <li><a class="category-pill" href="{{ '/fragments/' | relative_url }}">全部</a></li>
  {% for tag in taglist %}
  <li><a class="category-pill" href="{{ '/fragments/' | relative_url }}?tag={{ tag }}">#{{ tag }}</a></li>
  {% endfor %}
</ul>
{% endif %}

<ul class="posts-list">
{% for item in site.fragments %}
{% if item.title != "Fragment Template" %}
<li class="posts-list-item listing-item" tags="{% for tag in item.tags %}{{ tag }} {% endfor %}">
  <a href="{{ item.url | relative_url }}">{{ item.title }}</a>
  {% for tag in item.tags %}
  <a class="category-pill" style="padding: 1px 7px; font-size: 11.5px;" href="{{ '/fragments/' | relative_url }}?tag={{ tag }}" title="{{ tag }}">{{ tag }}</a>
  {% endfor %}
</li>
{% endif %}
{% endfor %}
</ul>

<script>
jQuery(function() {
    var params = new URLSearchParams(window.location.search);
    var tag = params.get('tag');
    if (!tag) return;
    $(".listing-item").each(function() {
        if (($(this).attr('tags') || '').indexOf(tag) < 0) {
            $(this).css('display', 'none');
        }
    });
});
</script>
