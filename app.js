/*
 * Saved Post Vault — UI logic.
 * All data lives in localStorage on this device only; nothing is uploaded.
 * Pure logic (URL parsing, filtering,...) lives in lib/core.js.
 */
(function () {
  'use strict';

  var Core = window.SavedVaultCore;
  var STORAGE_KEY = 'saved-post-vault:v1';
  var THEME_KEY = 'saved-post-vault:theme';
  var BACKEND_KEY = 'saved-post-vault:backend';
  var DEFAULT_BACKEND = 'https://saved-post-vault.harrrvey777.workers.dev';

  var state = {
    items: loadItems(),
    reviewPickId: null,
    activeCategory: 'all',
    detailId: null
  };

  function $(id) {
    return document.getElementById(id);
  }

  function escapeHtml(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function newId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    return (
      'id-' +
      Date.now().toString(36) +
      '-' +
      Math.random().toString(36).slice(2, 10)
    );
  }

  function loadItems() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return [];
      var parsed = JSON.parse(raw);
      var sanitized = Core.sanitizeImportedItems(parsed);
      return sanitized ? sanitized.items : [];
    } catch (e) {
      return [];
    }
  }

  function saveItems() {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          app: 'saved-post-vault',
          version: 1,
          exportedAt: new Date().toISOString(),
          items: state.items
        })
      );
    } catch (e) {
      setFeedback(
        'backupFeedback',
        '無法寫入瀏覽器儲存空間（可能已滿或被封鎖），請先匯出 JSON 備份。',
        true
      );
    }
  }

  function setFeedback(id, message, isError) {
    var el = $(id);
    if (!el) return;
    el.textContent = message;
    el.classList.toggle('error', Boolean(isError));
  }

  function formatDate(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso).slice(0, 10);
    return d.toLocaleDateString('zh-TW');
  }

  function displayTitle(item) {
    if (item.title) return item.title;
    var parts = [];
    if (item.author) parts.push('@' + item.author);
    if (item.type) parts.push(item.type);
    return parts.length ? parts.join(' 的') : item.url;
  }

  /* ---------- selects ---------- */

  function fillSelect(select, options, includeAllLabel) {
    var current = select.value;
    select.innerHTML = '';
    if (includeAllLabel) {
      var all = document.createElement('option');
      all.value = 'all';
      all.textContent = includeAllLabel;
      select.appendChild(all);
    }
    options.forEach(function (opt) {
      var el = document.createElement('option');
      el.value = opt;
      el.textContent = opt;
      select.appendChild(el);
    });
    if (
      current &&
      Array.from(select.options).some(function (o) {
        return o.value === current;
      })
    ) {
      select.value = current;
    }
  }

  function uniqueValues(getter) {
    var seen = {};
    var out = [];
    state.items.forEach(function (item) {
      getter(item).forEach(function (value) {
        if (value && !seen[value]) {
          seen[value] = true;
          out.push(value);
        }
      });
    });
    return out.sort(function (a, b) {
      return a.localeCompare(b, 'zh-Hant');
    });
  }

  function refreshFilterOptions() {
    fillSelect($('filterStatus'), Core.STATUSES, '全部狀態');
    fillSelect(
      $('filterTag'),
      uniqueValues(function (i) {
        return i.tags || [];
      }),
      '全部標籤'
    );
    var collectionSelect = $('filterCollection');
    var current = collectionSelect.value || 'all';
    collectionSelect.innerHTML =
      '<option value="all">全部分類</option>' +
      Core.CATEGORIES.map(function (name) {
        return '<option value="' + escapeHtml(name) + '">' + escapeHtml(name) + '</option>';
      }).join('') +
      '<option value="__uncategorized">未分類</option>';
    collectionSelect.value = current;
    renderCategoryChips();
    renderCategoryFilterChips();
  }

  function renderCategoryFilterChips() {
    var wrap = $('categoryFilterChips');
    if (!wrap) return;
    var counts = Core.categoryCounts(state.items);
    var chips = [{ value: 'all', label: '全部', count: counts.total }]
      .concat(
        Core.CATEGORIES.map(function (name) {
          return { value: name, label: name, count: counts[name] };
        })
      )
      .concat([
        { value: '__uncategorized', label: '未分類', count: counts.uncategorized }
      ]);
    wrap.innerHTML = chips
      .map(function (chip) {
        var active = state.activeCategory === chip.value;
        return (
          '<button type="button" class="category-filter-chip' +
          (active ? ' active' : '') +
          '" data-filter-category="' +
          escapeHtml(chip.value) +
          '" aria-pressed="' +
          (active ? 'true' : 'false') +
          '">' +
          escapeHtml(chip.label) +
          '<span class="chip-count">' +
          chip.count +
          '</span></button>'
        );
      })
      .join('');
    Array.from(wrap.querySelectorAll('[data-filter-category]')).forEach(
      function (btn) {
        btn.addEventListener('click', function () {
          state.activeCategory = btn.getAttribute('data-filter-category');
          $('filterCollection').value = state.activeCategory;
          renderList();
        });
      }
    );
  }

  function renderCategoryChips() {
    var wrap = $('categoryChips');
    if (!wrap) return;
    var current = $('addCollection').value;
    var names = [''].concat(Core.CATEGORIES);
    wrap.innerHTML = names
      .map(function (name) {
        var active = name === current;
        return (
          '<button type="button" class="category-chip' +
          (active ? ' active' : '') +
          '" data-category="' +
          escapeHtml(name) +
          '" aria-pressed="' +
          (active ? 'true' : 'false') +
          '">' +
          escapeHtml(name || '自動分類') +
          '</button>'
        );
      })
      .join('');
    Array.from(wrap.querySelectorAll('[data-category]')).forEach(
      function (btn) {
        btn.addEventListener('click', function () {
          $('addCollection').value = btn.getAttribute('data-category');
          renderCategoryChips();
        });
      }
    );
  }

  /* ---------- rendering ---------- */

  function renderStats() {
    var counts = Core.countByStatus(state.items);
    var dueCount = Core.getDueItems(state.items).length;
    var activeStatus = $('filterStatus') ? $('filterStatus').value : 'all';
    var cards = [{ label: '全部', num: counts.total, status: 'all' }].concat(
      Core.STATUSES.map(function (s) {
        return { label: s, num: counts[s], status: s };
      })
    );
    var html = cards
      .map(function (card) {
        var active = card.status === activeStatus;
        return (
          '<button type="button" class="stat-chip' +
          (active ? ' active' : '') +
          '" data-stat-status="' +
          escapeHtml(card.status) +
          '" aria-pressed="' +
          (active ? 'true' : 'false') +
          '">' +
          escapeHtml(card.label) +
          '<span class="num">' +
          card.num +
          '</span></button>'
        );
      })
      .join('');
    if (dueCount > 0) {
      html +=
        '<span class="stat-chip due" aria-label="到期回顧數量">到期回顧' +
        '<span class="num">' +
        dueCount +
        '</span></span>';
    }
    $('statCards').innerHTML = html;
    Array.from($('statCards').querySelectorAll('[data-stat-status]')).forEach(
      function (btn) {
        btn.addEventListener('click', function () {
          $('filterStatus').value = btn.getAttribute('data-stat-status');
          renderList();
        });
      }
    );
  }

  function renderDue() {
    var due = Core.getDueItems(state.items);
    var panel = $('duePanel');
    panel.hidden = due.length === 0;
    $('dueList').innerHTML = due
      .map(function (item) {
        var overdue = Core.isOverdue(item);
        return (
          '<li><a href="' +
          escapeHtml(item.url) +
          '" target="_blank" rel="noopener noreferrer">' +
          escapeHtml(displayTitle(item)) +
          '</a>' +
          '<span class="due-when' +
          (overdue ? ' overdue' : '') +
          '">' +
          (overdue ? '已逾期 ' : '今天到期 ') +
          escapeHtml(item.reviewDate) +
          '</span>' +
          '<button type="button" class="btn btn-text btn-small" data-action="reviewed" data-id="' +
          escapeHtml(item.id) +
          '">標記已回顧</button></li>'
        );
      })
      .join('');
  }

  function fetchStatusLabel(item) {
    var label = Core.fetchStatusBadge(item);
    if (!label) return '';
    var warn = item.fetchStatus === 'failed' ? ' badge-warn' : '';
    return '<span class="badge' + warn + '">' + escapeHtml(label) + '</span>';
  }

  function itemCardHtml(item) {
    var summary = Core.cardText(item, item.previewUrl ? 140 : 240);
    var preview = item.previewUrl
      ? '<img class="card-preview" src="' +
        escapeHtml(item.previewUrl) +
        '" alt="" loading="lazy" referrerpolicy="no-referrer" ' +
        'onerror="this.remove()" />'
      : summary
        ? ''
        : '<div class="card-preview card-preview-empty" aria-hidden="true"><span>' +
          escapeHtml(Core.PLATFORMS[item.platform] || '收藏') +
          '</span></div>';
    return (
      '<article class="item-card' + (item.previewUrl ? '' : ' item-card-text') + '">' +
      '<button type="button" class="card-main" data-action="detail" data-id="' +
      escapeHtml(item.id) +
      '" aria-label="查看詳情：' +
      escapeHtml(displayTitle(item)) +
      '">' +
      preview +
      '<span class="card-body">' +
      '<span class="card-badges">' +
      (item.collection
        ? '<span class="badge badge-category">' + escapeHtml(item.collection) + '</span>'
        : '<span class="badge">未分類</span>') +
      (item.mediaType === 'video' ? '<span class="badge">影片</span>' : '') +
      fetchStatusLabel(item) +
      (item.isDemo ? '<span class="badge">示範</span>' : '') +
      '</span>' +
      '<span class="item-title">' +
      escapeHtml(displayTitle(item)) +
      '</span>' +
      (item.author
        ? '<span class="item-author">@' + escapeHtml(item.author) + '</span>'
        : '') +
      (summary
        ? '<span class="item-notes">' + escapeHtml(summary) + '</span>'
        : '') +
      '</span></button>' +
      '</article>'
    );
  }

  function currentFilters() {
    return {
      query: $('searchInput').value,
      platform: $('filterPlatform').value,
      status: $('filterStatus').value,
      tag: $('filterTag').value,
      collection: state.activeCategory
    };
  }

  function currentFilteredItems() {
    return Core.sortItems(
      Core.filterItems(state.items, currentFilters()),
      $('sortBy').value
    );
  }

  function renderList() {
    var filtered = currentFilteredItems();
    $('resultCount').textContent = state.items.length
      ? filtered.length === state.items.length
        ? state.items.length + ' 篇'
        : '顯示 ' + filtered.length + ' / ' + state.items.length + ' 篇'
      : '';

    var empty = $('emptyState');
    if (state.items.length === 0) {
      empty.hidden = false;
      $('emptyTitle').textContent = '收藏庫還是空的';
      $('emptyText').textContent =
        '把 IG / Threads 貼文連結貼到上方，之後就能用標籤、分類和搜尋快速找到。';
      $('loadDemoBtn').hidden = false;
    } else if (filtered.length === 0) {
      empty.hidden = false;
      $('emptyTitle').textContent = '沒有符合條件的收藏';
      $('emptyText').textContent = '試著換個關鍵字，或清除篩選條件。';
      $('loadDemoBtn').hidden = true;
    } else {
      empty.hidden = true;
    }

    $('itemList').innerHTML = filtered.map(itemCardHtml).join('');
    renderCategoryFilterChips();
    renderStats();
    $('removeDemoBtn').hidden = !state.items.some(function (i) {
      return i.isDemo;
    });
  }

  function renderReviewPick() {
    var container = $('reviewPick');
    var item = state.items.find(function (i) {
      return i.id === state.reviewPickId;
    });
    if (!item) {
      container.innerHTML = state.items.length
        ? ''
        : '<p class="hint">先加入幾篇收藏，這裡就能每天抽一篇回顧。</p>';
      return;
    }
    container.innerHTML = itemCardHtml(item);
  }

  function renderAll() {
    refreshFilterOptions();
    renderStats();
    renderDue();
    renderList();
    renderReviewPick();
  }

  /* ---------- item operations ---------- */

  function findItem(id) {
    return state.items.find(function (i) {
      return i.id === id;
    });
  }

  function touch(item) {
    item.updatedAt = new Date().toISOString();
  }

  function markReviewed(id) {
    var item = findItem(id);
    if (!item) return;
    item.lastReviewedAt = new Date().toISOString();
    // Reviewed today: clear the reminder so it stops nagging; user can set
    // a new review date in 編輯 if they want another round.
    item.reviewDate = '';
    touch(item);
    saveItems();
    renderAll();
  }

  function advanceStatus(id) {
    var item = findItem(id);
    if (!item) return;
    item.status = Core.nextStatus(item.status);
    touch(item);
    saveItems();
    renderAll();
  }

  function deleteItem(id) {
    var item = findItem(id);
    if (!item) return;
    if (
      !window.confirm(
        '確定要刪除這篇收藏嗎？\n\n' + displayTitle(item) + '\n' + item.url
      )
    )
      return;
    state.items = state.items.filter(function (i) {
      return i.id !== id;
    });
    if (state.reviewPickId === id) state.reviewPickId = null;
    saveItems();
    renderAll();
    // Also delete on the backend, otherwise the next auto-sync would
    // pull the deleted post back. A 404 just means it was local-only.
    var settings = loadBackendSettings();
    if (backendConfigured(settings) && !item.isDemo) {
      apiRequest(
        settings,
        'DELETE',
        '/items/' + encodeURIComponent(item.id)
      ).catch(function (err) {
        if (!/找不到/.test(err.message)) {
          setFeedback(
            'syncFeedback',
            '本機已刪除，但後端刪除失敗（' +
              err.message +
              '），下次同步可能被拉回來。',
            true
          );
        }
      });
    }
  }

  function handleCardAction(event) {
    var tagBtn = event.target.closest('[data-tag]');
    if (tagBtn) {
      $('filterTag').value = tagBtn.getAttribute('data-tag');
      renderList();
      $('listTitle').scrollIntoView({ behavior: 'smooth' });
      return;
    }
    var btn = event.target.closest('[data-action]');
    if (!btn) return;
    var id = btn.getAttribute('data-id');
    var action = btn.getAttribute('data-action');
    if (action === 'detail') openDetail(id);
    else if (action === 'reviewed') markReviewed(id);
    else if (action === 'advance') advanceStatus(id);
    else if (action === 'edit') openEdit(id);
    else if (action === 'delete') deleteItem(id);
  }


  /* ---------- detail view ---------- */

  function openDetail(id) {
    var item = findItem(id);
    if (!item) return;
    state.detailId = id;
    renderDetail(item);
    var dialog = $('detailDialog');
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
  }

  function renderDetail(item) {
    var keyPoints = (item.keyPoints || [])
      .map(function (point) {
        return '<li>' + escapeHtml(point) + '</li>';
      })
      .join('');
    var categoryOptions = [''].concat(Core.CATEGORIES).map(function (name) {
      return (
        '<option value="' + escapeHtml(name) + '"' +
        (item.collection === name ? ' selected' : '') + '>' +
        escapeHtml(name || '未分類') + '</option>'
      );
    }).join('');
    var captionText =
      item.caption && item.caption !== item.aiSummary ? item.caption : '';
    var captionExcerpt = Core.excerptText(captionText, 320);
    $('detailContent').innerHTML =
      (item.previewUrl
        ? '<img class="detail-preview" src="' + escapeHtml(item.previewUrl) +
          '" alt="" referrerpolicy="no-referrer" onerror="this.remove()" />'
        : '') +
      '<div class="card-badges">' +
      (item.collection
        ? '<span class="badge badge-category">' + escapeHtml(item.collection) + '</span>'
        : '<span class="badge">未分類</span>') +
      fetchStatusLabel(item) +
      '<span class="badge">' +
      escapeHtml(Core.PLATFORMS[item.platform] || item.platform) +
      '</span></div>' +
      '<h3 id="detailTitle" class="detail-title">' +
      escapeHtml(displayTitle(item)) + '</h3>' +
      (item.author
        ? '<p class="item-author">@' + escapeHtml(item.author) + '</p>'
        : '') +
      (captionText
        ? '<section class="detail-section"><h4>貼文文字</h4>' +
          '<p class="caption-text">' + escapeHtml(captionExcerpt) + '</p>' +
          (captionText.length > captionExcerpt.length
            ? '<details class="disclosure"><summary>查看全文</summary>' +
              '<p class="transcript">' + escapeHtml(captionText) +
              '</p></details>'
            : '') +
          '</section>'
        : '') +
      (item.aiSummary
        ? '<section class="detail-section"><h4>AI 摘要</h4><p>' +
          escapeHtml(item.aiSummary) + '</p></section>'
        : '') +
      (keyPoints
        ? '<section class="detail-section"><h4>重點</h4><ul class="key-points">' +
          keyPoints + '</ul></section>'
        : '') +
      (item.transcript
        ? '<details class="disclosure detail-section"><summary>影片逐字稿</summary><p class="transcript">' +
          escapeHtml(item.transcript) + '</p></details>'
        : '') +
      (item.fetchStatus === 'failed'
        ? '<p class="detail-warn">這篇後端抓不到內容' +
          (item.fetchError ? '（' + escapeHtml(item.fetchError) + '）' : '') +
          '。可展開「更多操作」上傳截圖或影片讓 AI 分析。</p>'
        : item.fetchError && item.fetchStatus === 'partial'
          ? '<p class="hint detail-fetch-hint">' +
            escapeHtml(item.fetchError) + '</p>'
          : '') +
      '<details class="disclosure detail-more"><summary>更多操作</summary>' +
      '<div class="detail-actions">' +
      '<a class="btn btn-primary btn-small" href="' + escapeHtml(item.url) +
      '" target="_blank" rel="noopener noreferrer">開啟原貼文</a>' +
      '<button type="button" class="btn btn-ghost btn-small" data-detail-action="reanalyze">重新分析</button>' +
      '<label class="btn btn-ghost btn-small file-btn">上傳截圖／影片' +
      '<input type="file" accept="image/*,video/*,audio/*" hidden data-detail-upload /></label>' +
      '<button type="button" class="btn btn-ghost btn-small" data-detail-action="edit">編輯</button>' +
      '<button type="button" class="btn btn-ghost btn-small btn-danger" data-detail-action="delete">刪除</button>' +
      '</div>' +
      '<p class="hint">截圖會自動壓縮；影片／音訊上限 25MB。分析需已設定後端。</p>' +
      '<p id="detailFeedback" class="feedback" role="status" aria-live="polite"></p>' +
      '<form id="detailEditForm" class="detail-edit">' +
      '<label class="field"><span>標題</span><input id="detailTitleInput" type="text" value="' +
      escapeHtml(item.title || '') + '" /></label>' +
      '<label class="field"><span>分類</span><select id="detailCollection">' +
      categoryOptions + '</select></label>' +
      '<label class="field"><span>備註</span><textarea id="detailNotes" rows="3">' +
      escapeHtml(item.notes || '') + '</textarea></label>' +
      '<button class="btn btn-ghost btn-small" type="submit">儲存修改</button>' +
      '</form></details>';

    $('detailEditForm').addEventListener('submit', function (event) {
      event.preventDefault();
      item.title = $('detailTitleInput').value.trim();
      item.collection = $('detailCollection').value;
      item.notes = $('detailNotes').value.trim();
      touch(item);
      saveItems();
      renderAll();
      renderDetail(item);
      setFeedback('detailFeedback', '已儲存。', false);
      pushItemUpdate(item);
    });
  }

  function mergeRemoteItem(remote) {
    if (!remote) return null;
    var existing =
      findItem(remote.id) ||
      state.items.find(function (i) {
        return Core.dedupeKey(i.url) === Core.dedupeKey(remote.url);
      });
    var sanitized = Core.sanitizeImportedItems({ items: [remote] });
    var clean = sanitized && sanitized.items[0];
    if (!clean) return existing;
    if (existing) {
      Object.assign(existing, clean, { isDemo: existing.isDemo });
      return existing;
    }
    state.items.unshift(clean);
    return clean;
  }

  function pushItemUpdate(item) {
    var settings = loadBackendSettings();
    if (!backendConfigured(settings) || item.isDemo) return Promise.resolve();
    return apiRequest(
      settings,
      'PUT',
      '/items/' + encodeURIComponent(item.id),
      item
    ).catch(function () {
      return apiRequest(settings, 'POST', '/items', item);
    });
  }

  function reanalyzeItem(item) {
    var settings = loadBackendSettings();
    if (!backendConfigured(settings)) {
      setFeedback(
        'detailFeedback',
        '重新分析需要先設定後端（頁面底部「跨裝置同步」）。',
        true
      );
      guideToBackendSettings();
      return Promise.resolve();
    }
    setFeedback('detailFeedback', '重新抓取與分析中，影片可能需要一點時間…', false);
    return pushItemUpdate(item)
      .then(function () {
        return apiRequest(
          settings,
          'POST',
          '/items/' + encodeURIComponent(item.id) + '/reanalyze',
          {}
        );
      })
      .then(function (data) {
        var merged = mergeRemoteItem(data.item);
        saveItems();
        renderAll();
        if (merged) renderDetail(merged);
        setFeedback(
          'detailFeedback',
          merged && merged.fetchStatus === 'failed'
            ? '還是抓不到這篇，可上傳截圖或影片分析。'
            : '分析完成。',
          Boolean(merged && merged.fetchStatus === 'failed')
        );
      })
      .catch(function (err) {
        setFeedback('detailFeedback', '重新分析失敗：' + err.message, true);
      });
  }

  /* ---------- upload fallback (screenshot / video) ---------- */

  function compressImage(file) {
    return new Promise(function (resolve) {
      if (!file.type.startsWith('image/') || file.size < 600 * 1024) {
        resolve(file);
        return;
      }
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        URL.revokeObjectURL(url);
        var scale = Math.min(1, 1280 / Math.max(img.width, img.height));
        var canvas = document.createElement('canvas');
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
        canvas.toBlob(
          function (blob) {
            resolve(
              blob
                ? new File([blob], 'screenshot.jpg', { type: 'image/jpeg' })
                : file
            );
          },
          'image/jpeg',
          0.82
        );
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        resolve(file);
      };
      img.src = url;
    });
  }

  function videoPoster(file) {
    return new Promise(function (resolve) {
      if (!file.type.startsWith('video/')) {
        resolve('');
        return;
      }
      var url = URL.createObjectURL(file);
      var video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.preload = 'metadata';
      var done = function (value) {
        URL.revokeObjectURL(url);
        resolve(value || '');
      };
      video.onloadeddata = function () {
        try {
          video.currentTime = Math.min(0.5, (video.duration || 1) / 2);
        } catch (e) {
          done('');
        }
      };
      video.onseeked = function () {
        try {
          var scale = Math.min(1, 720 / Math.max(video.videoWidth, video.videoHeight));
          var canvas = document.createElement('canvas');
          canvas.width = Math.round(video.videoWidth * scale);
          canvas.height = Math.round(video.videoHeight * scale);
          canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
          done(canvas.toDataURL('image/jpeg', 0.75));
        } catch (e) {
          done('');
        }
      };
      video.onerror = function () { done(''); };
      setTimeout(function () { done(''); }, 4000);
      video.src = url;
    });
  }

  function apiUpload(settings, path, formData) {
    return fetch(settings.endpoint + path, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + settings.token },
      body: formData
    }).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (data) {
        if (!response.ok) throw new Error(data.error || 'HTTP ' + response.status);
        return data;
      });
    });
  }

  function uploadFile(file, item) {
    var settings = loadBackendSettings();
    var feedbackId = item ? 'detailFeedback' : 'addFeedback';
    if (file.size > 25 * 1024 * 1024) {
      setFeedback(feedbackId, '檔案太大了（上限 25MB），請先裁短影片。', true);
      return Promise.resolve();
    }
    if (!backendConfigured(settings)) {
      if (file.type.startsWith('image/') && !item) {
        // Local-only fallback: keep the screenshot as a preview card.
        return compressImage(file).then(function (compressed) {
          return new Promise(function (resolve) {
            var reader = new FileReader();
            reader.onload = function () {
              var now = new Date().toISOString();
              state.items.unshift({
                id: newId(),
                url: 'https://saved-post-vault.local/upload/' + Date.now(),
                platform: 'other', author: '', type: '上傳', postId: '',
                title: '上傳截圖（未分析）', notes: '', tags: [],
                collection: $('addCollection').value || '',
                status: '待看', priority: '中', reviewDate: '',
                createdAt: now, updatedAt: now, lastReviewedAt: '',
                source: 'upload', previewUrl: String(reader.result || ''),
                aiSummary: '', keyPoints: [], transcript: '', caption: '',
                fetchStatus: 'uploaded', analysisStatus: 'failed',
                mediaType: 'image',
                fetchError: '未設定後端，無法 AI 分析截圖',
                isDemo: false
              });
              saveItems();
              renderAll();
              setFeedback('addFeedback', '截圖已存入本機；設定後端後可 AI 分析。', false);
              resolve();
            };
            reader.readAsDataURL(compressed);
          });
        });
      }
      setFeedback(feedbackId, '上傳分析需要先設定後端（頁面底部「跨裝置同步」）。', true);
      guideToBackendSettings();
      return Promise.resolve();
    }
    setFeedback(feedbackId, '上傳與 AI 分析中…', false);
    return Promise.all([compressImage(file), videoPoster(file)])
      .then(function (parts) {
        var form = new FormData();
        form.set('file', parts[0]);
        if (parts[1]) form.set('posterUrl', parts[1]);
        if (item) {
          return pushItemUpdate(item).then(function () {
            return apiUpload(
              settings,
              '/items/' + encodeURIComponent(item.id) + '/upload',
              form
            );
          });
        }
        var urls = Core.extractUrls($('addUrls').value);
        if (urls.length) form.set('url', urls[0]);
        if ($('addCollection').value) form.set('collection', $('addCollection').value);
        if ($('addTitleInput').value.trim())
          form.set('title', $('addTitleInput').value.trim());
        return apiUpload(settings, '/upload', form);
      })
      .then(function (data) {
        var merged = mergeRemoteItem(data.item);
        saveItems();
        renderAll();
        if (merged) openDetail(merged.id);
        setFeedback(feedbackId, '分析完成。', false);
      })
      .catch(function (err) {
        setFeedback(feedbackId, '上傳分析失敗：' + err.message, true);
      });
  }

  /* ---------- add ---------- */

  function onAddSubmit(event) {
    event.preventDefault();
    var existingKeys = state.items.map(function (i) {
      return Core.dedupeKey(i.url);
    });
    var result = Core.collectNewPosts($('addUrls').value, existingKeys);

    if (result.found === 0) {
      setFeedback(
        'addFeedback',
        '找不到連結，請貼上完整的貼文網址（https://...）。',
        true
      );
      return;
    }
    if (result.added.length === 0) {
      setFeedback(
        'addFeedback',
        '這些連結都已經在收藏庫裡了（重複 ' +
          result.duplicates.length +
          ' 篇），沒有新增。',
        true
      );
      return;
    }

    var now = new Date().toISOString();
    var single = result.added.length === 1;
    var shared = {
      tags: Core.normalizeTags($('addTags').value),
      collection: $('addCollection').value.trim(),
      status: $('addStatus').value,
      priority: $('addPriority').value,
      reviewDate: $('addReviewDate').value || ''
    };
    var addedItems = [];
    result.added.forEach(function (parsed) {
      var newItem = {
        id: newId(),
        url: parsed.url,
        platform: parsed.platform,
        author: parsed.author,
        type: parsed.type,
        postId: parsed.postId,
        title: single ? $('addTitleInput').value.trim() : '',
        notes: single ? $('addNotes').value.trim() : '',
        tags: shared.tags.slice(),
        collection: shared.collection,
        status: shared.status,
        priority: shared.priority,
        reviewDate: shared.reviewDate,
        createdAt: now,
        updatedAt: now,
        lastReviewedAt: '',
        previewUrl: '',
        aiSummary: '',
        keyPoints: [],
        transcript: '',
        caption: '',
        fetchStatus: 'pending',
        analysisStatus: 'pending',
        mediaType: '',
        fetchError: '',
        isDemo: false
      };
      addedItems.push(newItem);
      state.items.unshift(newItem);
    });
    saveItems();
    renderAll();

    var message =
      '已新增 ' +
      result.added.length +
      ' 篇' +
      (shared.collection ? '到「' + shared.collection + '」分類' : '（未分類）');
    if (result.duplicates.length) {
      message += '，略過重複 ' + result.duplicates.length + ' 篇';
    }
    message += '。';
    setFeedback('addFeedback', message, false);
    enrichInBackground(addedItems);
    $('addUrls').value = '';
    $('addTitleInput').value = '';
    $('addNotes').value = '';
  }

  /* ---------- edit ---------- */

  function openEdit(id) {
    var item = findItem(id);
    if (!item) return;
    $('editId').value = item.id;
    $('editUrl').value = item.url;
    $('editAuthor').value = item.author || '';
    $('editTitleInput').value = item.title || '';
    $('editNotes').value = item.notes || '';
    $('editTags').value = (item.tags || []).join(', ');
    $('editCollection').value = item.collection || '';
    $('editStatus').value = item.status;
    $('editPriority').value = item.priority;
    $('editReviewDate').value = item.reviewDate || '';
    $('editMeta').textContent =
      '加入：' +
      formatDate(item.createdAt) +
      ' · 更新：' +
      formatDate(item.updatedAt) +
      ' · 上次回顧：' +
      formatDate(item.lastReviewedAt);
    var dialog = $('editDialog');
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
  }

  function onEditSubmit(event) {
    event.preventDefault();
    var item = findItem($('editId').value);
    if (!item) return;
    var parsed = Core.parsePostUrl($('editUrl').value);
    if (!parsed.url) {
      window.alert('連結格式不正確，請貼上完整的網址。');
      return;
    }
    var duplicate = state.items.some(function (other) {
      return (
        other.id !== item.id &&
        Core.dedupeKey(other.url) === Core.dedupeKey(parsed.url)
      );
    });
    if (
      duplicate &&
      !window.confirm('收藏庫裡已經有同一篇貼文了，仍要儲存這個連結嗎？')
    )
      return;

    item.url = parsed.url;
    item.platform = parsed.platform;
    item.type = parsed.type;
    item.postId = parsed.postId;
    item.author =
      $('editAuthor').value.trim().replace(/^@/, '').toLowerCase() ||
      parsed.author;
    item.title = $('editTitleInput').value.trim();
    item.notes = $('editNotes').value.trim();
    item.tags = Core.normalizeTags($('editTags').value);
    item.collection = $('editCollection').value.trim();
    item.status = $('editStatus').value;
    item.priority = $('editPriority').value;
    item.reviewDate = $('editReviewDate').value || '';
    touch(item);
    saveItems();
    renderAll();
    $('editDialog').close();
  }

  /* ---------- demo data ---------- */

  function demoItems() {
    var now = Date.now();
    var day = 24 * 60 * 60 * 1000;
    var iso = function (offsetDays) {
      return new Date(now - offsetDays * day).toISOString();
    };
    var dateKey = function (offsetDays) {
      return Core.todayKey(new Date(now + offsetDays * day));
    };
    // Clearly-labelled demo entries with placeholder post IDs.
    return [
      {
        id: 'demo-1',
        url: 'https://www.instagram.com/demo.fitness/reel/DEMO000001',
        platform: 'instagram',
        author: 'demo.fitness',
        type: 'Reel',
        postId: 'DEMO000001',
        title: '深蹲姿勢教學',
        notes: '示範資料：下次練腿前看完，整理 3 個重點。',
        tags: ['健身', '教學'],
        collection: '心理',
        status: '待看',
        priority: '高',
        reviewDate: dateKey(-1),
        createdAt: iso(12),
        updatedAt: iso(12),
        lastReviewedAt: '',
        isDemo: true
      },
      {
        id: 'demo-2',
        url: 'https://www.threads.com/@demo.research/post/DEMO000002',
        platform: 'threads',
        author: 'demo.research',
        type: '貼文',
        postId: 'DEMO000002',
        title: '產業研究串文',
        notes: '示範資料：作者整理了供應鏈變化，值得做筆記。',
        tags: ['研究', '產業'],
        collection: '程式',
        status: '研究中',
        priority: '中',
        reviewDate: dateKey(0),
        createdAt: iso(5),
        updatedAt: iso(2),
        lastReviewedAt: iso(2),
        isDemo: true
      },
      {
        id: 'demo-3',
        url: 'https://www.instagram.com/demo.food/p/DEMO000003',
        platform: 'instagram',
        author: 'demo.food',
        type: '貼文',
        postId: 'DEMO000003',
        title: '台北拉麵清單',
        notes: '示範資料：週末挑一家去吃。',
        tags: ['美食', '台北'],
        collection: '美食',
        status: '待看',
        priority: '低',
        reviewDate: '',
        createdAt: iso(30),
        updatedAt: iso(30),
        lastReviewedAt: '',
        isDemo: true
      },
      {
        id: 'demo-4',
        url: 'https://www.threads.com/@demo.notes/post/DEMO000004',
        platform: 'threads',
        author: 'demo.notes',
        type: '貼文',
        postId: 'DEMO000004',
        title: '已整理完的讀書筆記',
        notes: '示範資料：重點已抄進筆記軟體。',
        tags: ['閱讀'],
        collection: '程式',
        status: '已整理',
        priority: '低',
        reviewDate: '',
        createdAt: iso(40),
        updatedAt: iso(10),
        lastReviewedAt: iso(10),
        isDemo: true
      }
    ];
  }

  /* ---------- backup ---------- */

  function download(filename, content, mimeType) {
    var blob = new Blob([content], { type: mimeType });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 1000);
  }

  function exportJson() {
    download(
      'saved-post-vault-backup-' + Core.todayKey() + '.json',
      JSON.stringify(
        {
          app: 'saved-post-vault',
          version: 1,
          exportedAt: new Date().toISOString(),
          items: state.items
        },
        null,
        2
      ),
      'application/json'
    );
    setFeedback(
      'backupFeedback',
      '已匯出 ' + state.items.length + ' 篇收藏的 JSON 備份。',
      false
    );
  }

  function exportCsv() {
    download(
      'saved-post-vault-' + Core.todayKey() + '.csv',
      Core.itemsToCsv(Core.sortItems(state.items, 'newest')),
      'text/csv;charset=utf-8'
    );
    setFeedback(
      'backupFeedback',
      '已匯出 CSV（' + state.items.length + ' 篇）。',
      false
    );
  }

  function importJson(file) {
    var reader = new FileReader();
    reader.onload = function () {
      var payload;
      try {
        payload = JSON.parse(String(reader.result));
      } catch (e) {
        setFeedback(
          'backupFeedback',
          '這個檔案不是有效的 JSON，匯入取消。',
          true
        );
        return;
      }
      var sanitized = Core.sanitizeImportedItems(payload);
      if (!sanitized) {
        setFeedback(
          'backupFeedback',
          '找不到收藏清單，請確認是本工具匯出的備份檔。',
          true
        );
        return;
      }
      var existingByKey = {};
      state.items.forEach(function (i) {
        existingByKey[Core.dedupeKey(i.url)] = i;
      });
      var fresh = [];
      var updated = 0;
      sanitized.items.forEach(function (item) {
        var existing = existingByKey[Core.dedupeKey(item.url)];
        if (!existing) {
          fresh.push(item);
          return;
        }
        // Same post already saved: refresh its organizing fields so an
        // enriched re-import (titles/categories/tags) updates in place.
        var changed = false;
        [
          'title', 'notes', 'collection', 'status', 'priority', 'reviewDate',
          'previewUrl', 'aiSummary', 'transcript', 'caption', 'fetchStatus',
          'analysisStatus', 'mediaType'
        ].forEach(
          function (field) {
            if (item[field] && item[field] !== existing[field]) {
              existing[field] = item[field];
              changed = true;
            }
          }
        );
        if (item.tags && item.tags.length) {
          var merged = existing.tags.slice();
          item.tags.forEach(function (t) {
            if (merged.indexOf(t) === -1) merged.push(t);
          });
          if (merged.length !== existing.tags.length) {
            existing.tags = merged;
            changed = true;
          }
        }
        if (changed) {
          existing.updatedAt = new Date().toISOString();
          updated += 1;
        }
      });
      fresh.forEach(function (item) {
        // Avoid id collisions with existing items.
        if (findItem(item.id)) item.id = newId();
        state.items.unshift(item);
      });
      saveItems();
      renderAll();
      setFeedback(
        'backupFeedback',
        '匯入完成：新增 ' +
          fresh.length +
          ' 篇' +
          (updated ? '，更新已存在 ' + updated + ' 篇的標題／分類／標籤' : '') +
          (sanitized.skipped ? '，略過無效 ' + sanitized.skipped + ' 筆' : '') +
          '。',
        false
      );
    };
    reader.readAsText(file);
  }

  /* ---------- theme ---------- */

  function applyTheme(theme) {
    if (theme === 'dark' || theme === 'light') {
      document.documentElement.setAttribute('data-theme', theme);
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
    var isDark =
      theme === 'dark' ||
      (!theme && window.matchMedia('(prefers-color-scheme: dark)').matches);
    $('themeToggle').textContent = isDark ? '淺色' : '深色';
  }


  /* ---------- auto 主旨 enrichment (via backend) ---------- */

  var enriching = false;

  function setEnrichStatus(text) {
    var el = $('enrichStatus');
    if (!el) return;
    el.hidden = !text;
    el.textContent = text || '';
  }

  function guideToBackendSettings() {
    var details = $('syncDetails');
    if (details) {
      details.open = true;
      details.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  /* Fill only empty fields; never overwrite what CHU wrote. */
  function applyMetadata(item, result) {
    if (!result) return false;
    var changed = false;
    if (!item.title && result.title) { item.title = result.title; changed = true; }
    if (!item.notes && result.summary) { item.notes = result.summary; changed = true; }
    if (!item.author && result.author) { item.author = result.author; changed = true; }
    if (!item.previewUrl && result.previewUrl) {
      item.previewUrl = result.previewUrl;
      changed = true;
    }
    if (!item.caption && result.caption) { item.caption = result.caption; changed = true; }
    if (!item.mediaType && result.mediaType) {
      item.mediaType = result.mediaType;
      changed = true;
    }
    if (changed) {
      item.fetchStatus = 'done';
      touch(item);
    }
    return changed;
  }

  /*
   * Resolve 主旨 for items through the backend (50 per request, matching
   * the Worker cap). Resolves to { filled, failures: [{item, error}] };
   * a post counts as filled when any empty field got a value.
   */
  function resolveMetadata(settings, items, onProgress) {
    var filled = 0;
    var failures = [];
    var done = 0;
    var chain = Promise.resolve();
    for (var i = 0; i < items.length; i += 50) {
      (function (chunk) {
        chain = chain.then(function () {
          return apiRequest(settings, 'POST', '/media/resolve', {
            urls: chunk.map(function (item) {
              return item.url;
            })
          }).then(function (data) {
            var results = (data && data.results) || [];
            chunk.forEach(function (item, index) {
              var result = results[index];
              if (applyMetadata(item, result)) {
                filled += 1;
              } else {
                var error = (result && result.error) || '抓不到主旨';
                if (/找不到可下載/.test(error)) {
                  error = '抓不到主旨（純文字貼文或格式不支援）';
                }
                failures.push({ item: item, error: error });
              }
              done += 1;
              if (onProgress) onProgress(done, items.length);
            });
          });
        });
      })(items.slice(i, i + 50));
    }
    return chain.then(function () {
      return { filled: filled, failures: failures };
    });
  }

  function enrichFailureLines(failures) {
    return failures
      .map(function (f) {
        return (
          '・' +
          (f.item.author ? '@' + f.item.author + ' ' : '') +
          f.item.url +
          '（' +
          f.error +
          '）'
        );
      })
      .join('\n');
  }

  function enrichMissingTitles() {
    if (enriching) return;
    var targets = currentFilteredItems().filter(function (item) {
      return (
        !item.isDemo &&
        (item.fetchStatus === 'failed' ||
          item.fetchStatus === 'pending' ||
          !item.previewUrl ||
          !item.aiSummary)
      );
    });
    if (targets.length === 0) {
      setEnrichStatus('目前篩選範圍內的收藏都已抓取並分析完成。');
      return;
    }
    var settings = loadBackendSettings();
    if (!backendConfigured(settings)) {
      setEnrichStatus(
        '補齊需要先設定後端：請到頁面底部「跨裝置同步」填入 Worker 網址與 API Token。'
      );
      guideToBackendSettings();
      return;
    }
    enriching = true;
    var btn = $('enrichBtn');
    btn.disabled = true;
    btn.textContent = '分析中…';
    var done = 0;
    var failed = 0;
    var chain = Promise.resolve();
    targets.forEach(function (item) {
      chain = chain.then(function () {
        setEnrichStatus('重新抓取與分析中… ' + done + ' / ' + targets.length + ' 篇');
        return pushItemUpdate(item)
          .then(function () {
            return apiRequest(
              settings,
              'POST',
              '/items/' + encodeURIComponent(item.id) + '/reanalyze',
              {}
            );
          })
          .then(function (data) {
            var merged = mergeRemoteItem(data.item);
            if (merged && merged.fetchStatus === 'failed') failed += 1;
          })
          .catch(function () {
            failed += 1;
          })
          .then(function () {
            done += 1;
          });
      });
    });
    chain.then(function () {
      saveItems();
      renderAll();
      setEnrichStatus(
        '完成 ' + done + ' 篇' +
          (failed
            ? '，其中 ' + failed + ' 篇仍抓不到（受眾限制），可在詳情上傳截圖或影片分析。'
            : '，全部抓取成功。')
      );
      enriching = false;
      btn.disabled = false;
      btn.textContent = '補齊未抓取';
    });
  }

  /*
   * Opportunistic enrichment after a save: fills 主旨 in the background
   * and re-renders. Silent on failure — the save already succeeded.
   */
  function enrichInBackground(items) {
    var settings = loadBackendSettings();
    if (!backendConfigured(settings)) return;
    var targets = (items || []).filter(function (item) {
      return item && !item.isDemo;
    });
    if (targets.length === 0) return;
    targets.forEach(function (item) {
      apiRequest(settings, 'POST', '/items', item).catch(function () {});
    });
    // Backend enriches in the background; pull the results shortly after.
    [4000, 12000].forEach(function (delay) {
      setTimeout(function () {
        pullFromBackend(settings).catch(function () {});
      }, delay);
    });
  }

  /* ---------- backend sync (optional Cloudflare Worker) ---------- */

  function loadBackendSettings() {
    try {
      var raw = localStorage.getItem(BACKEND_KEY);
      if (!raw) return { endpoint: DEFAULT_BACKEND, token: '' };
      var parsed = JSON.parse(raw);
      return {
        endpoint: Core.normalizeApiEndpoint(parsed.endpoint || ''),
        token: String(parsed.token || '')
      };
    } catch (e) {
      return { endpoint: DEFAULT_BACKEND, token: '' };
    }
  }

  function backendConfigured(settings) {
    var s = settings || loadBackendSettings();
    return Boolean(s.endpoint && s.token);
  }

  function apiRequest(settings, method, path, body) {
    return fetch(settings.endpoint + path, {
      method: method,
      headers: {
        Authorization: 'Bearer ' + settings.token,
        'Content-Type': 'application/json'
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    }).then(function (response) {
      return response
        .json()
        .catch(function () {
          return {};
        })
        .then(function (data) {
          if (!response.ok) {
            var message = (data && data.error) || 'HTTP ' + response.status;
            if (response.status === 401) {
              message =
                'Token 不正確或未設定（401），請確認 Worker 的 API_TOKEN 與這裡填的一致';
            }
            throw new Error(message);
          }
          return data;
        });
    });
  }

  function fetchRemoteItems(settings) {
    return apiRequest(settings, 'GET', '/items').then(function (data) {
      var sanitized = Core.sanitizeImportedItems(data);
      if (!sanitized) throw new Error('後端回傳格式不正確');
      return sanitized.items;
    });
  }

  function pullFromBackend(settings) {
    return fetchRemoteItems(settings).then(function (remoteItems) {
      var merged = Core.mergeItems(state.items, remoteItems);
      state.items = merged.items;
      saveItems();
      renderAll();
      return merged;
    });
  }

  function pushToBackend(settings) {
    return fetchRemoteItems(settings).then(function (remoteItems) {
      var remoteByKey = {};
      remoteItems.forEach(function (item) {
        remoteByKey[Core.dedupeKey(item.url)] = item;
      });
      var jobs = [];
      var created = 0;
      var updated = 0;
      state.items.forEach(function (item) {
        if (item.isDemo) return;
        var remote = remoteByKey[Core.dedupeKey(item.url)];
        if (!remote) {
          created += 1;
          jobs.push(apiRequest(settings, 'POST', '/items', item));
        } else if (
          String(item.updatedAt || '') > String(remote.updatedAt || '')
        ) {
          updated += 1;
          jobs.push(
            apiRequest(
              settings,
              'PUT',
              '/items/' + encodeURIComponent(remote.id),
              item
            )
          );
        }
      });
      return Promise.all(jobs).then(function () {
        return {
          created: created,
          updated: updated,
          total: state.items.length
        };
      });
    });
  }

  /* Pull-merge, then push anything the backend is missing or has older. */
  function syncWithBackend(settings) {
    return pullFromBackend(settings).then(function (merged) {
      return pushToBackend(settings).then(function (pushed) {
        return { merged: merged, pushed: pushed };
      });
    });
  }

  function syncSummary(result) {
    return (
      '同步完成：拉取新增 ' +
      result.merged.added +
      ' 篇、更新 ' +
      result.merged.updated +
      ' 篇；推送新增 ' +
      result.pushed.created +
      ' 篇、更新 ' +
      result.pushed.updated +
      ' 篇。'
    );
  }

  function requireBackend() {
    var settings = {
      endpoint: Core.normalizeApiEndpoint($('apiEndpoint').value),
      token: $('apiToken').value.trim()
    };
    if (!settings.endpoint || !settings.token) {
      setFeedback(
        'syncFeedback',
        '請先填 API 網址與 Token 並按「儲存設定」（部署步驟見 README）。',
        true
      );
      return null;
    }
    return settings;
  }

  function initBackendSettings() {
    var settings = loadBackendSettings();
    $('apiEndpoint').value = settings.endpoint;
    $('apiToken').value = settings.token;

    $('saveBackendBtn').addEventListener('click', function () {
      var next = requireBackend();
      if (!next) return;
      localStorage.setItem(BACKEND_KEY, JSON.stringify(next));
      $('apiEndpoint').value = next.endpoint;
      setFeedback(
        'syncFeedback',
        '已儲存同步設定（只存在這台裝置）。開啟本頁時會自動同步。',
        false
      );
    });

    $('clearBackendBtn').addEventListener('click', function () {
      localStorage.removeItem(BACKEND_KEY);
      $('apiEndpoint').value = DEFAULT_BACKEND;
      $('apiToken').value = '';
      setFeedback(
        'syncFeedback',
        '已清除同步設定，回到本機模式（收藏資料不受影響）。',
        false
      );
    });

    $('testBackendBtn').addEventListener('click', function () {
      var settings = requireBackend();
      if (!settings) return;
      setFeedback('syncFeedback', '連線測試中…', false);
      fetchRemoteItems(settings)
        .then(function (items) {
          setFeedback(
            'syncFeedback',
            '連線成功，後端目前有 ' + items.length + ' 篇收藏。',
            false
          );
        })
        .catch(function (err) {
          setFeedback('syncFeedback', '連線失敗：' + err.message, true);
        });
    });

    $('pushBackendBtn').addEventListener('click', function () {
      var settings = requireBackend();
      if (!settings) return;
      setFeedback('syncFeedback', '推送中…', false);
      pushToBackend(settings)
        .then(function (result) {
          setFeedback(
            'syncFeedback',
            '推送完成：新增 ' +
              result.created +
              ' 篇、更新 ' +
              result.updated +
              ' 篇。',
            false
          );
        })
        .catch(function (err) {
          setFeedback('syncFeedback', '推送失敗：' + err.message, true);
        });
    });

    $('pullBackendBtn').addEventListener('click', function () {
      var settings = requireBackend();
      if (!settings) return;
      setFeedback('syncFeedback', '拉取中…', false);
      pullFromBackend(settings)
        .then(function (merged) {
          setFeedback(
            'syncFeedback',
            '拉取合併完成：新增 ' +
              merged.added +
              ' 篇、更新 ' +
              merged.updated +
              ' 篇。',
            false
          );
        })
        .catch(function (err) {
          setFeedback('syncFeedback', '拉取失敗：' + err.message, true);
        });
    });


    $('pairBtn').addEventListener('click', function () {
      var code = Core.normalizePairCode($('pairCode').value);
      if (!code) {
        setFeedback('syncFeedback', '請先輸入配對碼。', true);
        return;
      }
      var endpoint =
        Core.normalizeApiEndpoint($('apiEndpoint').value) || DEFAULT_BACKEND;
      setFeedback('syncFeedback', '配對中…', false);
      fetch(endpoint + '/pair/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: code })
      })
        .then(function (response) {
          return response
            .json()
            .catch(function () {
              return {};
            })
            .then(function (data) {
              if (!response.ok || !data.token) {
                throw new Error(
                  (data && data.error) || '配對失敗，請確認配對碼後再試'
                );
              }
              return data;
            });
        })
        .then(function (data) {
          var next = {
            endpoint: Core.normalizeApiEndpoint(data.backendUrl || endpoint),
            token: data.token
          };
          localStorage.setItem(BACKEND_KEY, JSON.stringify(next));
          $('apiEndpoint').value = next.endpoint;
          $('apiToken').value = next.token;
          $('pairCode').value = '';
          setFeedback(
            'syncFeedback',
            '連接成功，正在拉取收藏…',
            false
          );
          return pullFromBackend(next).then(function (merged) {
            setFeedback(
              'syncFeedback',
              '連接成功，拉取合併完成：新增 ' +
                merged.added +
                ' 篇、更新 ' +
                merged.updated +
                ' 篇。Token 已存好，可用「複製 Token」重建捷徑。',
              false
            );
          });
        })
        .catch(function (err) {
          setFeedback('syncFeedback', '配對失敗：' + err.message, true);
        });
    });

    $('toggleTokenBtn').addEventListener('click', function () {
      var input = $('apiToken');
      var showing = input.type === 'text';
      input.type = showing ? 'password' : 'text';
      $('toggleTokenBtn').textContent = showing ? '顯示 Token' : '隱藏 Token';
    });

    $('copyTokenBtn').addEventListener('click', function () {
      var value = $('apiToken').value.trim();
      if (!value) {
        setFeedback('syncFeedback', '目前沒有 Token，請先用配對碼連接。', true);
        return;
      }
      function done() {
        setFeedback(
          'syncFeedback',
          'Token 已複製，可貼到捷徑的 Authorization 標頭（Bearer 後面）。',
          false
        );
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(value).then(done, function () {
          $('apiToken').type = 'text';
          $('apiToken').select();
          setFeedback('syncFeedback', '請長按 Token 欄位手動複製。', true);
        });
      } else {
        $('apiToken').type = 'text';
        $('apiToken').select();
        setFeedback('syncFeedback', '請長按 Token 欄位手動複製。', true);
      }
    });

    // Auto-sync on load when a backend is configured (primary setup).
    if (backendConfigured(settings)) {
      setFeedback('syncFeedback', '自動同步中…', false);
      syncWithBackend(settings)
        .then(function (result) {
          setFeedback('syncFeedback', '' + syncSummary(result), false);
        })
        .catch(function (err) {
          setFeedback(
            'syncFeedback',
            '自動同步失敗（本機資料仍可正常使用）：' + err.message,
            true
          );
        });
    }
  }

  /* ---------- share capture via URL params ---------- */

  function showShareBanner(message, isWarn) {
    var banner = $('shareBanner');
    banner.textContent = message;
    banner.classList.toggle('warn', Boolean(isWarn));
    banner.hidden = false;
  }

  function applyQuickCapture() {
    var share = Core.parseShareParams(window.location.search);
    if (!share.hasShareParams) return;

    // Always strip share params so a refresh never re-adds the post.
    if (window.history && window.history.replaceState) {
      window.history.replaceState(null, '', window.location.pathname);
    }

    if (share.autosave) {
      var result = Core.addSharedPost(state.items, share, { id: newId() });
      if (result.status === 'invalid') {
        showShareBanner(
          '分享內容裡找不到貼文連結，沒有收藏任何東西。',
          true
        );
        return;
      }
      if (result.status === 'duplicate') {
        showShareBanner(
          'ℹ️ 已存在：這篇已經在收藏庫裡了（' +
            displayTitle(result.item) +
            '），沒有重複新增。',
          true
        );
      } else {
        state.items = result.items;
        saveItems();
        renderAll();
        showShareBanner(
          '已收藏：' +
            displayTitle(result.item) +
            '。之後可在下方編輯標籤、分類與回顧日期。',
          false
        );
      }
      enrichInBackground([findItem(result.item.id) || result.item]);
      // If a backend is configured, also push this post so other devices see it.
      var settings = loadBackendSettings();
      if (backendConfigured(settings)) {
        apiRequest(settings, 'POST', '/items', result.item)
          .then(function () {
            showShareBanner(
              $('shareBanner').textContent + '（已同步到後端）',
              result.status === 'duplicate'
            );
          })
          .catch(function (err) {
            showShareBanner(
              $('shareBanner').textContent +
                '（後端同步失敗：' +
                err.message +
                '，本機已收藏）',
              true
            );
          });
      }
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }

    // No autosave flag: pre-fill the add form for confirmation/tagging.
    $('addUrls').value = share.url || share.text;
    if (share.title) $('addTitleInput').value = share.title;
    if (share.notes) $('addNotes').value = share.notes;
    setFeedback(
      'addFeedback',
      '已從分享連結預填，確認後按「收藏」。',
      false
    );
    $('addUrls').focus();
  }

  function bookmarkletSource() {
    var base = window.location.origin + window.location.pathname;
    if (base.indexOf('http') !== 0) base = 'https://YOUR-SITE-URL/';
    return (
      "javascript:(function(){window.open('" +
      base +
      "?autosave=1&source=bookmarklet&url='+encodeURIComponent(location.href)" +
      "+'&title='+encodeURIComponent(document.title),'_blank');})();"
    );
  }

  /* ---------- init ---------- */

  function init() {
    fillSelect($('addStatus'), Core.STATUSES, null);
    fillSelect($('addPriority'), Core.PRIORITIES, null);
    $('addPriority').value = '中';
    fillSelect($('editStatus'), Core.STATUSES, null);
    fillSelect($('editPriority'), Core.PRIORITIES, null);

    applyTheme(localStorage.getItem(THEME_KEY) || '');
    $('themeToggle').addEventListener('click', function () {
      var current = document.documentElement.getAttribute('data-theme');
      var systemDark = window.matchMedia(
        '(prefers-color-scheme: dark)'
      ).matches;
      var isDark = current ? current === 'dark' : systemDark;
      var next = isDark ? 'light' : 'dark';
      localStorage.setItem(THEME_KEY, next);
      applyTheme(next);
    });

    $('addForm').addEventListener('submit', onAddSubmit);
    $('addCollection').addEventListener('change', renderCategoryChips);
    $('uploadInput').addEventListener('change', function (event) {
      var file = event.target.files && event.target.files[0];
      if (file) uploadFile(file, null);
      event.target.value = '';
    });
    $('detailCloseBtn').addEventListener('click', function () {
      $('detailDialog').close();
    });
    $('detailContent').addEventListener('click', function (event) {
      var btn = event.target.closest('[data-detail-action]');
      if (!btn || !state.detailId) return;
      var item = findItem(state.detailId);
      if (!item) return;
      var action = btn.getAttribute('data-detail-action');
      if (action === 'reanalyze') reanalyzeItem(item);
      else if (action === 'edit') {
        $('detailDialog').close();
        openEdit(item.id);
      } else if (action === 'delete') {
        deleteItem(item.id);
        if (!findItem(item.id)) $('detailDialog').close();
      }
    });
    $('detailContent').addEventListener('change', function (event) {
      if (event.target.matches('[data-detail-upload]')) {
        var file = event.target.files && event.target.files[0];
        var item = findItem(state.detailId);
        if (file && item) uploadFile(file, item);
        event.target.value = '';
      }
    });
    $('editForm').addEventListener('submit', onEditSubmit);
    $('editCancelBtn').addEventListener('click', function () {
      $('editDialog').close();
    });

    [
      'searchInput',
      'filterPlatform',
      'filterStatus',
      'filterTag',
      'filterCollection',
      'sortBy'
    ].forEach(function (id) {
      $(id).addEventListener('input', renderList);
      $(id).addEventListener('change', renderList);
    });
    $('clearFiltersBtn').addEventListener('click', function () {
      $('searchInput').value = '';
      $('filterPlatform').value = 'all';
      $('filterStatus').value = 'all';
      $('filterTag').value = 'all';
      $('filterCollection').value = 'all';
      state.activeCategory = 'all';
      $('sortBy').value = 'newest';
      renderList();
    });

    $('filterCollection').addEventListener('change', function () {
      state.activeCategory = $('filterCollection').value;
    });
    $('itemList').addEventListener('click', handleCardAction);
    $('reviewPick').addEventListener('click', handleCardAction);
    $('dueList').addEventListener('click', handleCardAction);

    $('pickReviewBtn').addEventListener('click', function () {
      var pick =
        Core.pickReviewCandidate(state.items, {
          excludeId: state.reviewPickId
        }) || Core.pickReviewCandidate(state.items, {});
      state.reviewPickId = pick ? pick.id : null;
      renderReviewPick();
      if (!pick) {
        $('reviewPick').innerHTML =
          '<p class="hint">目前沒有可回顧的收藏（可能都已封存，或收藏庫是空的）。</p>';
      }
    });

    $('loadDemoBtn').addEventListener('click', function () {
      var existingKeys = {};
      state.items.forEach(function (i) {
        existingKeys[Core.dedupeKey(i.url)] = true;
      });
      demoItems().forEach(function (item) {
        if (!existingKeys[Core.dedupeKey(item.url)]) state.items.unshift(item);
      });
      saveItems();
      renderAll();
    });

    $('removeDemoBtn').addEventListener('click', function () {
      var count = state.items.filter(function (i) {
        return i.isDemo;
      }).length;
      if (
        !window.confirm('移除 ' + count + ' 篇示範資料？你的收藏不會受影響。')
      )
        return;
      state.items = state.items.filter(function (i) {
        return !i.isDemo;
      });
      saveItems();
      renderAll();
      setFeedback('backupFeedback', '已移除示範資料。', false);
    });

    $('clearAllBtn').addEventListener('click', function () {
      if (state.items.length === 0) return;
      if (
        !window.confirm(
          '確定要清除全部 ' +
            state.items.length +
            ' 篇收藏嗎？此動作無法復原，建議先匯出 JSON 備份。'
        )
      )
        return;
      state.items = [];
      state.reviewPickId = null;
      saveItems();
      renderAll();
      setFeedback('backupFeedback', '已清除全部資料。', false);
    });

    $('enrichBtn').addEventListener('click', enrichMissingTitles);
    $('exportJsonBtn').addEventListener('click', exportJson);
    $('exportCsvBtn').addEventListener('click', exportCsv);
    $('importJsonInput').addEventListener('change', function (event) {
      var file = event.target.files && event.target.files[0];
      if (file) importJson(file);
      event.target.value = '';
    });

    $('bookmarkletCode').textContent = bookmarkletSource();
    $('copyBookmarkletBtn').addEventListener('click', function () {
      var text = bookmarkletSource();
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(function () {
          $('copyBookmarkletBtn').textContent = '已複製';
          setTimeout(function () {
            $('copyBookmarkletBtn').textContent = '複製 Bookmarklet';
          }, 2000);
        });
      }
    });

    renderAll();
    applyQuickCapture();
    initBackendSettings();

    if (
      'serviceWorker' in navigator &&
      (window.location.protocol === 'https:' ||
        window.location.hostname === 'localhost')
    ) {
      // Relative path: works under a GitHub Pages project subpath.
      navigator.serviceWorker.register('sw.js').catch(function () {
        /* offline support is optional */
      });
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
