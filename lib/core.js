/*
 * Saved Post Vault — pure logic module.
 *
 * No DOM, no localStorage, no network: everything here is a pure function so
 * it can be unit-tested in Node (see tests/core.test.js) and loaded directly
 * in the browser as `window.SavedVaultCore`.
 */
(function (global) {
  'use strict';

  var STATUSES = ['待看', '研究中', '已整理', '封存'];
  var PRIORITIES = ['高', '中', '低'];
  // Fixed categories chosen by the user — do not invent new ones.
  var CATEGORIES = ['釜山', '心理', '美食', '料理', '程式'];
  var PLATFORMS = {
    instagram: 'Instagram',
    threads: 'Threads',
    other: '其他'
  };

  // Query parameters that only track where a link was shared from.
  var TRACKING_PARAMS = [
    'igsh',
    'igshid',
    'fbclid',
    'gclid',
    'mc_cid',
    'mc_eid',
    'ref',
    'ref_src',
    'share_id',
    'si',
    'feature'
  ];

  function isTrackingParam(name) {
    var n = String(name).toLowerCase();
    return n.indexOf('utm_') === 0 || TRACKING_PARAMS.indexOf(n) !== -1;
  }

  /**
   * Extract every http(s) URL from free text (e.g. a pasted share message).
   * Trailing punctuation that belongs to the sentence, not the URL, is cut.
   */
  function extractUrls(text) {
    if (!text) return [];
    var matches =
      String(text).match(
        /https?:\/\/[^\s<>\"'）」】\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]+/gi
      ) || [];
    return matches
      .map(function (raw) {
        return raw.replace(/[.,;:!?。，；：！？)\]}>]+$/g, '');
      })
      .filter(Boolean);
  }

  /**
   * Normalize a URL so the same post shared two ways compares equal:
   * - adds https:// when the scheme is missing
   * - lowercases the host, drops a leading "www."
   * - removes tracking parameters (utm_*, igsh, fbclid, ...)
   * - removes the fragment and a trailing slash
   * Returns '' when the input is not a usable URL.
   */
  function normalizeUrl(raw) {
    if (!raw) return '';
    var value = String(raw).trim();
    if (!value) return '';
    if (!/^https?:\/\//i.test(value)) {
      // Accept bare domains such as instagram.com/p/ABC or threads.net/@a/post/B
      if (/^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(value)) {
        value = 'https://' + value;
      } else {
        return '';
      }
    }
    var url;
    try {
      url = new URL(value);
    } catch (e) {
      return '';
    }
    url.protocol = 'https:';
    url.hostname = url.hostname.toLowerCase().replace(/^www\./, '');
    url.hash = '';
    var keep = [];
    url.searchParams.forEach(function (v, k) {
      if (!isTrackingParam(k)) keep.push([k, v]);
    });
    url.search = '';
    keep.forEach(function (pair) {
      url.searchParams.append(pair[0], pair[1]);
    });
    var out = url.toString();
    // URL keeps a trailing slash on the bare origin; drop it elsewhere too.
    if (url.pathname.length > 1 && out.indexOf('?') === -1) {
      out = out.replace(/\/$/, '');
    }
    return out;
  }

  function cleanHandle(handle) {
    if (!handle) return '';
    return String(handle).replace(/^@/, '').trim().toLowerCase();
  }

  /**
   * Parse a post URL into platform / author / type / post id.
   * Works purely from the URL shape — no login, no fetching.
   *   Instagram: /<author>/p/<id>, /p/<id>, /<author>/reel/<id>,
   *              /reel/<id>, /reels/<id>, /tv/<id>, /stories/<author>/<id>
   *   Threads:   /@<author>/post/<id>, /t/<id>, /@<author>
   */
  function parsePostUrl(raw) {
    var url = normalizeUrl(raw);
    var result = {
      url: url,
      platform: 'other',
      platformLabel: PLATFORMS.other,
      author: '',
      type: '',
      postId: ''
    };
    if (!url) return result;

    var parsed = new URL(url);
    var host = parsed.hostname;
    var segments = parsed.pathname
      .split('/')
      .filter(Boolean)
      .map(function (s) {
        try {
          return decodeURIComponent(s);
        } catch (e) {
          return s;
        }
      });

    if (host === 'instagram.com' || host.endsWith('.instagram.com')) {
      result.platform = 'instagram';
      result.platformLabel = PLATFORMS.instagram;
      var igTypes = {
        p: '貼文',
        reel: 'Reel',
        reels: 'Reel',
        tv: '影片',
        stories: '限時動態'
      };
      if (segments.length >= 2 && igTypes[segments[0]]) {
        // /p/<id>, /reel/<id>, /stories/<author>/<id>
        result.type = igTypes[segments[0]];
        if (segments[0] === 'stories') {
          result.author = cleanHandle(segments[1]);
          result.postId = segments[2] || '';
        } else {
          result.postId = segments[1];
        }
      } else if (segments.length >= 3 && igTypes[segments[1]]) {
        // /<author>/p/<id>, /<author>/reel/<id>
        result.author = cleanHandle(segments[0]);
        result.type = igTypes[segments[1]];
        result.postId = segments[2];
      } else if (segments.length >= 1) {
        result.author = cleanHandle(segments[0]);
        result.type = '帳號';
      }
    } else if (
      host === 'threads.net' ||
      host.endsWith('.threads.net') ||
      host === 'threads.com' ||
      host.endsWith('.threads.com')
    ) {
      result.platform = 'threads';
      result.platformLabel = PLATFORMS.threads;
      if (
        segments.length >= 3 &&
        segments[0].charAt(0) === '@' &&
        segments[1] === 'post'
      ) {
        result.author = cleanHandle(segments[0]);
        result.type = '貼文';
        result.postId = segments[2];
      } else if (segments.length >= 2 && segments[0] === 't') {
        result.type = '貼文';
        result.postId = segments[1];
      } else if (segments.length >= 1 && segments[0].charAt(0) === '@') {
        result.author = cleanHandle(segments[0]);
        result.type = '帳號';
      }
    } else {
      result.type = '連結';
    }
    return result;
  }

  /** Identity of a saved post, used for de-duplication. */
  function dedupeKey(rawUrl) {
    var parsed = parsePostUrl(rawUrl);
    if (parsed.platform !== 'other' && parsed.postId) {
      return parsed.platform + ':' + parsed.postId;
    }
    return 'url:' + parsed.url;
  }

  /**
   * Split pasted text into new, de-duplicated parsed posts.
   * `existingKeys` is a Set/array of dedupeKey() values already saved.
   * Returns { added: [parsed...], duplicates: [url...], invalid: bool }
   */
  function collectNewPosts(text, existingKeys) {
    var seen = {};
    (existingKeys ? Array.from(existingKeys) : []).forEach(function (k) {
      seen[k] = true;
    });
    var urls = extractUrls(text);
    // Allow a single bare domain without scheme, e.g. instagram.com/p/ABC
    if (urls.length === 0 && normalizeUrl(text)) urls = [String(text).trim()];
    var added = [];
    var duplicates = [];
    urls.forEach(function (raw) {
      var parsed = parsePostUrl(raw);
      if (!parsed.url) return;
      var key = dedupeKey(parsed.url);
      if (seen[key]) {
        duplicates.push(parsed.url);
      } else {
        seen[key] = true;
        added.push(parsed);
      }
    });
    return { added: added, duplicates: duplicates, found: urls.length };
  }

  /** "健身, 食譜 健身 #旅遊" -> ["健身", "食譜", "旅遊"] */
  function normalizeTags(input) {
    var parts = Array.isArray(input)
      ? input
      : String(input || '').split(/[,，、\s]+/);
    var seen = {};
    var out = [];
    parts.forEach(function (part) {
      var tag = String(part).trim().replace(/^#/, '');
      if (tag && !seen[tag]) {
        seen[tag] = true;
        out.push(tag);
      }
    });
    return out;
  }

  function todayKey(now) {
    var d = now ? new Date(now) : new Date();
    var pad = function (n) {
      return String(n).padStart(2, '0');
    };
    return (
      d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
    );
  }

  /** Due = has a review date on/before today and is not archived. */
  function isDue(item, now) {
    if (!item || !item.reviewDate) return false;
    if (item.status === '封存') return false;
    return item.reviewDate <= todayKey(now);
  }

  function isOverdue(item, now) {
    if (!item || !item.reviewDate) return false;
    if (item.status === '封存') return false;
    return item.reviewDate < todayKey(now);
  }

  function getDueItems(items, now) {
    return items
      .filter(function (item) {
        return isDue(item, now);
      })
      .sort(function (a, b) {
        return a.reviewDate < b.reviewDate ? -1 : 1;
      });
  }

  function countByStatus(items) {
    var counts = { total: items.length };
    STATUSES.forEach(function (s) {
      counts[s] = 0;
    });
    items.forEach(function (item) {
      if (counts[item.status] !== undefined) counts[item.status] += 1;
    });
    return counts;
  }

  /**
   * Search + filter. Query matches title/author/notes/tags/collection/url.
   * filters: { query, platform, status, tag, collection }
   */
  function filterItems(items, filters) {
    var f = filters || {};
    var query = String(f.query || '')
      .trim()
      .toLowerCase();
    return items.filter(function (item) {
      if (f.platform && f.platform !== 'all' && item.platform !== f.platform)
        return false;
      if (f.status && f.status !== 'all' && item.status !== f.status)
        return false;
      if (f.collection && f.collection !== 'all') {
        if (f.collection === '__uncategorized') {
          if (item.collection) return false;
        } else if (item.collection !== f.collection) return false;
      }
      if (f.tag && f.tag !== 'all' && (item.tags || []).indexOf(f.tag) === -1)
        return false;
      if (query) {
        var haystack = [
          item.title,
          item.author,
          item.notes,
          item.collection,
          item.url,
          item.aiSummary,
          (item.keyPoints || []).join(' '),
          item.transcript,
          item.caption,
          (item.tags || []).join(' ')
        ]
          .join(' ')
          .toLowerCase();
        // Every whitespace-separated term must match somewhere.
        var terms = query.split(/\s+/);
        for (var i = 0; i < terms.length; i++) {
          if (haystack.indexOf(terms[i]) === -1) return false;
        }
      }
      return true;
    });
  }

  var PRIORITY_RANK = { 高: 0, 中: 1, 低: 2 };

  /** sortBy: newest | oldest | reviewDate | priority */
  function sortItems(items, sortBy) {
    var copy = items.slice();
    var byCreatedDesc = function (a, b) {
      return String(b.createdAt).localeCompare(String(a.createdAt));
    };
    switch (sortBy) {
      case 'oldest':
        copy.sort(function (a, b) {
          return String(a.createdAt).localeCompare(String(b.createdAt));
        });
        break;
      case 'reviewDate':
        copy.sort(function (a, b) {
          var av = a.reviewDate || '9999-12-31';
          var bv = b.reviewDate || '9999-12-31';
          return av === bv ? byCreatedDesc(a, b) : av < bv ? -1 : 1;
        });
        break;
      case 'priority':
        copy.sort(function (a, b) {
          var ar =
            PRIORITY_RANK[a.priority] !== undefined
              ? PRIORITY_RANK[a.priority]
              : 1;
          var br =
            PRIORITY_RANK[b.priority] !== undefined
              ? PRIORITY_RANK[b.priority]
              : 1;
          return ar === br ? byCreatedDesc(a, b) : ar - br;
        });
        break;
      case 'newest':
      default:
        copy.sort(byCreatedDesc);
    }
    return copy;
  }

  /**
   * Pick one post to resurface for 「今日回顧」.
   * Prefers due items, then never-reviewed 待看/研究中 items (oldest first),
   * then any non-archived item. `random` (0..1) makes it testable.
   */
  function pickReviewCandidate(items, options) {
    var opts = options || {};
    var now = opts.now;
    var random = typeof opts.random === 'function' ? opts.random : Math.random;
    var excludeId = opts.excludeId || null;
    var pool = items.filter(function (item) {
      return item.status !== '封存' && item.id !== excludeId;
    });
    if (pool.length === 0) return null;

    var due = getDueItems(pool, now);
    if (due.length > 0) return due[0];

    var unreviewed = pool
      .filter(function (item) {
        return (
          !item.lastReviewedAt &&
          (item.status === '待看' || item.status === '研究中')
        );
      })
      .sort(function (a, b) {
        return String(a.createdAt).localeCompare(String(b.createdAt));
      });
    if (unreviewed.length > 0) {
      // Oldest half, chosen at random: old saves resurface, but not always
      // the exact same one every day.
      var windowSize = Math.max(1, Math.ceil(unreviewed.length / 2));
      return unreviewed[Math.floor(random() * windowSize)];
    }
    return pool[Math.floor(random() * pool.length)];
  }

  /** Next status in 待看 -> 研究中 -> 已整理 -> 封存 (stays at 封存). */
  function nextStatus(status) {
    var idx = STATUSES.indexOf(status);
    if (idx === -1) return STATUSES[0];
    return STATUSES[Math.min(idx + 1, STATUSES.length - 1)];
  }

  function csvEscape(value) {
    var s = value === null || value === undefined ? '' : String(value);
    if (/[",\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

  var CSV_COLUMNS = [
    ['url', '網址'],
    ['platform', '平台'],
    ['author', '作者'],
    ['title', '標題'],
    ['notes', '收藏原因/筆記'],
    ['tags', '標籤'],
    ['collection', '分類'],
    ['aiSummary', 'AI摘要'],
    ['keyPoints', '重點'],
    ['status', '狀態'],
    ['priority', '優先級'],
    ['reviewDate', '回顧日期'],
    ['createdAt', '建立日期'],
    ['updatedAt', '更新日期'],
    ['lastReviewedAt', '上次回顧日期'],
    ['source', '來源']
  ];

  function itemsToCsv(items) {
    var lines = [
      CSV_COLUMNS.map(function (c) {
        return csvEscape(c[1]);
      }).join(',')
    ];
    items.forEach(function (item) {
      lines.push(
        CSV_COLUMNS.map(function (c) {
          var value = item[c[0]];
          if (c[0] === 'tags') value = (item.tags || []).join(' ');
          if (c[0] === 'keyPoints') value = (item.keyPoints || []).join('；');
          if (c[0] === 'platform')
            value = PLATFORMS[item.platform] || item.platform;
          return csvEscape(value);
        }).join(',')
      );
    });
    // BOM so Excel opens the Traditional Chinese headers correctly.
    return '\uFEFF' + lines.join('\r\n') + '\r\n';
  }


  /** Normalize media entries to [{url,type}], deduped by host+path, max 20. */
  function normalizeMediaUrls(input) {
    var values = input;
    if (typeof values === 'string') {
      try { values = JSON.parse(values || '[]'); } catch (e) { values = []; }
    }
    if (!Array.isArray(values)) return [];
    var seen = {};
    var out = [];
    values.forEach(function (entry) {
      var url = String((typeof entry === 'string' ? entry : entry && entry.url) || '').trim();
      if (!/^https:\/\//i.test(url) && !/^data:image\/(jpeg|png|webp);base64,/i.test(url)) return;
      var key = url;
      try {
        var parsed = new URL(url);
        key = parsed.pathname;
      } catch (e) { /* data URL */ }
      if (seen[key]) return;
      seen[key] = true;
      var normalized = {
        url: url,
        type: entry && entry.type === 'video' ? 'video' : 'image'
      };
      // KV key of the permanently stored copy (backend /img?id=).
      if (
        normalized.type === 'image' &&
        entry &&
        /^[a-f0-9]{40}$/.test(entry.img || '')
      ) {
        normalized.img = entry.img;
      }
      out.push(normalized);
    });
    return out.slice(0, 20);
  }

  /** All image URLs for an item; falls back to the single preview. */
  function itemImages(item) {
    return itemImageEntries(item).map(function (m) { return m.url; });
  }

  /**
   * Image entries [{url, img?}] for an item; falls back to the single
   * preview (with its stored KV key). `img` is the backend's permanent
   * copy — CDN urls expire, the stored copy does not.
   */
  function itemImageEntries(item) {
    if (!item) return [];
    var entries = normalizeMediaUrls(item.mediaUrls).filter(function (m) {
      return m.type === 'image';
    });
    if (!entries.length && (item.previewUrl || item.previewImg)) {
      entries = [{ url: item.previewUrl || '', type: 'image' }];
      if (/^[a-f0-9]{40}$/.test(item.previewImg || '')) {
        entries[0].img = item.previewImg;
      }
    }
    return entries;
  }

  /** Preview entry {url, img?} for cards: previewUrl matched to its
   *  media entry's stored key, else the item-level previewImg. */
  function itemPreviewEntry(item) {
    if (!item) return null;
    var entries = itemImageEntries(item);
    var preview = item.previewUrl || '';
    var match = null;
    entries.forEach(function (entry) {
      if (match) return;
      if (preview && entry.url === preview) match = entry;
    });
    if (!match && preview) {
      // Same file, different signed query: match by pathname.
      var previewPath = '';
      try { previewPath = new URL(preview).pathname; } catch (e) { /* data */ }
      if (previewPath) {
        entries.forEach(function (entry) {
          if (match) return;
          try {
            if (new URL(entry.url).pathname === previewPath) match = entry;
          } catch (e) { /* data URL */ }
        });
      }
    }
    if (match) {
      return {
        url: preview || match.url,
        img: match.img || item.previewImg || ''
      };
    }
    if (preview || item.previewImg) {
      return { url: preview, img: item.previewImg || '' };
    }
    return entries[0] || null;
  }

  function itemVideoUrl(item) {
    if (!item) return '';
    var video = normalizeMediaUrls(item.mediaUrls).find(function (m) {
      return m.type === 'video';
    });
    return video ? video.url : '';
  }

  /** Download filename like author-2.jpg (extension from URL or type). */
  function downloadFilename(item, index, url, type) {
    var author = cleanHandle(item && item.author) || 'save-link';
    var ext = type === 'video' ? 'mp4' : 'jpg';
    var match = String(url || '').match(/\.(jpe?g|png|webp|gif|mp4|mov)(?:\?|$)/i);
    if (match) ext = match[1].toLowerCase().replace('jpeg', 'jpg');
    return author + '-' + (index + 1) + '.' + ext;
  }

  /** Custom category names: trimmed, deduped, fixed/reserved removed. */
  function normalizeCustomCategories(input) {
    var seen = {};
    var out = [];
    (Array.isArray(input) ? input : []).forEach(function (raw) {
      var name = String(raw || '').trim().replace(/\s+/g, ' ').slice(0, 20);
      if (!name || seen[name]) return;
      if (CATEGORIES.indexOf(name) !== -1) return;
      if (name === '未分類' || name === '全部') return;
      seen[name] = true;
      out.push(name);
    });
    return out;
  }

  /**
   * Validate/normalize an imported backup payload.
   * Accepts either { items: [...] } or a bare array.
   * Returns { items, skipped } — items without a usable URL are skipped.
   */
  function sanitizeImportedItems(payload) {
    var rawItems = Array.isArray(payload)
      ? payload
      : payload && Array.isArray(payload.items)
        ? payload.items
        : null;
    if (!rawItems) return null;
    var items = [];
    var skipped = 0;
    var seen = {};
    rawItems.forEach(function (raw) {
      if (!raw || typeof raw !== 'object') {
        skipped += 1;
        return;
      }
      var parsed = parsePostUrl(raw.url);
      if (!parsed.url) {
        skipped += 1;
        return;
      }
      var key = dedupeKey(parsed.url);
      if (seen[key]) {
        skipped += 1;
        return;
      }
      seen[key] = true;
      items.push({
        id: typeof raw.id === 'string' && raw.id ? raw.id : key,
        url: parsed.url,
        platform: parsed.platform,
        author: cleanHandle(raw.author) || parsed.author,
        type: raw.type || parsed.type,
        postId: parsed.postId,
        title: String(raw.title || ''),
        notes: String(raw.notes || ''),
        tags: normalizeTags(raw.tags || []),
        collection: String(raw.collection || ''),
        status: STATUSES.indexOf(raw.status) !== -1 ? raw.status : '待看',
        priority: PRIORITIES.indexOf(raw.priority) !== -1 ? raw.priority : '中',
        reviewDate: /^\d{4}-\d{2}-\d{2}$/.test(raw.reviewDate || '')
          ? raw.reviewDate
          : '',
        createdAt: raw.createdAt || new Date().toISOString(),
        updatedAt: raw.updatedAt || raw.createdAt || new Date().toISOString(),
        lastReviewedAt: raw.lastReviewedAt || '',
        source: String(raw.source || ''),
        previewUrl: String(raw.previewUrl || ''),
        previewImg: /^[a-f0-9]{40}$/.test(raw.previewImg || '')
          ? raw.previewImg
          : '',
        mediaUrls: normalizeMediaUrls(raw.mediaUrls),
        aiSummary: String(raw.aiSummary || ''),
        keyPoints: Array.isArray(raw.keyPoints)
          ? raw.keyPoints.map(String).filter(Boolean)
          : [],
        transcript: String(raw.transcript || ''),
        caption: String(raw.caption || ''),
        fetchStatus: String(raw.fetchStatus || 'pending'),
        analysisStatus: String(raw.analysisStatus || 'pending'),
        mediaType: String(raw.mediaType || ''),
        fetchError: String(raw.fetchError || ''),
        enrichStartedAt: String(raw.enrichStartedAt || ''),
        isDemo: Boolean(raw.isDemo)
      });
    });
    return { items: items, skipped: skipped };
  }

  /**
   * Parse share-capture parameters from a query string, a URLSearchParams,
   * or a plain object: { url, text, title, autosave, source }.
   *
   * IG/Threads share sheets often pass the link inside `text` (sometimes
   * with a caption) instead of `url`, so the first URL found in url -> text
   * -> title wins. Any caption left over in `text` becomes `notes`.
   * `autosave` is true for autosave=1/true/yes — used by the iOS Shortcut
   * (no-backend mode) and the PWA share_target.
   */
  function parseShareParams(input) {
    var get = function () {
      return '';
    };
    if (typeof input === 'string') {
      var params = new URLSearchParams(
        input.charAt(0) === '?' ? input.slice(1) : input
      );
      get = function (name) {
        return params.get(name) || '';
      };
    } else if (input && typeof input.get === 'function') {
      get = function (name) {
        return input.get(name) || '';
      };
    } else if (input && typeof input === 'object') {
      get = function (name) {
        return input[name] || '';
      };
    }

    var rawUrl = String(get('url') || '').trim();
    var text = String(get('text') || '').trim();
    var title = String(get('title') || '').trim();
    var autosaveValue = String(get('autosave') || '')
      .trim()
      .toLowerCase();

    var found =
      extractUrls(rawUrl)[0] ||
      extractUrls(text)[0] ||
      extractUrls(title)[0] ||
      normalizeUrl(rawUrl) ||
      '';
    var parsed = parsePostUrl(found);

    // Caption text with the link removed can serve as the note.
    var notes = text;
    extractUrls(text).forEach(function (u) {
      notes = notes.split(u).join(' ');
    });
    notes = notes.replace(/\s+/g, ' ').trim();
    if (notes === parsed.url) notes = '';

    // A title that is just the link itself is not a title.
    if (
      title &&
      (normalizeUrl(title) === parsed.url || extractUrls(title).length)
    ) {
      title = '';
    }

    return {
      url: parsed.url,
      platform: parsed.platform,
      author: parsed.author,
      type: parsed.type,
      postId: parsed.postId,
      title: title,
      notes: notes,
      text: text,
      source: String(get('source') || '').trim(),
      autosave: ['1', 'true', 'yes'].indexOf(autosaveValue) !== -1,
      hasShareParams: Boolean(rawUrl || text || title)
    };
  }

  /**
   * Auto-save one shared post (share sheet / shortcut / share_target).
   * Pure: returns a new items array when added, the original when the post
   * is a duplicate or the input has no usable URL.
   * options: { now (ISO string), id, source }
   * Returns { status: 'added'|'duplicate'|'invalid', item, items }
   */
  function addSharedPost(items, shareInput, options) {
    var opts = options || {};
    var share =
      shareInput &&
      shareInput.url !== undefined &&
      shareInput.hasShareParams !== undefined
        ? shareInput
        : parseShareParams(shareInput);
    if (!share.url) {
      return { status: 'invalid', item: null, items: items };
    }
    var key = dedupeKey(share.url);
    for (var i = 0; i < items.length; i++) {
      if (dedupeKey(items[i].url) === key) {
        return { status: 'duplicate', item: items[i], items: items };
      }
    }
    var now = opts.now || new Date().toISOString();
    var item = {
      id: opts.id || 'share-' + Date.now().toString(36),
      url: share.url,
      platform: share.platform,
      author: share.author,
      type: share.type,
      postId: share.postId,
      title: share.title || '',
      notes: share.notes || '',
      tags: [],
      collection: '',
      status: '待看',
      priority: '中',
      reviewDate: '',
      createdAt: now,
      updatedAt: now,
      lastReviewedAt: '',
      source: opts.source || share.source || 'share',
      previewUrl: '',
      mediaUrls: [],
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
    return { status: 'added', item: item, items: [item].concat(items) };
  }

  /**
   * Merge remote (backend) items into local items by dedupe key.
   * The copy with the newer updatedAt wins for user-edited fields, but
   * backend fetch/analysis state is authoritative once settled: a local
   * copy stuck in fetching/analyzing (e.g. an old pull from before the
   * backend finished) must not keep showing 分析逾時 after the backend
   * reports done, even if the local updatedAt looks newer (local edits
   * or re-saves bump it). Fetched content the local copy lacks
   * (caption/media/preview/summary) is likewise filled from remote.
   * Returns { items, added, updated, unchanged }.
   */
  var SETTLED_FETCH = ['done', 'partial', 'failed', 'uploaded', 'not_applicable'];
  var SETTLED_ANALYSIS = ['done', 'partial', 'failed'];
  var FETCHED_FIELDS = [
    'caption', 'previewUrl', 'previewImg', 'aiSummary', 'transcript',
    'mediaType', 'fetchError', 'enrichStartedAt'
  ];

  function isUnsettled(item) {
    return (
      item.fetchStatus === 'fetching' ||
      item.fetchStatus === 'pending' ||
      item.analysisStatus === 'analyzing' ||
      item.analysisStatus === 'pending'
    );
  }

  function mergeOneItem(local, remote) {
    var remoteNewer =
      String(remote.updatedAt || '') > String(local.updatedAt || '');
    var merged = Object.assign({}, remoteNewer ? remote : local);
    var remoteSettled =
      SETTLED_FETCH.indexOf(remote.fetchStatus) !== -1 &&
      SETTLED_ANALYSIS.indexOf(remote.analysisStatus) !== -1;
    if (remoteSettled && isUnsettled(local)) {
      merged.fetchStatus = remote.fetchStatus;
      merged.analysisStatus = remote.analysisStatus;
      merged.fetchError = remote.fetchError || '';
    }
    FETCHED_FIELDS.forEach(function (field) {
      if (
        remote[field] &&
        (remoteNewer || !merged[field] || isUnsettled(local))
      ) {
        merged[field] = remote[field];
      }
    });
    // Stored-image keys only ever come from the backend; a remote copy
    // carrying them must win over a local copy without, or cards keep
    // pointing at expired CDN URLs after a backfill.
    var remoteHasStored =
      Boolean(remote.previewImg) ||
      (Array.isArray(remote.mediaUrls) &&
        remote.mediaUrls.some(function (m) { return m && m.img; }));
    var localHasStored =
      Boolean(local.previewImg) ||
      (Array.isArray(local.mediaUrls) &&
        local.mediaUrls.some(function (m) { return m && m.img; }));
    if (remote.previewImg && !merged.previewImg) {
      merged.previewImg = remote.previewImg;
    }
    if (
      Array.isArray(remote.mediaUrls) &&
      remote.mediaUrls.length &&
      (remoteNewer ||
        !(merged.mediaUrls && merged.mediaUrls.length) ||
        isUnsettled(local) ||
        (remoteHasStored && !localHasStored))
    ) {
      merged.mediaUrls = remote.mediaUrls;
    }
    if (
      Array.isArray(remote.keyPoints) &&
      remote.keyPoints.length &&
      (remoteNewer || !(merged.keyPoints && merged.keyPoints.length))
    ) {
      merged.keyPoints = remote.keyPoints;
    }
    if (!merged.title && remote.title) merged.title = remote.title;
    if (!merged.author && remote.author) merged.author = remote.author;
    if (remoteSettled && isUnsettled(local)) {
      merged.updatedAt =
        String(remote.updatedAt || '') > String(local.updatedAt || '')
          ? remote.updatedAt
          : local.updatedAt;
    }
    merged.isDemo = local.isDemo;
    return merged;
  }

  function mergeItems(localItems, remoteItems) {
    var byKey = {};
    var items = localItems.slice();
    items.forEach(function (item, index) {
      byKey[dedupeKey(item.url)] = index;
    });
    var added = 0;
    var updated = 0;
    var unchanged = 0;
    (remoteItems || []).forEach(function (remote) {
      var key = dedupeKey(remote.url);
      if (byKey[key] === undefined) {
        byKey[key] = items.length;
        items.push(remote);
        added += 1;
      } else {
        var local = items[byKey[key]];
        var merged = mergeOneItem(local, remote);
        if (JSON.stringify(merged) !== JSON.stringify(local)) {
          items[byKey[key]] = merged;
          updated += 1;
        } else {
          unchanged += 1;
        }
      }
    });
    return {
      items: items,
      added: added,
      updated: updated,
      unchanged: unchanged
    };
  }

  /** Counts for the fixed category chips (+ uncategorized). */
  function categoryCounts(items, extraCategories) {
    var counts = { total: items.length, uncategorized: 0 };
    CATEGORIES.concat(normalizeCustomCategories(extraCategories)).forEach(
      function (name) {
        counts[name] = 0;
      }
    );
    items.forEach(function (item) {
      if (item.collection && counts[item.collection] !== undefined)
        counts[item.collection] += 1;
      else if (!item.collection) counts.uncategorized += 1;
    });
    return counts;
  }

  /** Normalize a user-entered backend base URL (strip trailing / and /items). */
  function normalizeApiEndpoint(raw) {
    var value = String(raw || '')
      .trim()
      .replace(/\/+$/, '');
    if (value.endsWith('/items')) value = value.slice(0, -'/items'.length);
    return value.replace(/\/+$/, '');
  }

  /**
   * Status badge text for a card/detail header. Auto-fetched items that
   * only partially parsed ('partial') show no badge — the fetched text
   * speaks for itself. Only states the user may act on are labelled.
   */
  var STALE_ENRICH_MS = 10 * 60 * 1000;

  /** Enrichment stuck in fetching/analyzing past the stale window. */
  function isStaleEnrich(item, nowMs) {
    if (!item) return false;
    if (item.fetchStatus !== 'fetching' && item.analysisStatus !== 'analyzing')
      return false;
    var started = Date.parse(
      item.enrichStartedAt || item.updatedAt || item.createdAt || ''
    );
    if (!isFinite(started)) return false;
    return (nowMs || Date.now()) - started > STALE_ENRICH_MS;
  }

  function fetchStatusBadge(item, nowMs) {
    if (!item) return '';
    if (item.fetchStatus === 'failed') return '未抓取';
    if (item.fetchStatus === 'fetching' || item.analysisStatus === 'analyzing')
      return isStaleEnrich(item, nowMs) ? '分析逾時' : '分析中';
    if (item.fetchStatus === 'pending') return '待抓取';
    return '';
  }

  /** Collapse whitespace and truncate to a card-friendly excerpt. */
  function excerptText(text, max) {
    var value = String(text || '').replace(/\s+/g, ' ').trim();
    var limit = max || 160;
    if (value.length <= limit) return value;
    return value.slice(0, limit).trim() + '…';
  }

  /**
   * Text shown on a card: AI summary first, then the fetched caption,
   * then user notes — whichever actually has content.
   */
  function cardText(item, max) {
    if (!item) return '';
    return excerptText(item.aiSummary || item.caption || item.notes || '', max);
  }

  var DISPLAY_MODES = ['photo', 'list', 'mixed'];
  var DISPLAY_SIZES = ['small', 'medium', 'large'];
  // Default is one step smaller than the old fixed 2-column grid:
  // mixed cards at small size (3 columns on phones).
  var DEFAULT_DISPLAY = { mode: 'mixed', size: 'small' };

  /** Validate persisted display settings, falling back to defaults. */
  function normalizeDisplaySettings(input) {
    var value = input && typeof input === 'object' ? input : {};
    return {
      mode:
        DISPLAY_MODES.indexOf(value.mode) >= 0
          ? value.mode
          : DEFAULT_DISPLAY.mode,
      size:
        DISPLAY_SIZES.indexOf(value.size) >= 0
          ? value.size
          : DEFAULT_DISPLAY.size
    };
  }

  /** Normalize a pairing code as typed by the user (case/spacing tolerant). */
  function normalizePairCode(raw) {
    return String(raw || '')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '');
  }

  var api = {
    STATUSES: STATUSES,
    PRIORITIES: PRIORITIES,
    CATEGORIES: CATEGORIES,
    categoryCounts: categoryCounts,
    PLATFORMS: PLATFORMS,
    extractUrls: extractUrls,
    normalizeUrl: normalizeUrl,
    parsePostUrl: parsePostUrl,
    dedupeKey: dedupeKey,
    collectNewPosts: collectNewPosts,
    normalizeTags: normalizeTags,
    todayKey: todayKey,
    isDue: isDue,
    isOverdue: isOverdue,
    getDueItems: getDueItems,
    countByStatus: countByStatus,
    filterItems: filterItems,
    sortItems: sortItems,
    pickReviewCandidate: pickReviewCandidate,
    nextStatus: nextStatus,
    itemsToCsv: itemsToCsv,
    sanitizeImportedItems: sanitizeImportedItems,
    parseShareParams: parseShareParams,
    addSharedPost: addSharedPost,
    mergeItems: mergeItems,
    normalizeApiEndpoint: normalizeApiEndpoint,
    normalizePairCode: normalizePairCode,
    fetchStatusBadge: fetchStatusBadge,
    isStaleEnrich: isStaleEnrich,
    STALE_ENRICH_MS: STALE_ENRICH_MS,
    excerptText: excerptText,
    cardText: cardText,
    DISPLAY_MODES: DISPLAY_MODES,
    DISPLAY_SIZES: DISPLAY_SIZES,
    DEFAULT_DISPLAY: DEFAULT_DISPLAY,
    normalizeDisplaySettings: normalizeDisplaySettings,
    normalizeMediaUrls: normalizeMediaUrls,
    itemImages: itemImages,
    itemImageEntries: itemImageEntries,
    itemPreviewEntry: itemPreviewEntry,
    itemVideoUrl: itemVideoUrl,
    downloadFilename: downloadFilename,
    normalizeCustomCategories: normalizeCustomCategories
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  global.SavedVaultCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
