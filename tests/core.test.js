'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Core = require('../lib/core.js');

test('extractUrls pulls URLs out of share text and trims punctuation', () => {
  const text =
    '看這篇 https://www.instagram.com/p/ABC123/?igsh=xyz，還有這篇：' +
    'https://www.threads.com/@someone/post/DEF456。';
  assert.deepEqual(Core.extractUrls(text), [
    'https://www.instagram.com/p/ABC123/?igsh=xyz',
    'https://www.threads.com/@someone/post/DEF456'
  ]);
  assert.deepEqual(Core.extractUrls('沒有連結'), []);
  assert.deepEqual(Core.extractUrls(''), []);
});

test('normalizeUrl strips tracking params, www, fragment, trailing slash', () => {
  assert.equal(
    Core.normalizeUrl(
      'https://www.instagram.com/p/ABC123/?igsh=abc&utm_source=share#frag'
    ),
    'https://instagram.com/p/ABC123'
  );
  assert.equal(
    Core.normalizeUrl('instagram.com/reel/XYZ789/'),
    'https://instagram.com/reel/XYZ789'
  );
  assert.equal(Core.normalizeUrl('不是網址'), '');
  assert.equal(Core.normalizeUrl(''), '');
});

test('parsePostUrl detects Instagram post with author', () => {
  const parsed = Core.parsePostUrl(
    'https://www.instagram.com/some.user/p/CxYz123/?igsh=abc'
  );
  assert.equal(parsed.platform, 'instagram');
  assert.equal(parsed.author, 'some.user');
  assert.equal(parsed.type, '貼文');
  assert.equal(parsed.postId, 'CxYz123');
  assert.equal(parsed.url, 'https://instagram.com/some.user/p/CxYz123');
});

test('parsePostUrl detects Instagram reel without author', () => {
  const parsed = Core.parsePostUrl('https://www.instagram.com/reel/CabcDEF/');
  assert.equal(parsed.platform, 'instagram');
  assert.equal(parsed.type, 'Reel');
  assert.equal(parsed.postId, 'CabcDEF');
  assert.equal(parsed.author, '');
});

test('parsePostUrl detects Threads post and author', () => {
  const parsed = Core.parsePostUrl(
    'https://www.threads.com/@SomeOne/post/DAbc123?xmt=zzz'
  );
  assert.equal(parsed.platform, 'threads');
  assert.equal(parsed.author, 'someone');
  assert.equal(parsed.type, '貼文');
  assert.equal(parsed.postId, 'DAbc123');
  const net = Core.parsePostUrl('https://www.threads.net/@a.b/post/XYZ');
  assert.equal(net.platform, 'threads');
  assert.equal(net.author, 'a.b');
});

test('parsePostUrl falls back to other platform', () => {
  const parsed = Core.parsePostUrl('https://example.com/article/1');
  assert.equal(parsed.platform, 'other');
  assert.equal(parsed.type, '連結');
});

test('collectNewPosts dedupes within paste and against existing', () => {
  const existing = [Core.dedupeKey('https://www.instagram.com/p/AAA111/')];
  const text = [
    'https://www.instagram.com/p/AAA111/?igsh=share1', // already saved
    'https://www.instagram.com/someone/p/BBB222/',
    'https://www.instagram.com/p/BBB222/?utm_source=x', // same post, other shape
    'https://www.threads.com/@a/post/CCC333'
  ].join('\n');
  const result = Core.collectNewPosts(text, existing);
  assert.equal(result.found, 4);
  assert.equal(result.added.length, 2);
  assert.equal(result.duplicates.length, 2);
  assert.equal(result.added[0].postId, 'BBB222');
  assert.equal(result.added[1].platform, 'threads');
});

test('collectNewPosts accepts a bare domain without scheme', () => {
  const result = Core.collectNewPosts('instagram.com/p/ZZZ999', []);
  assert.equal(result.added.length, 1);
  assert.equal(result.added[0].postId, 'ZZZ999');
});

test('normalizeTags splits, strips #, dedupes', () => {
  assert.deepEqual(Core.normalizeTags('健身, 食譜 健身 #旅遊、食譜'), [
    '健身',
    '食譜',
    '旅遊'
  ]);
  assert.deepEqual(Core.normalizeTags(['a', 'a', ' b ']), ['a', 'b']);
  assert.deepEqual(Core.normalizeTags(''), []);
});

const sampleItems = [
  {
    id: '1',
    url: 'https://instagram.com/a/p/1',
    platform: 'instagram',
    author: 'alice',
    title: '深蹲教學',
    notes: '練腿前看',
    tags: ['健身'],
    collection: '健身研究',
    status: '待看',
    priority: '高',
    reviewDate: '2026-12-10',
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    lastReviewedAt: ''
  },
  {
    id: '2',
    url: 'https://threads.com/@bob/post/2',
    platform: 'threads',
    author: 'bob',
    title: '產業串文',
    notes: '供應鏈',
    tags: ['研究'],
    collection: '研究素材',
    status: '研究中',
    priority: '中',
    reviewDate: '2026-12-20',
    createdAt: '2026-12-05T00:00:00Z',
    updatedAt: '2026-12-05T00:00:00Z',
    lastReviewedAt: ''
  },
  {
    id: '3',
    url: 'https://instagram.com/c/p/3',
    platform: 'instagram',
    author: 'carol',
    title: '拉麵清單',
    notes: '',
    tags: ['美食', '台北'],
    collection: '生活',
    status: '封存',
    priority: '低',
    reviewDate: '2026-12-01',
    createdAt: '2026-11-01T00:00:00Z',
    updatedAt: '2026-11-01T00:00:00Z',
    lastReviewedAt: '2026-12-02T00:00:00Z'
  }
];

test('filterItems searches title/author/notes/tags/collection, all terms must match', () => {
  assert.deepEqual(
    Core.filterItems(sampleItems, { query: '健身' }).map((i) => i.id),
    ['1']
  );
  assert.deepEqual(
    Core.filterItems(sampleItems, { query: 'bob 供應鏈' }).map((i) => i.id),
    ['2']
  );
  assert.deepEqual(
    Core.filterItems(sampleItems, { query: 'bob 健身' }).map((i) => i.id),
    []
  );
  assert.deepEqual(
    Core.filterItems(sampleItems, { platform: 'instagram' }).map((i) => i.id),
    ['1', '3']
  );
  assert.deepEqual(
    Core.filterItems(sampleItems, { status: '待看', tag: '健身' }).map(
      (i) => i.id
    ),
    ['1']
  );
  assert.deepEqual(
    Core.filterItems(sampleItems, { collection: '研究素材' }).map((i) => i.id),
    ['2']
  );
});

test('sortItems supports newest/oldest/reviewDate/priority', () => {
  assert.deepEqual(
    Core.sortItems(sampleItems, 'newest').map((i) => i.id),
    ['2', '1', '3']
  );
  assert.deepEqual(
    Core.sortItems(sampleItems, 'oldest').map((i) => i.id),
    ['3', '1', '2']
  );
  assert.deepEqual(
    Core.sortItems(sampleItems, 'reviewDate').map((i) => i.id),
    ['3', '1', '2']
  );
  assert.deepEqual(
    Core.sortItems(sampleItems, 'priority').map((i) => i.id),
    ['1', '2', '3']
  );
});

test('due/overdue logic excludes archived items', () => {
  const now = new Date('2026-12-15T12:00:00');
  assert.equal(Core.isDue(sampleItems[0], now), true);
  assert.equal(Core.isOverdue(sampleItems[0], now), true);
  assert.equal(Core.isDue(sampleItems[1], now), false);
  assert.equal(Core.isDue(sampleItems[2], now), false); // archived
  assert.deepEqual(
    Core.getDueItems(sampleItems, now).map((i) => i.id),
    ['1']
  );
});

test('countByStatus and nextStatus', () => {
  const counts = Core.countByStatus(sampleItems);
  assert.equal(counts.total, 3);
  assert.equal(counts['待看'], 1);
  assert.equal(counts['封存'], 1);
  assert.equal(Core.nextStatus('待看'), '研究中');
  assert.equal(Core.nextStatus('已整理'), '封存');
  assert.equal(Core.nextStatus('封存'), '封存');
});

test('pickReviewCandidate prefers due, then oldest unreviewed, skips archived', () => {
  const now = new Date('2026-12-15T12:00:00');
  assert.equal(
    Core.pickReviewCandidate(sampleItems, { now, random: () => 0 }).id,
    '1'
  );
  const noDue = sampleItems.map((i) => ({ ...i, reviewDate: '' }));
  // Unreviewed 待看/研究中: 1 (older) and 2; random 0 picks the oldest.
  assert.equal(
    Core.pickReviewCandidate(noDue, { now, random: () => 0 }).id,
    '1'
  );
  assert.equal(Core.pickReviewCandidate([], { now }), null);
  assert.equal(
    Core.pickReviewCandidate([sampleItems[2]], { now, random: () => 0 }),
    null
  );
});

test('itemsToCsv escapes commas/quotes and includes BOM + headers', () => {
  const csv = Core.itemsToCsv([
    {
      ...sampleItems[0],
      title: '標題,含"引號"',
      tags: ['健身', '教學']
    }
  ]);
  assert.ok(csv.startsWith('\uFEFF網址,平台,作者,標題'));
  assert.ok(csv.includes('"標題,含""引號"""'));
  assert.ok(csv.includes('Instagram'));
  assert.ok(csv.includes('健身 教學'));
});

test('sanitizeImportedItems validates, dedupes and fills defaults', () => {
  const result = Core.sanitizeImportedItems({
    items: [
      {
        url: 'https://www.instagram.com/p/AAA111/?igsh=x',
        title: 'A',
        status: '亂填'
      },
      { url: 'https://instagram.com/p/AAA111', title: 'duplicate' },
      { url: 'not a url' },
      { title: 'no url' },
      'garbage'
    ]
  });
  assert.equal(result.items.length, 1);
  assert.equal(result.skipped, 4);
  assert.equal(result.items[0].status, '待看'); // invalid status -> default
  assert.equal(result.items[0].priority, '中');
  assert.equal(Core.sanitizeImportedItems({ nope: true }), null);
  assert.equal(Core.sanitizeImportedItems(null), null);
});

/* ---------- share capture / autosave ---------- */

test('parseShareParams reads autosave shortcut URL', () => {
  const share = Core.parseShareParams(
    '?autosave=1&source=ios-shortcut&url=' +
      encodeURIComponent(
        'https://www.instagram.com/some.user/reel/ABC123/?igsh=xyz'
      )
  );
  assert.equal(share.autosave, true);
  assert.equal(share.source, 'ios-shortcut');
  assert.equal(share.platform, 'instagram');
  assert.equal(share.author, 'some.user');
  assert.equal(share.type, 'Reel');
  assert.equal(share.url, 'https://instagram.com/some.user/reel/ABC123');
});

test('parseShareParams extracts link from share text (IG style) and keeps caption as notes', () => {
  const share = Core.parseShareParams({
    autosave: '1',
    text: '快看這篇深蹲教學 https://www.threads.com/@coach/post/XYZ789 好實用',
    title: '',
    url: ''
  });
  assert.equal(share.url, 'https://threads.com/@coach/post/XYZ789');
  assert.equal(share.platform, 'threads');
  assert.equal(share.author, 'coach');
  assert.equal(share.notes, '快看這篇深蹲教學 好實用');
});

test('parseShareParams without autosave is prefill mode; empty params flagged', () => {
  const share = Core.parseShareParams(
    '?url=https://instagram.com/p/AAA111&title=標題'
  );
  assert.equal(share.autosave, false);
  assert.equal(share.title, '標題');
  assert.equal(Core.parseShareParams('').hasShareParams, false);
  assert.equal(Core.parseShareParams('?autosave=1').url, '');
});

test('addSharedPost autosaves once, then reports duplicate (incl. tracking params)', () => {
  const first = Core.addSharedPost(
    [],
    '?autosave=1&url=' +
      encodeURIComponent('https://www.instagram.com/p/AAA111/?igsh=one'),
    { id: 'x1', now: '2026-12-15T00:00:00Z' }
  );
  assert.equal(first.status, 'added');
  assert.equal(first.items.length, 1);
  assert.equal(first.item.status, '待看');
  assert.equal(first.item.source, 'share');

  const second = Core.addSharedPost(
    first.items,
    {
      autosave: '1',
      text: '分享給你 https://instagram.com/someone/p/AAA111/?utm_source=ig'
    },
    { id: 'x2' }
  );
  assert.equal(second.status, 'duplicate');
  assert.equal(second.items.length, 1);
  assert.equal(second.item.id, 'x1');
});

test('addSharedPost rejects input without a URL', () => {
  const result = Core.addSharedPost(sampleItems, {
    autosave: '1',
    text: '沒有連結'
  });
  assert.equal(result.status, 'invalid');
  assert.equal(result.items, sampleItems);
});

test('mergeItems adds new remote items and keeps newer copy', () => {
  const remote = [
    {
      ...sampleItems[0],
      title: '更新後的標題',
      updatedAt: '2026-12-14T00:00:00Z'
    },
    {
      ...sampleItems[1],
      title: '舊的遠端副本',
      updatedAt: '2026-12-01T00:00:00Z'
    },
    {
      id: '9',
      url: 'https://threads.com/@new/post/9',
      platform: 'threads',
      author: 'new',
      title: '捷徑新收藏',
      notes: '',
      tags: [],
      collection: '',
      status: '待看',
      priority: '中',
      reviewDate: '',
      createdAt: '2026-12-15T00:00:00Z',
      updatedAt: '2026-12-15T00:00:00Z',
      lastReviewedAt: '',
      source: 'ios-shortcut'
    }
  ];
  const merged = Core.mergeItems(sampleItems, remote);
  assert.equal(merged.added, 1);
  assert.equal(merged.updated, 1);
  assert.equal(merged.unchanged, 1);
  assert.equal(merged.items.length, 4);
  assert.equal(merged.items.find((i) => i.id === '1').title, '更新後的標題');
  assert.equal(merged.items.find((i) => i.id === '2').title, '產業串文');
});

test('mergeItems: backend settled state clears local stuck analyzing', () => {
  // Local copy looks newer (local re-save bumped updatedAt) but is stuck
  // in fetching/analyzing; backend already finished. The settled backend
  // state and fetched content must win so 分析逾時 disappears after pull,
  // while the user's local edits are preserved.
  const local = [
    {
      id: '1',
      url: 'https://threads.com/@lsyeh_chika.publishing/post/DhSzEShkbJR',
      title: '',
      notes: '本機備註',
      collection: '心理',
      caption: '',
      previewUrl: '',
      mediaUrls: [],
      fetchStatus: 'fetching',
      analysisStatus: 'analyzing',
      enrichStartedAt: '2026-12-24T04:33:00Z',
      createdAt: '2026-12-24T04:33:00Z',
      updatedAt: '2026-12-25T02:00:00Z'
    }
  ];
  const remote = [
    {
      ...local[0],
      title: '後端標題',
      notes: '',
      collection: '',
      caption: '抓到的貼文文字',
      previewUrl: 'https://example.com/p.jpg',
      mediaUrls: [{ url: 'https://example.com/p.jpg', type: 'image' }],
      aiSummary: 'AI 摘要',
      fetchStatus: 'done',
      analysisStatus: 'partial',
      fetchError: '',
      updatedAt: '2026-12-24T16:51:00Z'
    }
  ];
  const merged = Core.mergeItems(local, remote);
  assert.equal(merged.updated, 1);
  const item = merged.items[0];
  assert.equal(item.fetchStatus, 'done');
  assert.equal(item.analysisStatus, 'partial');
  assert.equal(item.caption, '抓到的貼文文字');
  assert.equal(item.previewUrl, 'https://example.com/p.jpg');
  assert.equal(item.mediaUrls.length, 1);
  assert.equal(item.notes, '本機備註');
  assert.equal(item.collection, '心理');
  assert.equal(
    Core.fetchStatusBadge(item, Date.parse('2026-12-25T03:00:00Z')),
    ''
  );
});

test('mergeItems: settled local copy is not regressed by stale remote', () => {
  const local = [
    {
      id: '1',
      url: 'https://threads.com/@a/post/1',
      caption: '完整文字',
      fetchStatus: 'done',
      analysisStatus: 'done',
      updatedAt: '2026-12-25T02:00:00Z'
    }
  ];
  const remote = [
    {
      ...local[0],
      caption: '',
      fetchStatus: 'fetching',
      analysisStatus: 'analyzing',
      updatedAt: '2026-12-24T02:00:00Z'
    }
  ];
  const merged = Core.mergeItems(local, remote);
  assert.equal(merged.items[0].fetchStatus, 'done');
  assert.equal(merged.items[0].caption, '完整文字');
});

test('normalizeApiEndpoint strips trailing slash and /items', () => {
  assert.equal(
    Core.normalizeApiEndpoint('https://vault.example.workers.dev/'),
    'https://vault.example.workers.dev'
  );
  assert.equal(
    Core.normalizeApiEndpoint('https://vault.example.workers.dev/items'),
    'https://vault.example.workers.dev'
  );
  assert.equal(Core.normalizeApiEndpoint(''), '');
});

test('fixed categories, counts, uncategorized filter, AI field search', () => {
  assert.deepEqual(Core.CATEGORIES, ['釜山', '心理', '美食', '料理', '程式']);
  const items = [
    { id: '1', url: 'https://instagram.com/p/A', collection: '釜山', title: '燒肉', aiSummary: '西面綜合豬肉拼盤', keyPoints: ['先訂位'], tags: [] },
    { id: '2', url: 'https://instagram.com/p/B', collection: '', title: '理財影片', transcript: '致富心態重點', tags: [] },
    { id: '3', url: 'https://instagram.com/p/C', collection: '釜山', title: '醬蟹', tags: [] }
  ];
  const counts = Core.categoryCounts(items);
  assert.equal(counts.total, 3);
  assert.equal(counts['釜山'], 2);
  assert.equal(counts.uncategorized, 1);
  assert.deepEqual(
    Core.filterItems(items, { collection: '__uncategorized' }).map((i) => i.id),
    ['2']
  );
  assert.deepEqual(
    Core.filterItems(items, { query: '豬肉拼盤' }).map((i) => i.id),
    ['1']
  );
  assert.deepEqual(
    Core.filterItems(items, { query: '致富心態' }).map((i) => i.id),
    ['2']
  );
});

test('sanitizeImportedItems preserves AI enrichment fields', () => {
  const result = Core.sanitizeImportedItems({
    items: [
      {
        url: 'https://www.instagram.com/reel/ABC123/',
        title: '釜山燒肉',
        collection: '釜山',
        previewUrl: 'https://scontent.cdninstagram.com/v/a.jpg',
        aiSummary: '摘要',
        keyPoints: ['重點一', '重點二'],
        transcript: '逐字稿',
        fetchStatus: 'done',
        analysisStatus: 'done',
        mediaType: 'video'
      }
    ]
  });
  const item = result.items[0];
  assert.equal(item.previewUrl, 'https://scontent.cdninstagram.com/v/a.jpg');
  assert.equal(item.aiSummary, '摘要');
  assert.deepEqual(item.keyPoints, ['重點一', '重點二']);
  assert.equal(item.transcript, '逐字稿');
  assert.equal(item.fetchStatus, 'done');
  assert.equal(item.mediaType, 'video');
});


test('normalizePairCode tolerates case, spaces and hyphens', () => {
  assert.equal(Core.normalizePairCode(' ab3k-9xyz q2 '), 'AB3K9XYZQ2');
  assert.equal(Core.normalizePairCode(''), '');
  assert.equal(Core.normalizePairCode(null), '');
});

test('fetchStatusBadge: partial shows no badge, actionable states stay', () => {
  assert.equal(Core.fetchStatusBadge({ fetchStatus: 'partial' }), '');
  assert.equal(Core.fetchStatusBadge({ fetchStatus: 'done' }), '');
  assert.equal(Core.fetchStatusBadge({ fetchStatus: 'failed' }), '未抓取');
  assert.equal(Core.fetchStatusBadge({ fetchStatus: 'fetching' }), '分析中');
  assert.equal(
    Core.fetchStatusBadge({ fetchStatus: 'done', analysisStatus: 'analyzing' }),
    '分析中'
  );
  assert.equal(Core.fetchStatusBadge({ fetchStatus: 'pending' }), '待抓取');
  assert.equal(Core.fetchStatusBadge(null), '');
});

test('normalizeDisplaySettings: defaults smaller, invalid values fall back', () => {
  assert.deepEqual(Core.normalizeDisplaySettings(null), {
    mode: 'mixed',
    size: 'small'
  });
  assert.deepEqual(Core.normalizeDisplaySettings({}), {
    mode: 'mixed',
    size: 'small'
  });
  assert.deepEqual(
    Core.normalizeDisplaySettings({ mode: 'list', size: 'large' }),
    { mode: 'list', size: 'large' }
  );
  assert.deepEqual(
    Core.normalizeDisplaySettings({ mode: 'photo', size: 'medium' }),
    { mode: 'photo', size: 'medium' }
  );
  assert.deepEqual(
    Core.normalizeDisplaySettings({ mode: 'bogus', size: 'huge' }),
    { mode: 'mixed', size: 'small' }
  );
  assert.deepEqual(Core.normalizeDisplaySettings('list'), {
    mode: 'mixed',
    size: 'small'
  });
});

test('cardText: summary first, then caption, then notes, truncated', () => {
  assert.equal(
    Core.cardText({ aiSummary: '摘要文字', caption: '原文文字' }),
    '摘要文字'
  );
  assert.equal(Core.cardText({ caption: '只有原文\n第二行' }), '只有原文 第二行');
  assert.equal(Core.cardText({ notes: '我的筆記' }), '我的筆記');
  assert.equal(Core.cardText({}), '');
  const long = Core.cardText({ caption: '字'.repeat(300) }, 50);
  assert.equal(long.length, 51);
  assert.ok(long.endsWith('…'));
});

test('media helpers: itemImages fallback, video, filename, categories', () => {
  const item = {
    author: 'some.user',
    previewUrl: 'https://cdn.example.com/cover.jpg',
    mediaUrls: [
      { url: 'https://cdn.example.com/1.jpg?oh=1', type: 'image' },
      { url: 'https://cdn.example.com/1.jpg?oh=2', type: 'image' },
      { url: 'https://cdn.example.com/2.png', type: 'image' },
      { url: 'https://cdn.example.com/clip.mp4', type: 'video' },
      { url: 'junk', type: 'image' }
    ]
  };
  assert.deepEqual(Core.itemImages(item), [
    'https://cdn.example.com/1.jpg?oh=1',
    'https://cdn.example.com/2.png'
  ]);
  assert.equal(Core.itemVideoUrl(item), 'https://cdn.example.com/clip.mp4');
  assert.deepEqual(Core.itemImages({ previewUrl: 'https://x/y.jpg' }), [
    'https://x/y.jpg'
  ]);
  assert.deepEqual(Core.itemImages({}), []);
  assert.equal(
    Core.downloadFilename(item, 1, 'https://cdn.example.com/2.png', 'image'),
    'some.user-2.png'
  );
  assert.equal(
    Core.downloadFilename({}, 0, 'https://cdn.example.com/v', 'video'),
    'save-link-1.mp4'
  );
  assert.deepEqual(
    Core.normalizeCustomCategories([' 旅行 ', '旅行', '釜山', '未分類', '', '美食地圖']),
    ['旅行', '美食地圖']
  );
  const counts = Core.categoryCounts(
    [{ collection: '旅行' }, { collection: '' }, { collection: '釜山' }],
    ['旅行']
  );
  assert.equal(counts['旅行'], 1);
  assert.equal(counts.uncategorized, 1);
  assert.equal(counts.total, 3);
  // sanitize keeps mediaUrls
  const sanitized = Core.sanitizeImportedItems({
    items: [{
      url: 'https://www.instagram.com/p/ABC/',
      mediaUrls: [{ url: 'https://cdn.example.com/1.jpg', type: 'image' }]
    }]
  });
  assert.equal(sanitized.items[0].mediaUrls.length, 1);
});

test('fetchStatusBadge: stale analyzing shows 分析逾時', () => {
  const now = Date.parse('2026-12-20T15:00:00Z');
  const fresh = {
    fetchStatus: 'fetching',
    analysisStatus: 'analyzing',
    enrichStartedAt: '2026-12-20T14:58:00Z'
  };
  const stale = { ...fresh, enrichStartedAt: '2026-12-20T13:00:00Z' };
  assert.equal(Core.fetchStatusBadge(fresh, now), '分析中');
  assert.equal(Core.fetchStatusBadge(stale, now), '分析逾時');
  assert.equal(Core.isStaleEnrich(stale, now), true);
  assert.equal(Core.isStaleEnrich(fresh, now), false);
  assert.equal(
    Core.isStaleEnrich({ fetchStatus: 'done', analysisStatus: 'done' }, now),
    false
  );
});

test('stored images: normalize keeps img key, preview entry, merge wins', () => {
  const key = 'a'.repeat(40);
  const normalized = Core.normalizeMediaUrls([
    { url: 'https://scontent.cdninstagram.com/v/1.jpg?oh=x', type: 'image', img: key },
    { url: 'https://scontent.cdninstagram.com/v/2.mp4', type: 'video', img: key },
    { url: 'https://scontent.cdninstagram.com/v/3.jpg', type: 'image', img: 'bogus' }
  ]);
  assert.equal(normalized[0].img, key);
  assert.equal(normalized[1].img, undefined);
  assert.equal(normalized[2].img, undefined);

  // Preview URL with a different signed query still finds its stored key.
  const item = {
    previewUrl: 'https://scontent.cdninstagram.com/v/1.jpg?oh=other',
    mediaUrls: normalized
  };
  assert.deepEqual(Core.itemPreviewEntry(item), {
    url: item.previewUrl,
    img: key
  });
  assert.deepEqual(
    Core.itemPreviewEntry({ previewUrl: '', previewImg: key, mediaUrls: [] }),
    { url: '', img: key }
  );
  assert.equal(Core.itemImageEntries(item)[0].img, key);

  // After a backend backfill, remote stored keys replace a newer local
  // copy that still points at expired CDN URLs.
  const local = [{
    id: '1',
    url: 'https://www.instagram.com/alice/p/AAA111/',
    title: 'local edit',
    previewUrl: 'https://scontent.cdninstagram.com/v/1.jpg?oe=old',
    mediaUrls: [{ url: 'https://scontent.cdninstagram.com/v/1.jpg?oe=old', type: 'image' }],
    fetchStatus: 'done',
    analysisStatus: 'done',
    updatedAt: '2026-12-25T10:00:00.000Z'
  }];
  const remote = [{
    id: '1',
    url: 'https://www.instagram.com/alice/p/AAA111/',
    title: 'remote',
    previewUrl: 'https://scontent.cdninstagram.com/v/1.jpg?oe=old',
    previewImg: key,
    mediaUrls: [{ url: 'https://scontent.cdninstagram.com/v/1.jpg?oe=old', type: 'image', img: key }],
    fetchStatus: 'done',
    analysisStatus: 'done',
    updatedAt: '2026-12-25T09:00:00.000Z'
  }];
  const merged = Core.mergeItems(local, remote).items[0];
  assert.equal(merged.previewImg, key);
  assert.equal(merged.mediaUrls[0].img, key);
  assert.equal(merged.title, 'local edit');
});
