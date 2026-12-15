function toggleMenu(btn) {
  var nav = document.getElementById('site-header-nav');
  if (!nav) return;
  var isOpen = nav.classList.toggle('is-open');
  if (btn) {
    btn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
  }
}

(function () {
  function copyText(text, onDone) {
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

  function escapeHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  document.addEventListener('DOMContentLoaded', function () {
    // 1. Dark / Light Theme Toggle
    document.addEventListener('click', function (e) {
      var toggleBtn = e.target.closest('.js-theme-toggle');
      if (!toggleBtn) return;
      var current = document.documentElement.getAttribute('data-theme') || 'light';
      var next = current === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      try { localStorage.setItem('xxt-theme', next); } catch (err) {}
      window.dispatchEvent(new CustomEvent('xxt:themechange', { detail: { theme: next } }));
    });

    // 2. Back to Top Button
    var toTopBtn = document.querySelector('.gotop');
    if (toTopBtn) {
      var updateTopVisibility = function () {
        if (window.pageYOffset >= 360) {
          toTopBtn.classList.add('is-visible');
        } else {
          toTopBtn.classList.remove('is-visible');
        }
      };
      window.addEventListener('scroll', updateTopVisibility, { passive: true });
      updateTopVisibility();

      toTopBtn.addEventListener('click', function (e) {
        e.preventDefault();
        window.scrollTo({ top: 0, behavior: 'smooth' });
      });
    }

    // 3. Wrap Markdown Tables for Crisp Horizontal Scroll
    document.querySelectorAll('.markdown-body > table').forEach(function (table) {
      if (table.parentElement && table.parentElement.classList.contains('table-scroll-wrap')) return;
      var wrap = document.createElement('div');
      wrap.className = 'table-scroll-wrap';
      table.parentNode.insertBefore(wrap, table);
      wrap.appendChild(table);
    });

    // 4. Deterministic Heading IDs + Direct Section Link Copy (#)
    var usedIds = {};
    document.querySelectorAll('.article-content h2, .article-content h3, .article-content h4').forEach(function (el, idx) {
      if (el.closest('blockquote, .article-copyright, .series-banner')) return;
      var id = el.id;
      if (!id) {
        var raw = (el.textContent || '').trim().toLowerCase()
          .replace(/\s+/g, '-')
          .replace(/[^\w\u4e00-\u9fa5\-]/g, '');
        id = raw || ('section-' + (idx + 1));
      }
      if (usedIds[id]) {
        var suffix = 2;
        while (usedIds[id + '-' + suffix]) suffix++;
        id = id + '-' + suffix;
      }
      usedIds[id] = true;
      el.id = id;

      if ((el.tagName === 'H2' || el.tagName === 'H3') && !el.querySelector('.heading-anchor')) {
        var anchor = document.createElement('a');
        anchor.className = 'heading-anchor';
        anchor.href = '#' + encodeURIComponent(id);
        anchor.setAttribute('data-anchor-id', id);
        anchor.setAttribute('aria-label', '复制本节链接');
        anchor.setAttribute('title', '点击复制本节直达链接');
        anchor.textContent = '#';
        el.appendChild(anchor);
      }
    });

    document.addEventListener('click', function (e) {
      var anchor = e.target.closest('.heading-anchor');
      if (!anchor) return;
      e.preventDefault();
      var id = anchor.getAttribute('data-anchor-id');
      var hash = '#' + encodeURIComponent(id);
      window.history.replaceState(null, '', hash);
      var url = window.location.origin + window.location.pathname + hash;
      copyText(url, function () {
        anchor.classList.add('is-copied');
        anchor.textContent = '✓ 已复制';
        setTimeout(function () {
          anchor.classList.remove('is-copied');
          anchor.textContent = '#';
        }, 1600);
      });
    });

    // 5. Code Block Language Label + One-Click Copy Button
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
      var codeEl = el.querySelector('code');
      var classes = (el.className || '') + ' ' + (codeEl ? codeEl.className : '');
      var match = classes.match(/language-([a-zA-Z0-9_+-]+)/);
      if (!match) return 'Code';
      var raw = match[1].toLowerCase();
      return langNames[raw] || raw.toUpperCase();
    }

    document.querySelectorAll('.markdown-body div.highlighter-rouge, .markdown-body > pre').forEach(function (block) {
      if (block.closest('.code-block-wrap')) return;
      var codeEl = block.tagName === 'PRE' ? block.querySelector('code') : block.querySelector('pre code');
      var cls = ((block.className || '') + ' ' + (codeEl ? codeEl.className : '')).toLowerCase();
      if (cls.indexOf('language-mermaid') !== -1 ||
          cls.indexOf('language-mindmap') !== -1 ||
          cls.indexOf('language-sequence') !== -1 ||
          cls.indexOf('language-flow') !== -1) {
        return;
      }

      var wrap = document.createElement('div');
      wrap.className = 'code-block-wrap';

      var bar = document.createElement('div');
      bar.className = 'code-block-bar';

      var langSpan = document.createElement('span');
      langSpan.className = 'code-lang-label';
      langSpan.textContent = detectLang(block);

      var copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'code-copy-btn';
      copyBtn.setAttribute('aria-label', '复制代码');
      copyBtn.textContent = '复制';

      bar.appendChild(langSpan);
      bar.appendChild(copyBtn);
      block.parentNode.insertBefore(wrap, block);
      wrap.appendChild(bar);
      wrap.appendChild(block);
    });

    document.addEventListener('click', function (e) {
      var copyBtn = e.target.closest('.code-copy-btn');
      if (!copyBtn) return;
      var wrap = copyBtn.closest('.code-block-wrap');
      var pre = wrap ? wrap.querySelector('pre') : null;
      if (!pre) return;
      var codeText = (pre.textContent || '').replace(/\n$/, '');
      copyText(codeText, function () {
        copyBtn.classList.add('is-copied');
        copyBtn.textContent = '已复制 ✓';
        setTimeout(function () {
          copyBtn.classList.remove('is-copied');
          copyBtn.textContent = '复制';
        }, 1800);
      });
    });

    // 6. Lightbox Zoom Modal for Diagrams & Article Images
    var zoomBackdrop = document.getElementById('zoom-modal-backdrop');
    var zoomContent = document.getElementById('zoom-modal-content');

    function closeZoom() {
      if (!zoomBackdrop || !zoomBackdrop.classList.contains('is-open')) return;
      zoomBackdrop.classList.remove('is-open');
      zoomContent.innerHTML = '';
      document.body.style.overflow = '';
    }

    document.addEventListener('click', function (e) {
      var fig = e.target.closest('.mermaid-figure, .sequence-figure');
      if (fig && zoomBackdrop && zoomContent) {
        var svg = fig.querySelector('svg');
        if (!svg) return;
        zoomContent.innerHTML = svg.outerHTML;
        zoomBackdrop.classList.add('is-open');
        document.body.style.overflow = 'hidden';
        return;
      }

      var img = e.target.closest('.markdown-body img');
      if (img && !img.closest('a') && zoomBackdrop && zoomContent) {
        e.preventDefault();
        var src = img.getAttribute('src');
        if (!src) return;
        var clone = document.createElement('img');
        clone.src = src;
        clone.alt = img.getAttribute('alt') || '';
        zoomContent.innerHTML = '';
        zoomContent.appendChild(clone);
        zoomBackdrop.classList.add('is-open');
        document.body.style.overflow = 'hidden';
      }
    });

    if (zoomBackdrop) {
      zoomBackdrop.addEventListener('click', function (e) {
        if (e.target === zoomBackdrop) closeZoom();
      });
    }

    // 7. Global Command-Palette Search Modal (⌘K / Ctrl+K / /)
    var searchBackdrop = document.getElementById('search-modal-backdrop');
    var searchInput = document.getElementById('search-modal-input');
    var searchResults = document.getElementById('search-modal-results');
    var searchClose = document.getElementById('search-modal-close');
    var searchIndex = null;
    var searchLoading = false;
    var activeResultIdx = 0;

    var defaultSuggestions = [
      {
        title: 'Apache Paimon 存储内核解析（五篇完整专栏 + 实机验证档案）',
        url: '/paimon-storage-series/',
        category: '专栏',
        description: '基于 Paimon 1.2.0、RustFS 对象存储、MySQL JdbcCatalog 与 Pekko 查询网关，拆解 Snapshot 原子发布、Deletion Vectors、Changelog、OCC 矩阵与慢查询保护。'
      },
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
      if (!searchResults) return;
      activeResultIdx = 0;
      if (!list.length) {
        searchResults.innerHTML = '<li class="search-empty-hint">未找到匹配内容，试试换个关键词（如 <code>CDC</code>、<code>Paimon</code>、<code>Sharding</code>、<code>SeaTunnel</code>）</li>';
        return;
      }
      searchResults.innerHTML = list.map(function (item, idx) {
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
    }

    function ensureSearchIndex(cb) {
      if (searchIndex) {
        cb(searchIndex);
        return;
      }
      if (searchLoading) return;
      searchLoading = true;
      var url = (window.XXT_CONFIG && window.XXT_CONFIG.searchJsonUrl) || '/assets/search_data.json';
      fetch(url)
        .then(function (res) { return res.ok ? res.json() : defaultSuggestions; })
        .then(function (data) { searchIndex = Array.isArray(data) ? data : defaultSuggestions; })
        .catch(function () { searchIndex = defaultSuggestions; })
        .finally(function () {
          searchLoading = false;
          cb(searchIndex || defaultSuggestions);
        });
    }

    function runSearch(query) {
      var q = (query || '').trim();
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
      if (!searchBackdrop || !searchInput) return;
      closeZoom();
      searchBackdrop.classList.add('is-open');
      document.body.style.overflow = 'hidden';
      runSearch(searchInput.value);
      setTimeout(function () { searchInput.focus(); }, 20);
      ensureSearchIndex(function () {});
    }

    function closeSearchModal() {
      if (!searchBackdrop || !searchBackdrop.classList.contains('is-open')) return;
      searchBackdrop.classList.remove('is-open');
      document.body.style.overflow = '';
    }

    document.addEventListener('click', function (e) {
      if (e.target.closest('.js-open-search')) {
        e.preventDefault();
        openSearchModal();
      }
    });

    if (searchClose) searchClose.addEventListener('click', closeSearchModal);
    if (searchBackdrop) {
      searchBackdrop.addEventListener('click', function (e) {
        if (e.target === searchBackdrop) closeSearchModal();
      });
    }
    if (searchInput) {
      searchInput.addEventListener('input', function () {
        runSearch(searchInput.value);
      });
    }

    function updateActiveSearchItem(nextIdx) {
      if (!searchResults) return;
      var items = searchResults.querySelectorAll('.search-result-item');
      if (!items.length) return;
      activeResultIdx = (nextIdx + items.length) % items.length;
      items.forEach(function (el, i) {
        if (i === activeResultIdx) {
          el.classList.add('is-active');
          if (el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
        } else {
          el.classList.remove('is-active');
        }
      });
    }

    document.addEventListener('keydown', function (e) {
      var isCmdK = (e.metaKey || e.ctrlKey) && (e.key || '').toLowerCase() === 'k';
      if (isCmdK) {
        e.preventDefault();
        if (searchBackdrop && searchBackdrop.classList.contains('is-open')) {
          closeSearchModal();
        } else {
          openSearchModal();
        }
        return;
      }

      var tag = (e.target && e.target.tagName || '').toLowerCase();
      var isEditable = tag === 'input' || tag === 'textarea' || tag === 'select' || (e.target && e.target.isContentEditable);

      if (e.key === '/' && !isEditable && (!searchBackdrop || !searchBackdrop.classList.contains('is-open'))) {
        e.preventDefault();
        openSearchModal();
        return;
      }

      if (e.key === 'Escape') {
        closeZoom();
        closeSearchModal();
        return;
      }

      if (searchBackdrop && searchBackdrop.classList.contains('is-open')) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          updateActiveSearchItem(activeResultIdx + 1);
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          updateActiveSearchItem(activeResultIdx - 1);
        } else if (e.key === 'Enter' && searchResults) {
          var activeLink = searchResults.querySelector('.search-result-item.is-active a');
          if (activeLink) {
            e.preventDefault();
            window.location.href = activeLink.getAttribute('href');
          }
        }
      }
    });

    // 7. Homepage Featured Series Track Tabs
    var homeSeriesGrid = document.getElementById('home-series-grid');
    if (homeSeriesGrid) {
      var homeTabs = document.querySelectorAll('[data-home-track]');
      var homeCards = homeSeriesGrid.querySelectorAll('.series-card');
      homeTabs.forEach(function (tab) {
        tab.addEventListener('click', function () {
          var track = tab.getAttribute('data-home-track');
          homeTabs.forEach(function (btn) {
            var active = btn === tab;
            btn.classList.toggle('is-active', active);
            btn.setAttribute('aria-selected', active ? 'true' : 'false');
          });
          homeCards.forEach(function (card) {
            var show = track === 'featured'
              ? card.getAttribute('data-featured') === 'true'
              : card.getAttribute('data-track') === track;
            card.classList.toggle('is-hidden', !show);
          });
        });
      });
    }

    // 8. Series Hub (/series/) Track Filter, Search, Expand/Collapse & Roadmap Mermaid Rerender
    var hubGrid = document.getElementById('series-hub-grid');
    if (hubGrid) {
      var hubTabs = document.querySelectorAll('[data-hub-track]');
      var hubCards = hubGrid.querySelectorAll('.series-hub-card');
      var hubSearch = document.getElementById('series-hub-search');
      var hubEmpty = document.getElementById('series-hub-empty');
      var toggleAllBtn = document.getElementById('series-toggle-all');
      var activeHubTrack = 'all';

      var applyHubFilter = function () {
        var q = (hubSearch && hubSearch.value || '').trim().toLowerCase();
        var visibleCount = 0;
        hubCards.forEach(function (card) {
          var matchTrack = activeHubTrack === 'all' || card.getAttribute('data-track') === activeHubTrack;
          var haystack = card.getAttribute('data-search') || '';
          var matchQuery = !q || haystack.indexOf(q) !== -1;
          var show = matchTrack && matchQuery;
          card.classList.toggle('is-hidden', !show);
          if (show) visibleCount++;
        });
        if (hubEmpty) {
          hubEmpty.classList.toggle('is-hidden', visibleCount > 0);
        }
      };

      hubTabs.forEach(function (tab) {
        tab.addEventListener('click', function () {
          activeHubTrack = tab.getAttribute('data-hub-track') || 'all';
          hubTabs.forEach(function (btn) {
            var active = btn === tab;
            btn.classList.toggle('is-active', active);
            btn.setAttribute('aria-selected', active ? 'true' : 'false');
          });
          applyHubFilter();
        });
      });

      if (hubSearch) {
        hubSearch.addEventListener('input', applyHubFilter);
      }

      if (toggleAllBtn) {
        toggleAllBtn.addEventListener('click', function () {
          var nextOpen = toggleAllBtn.getAttribute('data-expanded') !== 'true';
          toggleAllBtn.setAttribute('data-expanded', nextOpen ? 'true' : 'false');
          toggleAllBtn.textContent = nextOpen ? '收起全部目录' : '展开全部目录';
          hubGrid.querySelectorAll('.series-toc-drawer').forEach(function (drawer) {
            if (!drawer.closest('.series-hub-card.is-hidden')) {
              drawer.open = nextOpen;
            }
          });
        });
      }

      var roadmapDrawer = document.getElementById('series-roadmap-drawer');
      if (roadmapDrawer) {
        roadmapDrawer.addEventListener('toggle', function () {
          if (roadmapDrawer.open) {
            window.dispatchEvent(new CustomEvent('xxt:themechange', {
              detail: { theme: document.documentElement.getAttribute('data-theme') || 'light' }
            }));
          }
        });
      }
    }
  });
})();
