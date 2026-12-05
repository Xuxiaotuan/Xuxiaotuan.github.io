(function ($) {
  $(function () {
    var $article = $('.article-content');
    var $tocContainer = $('.post-directory');
    var $tocTitle = $('.post-directory-title');
    var $tocModule = $('#post-directory-module');

    if (!$article.length || !$tocContainer.length || $article.attr('data-toc-disabled') === 'true') {
      $tocTitle.hide();
      $tocModule.hide();
      return;
    }

    var filterHeaders = function (selector) {
      return $article.find(selector).filter(function () {
        return $(this).closest('blockquote, .article-copyright, .series-banner').length === 0;
      });
    };

    var $headers = filterHeaders('h2, h3');
    if ($headers.length < 2) {
      $headers = filterHeaders('h2, h3, h4');
    }

    if ($headers.length < 2) {
      $tocTitle.hide();
      $tocModule.hide();
      return;
    }

    function escapeHtml(str) {
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    var usedIds = {};
    var items = [];

    $headers.each(function (idx, el) {
      var id = el.id;
      if (!id) {
        var raw = $(el).text().trim().toLowerCase()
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

      var level = parseInt(el.tagName.replace('H', ''), 10) || 2;
      var text = $(el).text().trim();
      items.push({
        id: id,
        level: level,
        text: text,
        el: el
      });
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

    $tocContainer.html(desktopHtml);

    var $mobileSlot = $('#mobile-toc-slot');
    if ($mobileSlot.length) {
      $mobileSlot.html(mobileHtml);
    }

    var $jumpers = $tocContainer.find('.jumper');

    function scrollToHeading(targetId) {
      var targetEl = document.getElementById(targetId);
      if (!targetEl) return;
      var top = targetEl.getBoundingClientRect().top + window.pageYOffset - 20;
      window.history.replaceState(null, '', '#' + encodeURIComponent(targetId));
      window.scrollTo({ top: top, behavior: 'smooth' });
    }

    $tocContainer.on('click', '.jumper', function (e) {
      e.preventDefault();
      var targetId = $(this).attr('data-target-id');
      scrollToHeading(targetId);
    });

    $(document).on('click', '.mobile-jumper', function (e) {
      e.preventDefault();
      var targetId = $(this).attr('data-target-id');
      var details = $(this).closest('details')[0];
      if (details) details.open = false;
      scrollToHeading(targetId);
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
        $jumpers.removeClass('on');
        var $active = $jumpers.eq(activeIdx).addClass('on');
        var activeNode = $active[0];
        var containerNode = $tocContainer[0];
        if (activeNode && containerNode && containerNode.scrollHeight > containerNode.clientHeight) {
          var itemTop = activeNode.offsetTop;
          var itemBottom = itemTop + activeNode.offsetHeight;
          var viewTop = containerNode.scrollTop;
          var viewBottom = viewTop + containerNode.clientHeight;
          if (itemTop < viewTop + 24 || itemBottom > viewBottom - 24) {
            containerNode.scrollTop = Math.max(0, itemTop - containerNode.clientHeight / 2);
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
})(jQuery);
