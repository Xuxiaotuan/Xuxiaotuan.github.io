(function () {
  document.addEventListener('DOMContentLoaded', function () {
    var article = document.querySelector('.article-content');
    var tocContainer = document.querySelector('.post-directory');
    var tocTitle = document.querySelector('.post-directory-title');
    var tocModule = document.getElementById('post-directory-module');

    function hideToc() {
      if (tocTitle) tocTitle.style.display = 'none';
      if (tocModule) tocModule.style.display = 'none';
    }

    if (!article || !tocContainer || article.getAttribute('data-toc-disabled') === 'true') {
      hideToc();
      return;
    }

    function filterHeaders(selector) {
      return Array.from(article.querySelectorAll(selector)).filter(function (el) {
        return !el.closest('blockquote, .article-copyright, .series-banner');
      });
    }

    var headers = filterHeaders('h2, h3');
    if (headers.length < 2) {
      headers = filterHeaders('h2, h3, h4');
    }

    if (headers.length < 2) {
      hideToc();
      return;
    }

    function escapeHtml(str) {
      return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    function cleanHeadingText(el) {
      var clone = el.cloneNode(true);
      clone.querySelectorAll('.heading-anchor').forEach(function (a) { a.remove(); });
      return (clone.textContent || '').trim();
    }

    var usedIds = {};
    var items = headers.map(function (el, idx) {
      var id = el.id;
      if (!id) {
        var raw = cleanHeadingText(el).toLowerCase()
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

      return {
        id: id,
        level: parseInt(el.tagName.replace('H', ''), 10) || 2,
        text: cleanHeadingText(el),
        el: el
      };
    });

    var minLevel = Math.min.apply(null, items.map(function (it) { return it.level; }));

    var desktopHtml = '<ul class="toc">';
    var mobileHtml = '<details class="mobile-toc"><summary>本文目录（共 ' + items.length + ' 节）</summary><ul class="mobile-toc-list">';

    items.forEach(function (item) {
      var normalizedLevel = Math.min(4, Math.max(2, item.level - minLevel + 2));
      var href = '#' + encodeURIComponent(item.id);
      var safeText = escapeHtml(item.text);

      desktopHtml += '<li class="toc-item toc-level-' + normalizedLevel + '">' +
        '<a class="jumper" href="' + href + '" data-target-id="' + escapeHtml(item.id) + '" title="' + safeText + '">' +
        safeText + '</a></li>';

      mobileHtml += '<li class="' + (normalizedLevel > 2 ? 'is-sub' : '') + '">' +
        '<a class="mobile-jumper" href="' + href + '" data-target-id="' + escapeHtml(item.id) + '">' +
        safeText + '</a></li>';
    });

    desktopHtml += '</ul>';
    mobileHtml += '</ul></details>';

    tocContainer.innerHTML = desktopHtml;

    var mobileSlot = document.getElementById('mobile-toc-slot');
    if (mobileSlot) {
      mobileSlot.innerHTML = mobileHtml;
    }

    var jumpers = Array.from(tocContainer.querySelectorAll('.jumper'));

    function scrollToHeading(targetId) {
      var targetEl = document.getElementById(targetId);
      if (!targetEl) return;
      var top = targetEl.getBoundingClientRect().top + window.pageYOffset - 20;
      window.history.replaceState(null, '', '#' + encodeURIComponent(targetId));
      window.scrollTo({ top: top, behavior: 'smooth' });
    }

    tocContainer.addEventListener('click', function (e) {
      var jumper = e.target.closest('.jumper');
      if (!jumper) return;
      e.preventDefault();
      scrollToHeading(jumper.getAttribute('data-target-id'));
    });

    document.addEventListener('click', function (e) {
      var mJumper = e.target.closest('.mobile-jumper');
      if (!mJumper) return;
      e.preventDefault();
      var details = mJumper.closest('details');
      if (details) details.open = false;
      scrollToHeading(mJumper.getAttribute('data-target-id'));
    });

    var activeIdx = -1;
    var ticking = false;

    function updateActiveToc() {
      ticking = false;
      if (!items.length) return;

      var threshold = 100;
      var currentIdx = 0;

      for (var i = 0; i < items.length; i++) {
        var rect = items[i].el.getBoundingClientRect();
        if (rect.top <= threshold) {
          currentIdx = i;
        } else {
          break;
        }
      }

      if ((window.innerHeight + window.pageYOffset) >= (document.documentElement.scrollHeight - 24)) {
        currentIdx = items.length - 1;
      }

      if (currentIdx !== activeIdx) {
        activeIdx = currentIdx;
        jumpers.forEach(function (j, idx) {
          if (idx === activeIdx) {
            j.classList.add('on');
          } else {
            j.classList.remove('on');
          }
        });
        var activeNode = jumpers[activeIdx];
        if (activeNode && tocContainer.scrollHeight > tocContainer.clientHeight) {
          var itemTop = activeNode.offsetTop;
          var itemBottom = itemTop + activeNode.offsetHeight;
          var viewTop = tocContainer.scrollTop;
          var viewBottom = viewTop + tocContainer.clientHeight;
          if (itemTop < viewTop + 24 || itemBottom > viewBottom - 24) {
            tocContainer.scrollTop = Math.max(0, itemTop - tocContainer.clientHeight / 2);
          }
        }
      }
    }

    function requestTocTick() {
      if (!ticking) {
        ticking = true;
        window.requestAnimationFrame(updateActiveToc);
      }
    }

    window.addEventListener('scroll', requestTocTick, { passive: true });
    window.addEventListener('resize', requestTocTick, { passive: true });
    updateActiveToc();
  });
})();
