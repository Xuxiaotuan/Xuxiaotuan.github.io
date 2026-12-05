---
layout: wiki
title: 个人维基
description: 常用命令、开发速查与结构化笔记索引。
keywords: 维基, Wiki
comments: false
copyright: false
menu: 维基
permalink: /wiki/
---

{% case site.components.wiki.view %}

{% when 'list' %}

<ul class="posts-list">
{% for wiki in site.wiki %}
{% if wiki.title != "Wiki Template" and wiki.topmost == true %}
<li class="posts-list-item"><a href="{{ wiki.url | relative_url }}"><span class="top-most-flag">置顶</span>{{ wiki.title }}</a></li>
{% endif %}
{% endfor %}
{% for wiki in site.wiki %}
{% if wiki.title != "Wiki Template" and wiki.topmost != true %}
<li class="posts-list-item"><a href="{{ wiki.url | relative_url }}">{{ wiki.title }}{% if wiki.layout == 'mindmap' %} <span class="series-badge">Mindmap</span>{% endif %}</a></li>
{% endif %}
{% endfor %}
</ul>

{% when 'cate' %}

{% assign item_grouped = site.wiki | where_exp: 'item', 'item.title != "Wiki Template"' | group_by: 'cate1' | sort: 'name' %}
{% for group in item_grouped %}
### {{ group.name }}
{% assign cate_items = group.items | sort: 'title' %}
{% assign item2_grouped = cate_items | group_by: 'cate2' | sort: 'name' %}
{% for sub_group in item2_grouped %}
{% assign name_len = sub_group.name | size %}
{% if name_len > 0 -%}
**{{ sub_group.name }}**（{{ sub_group.items | size }}）：
{%- endif -%}
{%- assign item_count = sub_group.items | size -%}
{%- assign item_index = 0 -%}
{%- for item in sub_group.items -%}
{%- assign item_index = item_index | plus: 1 -%}
<a href="{%- if item.type == 'link' -%}{{ item.link }}{%- else -%}{{ item.url | relative_url }}{%- endif -%}" style="display:inline-block;padding:0.35em 0.5em" {% if item.type == 'link' %} target="_blank" rel="noopener" {% endif %}>{{ item.title }}{% if item.layout == 'mindmap' %} <span class="series-badge">Mindmap</span>{% endif %}</a>{%- if item_index < item_count -%}<span> · </span>{%- endif -%}
{%- endfor -%}
{% endfor %}
{% endfor %}

{% endcase %}
