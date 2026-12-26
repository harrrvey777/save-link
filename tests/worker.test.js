'use strict';

/* Worker API tests with an in-memory fake D1 (no Cloudflare account needed). */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const COLUMNS = [
  'id', 'url', 'dedupe_key', 'platform', 'author', 'type', 'post_id',
  'title', 'notes', 'tags', 'collection', 'status', 'priority',
  'review_date', 'source', 'created_at', 'updated_at', 'last_reviewed_at',
  'preview_url', 'ai_summary', 'key_points', 'transcript', 'caption',
  'fetch_status', 'analysis_status', 'media_type', 'fetch_error', 'media_urls',
  'enrich_started_at', 'preview_img'
];

function fakeD1() {
  const rows = [];
  const pairing = { row: null };
  const categories = [];
  const kvUsage = { row: null };
  return {
    rows,
    pairing,
    categories,
    kvUsage,
    prepare(sql) {
      let params = [];
      const stmt = {
        bind(...values) {
          params = values;
          return stmt;
        },
        async first() {
          if (sql.includes('FROM kv_image_usage')) {
            return kvUsage.row;
          }
          if (sql.includes('FROM pairing_codes')) {
            return pairing.row;
          }
          if (sql.includes('WHERE dedupe_key = ?')) {
            return rows.find((r) => r.dedupe_key === params[0]) || null;
          }
          if (sql.includes('WHERE id = ?')) {
            return rows.find((r) => r.id === params[0]) || null;
          }
          return null;
        },
        async all() {
          if (sql.includes('FROM custom_categories')) {
            return { results: categories.map((name) => ({ name })) };
          }
          if (sql.includes('WHERE collection = ?')) {
            return {
              results: rows
                .filter((r) => r.collection === params[0])
                .map((r) => ({ id: r.id }))
            };
          }
          const sorted = rows
            .slice()
            .sort((a, b) =>
              String(b.created_at).localeCompare(String(a.created_at))
            );
          return { results: sorted };
        },
        async run() {
          if (sql.startsWith('INSERT INTO items')) {
            const row = {};
            COLUMNS.forEach((col) => { row[col] = ''; });
            const colList = sql
              .slice(sql.indexOf('(') + 1, sql.indexOf(')'))
              .split(',')
              .map((c) => c.trim());
            const valuesPart = sql.slice(sql.indexOf('VALUES'));
            const valueList = valuesPart
              .slice(valuesPart.indexOf('(') + 1, valuesPart.lastIndexOf(')'))
              .split(/,\s*(?=(?:[^']*'[^']*')*[^']*$)/)
              .map((v) => v.trim());
            let paramIndex = 0;
            colList.forEach((col, i) => {
              const raw = valueList[i];
              row[col] =
                raw === '?'
                  ? params[paramIndex++]
                  : raw.replace(/^'|'$/g, '');
            });
            rows.push(row);
          } else if (sql.startsWith('UPDATE items SET')) {
            const id = params[params.length - 1];
            const row = rows.find((r) => r.id === id);
            const assignments = sql
              .slice('UPDATE items SET '.length, sql.indexOf(' WHERE id = ?'))
              .split(', ');
            let paramIndex = 0;
            assignments.forEach((part) => {
              const eq = part.indexOf(' = ');
              const col = part.slice(0, eq);
              const raw = part.slice(eq + 3);
              row[col] =
                raw === '?' ? params[paramIndex++] : raw.replace(/^'|'$/g, '');
            });
          } else if (sql.includes('INSERT OR IGNORE INTO kv_image_usage')) {
            if (!kvUsage.row) {
              kvUsage.row = { bytes: params[0], count: params[1] };
            }
          } else if (sql.includes('INTO kv_image_usage')) {
            if (sql.includes('bytes + excluded.bytes')) {
              const base = kvUsage.row || { bytes: 0, count: 0 };
              kvUsage.row = {
                bytes: base.bytes + params[0],
                count: base.count + params[1]
              };
            } else {
              kvUsage.row = { bytes: params[0], count: params[1] };
            }
          } else if (sql.includes('INSERT OR REPLACE INTO pairing_codes')) {
            pairing.row = {
              id: 1,
              code_hash: params[0],
              expires_at: params[1],
              attempts: 0,
              used_at: '',
              created_at: params[2]
            };
          } else if (sql.includes('UPDATE pairing_codes SET attempts')) {
            if (pairing.row) pairing.row.attempts += 1;
          } else if (sql.includes('UPDATE pairing_codes SET used_at')) {
            if (pairing.row) pairing.row.used_at = params[0];
          } else if (sql.includes('INSERT OR IGNORE INTO custom_categories')) {
            if (!categories.includes(params[0])) categories.push(params[0]);
          } else if (sql.startsWith('DELETE FROM custom_categories')) {
            const idx = categories.indexOf(params[0]);
            if (idx !== -1) categories.splice(idx, 1);
          } else if (sql.startsWith('DELETE FROM items')) {
            const idx = rows.findIndex((r) => r.id === params[0]);
            if (idx !== -1) rows.splice(idx, 1);
          }
          return { success: true };
        }
      };
      return stmt;
    }
  };
}

/* POST /items enrichment is best-effort and would otherwise hit the real
 * network in tests that don't inject a fake fetch; make it fail fast. */
globalThis.fetch = async () => {
  throw new Error('network disabled in tests');
};

let workerPromise = null;
function loadWorker() {
  if (!workerPromise) {
    const url = pathToFileURL(
      path.join(__dirname, '..', 'worker', 'src', 'index.js')
    ).href;
    workerPromise = import(url);
  }
  return workerPromise;
}

function makeEnv() {
  return { DB: fakeD1(), API_TOKEN: 'test-token-123' };
}

function req(method, pathname, { token, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token !== undefined) headers.Authorization = `Bearer ${token}`;
  return new Request(`https://vault.example.workers.dev${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}

test('worker: health is public, items require the bearer token', async () => {
  const { handleRequest } = await loadWorker();
  const env = makeEnv();
  const health = await handleRequest(req('GET', '/health'), env);
  assert.equal(health.status, 200);

  const noToken = await handleRequest(req('GET', '/items'), env);
  assert.equal(noToken.status, 401);
  const wrong = await handleRequest(
    req('GET', '/items', { token: 'nope-nope-nope' }),
    env
  );
  assert.equal(wrong.status, 401);
  const ok = await handleRequest(
    req('GET', '/items', { token: 'test-token-123' }),
    env
  );
  assert.equal(ok.status, 200);
  assert.deepEqual((await ok.json()).items, []);
});

test('worker: fails closed when API_TOKEN secret is not set', async () => {
  const { handleRequest } = await loadWorker();
  const env = { DB: fakeD1() };
  const res = await handleRequest(
    req('GET', '/items', { token: 'anything' }),
    env
  );
  assert.equal(res.status, 500);
});

test('worker: shortcut POST {url, source} creates, dedupes, extracts from text', async () => {
  const { handleRequest } = await loadWorker();
  const env = makeEnv();
  const token = 'test-token-123';

  const created = await handleRequest(
    req('POST', '/items', {
      token,
      body: {
        url: 'https://www.instagram.com/some.user/reel/ABC123/?igsh=share',
        source: 'ios-shortcut'
      }
    }),
    env
  );
  assert.equal(created.status, 201);
  const createdBody = await created.json();
  assert.equal(createdBody.created, true);
  assert.equal(createdBody.item.platform, 'instagram');
  assert.equal(createdBody.item.author, 'some.user');
  assert.equal(createdBody.item.source, 'ios-shortcut');
  assert.equal(
    createdBody.item.url,
    'https://instagram.com/some.user/reel/ABC123'
  );

  // Same post again (different share shape) -> duplicate, still one row.
  const dup = await handleRequest(
    req('POST', '/items', {
      token,
      body: {
        text: '看看這篇 https://instagram.com/reel/ABC123/?utm_source=ig',
        source: 'ios-shortcut'
      }
    }),
    env
  );
  assert.equal(dup.status, 200);
  const dupBody = await dup.json();
  assert.equal(dupBody.duplicate, true);
  assert.equal(env.DB.rows.length, 1);

  // Threads link inside text also works.
  const threads = await handleRequest(
    req('POST', '/items', {
      token,
      body: {
        text: 'https://www.threads.com/@coach/post/XYZ789',
        source: 'ios-shortcut'
      }
    }),
    env
  );
  assert.equal(threads.status, 201);
  assert.equal((await threads.json()).item.platform, 'threads');

  const bad = await handleRequest(
    req('POST', '/items', {
      token,
      body: { text: '沒有連結' }
    }),
    env
  );
  assert.equal(bad.status, 400);
});

test('worker: update and delete round-trip', async () => {
  const { handleRequest } = await loadWorker();
  const env = makeEnv();
  const token = 'test-token-123';

  const created = await handleRequest(
    req('POST', '/items', {
      token,
      body: {
        url: 'https://www.threads.com/@a/post/POST1',
        source: 'ios-shortcut'
      }
    }),
    env
  );
  const { item } = await created.json();

  const updated = await handleRequest(
    req('PUT', `/items/${item.id}`, {
      token,
      body: { title: '研究標題', tags: ['研究', '產業'], status: '研究中' }
    }),
    env
  );
  assert.equal(updated.status, 200);
  const updatedItem = (await updated.json()).item;
  assert.equal(updatedItem.title, '研究標題');
  assert.deepEqual(updatedItem.tags, ['研究', '產業']);
  assert.equal(updatedItem.status, '研究中');

  const list = await handleRequest(req('GET', '/items', { token }), env);
  assert.equal((await list.json()).items.length, 1);

  const deleted = await handleRequest(
    req('DELETE', `/items/${item.id}`, { token }),
    env
  );
  assert.equal(deleted.status, 200);
  const missing = await handleRequest(
    req('DELETE', `/items/${item.id}`, { token }),
    env
  );
  assert.equal(missing.status, 404);
});

test('worker: CORS preflight is answered', async () => {
  const { handleRequest } = await loadWorker();
  const env = makeEnv();
  const res = await handleRequest(
    new Request('https://vault.example.workers.dev/items', {
      method: 'OPTIONS',
      headers: { Origin: 'https://example.github.io' }
    }),
    env
  );
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
});

/* ---------- media resolve (metadata for 補齊主旨) ---------- */

const MEDIA_HTML = `<!doctype html><html><head>
<meta property="og:image" content="https://scontent.cdninstagram.com/v/og-cover.jpg?stp=dst-jpg&amp;oh=abc">
<meta property="og:video" content="https://scontent.cdninstagram.com/v/og-video.mp4?oh=def">
</head><body>
<script type="application/json">{"media":{
"image_versions2":{"candidates":[
 {"width":320,"height":320,"url":"https:\\/\\/scontent.cdninstagram.com\\/v\\/photo1.jpg?stp=small\\u0026oh=1"},
 {"width":1080,"height":1080,"url":"https:\\/\\/scontent.cdninstagram.com\\/v\\/photo1.jpg?stp=big\\u0026oh=2"}]},
"display_url":"https:\\/\\/scontent.cdninstagram.com\\/v\\/photo1.jpg?stp=display",
"carousel":[{"image_versions2":{"candidates":[
 {"width":750,"height":750,"url":"https://scontent-ord5-1.cdninstagram.com/v/photo2.jpg?oh=3"}]}}],
"video_versions":[
 {"type":101,"width":480,"height":854,"url":"https://scontent.cdninstagram.com/v/clip.mp4?oh=small"},
 {"type":102,"width":720,"height":1280,"url":"https://scontent.cdninstagram.com/v/clip.mp4?oh=big"}],
"evil":{"image_versions2":{"candidates":[
 {"width":9999,"height":9999,"url":"https://evil.example.com/steal.jpg"}]}}
}}</script>
</body></html>`;

test('worker media: extraction prefers structured JSON, highest res, dedupes', async () => {
  const { extractMediaFromHtml } = await loadWorker();
  const media = extractMediaFromHtml(MEDIA_HTML);
  const urls = media.map((m) => m.url);
  // photo1 (1080 candidate, display_url dup removed), photo2, clip (720).
  assert.equal(media.length, 3);
  assert.ok(urls.some((u) => u.includes('photo1.jpg?stp=big&oh=2')));
  assert.ok(urls.some((u) => u.includes('photo2.jpg')));
  const video = media.find((m) => m.type === 'video');
  assert.ok(video.url.includes('clip.mp4?oh=big'));
  assert.equal(video.width, 720);
  // og tags are fallback only; evil non-CDN host is filtered out.
  assert.ok(!urls.some((u) => u.includes('og-cover')));
  assert.ok(!urls.some((u) => u.includes('evil.example.com')));
});

test('worker media: og fallback when no embedded JSON', async () => {
  const { extractMediaFromHtml } = await loadWorker();
  const html =
    '<meta property="og:image" content="https://scontent.fbcdn.net/v/pic.jpg?oh=1">' +
    '<meta content="https://scontent.fbcdn.net/v/clip.mp4?oh=2" property="og:video">';
  const media = extractMediaFromHtml(html);
  assert.equal(media.length, 2);
  assert.deepEqual(
    media.map((m) => m.type).sort(),
    ['image', 'video']
  );
  assert.deepEqual(extractMediaFromHtml('<html>純文字</html>'), []);
});

test('worker media: host allowlists block SSRF / open proxy', async () => {
  const { isAllowedPostUrl, isAllowedMediaUrl } = await loadWorker();
  assert.equal(isAllowedPostUrl('https://www.instagram.com/p/ABC/'), true);
  assert.equal(isAllowedPostUrl('https://www.threads.com/@a/post/X'), true);
  assert.equal(isAllowedPostUrl('https://threads.net/@a/post/X'), true);
  assert.equal(isAllowedPostUrl('https://evil.example.com/p/ABC/'), false);
  assert.equal(isAllowedPostUrl('https://instagram.com.evil.com/p/ABC/'), false);
  assert.equal(isAllowedPostUrl('file:///etc/passwd'), false);

  assert.equal(
    isAllowedMediaUrl('https://scontent.cdninstagram.com/v/a.jpg'),
    true
  );
  assert.equal(isAllowedMediaUrl('https://scontent-tpe1-1.fbcdn.net/v/a.mp4'), true);
  assert.equal(isAllowedMediaUrl('https://evil.example.com/a.jpg'), false);
  assert.equal(isAllowedMediaUrl('https://cdninstagram.com.evil.com/a.jpg'), false);
  assert.equal(isAllowedMediaUrl('http://scontent.cdninstagram.com/a.jpg'), false);
});

test('worker media: resolve requires auth, caps batch, per-item failures', async () => {
  const { handleRequest } = await loadWorker();
  const env = makeEnv();
  const token = 'test-token-123';

  const noAuth = await handleRequest(
    req('POST', '/media/resolve', { body: { urls: ['https://instagram.com/p/A'] } }),
    env
  );
  assert.equal(noAuth.status, 401);

  const tooMany = await handleRequest(
    req('POST', '/media/resolve', {
      token,
      body: { urls: Array.from({ length: 51 }, (_, i) => `https://instagram.com/p/${i}`) }
    }),
    env
  );
  assert.equal(tooMany.status, 400);

  const fakeFetch = async (url) => {
    if (String(url).includes('/p/GOOD')) {
      return new Response(MEDIA_HTML, { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
  const res = await handleRequest(
    req('POST', '/media/resolve', {
      token,
      body: {
        urls: [
          'https://www.instagram.com/p/GOOD/',
          'https://www.threads.com/@a/post/GONE',
          'https://evil.example.com/p/NOPE'
        ]
      }
    }),
    env,
    fakeFetch
  );
  assert.equal(res.status, 200);
  const { results } = await res.json();
  assert.equal(results.length, 3);
  assert.equal(results[0].ok, true);
  assert.equal(results[0].media.length, 3);
  assert.equal(results[1].ok, false);
  assert.match(results[1].error, /404/);
  assert.equal(results[2].ok, false);
  assert.match(results[2].error, /只支援/);
});

/* ---------- auto 主旨 metadata ---------- */

const IG_META_HTML = `<!doctype html><html><head>
<meta property="og:title" content="coach.lin on Instagram">
<meta property="og:description" content="1,234 likes, 56 comments - coach.lin on Instagram: &quot;深蹲膝蓋內夾？三個修正動作一次看懂
第二段說明髖關節活動度的重要性，訓練前先做這組暖身。
#健身 #深蹲 #教學&quot;">
</head><body>
<script type="application/json">{"media":{
"owner":{"id":"42","username":"coach.lin"},
"caption":{"text":"深蹲膝蓋內夾？三個修正動作一次看懂\n第二段說明髖關節活動度的重要性，訓練前先做這組暖身。\n#健身 #深蹲 #教學","created_at":1700000000}
}}</script>
</body></html>`;

const THREADS_META_HTML = `<!doctype html><html><head>
<meta property="og:title" content="阿哲 (@azhe.eats) on Threads">
<meta property="og:description" content="台北拉麵地圖更新：這次整理了中山區五家深夜拉麵，湯頭濃淡和排隊時間都標好了。 #拉麵 #台北美食">
</head><body></body></html>`;

test('worker metadata: IG boilerplate stripped, caption title/summary/author', async () => {
  const { extractMetadataFromHtml } = await loadWorker();
  const meta = extractMetadataFromHtml(
    IG_META_HTML,
    'https://www.instagram.com/coach.lin/reel/ABC123/'
  );
  assert.equal(meta.author, 'coach.lin');
  assert.equal(meta.title, '深蹲膝蓋內夾？三個修正動作一次看懂');
  assert.match(meta.summary, /髖關節活動度/);
  assert.ok(!meta.summary.includes('likes'));
  assert.ok(!meta.summary.includes('#健身'));
});

test('worker metadata: Threads og description, boilerplate og:title rejected', async () => {
  const { extractMetadataFromHtml } = await loadWorker();
  const meta = extractMetadataFromHtml(
    THREADS_META_HTML,
    'https://www.threads.com/@azhe.eats/post/XYZ789'
  );
  assert.equal(meta.author, 'azhe.eats');
  assert.match(meta.title, /^台北拉麵地圖更新/);
  assert.ok(!meta.title.includes('on Threads'));
  assert.ok(!meta.summary.includes('#拉麵'));
});

test('worker metadata: edge_media_to_caption and empty/login pages', async () => {
  const { extractMetadataFromHtml } = await loadWorker();
  const html =
    '<script>{"edge_media_to_caption":{"edges":[{"node":' +
    '{"text":"第一行是主旨\\n內文補充說明"}}]}}</script>';
  const meta = extractMetadataFromHtml(html, 'https://instagram.com/p/ABC/');
  assert.equal(meta.title, '第一行是主旨');
  assert.match(meta.summary, /內文補充說明/);

  assert.deepEqual(
    extractMetadataFromHtml('<html><title>Instagram</title>登入</html>', ''),
    { title: '', summary: '', author: '', caption: '' }
  );
});

test('worker metadata: POST /items enriches in background, preserves provided', async () => {
  const { handleRequest } = await loadWorker();
  const env = makeEnv();
  const token = 'test-token-123';
  const fakeFetch = async () => new Response(IG_META_HTML, { status: 200 });
  const jobs = [];
  const ctx = { waitUntil: (job) => jobs.push(job) };

  const created = await handleRequest(
    req('POST', '/items', {
      token,
      body: {
        url: 'https://www.instagram.com/reel/ABC123/',
        source: 'ios-shortcut'
      }
    }),
    env,
    fakeFetch,
    ctx
  );
  assert.equal(created.status, 201);
  await Promise.all(jobs);
  const list = await handleRequest(req('GET', '/items', { token }), env);
  const item = (await list.json()).items[0];
  assert.equal(item.title, '深蹲膝蓋內夾？三個修正動作一次看懂');
  assert.match(item.notes, /髖關節活動度/);
  assert.equal(item.author, 'coach.lin');
  assert.equal(item.fetchStatus, 'done');
  assert.ok(item.aiSummary.length > 0);
  assert.equal(env.DB.rows[0].title, item.title);

  // Caller-provided title/notes/category are respected, no overwrite.
  const provided = await handleRequest(
    req('POST', '/items', {
      token,
      body: {
        url: 'https://www.instagram.com/reel/DEF456/',
        title: '我自己的標題',
        notes: '我自己的筆記',
        collection: '心理',
        source: 'ios-shortcut'
      }
    }),
    env,
    fakeFetch,
    ctx
  );
  assert.equal(provided.status, 201);
  await Promise.all(jobs.splice(0));
  const providedRow = env.DB.rows.find((r) => r.post_id === 'DEF456');
  assert.equal(providedRow.title, '我自己的標題');
  assert.equal(providedRow.notes, '我自己的筆記');
  assert.equal(providedRow.collection, '心理');
});

test('worker metadata: save succeeds when enrichment fetch fails or is blocked', async () => {
  const { handleRequest } = await loadWorker();
  const env = makeEnv();
  const token = 'test-token-123';

  const throwing = async () => {
    throw new Error('blocked');
  };
  const created = await handleRequest(
    req('POST', '/items', {
      token,
      body: { url: 'https://www.threads.com/@a/post/POST9', source: 'ios-shortcut' }
    }),
    env,
    throwing
  );
  assert.equal(created.status, 201);
  const item = (await created.json()).item;
  assert.equal(item.title, '');
  assert.equal(env.DB.rows.length, 1);

  const loginWall = async () =>
    new Response('<html>Log in to Instagram</html>', { status: 200 });
  const created2 = await handleRequest(
    req('POST', '/items', {
      token,
      body: { url: 'https://www.instagram.com/p/XYZ000/', source: 'ios-shortcut' }
    }),
    env,
    loginWall
  );
  assert.equal(created2.status, 201);
  assert.equal((await created2.json()).item.title, '');
});

test('worker metadata: resolve includes title/summary/author, even text-only', async () => {
  const { handleRequest } = await loadWorker();
  const env = makeEnv();
  const token = 'test-token-123';
  const fakeFetch = async (url) =>
    new Response(
      String(url).includes('threads') ? THREADS_META_HTML : IG_META_HTML,
      { status: 200 }
    );
  const res = await handleRequest(
    req('POST', '/media/resolve', {
      token,
      body: {
        urls: [
          'https://www.instagram.com/reel/ABC123/',
          'https://www.threads.com/@azhe.eats/post/XYZ789'
        ]
      }
    }),
    env,
    fakeFetch
  );
  assert.equal(res.status, 200);
  const { results } = await res.json();
  assert.equal(results[0].title, '深蹲膝蓋內夾？三個修正動作一次看懂');
  assert.equal(results[0].author, 'coach.lin');
  // Threads fixture is text-only: no media, but 主旨 still returned.
  assert.equal(results[1].ok, false);
  assert.match(results[1].title, /^台北拉麵地圖更新/);
  assert.equal(results[1].author, 'azhe.eats');
});


/* ---------- AI analysis / upload / reanalyze (v2) ---------- */

function mockAi() {
  const calls = [];
  return {
    calls,
    async run(model, input) {
      calls.push({ model, input });
      if (model.includes('whisper')) {
        return { text: '這家釜山燒肉店在西面，招牌是綜合豬肉拼盤，記得先訂位。' };
      }
      if (model.includes('vision')) {
        return { response: '截圖文字：釜山西面燒肉 부산댁，營業時間 17:00-24:00，綜合豬肉拼盤。' };
      }
      return {
        response: JSON.stringify({
          title: '釜山西面燒肉',
          summary: '釜山西面燒肉店介紹，招牌綜合豬肉拼盤，建議訂位。',
          keyPoints: ['位在西面', '招牌綜合豬肉拼盤', '建議先訂位'],
          category: '釜山'
        })
      };
    }
  };
}

const VIDEO_HTML = `<!doctype html><html><head>
<meta property="og:image" content="https://scontent.cdninstagram.com/v/cover.jpg?oh=1">
</head><body><script>{"media":{
"owner":{"username":"busan.eats"},
"caption":{"text":"釜山西面燒肉必吃，綜合豬肉拼盤超讚"},
"image_versions2":{"candidates":[{"width":1080,"height":1080,"url":"https://scontent.cdninstagram.com/v/cover.jpg?oh=1"}]},
"video_versions":[{"width":720,"height":1280,"url":"https://scontent.cdninstagram.com/v/clip.mp4?oh=2"}]
}}</script></body></html>`;

test('worker ai: background enrich transcribes video, summarizes, auto-categorizes', async () => {
  const { handleRequest } = await loadWorker();
  const env = { ...makeEnv(), AI: mockAi() };
  const token = 'test-token-123';
  const fakeFetch = async (url) =>
    String(url).includes('.mp4')
      ? new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { 'content-length': '4' }
        })
      : new Response(VIDEO_HTML, { status: 200 });
  const jobs = [];
  const ctx = { waitUntil: (job) => jobs.push(job) };

  const created = await handleRequest(
    req('POST', '/items', {
      token,
      body: { url: 'https://www.instagram.com/reel/BUSAN1/', source: 'ios-shortcut' }
    }),
    env,
    fakeFetch,
    ctx
  );
  assert.equal(created.status, 201);
  await Promise.all(jobs);

  const list = await handleRequest(req('GET', '/items', { token }), env);
  const item = (await list.json()).items[0];
  assert.equal(item.previewUrl, 'https://scontent.cdninstagram.com/v/cover.jpg?oh=1');
  assert.equal(item.mediaType, 'video');
  assert.match(item.transcript, /綜合豬肉拼盤/);
  assert.match(item.aiSummary, /西面燒肉/);
  assert.deepEqual(item.keyPoints, ['位在西面', '招牌綜合豬肉拼盤', '建議先訂位']);
  assert.equal(item.collection, '釜山');
  assert.equal(item.fetchStatus, 'done');
  assert.equal(item.analysisStatus, 'done');
  assert.ok(env.AI.calls.some((c) => c.model.includes('whisper')));
});

test('worker ai: restricted post is honestly marked failed, upload fallback analyzes screenshot', async () => {
  const { handleRequest } = await loadWorker();
  const env = { ...makeEnv(), AI: mockAi() };
  const token = 'test-token-123';
  const loginWall = async () =>
    new Response('<html>Log in to Instagram</html>', { status: 200 });
  const jobs = [];
  const ctx = { waitUntil: (job) => jobs.push(job) };

  const created = await handleRequest(
    req('POST', '/items', {
      token,
      body: { url: 'https://www.instagram.com/reel/SECRET1/', source: 'ios-shortcut' }
    }),
    env,
    loginWall,
    ctx
  );
  const { item } = await created.json();
  await Promise.all(jobs);
  let row = env.DB.rows[0];
  assert.equal(row.fetch_status, 'failed');
  assert.match(row.fetch_error, /受眾限制|登入/);

  const form = new FormData();
  form.set(
    'file',
    new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', {
      type: 'image/png'
    })
  );
  const uploaded = await handleRequest(
    new Request(`https://vault.example.workers.dev/items/${item.id}/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form
    }),
    env,
    loginWall,
    ctx
  );
  assert.equal(uploaded.status, 200);
  const uploadedItem = (await uploaded.json()).item;
  assert.equal(uploadedItem.fetchStatus, 'uploaded');
  assert.match(uploadedItem.aiSummary, /西面燒肉/);
  assert.equal(uploadedItem.collection, '釜山');
  assert.ok(uploadedItem.previewUrl.startsWith('data:image/png;base64,'));
  row = env.DB.rows[0];
  assert.equal(row.analysis_status, 'done');
});

test('worker ai: reanalyze endpoint and upload-new-item with video', async () => {
  const { handleRequest } = await loadWorker();
  const env = { ...makeEnv(), AI: mockAi() };
  const token = 'test-token-123';
  const fakeFetch = async (url) =>
    String(url).includes('.mp4')
      ? new Response(new Uint8Array([9, 9, 9]), { status: 200 })
      : new Response(VIDEO_HTML, { status: 200 });

  const form = new FormData();
  form.set('url', 'https://www.instagram.com/reel/UPLOAD1/');
  form.set(
    'file',
    new File([new Uint8Array([1, 2, 3])], 'clip.mp4', { type: 'video/mp4' })
  );
  const uploaded = await handleRequest(
    new Request('https://vault.example.workers.dev/upload', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form
    }),
    env,
    fakeFetch
  );
  assert.equal(uploaded.status, 201);
  const item = (await uploaded.json()).item;
  assert.match(item.transcript, /西面/);
  assert.equal(item.collection, '釜山');

  const reanalyzed = await handleRequest(
    req('POST', `/items/${item.id}/reanalyze`, { token, body: {} }),
    env,
    fakeFetch
  );
  assert.equal(reanalyzed.status, 200);
  assert.equal((await reanalyzed.json()).item.fetchStatus, 'done');

  const missing = await handleRequest(
    req('POST', '/items/nope/reanalyze', { token, body: {} }),
    env,
    fakeFetch
  );
  assert.equal(missing.status, 404);
});

test('worker ai: no AI binding degrades to extractive summary + keyword category', async () => {
  const { analyzeText, classifyByKeywords, CATEGORIES } = await loadWorker();
  assert.deepEqual(CATEGORIES, ['釜山', '心理', '美食', '料理', '程式']);
  assert.equal(classifyByKeywords('釜山海雲台醬蟹餐廳'), '釜山');
  const result = await analyzeText(
    {},
    { caption: '氣炸酒蒸蛤蜊的做法。先把蛤蜊吐沙，再放入氣炸鍋。調味簡單就好。' }
  );
  assert.equal(result.ai, false);
  assert.match(result.summary, /蛤蜊/);
  assert.equal(result.category, '料理');
});

test('worker media: og:image fills cover when structured media is video-only', async () => {
  const { extractMediaFromHtml } = await loadWorker();
  const html =
    '<meta property="og:image" content="https://scontent.cdninstagram.com/v/cover.jpg?oh=1">' +
    '<script>{"video_versions":[{"width":720,"height":1280,"url":"https://scontent.cdninstagram.com/v/clip.mp4?oh=2"}]}</script>';
  const media = extractMediaFromHtml(html);
  assert.equal(media.length, 2);
  assert.ok(media.some((m) => m.type === 'image' && m.url.includes('cover.jpg')));
  assert.ok(media.some((m) => m.type === 'video' && m.url.includes('clip.mp4')));
});


test('worker: pairing create requires auth, claim returns token once', async () => {
  const { handleRequest } = await loadWorker();
  const env = makeEnv();
  const noAuth = await handleRequest(req('POST', '/pair/create', { body: {} }), env);
  assert.equal(noAuth.status, 401);

  const created = await handleRequest(
    req('POST', '/pair/create', { token: 'test-token-123', body: {} }),
    env
  );
  assert.equal(created.status, 200);
  const { code, expiresAt } = await created.json();
  assert.match(code, /^[A-Z0-9]{10}$/);
  assert.ok(new Date(expiresAt).getTime() > Date.now());
  // Only the hash is stored, never the plain code.
  assert.notEqual(env.DB.pairing.row.code_hash, code);
  assert.equal(env.DB.pairing.row.code_hash.length, 64);

  const claimed = await handleRequest(
    req('POST', '/pair/claim', { body: { code: code.toLowerCase() } }),
    env
  );
  assert.equal(claimed.status, 200);
  const data = await claimed.json();
  assert.equal(data.token, 'test-token-123');
  assert.equal(data.backendUrl, 'https://vault.example.workers.dev');

  const again = await handleRequest(
    req('POST', '/pair/claim', { body: { code } }),
    env
  );
  assert.equal(again.status, 401);
});

test('worker: pairing wrong codes lock after 5 attempts, expiry rejected', async () => {
  const { handleRequest } = await loadWorker();
  const env = makeEnv();
  const created = await handleRequest(
    req('POST', '/pair/create', { token: 'test-token-123', body: {} }),
    env
  );
  const { code } = await created.json();
  for (let i = 0; i < 5; i++) {
    const wrong = await handleRequest(
      req('POST', '/pair/claim', { body: { code: 'WRONGCODE1' } }),
      env
    );
    assert.equal(wrong.status, 401);
  }
  const locked = await handleRequest(
    req('POST', '/pair/claim', { body: { code } }),
    env
  );
  assert.equal(locked.status, 401);

  // Fresh code, then force expiry.
  const created2 = await handleRequest(
    req('POST', '/pair/create', { token: 'test-token-123', body: {} }),
    env
  );
  const second = await created2.json();
  env.DB.pairing.row.expires_at = new Date(Date.now() - 1000).toISOString();
  const expired = await handleRequest(
    req('POST', '/pair/claim', { body: { code: second.code } }),
    env
  );
  assert.equal(expired.status, 401);
});

test('worker: new pairing code invalidates the previous one', async () => {
  const { handleRequest } = await loadWorker();
  const env = makeEnv();
  const first = await (
    await handleRequest(
      req('POST', '/pair/create', { token: 'test-token-123', body: {} }),
      env
    )
  ).json();
  const second = await (
    await handleRequest(
      req('POST', '/pair/create', { token: 'test-token-123', body: {} }),
      env
    )
  ).json();
  const oldClaim = await handleRequest(
    req('POST', '/pair/claim', { body: { code: first.code } }),
    env
  );
  assert.equal(oldClaim.status, 401);
  const newClaim = await handleRequest(
    req('POST', '/pair/claim', { body: { code: second.code } }),
    env
  );
  assert.equal(newClaim.status, 200);
});

/* ---------- embed fallback / partial judgement ---------- */

const IG_EMBED_HTML = `<!doctype html><html><body>
<div class="EmbeddedMedia"><img class="EmbeddedMediaImage" src="https://scontent.cdninstagram.com/v/embed-cover.jpg?oh=9"></div>
<div class="Caption"><a class="CaptionUsername" href="https://www.instagram.com/xian5280/">xian5280</a> 釜山海雲台必吃醬蟹，記得先訂位<br>第二行補充營業時間
<div class="CaptionComments">View all 12 comments</div></div>
</body></html>`;

test('worker embed: URL building and caption/preview parsing', async () => {
  const { embedUrlForPost, extractEmbedMetadata } = await loadWorker();
  assert.equal(
    embedUrlForPost('https://www.instagram.com/reel/ABC123/'),
    'https://www.instagram.com/reel/ABC123/embed/captioned/'
  );
  assert.equal(
    embedUrlForPost('https://www.instagram.com/xian5280/p/XYZ789/'),
    'https://www.instagram.com/p/XYZ789/embed/captioned/'
  );
  assert.equal(
    embedUrlForPost('https://www.threads.com/@azhe.eats/post/XYZ789'),
    'https://www.threads.com/@azhe.eats/post/XYZ789/embed/'
  );
  assert.equal(embedUrlForPost('https://example.com/p/ABC/'), '');

  const meta = extractEmbedMetadata(
    IG_EMBED_HTML,
    'https://www.instagram.com/reel/ABC123/'
  );
  assert.equal(meta.author, 'xian5280');
  assert.match(meta.caption, /釜山海雲台必吃醬蟹/);
  assert.match(meta.caption, /第二行補充/);
  assert.ok(!meta.caption.includes('View all'));
  assert.equal(
    meta.previewUrl,
    'https://scontent.cdninstagram.com/v/embed-cover.jpg?oh=9'
  );
});

test('worker embed: shell main page falls back to embed caption, status done', async () => {
  const { handleRequest } = await loadWorker();
  const env = makeEnv();
  const token = 'test-token-123';
  const shell =
    '<html><head><title>xian5280 on Instagram</title></head><body></body></html>';
  const fakeFetch = async (url) =>
    new Response(String(url).includes('/embed/') ? IG_EMBED_HTML : shell, {
      status: 200
    });
  const jobs = [];
  const ctx = { waitUntil: (job) => jobs.push(job) };
  const created = await handleRequest(
    req('POST', '/items', {
      token,
      body: { url: 'https://www.instagram.com/reel/ABC123/', source: 'ios-shortcut' }
    }),
    env,
    fakeFetch,
    ctx
  );
  assert.equal(created.status, 201);
  await Promise.all(jobs);
  const row = env.DB.rows[0];
  assert.equal(row.fetch_status, 'done');
  assert.match(row.caption, /釜山海雲台必吃醬蟹/);
  assert.equal(row.author, 'xian5280');
  assert.match(row.preview_url, /embed-cover\.jpg/);
});

test('worker embed: still nothing anywhere stays partial, not done', async () => {
  const { handleRequest } = await loadWorker();
  const env = makeEnv();
  const token = 'test-token-123';
  const shell =
    '<html><head><title>xian5280 on Instagram</title></head><body></body></html>';
  const fakeFetch = async () => new Response(shell, { status: 200 });
  const jobs = [];
  const ctx = { waitUntil: (job) => jobs.push(job) };
  const created = await handleRequest(
    req('POST', '/items', {
      token,
      body: { url: 'https://www.instagram.com/reel/ABC123/', source: 'ios-shortcut' }
    }),
    env,
    fakeFetch,
    ctx
  );
  assert.equal(created.status, 201);
  await Promise.all(jobs);
  const row = env.DB.rows[0];
  assert.equal(row.fetch_status, 'partial');
  assert.equal(row.caption, '');
  assert.match(row.fetch_error, /重新分析|上傳截圖/);
});

/* ---------- logged-in session fallback (META_SESSION_COOKIE) ---------- */

const SESSION_COOKIE = 'sessionid=test-session-value; ds_user_id=12345';
const SESSION_CAPTION_HTML = `<html><head>
<meta property="og:description" content="xian5280 on Threads: 受眾限制貼文的完整文字在這裡">
<meta property="og:image" content="https://scontent.cdninstagram.com/v/session-cover.jpg?oh=1">
</head><body></body></html>`;

test('worker session: anonymous shell then cookie retry succeeds, status done', async () => {
  const { handleRequest } = await loadWorker();
  const env = { ...makeEnv(), META_SESSION_COOKIE: SESSION_COOKIE };
  const token = 'test-token-123';
  const shell =
    '<html><head><title>Threads</title></head><body>登入 Threads 查看</body></html>';
  const calls = [];
  const fakeFetch = async (url, init = {}) => {
    const cookie = (init.headers && init.headers.Cookie) || '';
    calls.push({ url: String(url), cookie });
    if (cookie) return new Response(SESSION_CAPTION_HTML, { status: 200 });
    return new Response(shell, { status: 200 });
  };
  const jobs = [];
  const ctx = { waitUntil: (job) => jobs.push(job) };
  const created = await handleRequest(
    req('POST', '/items', {
      token,
      body: {
        url: 'https://www.threads.com/@xian5280/post/XYZ789',
        source: 'ios-shortcut'
      }
    }),
    env,
    fakeFetch,
    ctx
  );
  assert.equal(created.status, 201);
  await Promise.all(jobs);
  const row = env.DB.rows[0];
  assert.equal(row.fetch_status, 'done');
  assert.match(row.caption, /受眾限制貼文的完整文字/);
  assert.match(row.preview_url, /session-cover\.jpg/);
  const cookieCalls = calls.filter((c) => c.cookie);
  assert.equal(cookieCalls.length, 1);
  assert.equal(cookieCalls[0].cookie, SESSION_COOKIE);
  assert.ok(!JSON.stringify(row).includes('test-session-value'));
});

test('worker session: no cookie configured sends no Cookie header, health reports false', async () => {
  const { handleRequest } = await loadWorker();
  const env = makeEnv();
  const token = 'test-token-123';
  const health = await handleRequest(req('GET', '/health'), env);
  assert.equal((await health.json()).sessionConfigured, false);

  const shell =
    '<html><head><title>Threads</title></head><body>登入 Threads 查看</body></html>';
  let sawCookie = false;
  const fakeFetch = async (url, init = {}) => {
    if (init.headers && init.headers.Cookie) sawCookie = true;
    return new Response(shell, { status: 200 });
  };
  const jobs = [];
  const ctx = { waitUntil: (job) => jobs.push(job) };
  await handleRequest(
    req('POST', '/items', {
      token,
      body: {
        url: 'https://www.threads.com/@xian5280/post/XYZ789',
        source: 'ios-shortcut'
      }
    }),
    env,
    fakeFetch,
    ctx
  );
  await Promise.all(jobs);
  assert.equal(sawCookie, false);
  assert.notEqual(env.DB.rows[0].fetch_status, 'done');
});

test('worker session: expired session marks fetch_error, no retry, no cookie leak', async () => {
  const { handleRequest } = await loadWorker();
  const env = { ...makeEnv(), META_SESSION_COOKIE: SESSION_COOKIE };
  const token = 'test-token-123';
  const health = await handleRequest(req('GET', '/health'), env);
  const healthBody = await health.json();
  assert.equal(healthBody.sessionConfigured, true);
  assert.ok(!JSON.stringify(healthBody).includes('test-session-value'));

  const shell =
    '<html><head><title>Threads</title></head><body>登入 Threads 查看</body></html>';
  let cookieCalls = 0;
  const fakeFetch = async (url, init = {}) => {
    if (init.headers && init.headers.Cookie) {
      cookieCalls += 1;
      return new Response('unauthorized', { status: 401 });
    }
    return new Response(shell, { status: 200 });
  };
  const jobs = [];
  const ctx = { waitUntil: (job) => jobs.push(job) };
  await handleRequest(
    req('POST', '/items', {
      token,
      body: {
        url: 'https://www.threads.com/@xian5280/post/XYZ789',
        source: 'ios-shortcut'
      }
    }),
    env,
    fakeFetch,
    ctx
  );
  await Promise.all(jobs);
  const row = env.DB.rows[0];
  assert.equal(cookieCalls, 1);
  assert.match(row.fetch_error, /session 可能已過期或被平台限制/);
  assert.ok(!row.fetch_error.includes('test-session-value'));
  assert.ok(!JSON.stringify(row).includes('test-session-value'));
});

/* ---------- session diagnostics + redirect/canonical fixes ---------- */

test('worker session: cleanPostUrl canonicalizes threads host, strips tracking', async () => {
  const { cleanPostUrl } = await loadWorker();
  assert.equal(
    cleanPostUrl('https://threads.com/@xian5280/post/ABC?xmt=zzz&slof=1'),
    'https://www.threads.com/@xian5280/post/ABC'
  );
  assert.equal(
    cleanPostUrl('https://www.threads.net/@a/post/B?xmt=1'),
    'https://www.threads.com/@a/post/B'
  );
  assert.equal(
    cleanPostUrl('https://instagram.com/reel/XYZ/?igsh=1'),
    'https://www.instagram.com/reel/XYZ/'
  );
});

test('worker session: cookie normalization strips prefix/quotes/newlines, info has no values', async () => {
  const { normalizeSessionCookie, sessionCookieInfo } = await loadWorker();
  assert.equal(
    normalizeSessionCookie('Cookie: sessionid=abc; ds_user_id=42\n'),
    'sessionid=abc; ds_user_id=42'
  );
  const info = sessionCookieInfo(
    'Cookie: sessionid=secret-value; ds_user_id=42; csrftoken=tok'
  );
  assert.equal(info.hasSessionId, true);
  assert.equal(info.hasDsUserId, true);
  assert.equal(info.hasCsrfToken, true);
  assert.equal(info.hadCookiePrefix, true);
  assert.ok(!JSON.stringify(info).includes('secret-value'));
});

test('worker session: escaped __bbox JSON caption is parsed', async () => {
  const { extractMetadataFromHtml } = await loadWorker();
  const html =
    '<script type="application/json" data-sjs>' +
    '{"require":[["ScheduledServerJS",null,null,[{"__bbox":{' +
    '\\"caption\\":{\\"text\\":\\"登入後才看得到的貼文文字\\"},' +
    '\\"user\\":{\\"username\\":\\"xian5280\\"}' +
    '}}]]]}' +
    '</script>';
  const meta = extractMetadataFromHtml(
    html,
    'https://www.threads.com/@xian5280/post/ABC'
  );
  assert.match(meta.caption, /登入後才看得到的貼文文字/);
});

test('worker session: cookie re-sent across threads.com redirect hop', async () => {
  const { handleRequest } = await loadWorker();
  const env = { ...makeEnv(), META_SESSION_COOKIE: SESSION_COOKIE };
  const token = 'test-token-123';
  const shell = '<html><head><title>Threads</title></head><body>登入 Threads</body></html>';
  const calls = [];
  const fakeFetch = async (url, init = {}) => {
    const cookie = (init.headers && init.headers.Cookie) || '';
    calls.push({ url: String(url), cookie });
    if (cookie && String(url).includes('threads.com/@xian5280/post/ABC')) {
      // Simulate canonical-host redirect on first session hop.
      if (!String(url).startsWith('https://www.')) {
        return new Response(null, {
          status: 301,
          headers: { location: 'https://www.threads.com/@xian5280/post/ABC' }
        });
      }
      return new Response(SESSION_CAPTION_HTML, { status: 200 });
    }
    return new Response(shell, { status: 200 });
  };
  const jobs = [];
  const ctx = { waitUntil: (job) => jobs.push(job) };
  await handleRequest(
    req('POST', '/items', {
      token,
      body: {
        url: 'https://threads.com/@xian5280/post/ABC?xmt=track',
        source: 'ios-shortcut'
      }
    }),
    env,
    fakeFetch,
    ctx
  );
  await Promise.all(jobs);
  const row = env.DB.rows[0];
  assert.equal(row.fetch_status, 'done');
  const cookieCalls = calls.filter((c) => c.cookie);
  assert.ok(cookieCalls.every((c) => c.cookie === SESSION_COOKIE));
  assert.ok(
    cookieCalls.some((c) => c.url.startsWith('https://www.threads.com/'))
  );
});

test('worker session: logged-in but still empty gives restricted error, not expired', async () => {
  const { handleRequest } = await loadWorker();
  const env = { ...makeEnv(), META_SESSION_COOKIE: SESSION_COOKIE };
  const token = 'test-token-123';
  const shell = '<html><head><title>Threads</title></head><body>登入 Threads</body></html>';
  const loggedInEmpty =
    '<html><body>{"is_logged_in":true,"ds_user_id":"42","username":"altacct"}</body></html>';
  const fakeFetch = async (url, init = {}) => {
    if (init.headers && init.headers.Cookie) {
      return new Response(loggedInEmpty, { status: 200 });
    }
    return new Response(shell, { status: 200 });
  };
  const jobs = [];
  const ctx = { waitUntil: (job) => jobs.push(job) };
  await handleRequest(
    req('POST', '/items', {
      token,
      body: {
        url: 'https://www.threads.com/@xian5280/post/ABC',
        source: 'ios-shortcut'
      }
    }),
    env,
    fakeFetch,
    ctx
  );
  await Promise.all(jobs);
  const row = env.DB.rows[0];
  assert.equal(row.fetch_status, 'partial');
  assert.match(row.fetch_error, /該帳號仍看不到/);
});

test('worker session/check: auth required, booleans only, no cookie or HTML leak', async () => {
  const { handleRequest } = await loadWorker();
  const env = { ...makeEnv(), META_SESSION_COOKIE: SESSION_COOKIE };
  const token = 'test-token-123';
  const fakeFetch = async (url, init = {}) => {
    if (init.headers && init.headers.Cookie) {
      return new Response(
        '<html><head><meta property="og:description" content="x on Threads: 診斷文字">' +
          '<meta property="og:image" content="https://scontent.cdninstagram.com/v/c.jpg">' +
          '</head><body>{"is_logged_in":true,"ds_user_id":"42"}</body></html>',
        { status: 200 }
      );
    }
    return new Response('<html><body>登入 Threads</body></html>', {
      status: 200
    });
  };
  const unauth = await handleRequest(
    req('GET', '/session/check'),
    env,
    fakeFetch
  );
  assert.equal(unauth.status, 401);

  const res = await handleRequest(
    req(
      'GET',
      '/session/check?url=' +
        encodeURIComponent('https://threads.com/@xian5280/post/ABC?xmt=t')
    ),
    env,
    fakeFetch
  );
  // req() helper may not carry token unless passed; retry with token below.
  const authed =
    res.status === 200
      ? res
      : await handleRequest(
          new Request(
            'https://worker.test/session/check?url=' +
              encodeURIComponent('https://threads.com/@xian5280/post/ABC?xmt=t'),
            { headers: { Authorization: `Bearer ${token}` } }
          ),
          env,
          fakeFetch
        );
  assert.equal(authed.status, 200);
  const body = await authed.json();
  assert.equal(body.cookie.hasSessionId, true);
  assert.equal(body.session.httpStatus, 200);
  assert.equal(body.session.loggedInMarkers, true);
  assert.equal(body.session.hasOgDescription, true);
  assert.ok(body.session.parsedCaptionLength > 0);
  assert.equal(body.anonymous.loginWall, true);
  assert.ok(!JSON.stringify(body).includes('test-session-value'));
  assert.ok(!JSON.stringify(body).includes('診斷文字'));

  const bad = await handleRequest(
    new Request('https://worker.test/session/check?url=https://example.com/x', {
      headers: { Authorization: `Bearer ${token}` }
    }),
    env,
    fakeFetch
  );
  assert.equal(bad.status, 400);
});

test('worker session: URL author wins over viewer username in logged-in JSON', async () => {
  const { extractMetadataFromHtml } = await loadWorker();
  const html =
    '<html><body>{"user":{"username":"altacct"},"caption":{"text":"貼文文字"}}</body></html>';
  const meta = extractMetadataFromHtml(
    html,
    'https://www.threads.com/@xian5280/post/ABC'
  );
  assert.equal(meta.author, 'xian5280');
  assert.match(meta.caption, /貼文文字/);
});

test('worker media: enrich stores all media_urls, rowToItem returns them', async () => {
  const { handleRequest, enrichAndAnalyzeItem, normalizeMediaUrls } =
    await loadWorker();
  // normalize: dedupe by path, cap, type preserved, junk dropped
  const normalized = normalizeMediaUrls([
    { url: 'https://scontent.cdninstagram.com/v/a.jpg?oh=1', type: 'image' },
    { url: 'https://scontent.cdninstagram.com/v/a.jpg?oh=2', type: 'image' },
    { url: 'https://scontent.cdninstagram.com/v/b.mp4?oh=3', type: 'video' },
    'not-a-url',
    { url: 'http://insecure.example.com/c.jpg', type: 'image' }
  ]);
  assert.equal(normalized.length, 2);
  assert.equal(normalized[1].type, 'video');

  const env = makeEnv();
  const token = 'test-token-123';
  const created = await handleRequest(
    req('POST', '/items', {
      token,
      body: { url: 'https://www.instagram.com/p/CAROUSEL1/', skipEnrich: true }
    }),
    env
  );
  const { item } = await created.json();
  assert.deepEqual(item.mediaUrls, []);

  const fakeFetch = async () =>
    new Response(MEDIA_HTML, { status: 200, headers: { 'Content-Type': 'text/html' } });
  const enriched = await enrichAndAnalyzeItem(env, item.id, fakeFetch, {});
  assert.equal(enriched.fetchStatus, 'done');
  // photo1 + photo2 + clip from MEDIA_HTML fixture
  assert.equal(enriched.mediaUrls.length, 3);
  assert.equal(
    enriched.mediaUrls.filter((m) => m.type === 'image').length,
    2
  );
  assert.ok(enriched.previewUrl.includes('photo1.jpg'));

  const list = await handleRequest(req('GET', '/items', { token }), env);
  const listed = (await list.json()).items[0];
  assert.equal(listed.mediaUrls.length, 3);
});

test('worker: batch delete removes listed ids, reports missing', async () => {
  const { handleRequest } = await loadWorker();
  const env = makeEnv();
  const token = 'test-token-123';
  const ids = [];
  for (const code of ['DEL1', 'DEL2', 'KEEP1']) {
    const res = await handleRequest(
      req('POST', '/items', {
        token,
        body: { url: `https://www.threads.com/@a/post/${code}`, skipEnrich: true }
      }),
      env
    );
    ids.push((await res.json()).item.id);
  }
  const noAuth = await handleRequest(
    req('POST', '/items/batch-delete', { body: { ids } }),
    env
  );
  assert.equal(noAuth.status, 401);

  const res = await handleRequest(
    req('POST', '/items/batch-delete', {
      token,
      body: { ids: [ids[0], ids[1], 'missing-id', ids[0]] }
    }),
    env
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.deleted, 2);
  assert.deepEqual(body.missing, ['missing-id']);
  assert.equal(env.DB.rows.length, 1);
  assert.equal(env.DB.rows[0].id, ids[2]);

  const empty = await handleRequest(
    req('POST', '/items/batch-delete', { token, body: { ids: [] } }),
    env
  );
  assert.equal(empty.status, 400);
});

test('worker categories: create/list/delete custom, items become uncategorized', async () => {
  const { handleRequest } = await loadWorker();
  const env = makeEnv();
  const token = 'test-token-123';

  const created = await handleRequest(
    req('POST', '/categories', { token, body: { name: '  旅行靈感 ' } }),
    env
  );
  assert.equal(created.status, 201);
  assert.deepEqual((await created.json()).categories, ['旅行靈感']);

  const dup = await handleRequest(
    req('POST', '/categories', { token, body: { name: '旅行靈感' } }),
    env
  );
  assert.equal(dup.status, 200);

  const fixed = await handleRequest(
    req('POST', '/categories', { token, body: { name: '釜山' } }),
    env
  );
  assert.equal(fixed.status, 409);

  // An item filed under the custom category.
  const itemRes = await handleRequest(
    req('POST', '/items', {
      token,
      body: {
        url: 'https://www.threads.com/@a/post/CAT1',
        collection: '旅行靈感',
        skipEnrich: true
      }
    }),
    env
  );
  const { item } = await itemRes.json();
  assert.equal(item.collection, '旅行靈感');

  const list = await handleRequest(req('GET', '/categories', { token }), env);
  assert.deepEqual((await list.json()).categories, ['旅行靈感']);

  const del = await handleRequest(
    req('DELETE', '/categories/' + encodeURIComponent('旅行靈感'), { token }),
    env
  );
  assert.equal(del.status, 200);
  const delBody = await del.json();
  assert.equal(delBody.uncategorized, 1);
  assert.deepEqual(delBody.categories, []);
  // Item survives, now uncategorized.
  assert.equal(env.DB.rows.length, 1);
  assert.equal(env.DB.rows[0].collection, '');

  const delFixed = await handleRequest(
    req('DELETE', '/categories/' + encodeURIComponent('釜山'), { token }),
    env
  );
  assert.equal(delFixed.status, 400);
});

test('worker media: escaped carousel JSON (edge_sidecar/carousel_media) all images in order', async () => {
  const { extractMediaFromHtml } = await loadWorker();
  // Logged-in __bbox style: whole JSON quote-escaped.
  const inner = JSON.stringify({
    edge_sidecar_to_children: {
      edges: [1, 2, 3].map((n) => ({
        node: {
          display_resources: [
            { config_width: 320, config_height: 320, src: `https://scontent.cdninstagram.com/v/side${n}.jpg?oh=s` },
            { config_width: 1080, config_height: 1080, src: `https://scontent.cdninstagram.com/v/side${n}.jpg?oh=b` }
          ],
          display_url: `https://scontent.cdninstagram.com/v/side${n}.jpg?oh=d`
        }
      }))
    },
    carousel_media: [4, 5].map((n) => ({
      image_versions2: {
        candidates: [
          { width: 1080, height: 1080, url: `https://scontent.cdninstagram.com/v/car${n}.jpg?oh=b` }
        ]
      }
    })),
    owner: { profile_pic_url: 'https://scontent.cdninstagram.com/v/profile_pic.jpg' }
  });
  const html = '<script>{"bbox":"' + inner.replace(/"/g, '\\"') + '"}</script>';
  const media = extractMediaFromHtml(html);
  const images = media.filter((m) => m.type === 'image').map((m) => m.url);
  assert.equal(images.length, 5);
  assert.ok(images[0].includes('side1.jpg?oh=b'));
  assert.ok(images[2].includes('side3.jpg'));
  assert.ok(images[4].includes('car5.jpg'));
  assert.ok(!images.some((u) => u.includes('profile_pic')));
});

test('worker media: session supplements carousel when anon got caption + 1 image', async () => {
  const { handleRequest, enrichAndAnalyzeItem } = await loadWorker();
  const env = makeEnv();
  env.META_SESSION_COOKIE = 'sessionid=abc; ds_user_id=123';
  const token = 'test-token-123';
  const created = await handleRequest(
    req('POST', '/items', {
      token,
      body: { url: 'https://www.threads.com/@a/post/CAROUSEL2', skipEnrich: true }
    }),
    env
  );
  const { item } = await created.json();
  const anonHtml =
    '<meta property="og:image" content="https://scontent.cdninstagram.com/v/p1.jpg?oh=og">' +
    '<script>{"caption":{"text":"多圖貼文文字"}}</script>';
  const sessionHtml =
    '<script>{"is_logged_in":true,"carousel_media":[' +
    [1, 2, 3]
      .map(
        (n) =>
          `{"image_versions2":{"candidates":[{"width":1080,"height":1080,"url":"https://scontent.cdninstagram.com/v/p${n}.jpg?oh=b"}]}}`
      )
      .join(',') +
    ']}</script>';
  let sessionCalls = 0;
  const fakeFetch = async (url, opts = {}) => {
    const cookie = (opts.headers && opts.headers.Cookie) || '';
    if (cookie) sessionCalls += 1;
    return new Response(cookie ? sessionHtml : anonHtml, { status: 200 });
  };
  const enriched = await enrichAndAnalyzeItem(env, item.id, fakeFetch, {});
  assert.equal(enriched.fetchStatus, 'done');
  assert.ok(sessionCalls >= 1);
  assert.equal(
    enriched.mediaUrls.filter((m) => m.type === 'image').length,
    3
  );
});

test('worker enrich: unexpected throw settles status, never stuck analyzing', async () => {
  const { handleRequest, enrichAndAnalyzeItem } = await loadWorker();
  const env = makeEnv();
  const token = 'test-token-123';
  const created = await handleRequest(
    req('POST', '/items', {
      token,
      body: { url: 'https://www.threads.com/@a/post/BOOM1', skipEnrich: true }
    }),
    env
  );
  const { item } = await created.json();
  const fakeFetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => { throw new Error('body stream died'); }
  });
  const settled = await enrichAndAnalyzeItem(env, item.id, fakeFetch, {});
  assert.notEqual(settled.fetchStatus, 'fetching');
  assert.notEqual(settled.analysisStatus, 'analyzing');
  assert.match(settled.fetchError, /中斷|重新分析/);
});

test('worker stale: GET /items repairs stuck fetching/analyzing rows', async () => {
  const { handleRequest, isStaleEnrichRow } = await loadWorker();
  const env = makeEnv();
  const token = 'test-token-123';
  const created = await handleRequest(
    req('POST', '/items', {
      token,
      body: { url: 'https://www.instagram.com/p/STALE1/', skipEnrich: true }
    }),
    env
  );
  const { item } = await created.json();
  const row = env.DB.rows.find((r) => r.id === item.id);
  const old = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  row.fetch_status = 'fetching';
  row.analysis_status = 'analyzing';
  row.enrich_started_at = old;
  row.updated_at = old;
  assert.equal(isStaleEnrichRow(row), true);
  assert.equal(
    isStaleEnrichRow({ ...row, enrich_started_at: new Date().toISOString() }),
    false
  );

  const fakeFetch = async () =>
    new Response(MEDIA_HTML, { status: 200, headers: { 'Content-Type': 'text/html' } });
  const list = await handleRequest(req('GET', '/items', { token }), env, fakeFetch);
  assert.equal(list.status, 200);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(row.fetch_status, 'done');
  assert.notEqual(row.analysis_status, 'analyzing');
  assert.ok(JSON.parse(row.media_urls).length >= 3);
});

test('worker PUT: empty enriched fields do not wipe backend media/caption', async () => {
  const { handleRequest } = await loadWorker();
  const env = makeEnv();
  const token = 'test-token-123';
  const created = await handleRequest(
    req('POST', '/items', {
      token,
      body: { url: 'https://www.instagram.com/p/KEEP1/', skipEnrich: true }
    }),
    env
  );
  const { item } = await created.json();
  const row = env.DB.rows.find((r) => r.id === item.id);
  row.media_urls = JSON.stringify([
    { url: 'https://scontent.cdninstagram.com/v/a.jpg', type: 'image' }
  ]);
  row.caption = '後端抓到的文字';
  row.preview_url = 'https://scontent.cdninstagram.com/v/a.jpg';
  const res = await handleRequest(
    req('PUT', '/items/' + item.id, {
      token,
      body: { title: '新標題', mediaUrls: [], caption: '', previewUrl: '' }
    }),
    env
  );
  assert.equal(res.status, 200);
  const updated = (await res.json()).item;
  assert.equal(updated.title, '新標題');
  assert.equal(updated.mediaUrls.length, 1);
  assert.equal(updated.caption, '後端抓到的文字');
  assert.ok(updated.previewUrl.includes('a.jpg'));
});

test('worker media: same pathname on different CDN hosts dedupes', async () => {
  const { extractMediaFromHtml, mergeMedia } = await loadWorker();
  const html =
    '<script>{"carousel_media":[' +
    '{"image_versions2":{"candidates":[{"width":1080,"height":1080,"url":"https://scontent-atl3-1.cdninstagram.com/v/t51/a_1_n.jpg?oh=1"}]}},' +
    '{"image_versions2":{"candidates":[{"width":1080,"height":1080,"url":"https://scontent-dfw5-1.cdninstagram.com/v/t51/a_1_n.jpg?oh=2"}]}},' +
    '{"image_versions2":{"candidates":[{"width":1080,"height":1080,"url":"https://scontent-dfw5-1.cdninstagram.com/v/t51/b_2_n.jpg?oh=3"}]}}' +
    ']}</script>';
  assert.equal(extractMediaFromHtml(html).length, 2);
  const merged = mergeMedia(
    [{ url: 'https://scontent-atl3-1.cdninstagram.com/v/t51/a_1_n.jpg?oh=1', type: 'image' }],
    [{ url: 'https://scontent-dfw5-1.cdninstagram.com/v/t51/a_1_n.jpg?oh=2', type: 'image' }]
  );
  assert.equal(merged.length, 1);
});

test('worker collection choice: shortcut picker sentinels store empty, custom kept', async () => {
  const { handleRequest, normalizeCollectionChoice } = await loadWorker();
  assert.equal(normalizeCollectionChoice('AI自動分類'), '');
  assert.equal(normalizeCollectionChoice('自動分類'), '');
  assert.equal(normalizeCollectionChoice('未分類'), '');
  assert.equal(normalizeCollectionChoice(''), '');
  assert.equal(normalizeCollectionChoice('  '), '');
  assert.equal(normalizeCollectionChoice(undefined), '');
  assert.equal(normalizeCollectionChoice(' Code '), 'Code');
  assert.equal(normalizeCollectionChoice('eyes'), 'eyes');
  assert.equal(normalizeCollectionChoice('理財'), '理財');

  const env = makeEnv();
  const token = 'test-token-123';
  const cases = [
    ['PICK1', 'AI自動分類', ''],
    ['PICK2', '自動分類', ''],
    ['PICK3', '未分類', ''],
    ['PICK4', '', ''],
    ['PICK5', 'Code', 'Code'],
    ['PICK6', '理財', '理財']
  ];
  for (const [postId, choice, expected] of cases) {
    const res = await handleRequest(
      req('POST', '/items', {
        token,
        body: {
          url: `https://www.threads.com/@a/post/${postId}`,
          collection: choice,
          skipEnrich: true
        }
      }),
      env
    );
    assert.equal(res.status, 201);
    assert.equal((await res.json()).item.collection, expected);
    assert.equal(
      env.DB.rows.find((r) => r.post_id === postId).collection,
      expected
    );
  }
});

test('worker collection choice: duplicate fills blank only, never overwrites', async () => {
  const { handleRequest } = await loadWorker();
  const env = makeEnv();
  const token = 'test-token-123';
  const url = 'https://www.threads.com/@a/post/DUPCAT1';

  // First save: sentinel -> empty (AI may classify later).
  const first = await handleRequest(
    req('POST', '/items', {
      token,
      body: { url, collection: 'AI自動分類', skipEnrich: true }
    }),
    env
  );
  assert.equal((await first.json()).item.collection, '');

  // Re-share picking a custom category fills the blank.
  const second = await handleRequest(
    req('POST', '/items', {
      token,
      body: { url, collection: 'eyes', skipEnrich: true }
    }),
    env
  );
  const secondBody = await second.json();
  assert.equal(secondBody.duplicate, true);
  assert.equal(secondBody.item.collection, 'eyes');

  // Re-share picking another category must not overwrite the stored one.
  const third = await handleRequest(
    req('POST', '/items', {
      token,
      body: { url, collection: '理財', skipEnrich: true }
    }),
    env
  );
  assert.equal((await third.json()).item.collection, 'eyes');
  assert.equal(env.DB.rows.length, 1);
  assert.equal(env.DB.rows[0].collection, 'eyes');
});

test('worker collection choice: enrich/AI never overwrites user-picked category', async () => {
  const { handleRequest } = await loadWorker();
  const env = makeEnv();
  const token = 'test-token-123';
  // IG_META_HTML caption is about squat form; keyword/AI classify would
  // not pick 理財, so the stored category proves the user's choice wins.
  const fakeFetch = async () => new Response(IG_META_HTML, { status: 200 });
  const jobs = [];
  const ctx = { waitUntil: (job) => jobs.push(job) };
  const created = await handleRequest(
    req('POST', '/items', {
      token,
      body: {
        url: 'https://www.instagram.com/reel/PICKCAT1/',
        collection: '理財',
        source: 'ios-shortcut'
      }
    }),
    env,
    fakeFetch,
    ctx
  );
  assert.equal(created.status, 201);
  await Promise.all(jobs);
  assert.equal(env.DB.rows[0].collection, '理財');
});

test('worker stale: null enrich_started_at falls back to created_at', async () => {
  const { isStaleEnrichRow } = await loadWorker();
  const old = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  assert.equal(
    isStaleEnrichRow({
      fetch_status: 'fetching',
      analysis_status: 'analyzing',
      enrich_started_at: '',
      updated_at: '',
      created_at: old
    }),
    true
  );
  assert.equal(
    isStaleEnrichRow({
      fetch_status: 'done',
      analysis_status: 'done',
      enrich_started_at: '',
      updated_at: '',
      created_at: old
    }),
    false
  );
});

test('worker session-first: sufficient session page skips anonymous probing', async () => {
  const { fetchPostContent } = await loadWorker();
  const html =
    '<html><head><meta property="og:description" content="作者 on Threads: 完整文字內容在這裡">' +
    '<script>{"carousel_media":[' +
    '{"image_versions2":{"candidates":[{"width":1080,"height":1080,"url":"https://scontent.cdninstagram.com/v/one.jpg"}]}},' +
    '{"image_versions2":{"candidates":[{"width":1080,"height":1080,"url":"https://scontent.cdninstagram.com/v/two.jpg"}]}}' +
    ']}</script></head><body></body></html>';
  const calls = [];
  const fakeFetch = async (url, init = {}) => {
    calls.push((init.headers && init.headers.Cookie) || '');
    return new Response(html, { status: 200 });
  };
  const content = await fetchPostContent(
    'https://www.threads.com/@someone/post/ABC123',
    fakeFetch,
    10000,
    SESSION_COOKIE
  );
  assert.ok(content.meta.caption.includes('完整文字'));
  assert.ok(content.media.length >= 2);
  // Exactly one request, and it carried the session cookie: no slow
  // anonymous multi-UA probing that got background jobs killed.
  assert.equal(calls.length, 1);
  assert.equal(calls[0], SESSION_COOKIE);
});

test('worker repair-stale endpoint: synchronous repair settles stuck rows', async () => {
  const { handleRequest } = await loadWorker();
  const env = makeEnv();
  const token = 'test-token-123';
  const created = await handleRequest(
    req('POST', '/items', {
      token,
      body: { url: 'https://www.instagram.com/p/STUCK9/', skipEnrich: true }
    }),
    env
  );
  const { item } = await created.json();
  const row = env.DB.rows.find((r) => r.id === item.id);
  const old = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  row.fetch_status = 'fetching';
  row.analysis_status = 'analyzing';
  row.enrich_started_at = '';
  row.updated_at = '';
  row.created_at = old;
  const fakeFetch = async () =>
    new Response(MEDIA_HTML, { status: 200, headers: { 'Content-Type': 'text/html' } });
  const res = await handleRequest(
    req('POST', '/items/repair-stale', { token }),
    env,
    fakeFetch
  );
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).repaired, [item.id]);
  // Settled by the time the response returned — no background wait.
  assert.equal(row.fetch_status, 'done');
  assert.notEqual(row.analysis_status, 'analyzing');
});

test('worker /img proxy: allowlist, method, headers, upstream validation', async () => {
  const { handleRequest } = await loadWorker();
  const env = makeEnv();
  const imgUrl =
    'https://scontent-tpe1-1.cdninstagram.com/v/t51.82787-15/123_n.jpg?stp=dst-jpg_e35_tt6&oh=abc';
  const path = '/img?u=' + encodeURIComponent(imgUrl);

  // Non-allowlisted host is rejected without any upstream fetch.
  let calls = 0;
  const countingFetch = async () => {
    calls++;
    return new Response('x', { headers: { 'Content-Type': 'image/jpeg' } });
  };
  const bad = await handleRequest(
    req('GET', '/img?u=' + encodeURIComponent('https://evil.example.com/x.jpg')),
    env,
    countingFetch
  );
  assert.equal(bad.status, 400);
  assert.equal(calls, 0);

  // Missing u and non-GET are rejected.
  assert.equal((await handleRequest(req('GET', '/img'), env, countingFetch)).status, 400);
  assert.equal(
    (await handleRequest(req('POST', path), env, countingFetch)).status,
    405
  );
  assert.equal(calls, 0);

  // Happy path: bytes pass through with long immutable cache headers,
  // CORS, and no auth required.
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  const okFetch = async (url, opts) => {
    calls++;
    assert.equal(url, imgUrl);
    assert.equal(opts.method, 'GET');
    assert.ok(!('Cookie' in opts.headers));
    return new Response(jpeg, {
      status: 200,
      headers: { 'Content-Type': 'image/jpeg', 'Content-Length': String(jpeg.length) }
    });
  };
  const ok = await handleRequest(req('GET', path), env, okFetch);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('Content-Type'), 'image/jpeg');
  assert.match(ok.headers.get('Cache-Control'), /max-age=604800/);
  assert.match(ok.headers.get('Cache-Control'), /immutable/);
  assert.equal(ok.headers.get('Access-Control-Allow-Origin'), '*');
  assert.equal(ok.headers.get('X-Img-Cache'), 'MISS');
  assert.deepEqual(new Uint8Array(await ok.arrayBuffer()), jpeg);

  // Upstream non-image or error -> 502, never proxied through.
  const htmlFetch = async () =>
    new Response('<html></html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html' }
    });
  assert.equal((await handleRequest(req('GET', path), env, htmlFetch)).status, 502);
  const errFetch = async () => new Response('nope', { status: 403 });
  assert.equal((await handleRequest(req('GET', path), env, errFetch)).status, 502);

  // Oversized declared length -> 502.
  const bigFetch = async () =>
    new Response(jpeg, {
      status: 200,
      headers: {
        'Content-Type': 'image/jpeg',
        'Content-Length': String(9 * 1024 * 1024)
      }
    });
  assert.equal((await handleRequest(req('GET', path), env, bigFetch)).status, 502);
});

function fakeKV() {
  const store = new Map();
  const ops = { gets: 0, puts: 0, lists: 0 };
  return {
    store,
    ops,
    async get(key) {
      ops.gets++;
      const entry = store.get(key);
      return entry ? entry.value : null;
    },
    async put(key, value, options = {}) {
      ops.puts++;
      store.set(key, { value, metadata: options.metadata || null });
    },
    async list({ prefix = '', limit = 1000 } = {}) {
      ops.lists++;
      const keys = [...store.entries()]
        .filter(([name]) => name.startsWith(prefix))
        .slice(0, limit)
        .map(([name, entry]) => ({ name, metadata: entry.metadata }));
      return { keys, list_complete: true, cursor: undefined };
    },
    async getWithMetadata(key) {
      ops.gets++;
      const entry = store.get(key);
      if (!entry) return { value: null, metadata: null };
      return { value: entry.value, metadata: entry.metadata };
    }
  };
}

test('worker KV image store: store, dedupe, serve /img?id=, 404s', async () => {
  const { handleRequest, storeItemImages, storedImageKeyFor } =
    await loadWorker();
  const env = { ...makeEnv(), IMAGES: fakeKV() };
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 9, 9]);
  const imgUrl =
    'https://scontent-tpe1-1.cdninstagram.com/v/t51/555_n.jpg?oh=abc&oe=123';
  let fetches = 0;
  const imgFetch = async () => {
    fetches++;
    return new Response(jpeg, {
      status: 200,
      headers: { 'Content-Type': 'image/jpeg' }
    });
  };

  const result = await storeItemImages(
    env,
    {
      previewUrl: imgUrl,
      previewImg: '',
      mediaUrls: [
        { url: imgUrl, type: 'image' },
        { url: 'https://scontent.cdninstagram.com/v/666.mp4', type: 'video' }
      ]
    },
    imgFetch
  );
  const key = await storedImageKeyFor(imgUrl);
  assert.match(key, /^[a-f0-9]{40}$/);
  assert.equal(result.previewImg, key);
  assert.equal(result.mediaUrls[0].img, key);
  assert.equal(result.mediaUrls[1].img, undefined); // videos not stored
  assert.equal(result.stored, 1);
  assert.equal(fetches, 1);

  // Same file again: KV hit, no second download.
  const again = await storeItemImages(
    env,
    { previewUrl: imgUrl, previewImg: '', mediaUrls: [{ url: imgUrl, type: 'image' }] },
    imgFetch
  );
  assert.equal(again.previewImg, key);
  assert.equal(fetches, 1);

  // Expired CDN URL (403) stores nothing and reports failure.
  const expired = await storeItemImages(
    env,
    {
      previewUrl: 'https://scontent.cdninstagram.com/v/t51/777_n.jpg?oe=old',
      previewImg: '',
      mediaUrls: []
    },
    async () => new Response('gone', { status: 403 })
  );
  assert.equal(expired.previewImg, '');
  assert.equal(expired.failed, 1);

  // Serve the stored copy without auth, immutable headers.
  const served = await handleRequest(req('GET', '/img?id=' + key), env);
  assert.equal(served.status, 200);
  assert.equal(served.headers.get('Content-Type'), 'image/jpeg');
  assert.match(served.headers.get('Cache-Control'), /immutable/);
  assert.deepEqual(new Uint8Array(await served.arrayBuffer()), jpeg);

  // Unknown / malformed ids 404; non-GET 405.
  assert.equal(
    (await handleRequest(req('GET', '/img?id=' + '0'.repeat(40)), env)).status,
    404
  );
  assert.equal(
    (await handleRequest(req('GET', '/img?id=../etc'), env)).status,
    404
  );
  assert.equal(
    (await handleRequest(req('POST', '/img?id=' + key), env)).status,
    405
  );
});

test('worker backfill-images: stores fresh, refetches expired preview', async () => {
  const { handleRequest } = await loadWorker();
  const env = { ...makeEnv(), IMAGES: fakeKV() };
  const token = 'test-token-123';
  const jpeg = new Uint8Array([0xff, 0xd8, 1, 2, 3]);

  // Item A: CDN URL still alive. Item B: expired URL, post re-fetch
  // yields a fresh media URL via the session/anonymous page fetch.
  for (const [author, code] of [['alice', 'AAA111'], ['bob', 'BBB222']]) {
    await handleRequest(
      req('POST', '/items', {
        token,
        body: { url: `https://www.instagram.com/${author}/p/${code}/` }
      }),
      env,
      async () => { throw new Error('offline'); }
    );
  }
  const [rowA, rowB] = env.DB.rows; // insertion order: alice, bob
  const freshUrl = 'https://scontent.cdninstagram.com/v/t51/fresh_n.jpg?oh=x';
  const expiredUrl = 'https://scontent.cdninstagram.com/v/t51/old_n.jpg?oe=1';
  rowA.preview_url = freshUrl;
  rowA.media_urls = JSON.stringify([{ url: freshUrl, type: 'image' }]);
  rowB.preview_url = expiredUrl;
  rowB.media_urls = JSON.stringify([{ url: expiredUrl, type: 'image' }]);

  const postHtml =
    '<html><head><meta property="og:image" content="' +
    'https://scontent.cdninstagram.com/v/t51/refetched_n.jpg?oh=y' +
    '"></head><body>caption</body></html>';
  const fakeFetch = async (url) => {
    const target = String(url);
    if (target.includes('fresh_n.jpg') || target.includes('refetched_n.jpg')) {
      return new Response(jpeg, {
        status: 200,
        headers: { 'Content-Type': 'image/jpeg' }
      });
    }
    if (target.includes('old_n.jpg')) {
      return new Response('expired', { status: 403 });
    }
    if (target.includes('instagram.com')) {
      return new Response(postHtml, {
        status: 200,
        headers: { 'Content-Type': 'text/html' }
      });
    }
    throw new Error('unexpected fetch ' + target);
  };

  const res = await handleRequest(
    req('POST', '/items/backfill-images', { token, body: { limit: 2 } }),
    env,
    fakeFetch
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.processed, 2);
  assert.equal(body.remaining, 0);
  assert.ok(body.results.every((r) => r.previewStored));
  assert.ok(body.results.some((r) => r.refetched));
  assert.ok(body.usage.count >= 2);
  assert.match(rowA.preview_img, /^[a-f0-9]{40}$/);
  assert.match(rowB.preview_img, /^[a-f0-9]{40}$/);
  assert.notEqual(rowA.preview_img, rowB.preview_img);

  // Second run: nothing left to backfill.
  const again = await handleRequest(
    req('POST', '/items/backfill-images', { token, body: { limit: 2 } }),
    env,
    fakeFetch
  );
  const againBody = await again.json();
  assert.equal(againBody.processed, 0);
  assert.equal(againBody.remaining, 0);
});

test('worker KV image store: emg1 link-preview falls back to original', async () => {
  const { storeItemImages, decodeExternalPreviewUrl } = await loadWorker();
  const emg =
    'https://external-iad6-1.xx.fbcdn.net/emg1/v/t13/6687424960554118086' +
    '?url=https\\u00253A\\u00252F\\u00252Fexample.com\\u00252Fog-image.png&utld=x';
  assert.equal(
    decodeExternalPreviewUrl(emg),
    'https://example.com/og-image.png'
  );
  assert.equal(
    decodeExternalPreviewUrl('https://scontent.cdninstagram.com/v/1.jpg'),
    ''
  );
  const env = { ...makeEnv(), IMAGES: fakeKV() };
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2]);
  const fetchImpl = async (url) => {
    if (String(url).includes('fbcdn.net')) {
      return new Response('forbidden', { status: 403 });
    }
    assert.equal(String(url), 'https://example.com/og-image.png');
    return new Response(png, {
      status: 200,
      headers: { 'Content-Type': 'image/png' }
    });
  };
  const result = await storeItemImages(
    env,
    { previewUrl: emg, previewImg: '', mediaUrls: [{ url: emg, type: 'image' }] },
    fetchImpl
  );
  assert.match(result.previewImg, /^[a-f0-9]{40}$/);
  assert.equal(result.mediaUrls[0].img, result.previewImg);
});

test('worker KV writes: one put per unique new image, usage in D1 not KV', async () => {
  const { storeItemImages, kvUsageBytes, kvImageUsage } = await loadWorker();
  const env = { ...makeEnv(), IMAGES: fakeKV() };
  // Legacy per-image counter from before the D1 move: seeded by read,
  // never rewritten in KV.
  env.IMAGES.store.set('meta:usage', {
    value: JSON.stringify({ bytes: 1000, count: 3 }),
    metadata: null
  });
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
  let fetches = 0;
  const imgFetch = async () => {
    fetches++;
    return new Response(jpeg, {
      status: 200,
      headers: { 'Content-Type': 'image/jpeg' }
    });
  };
  const urlA = 'https://scontent.cdninstagram.com/v/t51/aaa_n.jpg?oh=1';
  const urlB = 'https://scontent.cdninstagram.com/v/t51/bbb_n.jpg?oh=2';
  // Same file twice (different signed query) + one other image:
  // deduped to 2 unique images.
  const result = await storeItemImages(
    env,
    {
      previewUrl: urlA,
      previewImg: '',
      mediaUrls: [
        { url: urlA, type: 'image' },
        { url: urlA.replace('oh=1', 'oh=99'), type: 'image' },
        { url: urlB, type: 'image' }
      ]
    },
    imgFetch
  );
  // normalizeMediaUrls already collapses the duplicate entry.
  assert.equal(result.mediaUrls.length, 2);
  assert.equal(result.stored, 2);
  assert.equal(fetches, 2);
  // Exactly one KV write per unique new image; no meta:usage put,
  // no list() existence checks (list quota is also 1k/day).
  assert.equal(env.IMAGES.ops.puts, 2);
  assert.equal(env.IMAGES.ops.lists, 0);
  assert.equal(
    env.IMAGES.store.get('meta:usage').value,
    JSON.stringify({ bytes: 1000, count: 3 })
  );
  // Usage seeded from legacy counter + this batch, stored in D1.
  assert.equal(await kvUsageBytes(env), 1000 + jpeg.byteLength * 2);
  assert.deepEqual(env.DB.kvUsage.row, {
    bytes: 1000 + jpeg.byteLength * 2,
    count: 5
  });

  // Re-storing the same post: existence get hits, zero KV writes,
  // zero downloads, counter unchanged.
  const again = await storeItemImages(
    env,
    {
      previewUrl: urlA,
      previewImg: '',
      mediaUrls: [
        { url: urlA, type: 'image' },
        { url: urlB, type: 'image' }
      ]
    },
    imgFetch
  );
  assert.equal(again.stored, 2);
  assert.equal(fetches, 2);
  assert.equal(env.IMAGES.ops.puts, 2);
  assert.equal(await kvUsageBytes(env), 1000 + jpeg.byteLength * 2);

  // Exact recalibration (backfill) lists once and rewrites only D1.
  const exact = await kvImageUsage(env);
  assert.deepEqual(exact, { bytes: jpeg.byteLength * 2, count: 2 });
  assert.equal(env.IMAGES.ops.puts, 2);
  assert.deepEqual(env.DB.kvUsage.row, {
    bytes: jpeg.byteLength * 2,
    count: 2
  });
});
