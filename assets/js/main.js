function toggleMenu(btn) {
  var nav = document.getElementById('site-header-nav');
  if (!nav) return;
  var isOpen = nav.classList.toggle('is-open');
  if (btn) {
    btn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
  }
}

jQuery(function ($) {
  // 1. Dark / Light Theme Toggle
  $(document).on('click', '.js-theme-toggle', function () {
    var current = document.documentElement.getAttribute('data-theme') || 'light';
    var next = current === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try {
      localStorage.setItem('xxt-theme', next);
    } catch (e) {}
    window.dispatchEvent(new CustomEvent('xxt:themechange', { detail: { theme: next } }));
  });

  // 2. Back to Top Button
  var $toTop = $('.gotop');
  $(window).on('scroll', function () {
    if ($(window).scrollTop() >= 360) {
      $toTop.fadeIn(160);
    } else {
      $toTop.fadeOut(160);
    }
  });

  $toTop.on('click', function (evt) {
    evt.preventDefault();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });

  // 3. Wrap Markdown Tables for Crisp Horizontal Scroll
  $('.markdown-body > table').each(function () {
    if (!$(this).parent().hasClass('table-scroll-wrap')) {
      $(this).wrap('<div class="table-scroll-wrap"></div>');
    }
  });

  // 4. Code Block Language Label + Copy Button
  var langNames = {
    scala: 'Scala',
    java: 'Java',
    sql: 'SQL',
    bash: 'Shell',
    sh: 'Shell',
    zsh: 'Shell',
    shell: 'Shell',
    json: 'JSON',
    yaml: 'YAML',
    yml: 'YAML',
    xml: 'XML',
    html: 'HTML',
    css: 'CSS',
    js: 'JavaScript',
    javascript: 'JavaScript',
    ts: 'TypeScript',
    typescript: 'TypeScript',
    python: 'Python',
    py: 'Python',
    go: 'Go',
    rust: 'Rust',
    toml: 'TOML',
    conf: 'HOCON / Conf',
    properties: 'Properties',
    diff: 'Diff',
    text: 'Text',
    plaintext: 'Text'
  };

  function detectLang(el) {
    var classes = (el.className || '') + ' ' + ($(el).find('code').attr('class') || '');
    var match = classes.match(/language-([a-zA-Z0-9_+-]+)/);
    if (!match) return 'Code';
    var raw = match[1].toLowerCase();
    return langNames[raw] || raw.toUpperCase();
  }

  function copyTextToClipboard(text, onDone) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(onDone).catch(function () {
        fallbackCopy(text, onDone);
      });
    } else {
      fallbackCopy(text, onDone);
    }
  }

  function fallbackCopy(text, onDone) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (e) {}
    document.body.removeChild(ta);
    if (onDone) onDone();
  }

  $('.markdown-body div.highlighter-rouge, .markdown-body > pre').each(function () {
    var $block = $(this);
    if ($block.closest('.code-block-wrap').length) return;
    var codeEl = $block.is('pre') ? $block.find('code')[0] : $block.find('pre code')[0];
    var cls = ((this.className || '') + ' ' + (codeEl ? codeEl.className : '')).toLowerCase();
    if (cls.indexOf('language-mermaid') !== -1 ||
        cls.indexOf('language-mindmap') !== -1 ||
        cls.indexOf('language-sequence') !== -1 ||
        cls.indexOf('language-flow') !== -1) {
      return;
    }

    var label = detectLang(this);
    var $wrap = $('<div class="code-block-wrap"></div>');
    var $bar = $(
      '<div class="code-block-bar">' +
        '<span class="code-lang-label"></span>' +
        '<button type="button" class="code-copy-btn" aria-label="复制代码">复制</button>' +
      '</div>'
    );
    $bar.find('.code-lang-label').text(label);
    $block.before($wrap);
    $wrap.append($bar).append($block);
  });

  $(document).on('click', '.code-copy-btn', function () {
    var $btn = $(this);
    var $pre = $btn.closest('.code-block-wrap').find('pre').first();
    if (!$pre.length) return;
    var codeText = $pre.text().replace(/\n$/, '');
    copyTextToClipboard(codeText, function () {
      $btn.addClass('is-copied').text('已复制 ✓');
      setTimeout(function () {
        $btn.removeClass('is-copied').text('复制');
      }, 1800);
    });
  });

  // 5. Lightbox Zoom Modal for Mermaid Diagrams & Article Images
  var $zoomBackdrop = $('#zoom-modal-backdrop');
  var $zoomContent = $('#zoom-modal-content');

  function openZoomWithHtml(html) {
    $zoomContent.html(html);
    $zoomBackdrop.addClass('is-open');
    document.body.style.overflow = 'hidden';
  }

  function closeZoom() {
    if (!$zoomBackdrop.hasClass('is-open')) return;
    $zoomBackdrop.removeClass('is-open');
    $zoomContent.empty();
    document.body.style.overflow = '';
  }

  $(document).on('click', '.mermaid-figure', function () {
    var svg = $(this).find('svg')[0];
    if (!svg) return;
    openZoomWithHtml(svg.outerHTML);
  });

  $(document).on('click', '.markdown-body img', function (e) {
    if ($(this).closest('a').length) return;
    e.preventDefault();
    var src = $(this).attr('src');
    var alt = $(this).attr('alt') || '';
    if (!src) return;
    var $img = $('<img>').attr('src', src).attr('alt', alt);
    $zoomContent.empty().append($img);
    $zoomBackdrop.addClass('is-open');
    document.body.style.overflow = 'hidden';
  });

  $zoomBackdrop.on('click', function (e) {
    if (e.target === this) closeZoom();
  });

  // 6. Global Command-Palette Search Modal (⌘K / Ctrl+K / /)
  var $searchBackdrop = $('#search-modal-backdrop');
  var $searchInput = $('#search-modal-input');
  var $searchResults = $('#search-modal-results');
  var searchIndex = null;
  var searchLoading = false;
  var activeResultIdx = 0;

  var defaultSuggestions = [
    {
      title: '从 Flink CDC 到 Pekko：一张新表如何批转流（系列导读）',
      url: '/pekko-cdc-series/',
      category: '专栏',
      description: '围绕 orders_06 的五篇源码文章与独立验证档案：Shared Reader、事件身份、T/J/D、LOW/HIGH/F 与 Flink CDC 3.6.0 对照。'
    },
    {
      title: 'Flink CDC 深入解析：系列导读与验证材料',
      url: '/flink-cdc-series/',
      category: '专栏',
      description: '六个阅读单元沿论文、固定提交源码与 MiniCluster/Paimon 实验拆解 Flink CDC 一致性、增量快照、恢复与 Schema 演进。'
    },
    {
      title: 'ZIO 与 Flink 控制面（三篇完整系列）',
      url: '/2026/10/14/zio-flink-control-plane-1/',
      category: 'ZIO',
      description: '基于 Scala 3 与 ZIO 2 构建 Kubernetes Flink 控制面：职责边界、ZLayer/Scope 资源管理与多副本 Savepoint 恢复验证。'
    },
    {
      title: 'Flink 字段血缘系列（一）：从表级血缘到字段血缘',
      url: '/2026/09/25/01-flink-column-lineage-background/',
      category: 'Flink',
      description: '在 Flink Planner 链路提取 RelNode 字段依赖并交付 OpenLineage 事件的设计与对比。'
    }
  ];

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function highlightTerms(text, terms) {
    var safe = escapeHtml(text);
    if (!terms || !terms.length) return safe;
    terms.forEach(function (term) {
      if (!term) return;
      var escapedTerm = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      var re = new RegExp('(' + escapedTerm + ')', 'gi');
      safe = safe.replace(re, '<mark>$1</mark>');
    });
    return safe;
  }

  function renderResults(list, terms) {
    activeResultIdx = 0;
    if (!list.length) {
      $searchResults.html('<li class="search-empty-hint">未找到匹配内容，试试换个关键词（如 <code>CDC</code>、<code>Paimon</code>、<code>Sharding</code>、<code>SeaTunnel</code>）</li>');
      return;
    }
    var html = list.map(function (item, idx) {
      var cat = item.category ? '<span class="search-result-cat">' + escapeHtml(item.category) + '</span>' : '';
      var desc = item.description ? '<p class="search-result-desc">' + highlightTerms(item.description, terms) + '</p>' : '';
      return (
        '<li class="search-result-item' + (idx === 0 ? ' is-active' : '') + '" data-idx="' + idx + '">' +
          '<a href="' + escapeHtml(item.url) + '">' +
            '<div class="search-result-top">' +
              '<span class="search-result-title">' + highlightTerms(item.title, terms) + '</span>' +
              cat +
            '</div>' +
            desc +
          '</a>' +
        '</li>'
      );
    }).join('');
    $searchResults.html(html);
  }

  function ensureSearchIndex(cb) {
    if (searchIndex) {
      cb(searchIndex);
      return;
    }
    if (searchLoading) return;
    searchLoading = true;
    var url = (window.XXT_CONFIG && window.XXT_CONFIG.searchJsonUrl) || '/assets/search_data.json';
    $.getJSON(url)
      .done(function (data) {
        searchIndex = Array.isArray(data) ? data : [];
      })
      .fail(function () {
        searchIndex = defaultSuggestions;
      })
      .always(function () {
        searchLoading = false;
        cb(searchIndex || defaultSuggestions);
      });
  }

  function runSearch(query) {
    var q = $.trim(query || '');
    if (!q) {
      renderResults(defaultSuggestions, []);
      return;
    }
    var terms = q.toLowerCase().split(/\s+/).filter(Boolean);
    ensureSearchIndex(function (items) {
      var scored = [];
      items.forEach(function (it) {
        var title = (it.title || '').toLowerCase();
        var kw = (it.keywords || '').toLowerCase();
        var cat = (it.category || '').toLowerCase();
        var desc = (it.description || '').toLowerCase();
        var score = 0;
        var matchedAll = terms.every(function (t) {
          var inTitle = title.indexOf(t) !== -1;
          var inKw = kw.indexOf(t) !== -1 || cat.indexOf(t) !== -1;
          var inDesc = desc.indexOf(t) !== -1;
          if (inTitle) score += 10;
          if (inKw) score += 5;
          if (inDesc) score += 2;
          return inTitle || inKw || inDesc;
        });
        if (matchedAll && score > 0) {
          scored.push({ item: it, score: score });
        }
      });
      scored.sort(function (a, b) { return b.score - a.score; });
      renderResults(scored.slice(0, 12).map(function (s) { return s.item; }), terms);
    });
  }

  function openSearchModal() {
    closeZoom();
    $searchBackdrop.addClass('is-open');
    document.body.style.overflow = 'hidden';
    runSearch($searchInput.val());
    setTimeout(function () {
      $searchInput.trigger('focus');
    }, 20);
    ensureSearchIndex(function () {});
  }

  function closeSearchModal() {
    if (!$searchBackdrop.hasClass('is-open')) return;
    $searchBackdrop.removeClass('is-open');
    document.body.style.overflow = '';
  }

  $(document).on('click', '.js-open-search', function (e) {
    e.preventDefault();
    openSearchModal();
  });

  $('#search-modal-close').on('click', closeSearchModal);
  $searchBackdrop.on('click', function (e) {
    if (e.target === this) closeSearchModal();
  });

  $searchInput.on('input', function () {
    runSearch(this.value);
  });

  function updateActiveSearchItem(nextIdx) {
    var $items = $searchResults.find('.search-result-item');
    if (!$items.length) return;
    activeResultIdx = (nextIdx + $items.length) % $items.length;
    $items.removeClass('is-active');
    var $cur = $items.eq(activeResultIdx).addClass('is-active');
    if ($cur[0] && $cur[0].scrollIntoView) {
      $cur[0].scrollIntoView({ block: 'nearest' });
    }
  }

  $(document).on('keydown', function (e) {
    var isCmdK = (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k';
    if (isCmdK) {
      e.preventDefault();
      if ($searchBackdrop.hasClass('is-open')) {
        closeSearchModal();
      } else {
        openSearchModal();
      }
      return;
    }

    var tag = (e.target && e.target.tagName || '').toLowerCase();
    var isEditable = tag === 'input' || tag === 'textarea' || tag === 'select' || (e.target && e.target.isContentEditable);

    if (e.key === '/' && !isEditable && !$searchBackdrop.hasClass('is-open')) {
      e.preventDefault();
      openSearchModal();
      return;
    }

    if (e.key === 'Escape') {
      closeZoom();
      closeSearchModal();
      return;
    }

    if ($searchBackdrop.hasClass('is-open')) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        updateActiveSearchItem(activeResultIdx + 1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        updateActiveSearchItem(activeResultIdx - 1);
      } else if (e.key === 'Enter') {
        var $activeLink = $searchResults.find('.search-result-item.is-active a');
        if ($activeLink.length) {
          e.preventDefault();
          window.location.href = $activeLink.attr('href');
        }
      }
    }
  });
});
