/*
 * Saved Post Vault — optional sync backend (Cloudflare Worker + D1).
 *
 * This is YOUR backend: you deploy it to your own free Cloudflare account,
 * and only requests carrying your bearer token can read or write.
 * The token is a Worker secret (API_TOKEN) — never hardcode it here and
 * never commit it to git. See README.md for deployment steps.
 *
 * Endpoints (all JSON, CORS enabled for the GitHub Pages frontend):
 *   GET    /health       -> { ok: true }            (no auth)
 *   GET    /img?u=<url>  -> Meta CDN image proxy + edge cache (no auth,
 *                           allowlisted hosts, image only, size capped)
 *   GET    /img?id=<key> -> permanently stored image from KV (no auth;
 *                           signed CDN URLs expire in days, KV copies
 *                           do not). Enrichment downloads every post
 *                           image into KV; media entries carry the key
 *                           as `img`, the preview as `previewImg`.
 *   GET    /items        -> { items: [...] }        (auth)
 *   POST   /items        -> create, deduped by URL  (auth)
 *                           body: { url, source?, title?, text?, ... }
 *                           201 { item, created: true }
 *                           200 { item, created: false, duplicate: true }
 *   PUT    /items/:id    -> update fields           (auth)
 *   DELETE /items/:id    -> delete                  (auth)
 *   POST   /items/batch-delete -> batch delete       (auth)
 *   GET/POST /categories -> custom categories        (auth)
 *   DELETE /categories/:name -> delete custom category (auth)
 *   POST   /media/resolve -> extract image/video URLs + 主旨 metadata
 *                           (title/summary/author) from public IG/Threads
 *                           post pages (auth, max 50 URLs)
 *                           body: { urls: [...] }
 *                           200 { results: [{ url, ok, media, title,
 *                                             summary, author, error }] }
 *   POST   /items/:id/reanalyze -> re-fetch + AI summary/category (auth)
 *   POST   /items/repair-stale  -> re-enrich stuck fetching/analyzing (auth)
 *   POST   /items/backfill-images -> store missing images into KV,
 *                           re-fetching posts whose CDN URLs expired
 *                           (auth, few items per call; repeat until
 *                           remaining=0)
 *   POST   /items/:id/upload    -> screenshot/video/audio fallback (auth,
 *                                  multipart form field: file)
 *   POST   /upload              -> same, creates/finds item from url field
 *   POST   /pair/create         -> one-time pairing code (auth, 30 min)
 *   GET    /session/check       -> session fetch diagnostics (auth,
 *                                  booleans/status only, never cookie/HTML)
 *                                  optional ?url=<post url>
 *   POST   /pair/claim          -> exchange code for token (no auth)
 *   POST   /items also schedules background enrichment (waitUntil):
 *   caption/author/preview, Whisper transcript for reachable video, and
 *   Workers AI summary/key points/auto-category. Restricted posts that
 *   cannot be fetched are marked fetch_status=failed, never faked.
 */

const STATUSES = ['待看', '研究中', '已整理', '封存'];
export const CATEGORIES = ['釜山', '心理', '美食', '料理', '程式'];
// Shortcut category-picker sentinel values: choosing one of these means
// "no explicit category" — store empty so AI auto-classify can fill it
// (or it stays uncategorized), never store the sentinel as a category.
const AUTO_COLLECTION_CHOICES = new Set(['AI自動分類', '自動分類', '未分類']);
export function normalizeCollectionChoice(value) {
  const name = String(value ?? '').trim();
  if (!name || AUTO_COLLECTION_CHOICES.has(name)) return '';
  return name.slice(0, 50);
}
const TEXT_MODELS = [
  '@cf/qwen/qwen3.8-27b',
  '@cf/google/gemma-4-26b-a4b-it',
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast'
];
const WHISPER_MODEL = '@cf/openai/whisper-large-v3-turbo';
const WHISPER_FALLBACK_MODEL = '@cf/openai/whisper';
const VISION_MODEL = '@cf/meta/llama-3.2-11b-vision-instruct';
export const MAX_VIDEO_BYTES = 25 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_PREVIEW_DATA_URL = 900000;

/* Additive columns (migration 0002). ensureSchema() also adds them at
 * runtime so deploy order (Worker before/after D1 migration) is safe. */
const NEW_COLUMNS = {
  preview_url: "TEXT NOT NULL DEFAULT ''",
  ai_summary: "TEXT NOT NULL DEFAULT ''",
  key_points: "TEXT NOT NULL DEFAULT '[]'",
  transcript: "TEXT NOT NULL DEFAULT ''",
  caption: "TEXT NOT NULL DEFAULT ''",
  fetch_status: "TEXT NOT NULL DEFAULT 'pending'",
  analysis_status: "TEXT NOT NULL DEFAULT 'pending'",
  media_type: "TEXT NOT NULL DEFAULT ''",
  fetch_error: "TEXT NOT NULL DEFAULT ''",
  media_urls: "TEXT NOT NULL DEFAULT '[]'",
  enrich_started_at: "TEXT NOT NULL DEFAULT ''",
  preview_img: "TEXT NOT NULL DEFAULT ''"
};
const schemaReadyByEnv = new WeakMap();
export function ensureSchema(env) {
  if (!env || !env.DB) return Promise.resolve();
  let ready = schemaReadyByEnv.get(env);
  if (!ready) {
    ready = (async () => {
      await env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS items (
          id TEXT PRIMARY KEY, url TEXT NOT NULL,
          dedupe_key TEXT NOT NULL UNIQUE,
          platform TEXT NOT NULL DEFAULT 'other',
          author TEXT NOT NULL DEFAULT '', type TEXT NOT NULL DEFAULT '',
          post_id TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '',
          notes TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '[]',
          collection TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT '待看',
          priority TEXT NOT NULL DEFAULT '中',
          review_date TEXT NOT NULL DEFAULT '',
          source TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL, last_reviewed_at TEXT NOT NULL DEFAULT ''
        )`
      ).run();
      await env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS pairing_codes (
          id INTEGER PRIMARY KEY,
          code_hash TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          used_at TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL
        )`
      ).run();
      await env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS custom_categories (
          name TEXT PRIMARY KEY,
          created_at TEXT NOT NULL
        )`
      ).run();
      // KV image usage counter lives in D1, not KV: the KV free tier
      // allows only 1,000 writes/day, so a meta counter updated per
      // image would double the write cost of storing photos.
      await env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS kv_image_usage (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          bytes INTEGER NOT NULL DEFAULT 0,
          count INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL DEFAULT ''
        )`
      ).run();
      for (const [column, definition] of Object.entries(NEW_COLUMNS)) {
        try {
          await env.DB.prepare(
            `ALTER TABLE items ADD COLUMN ${column} ${definition}`
          ).run();
        } catch (err) {
          if (!/duplicate column|already exists/i.test(String(err && err.message))) throw err;
        }
      }
    })();
    schemaReadyByEnv.set(env, ready);
  }
  return ready;
}
const PRIORITIES = ['高', '中', '低'];
const TRACKING_PARAMS = new Set([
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
]);

/* ---------- URL parsing (mirrors lib/core.js; keep in sync) ---------- */

export function extractUrls(text) {
  if (!text) return [];
  const matches =
    String(text).match(
      /https?:\/\/[^\s<>\"'）」】\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]+/gi
    ) || [];
  return matches
    .map((raw) => raw.replace(/[.,;:!?。，；：！？)\]}>]+$/g, ''))
    .filter(Boolean);
}

export function normalizeUrl(raw) {
  if (!raw) return '';
  let value = String(raw).trim();
  if (!value) return '';
  if (!/^https?:\/\//i.test(value)) {
    if (/^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(value)) value = 'https://' + value;
    else return '';
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    return '';
  }
  url.protocol = 'https:';
  url.hostname = url.hostname.toLowerCase().replace(/^www\./, '');
  url.hash = '';
  const keep = [];
  url.searchParams.forEach((v, k) => {
    const name = k.toLowerCase();
    if (!name.startsWith('utm_') && !TRACKING_PARAMS.has(name))
      keep.push([k, v]);
  });
  url.search = '';
  keep.forEach(([k, v]) => url.searchParams.append(k, v));
  let out = url.toString();
  if (url.pathname.length > 1 && !out.includes('?'))
    out = out.replace(/\/$/, '');
  return out;
}

function cleanHandle(handle) {
  return handle ? String(handle).replace(/^@/, '').trim().toLowerCase() : '';
}

export function parsePostUrl(raw) {
  const url = normalizeUrl(raw);
  const result = { url, platform: 'other', author: '', type: '', postId: '' };
  if (!url) return result;
  const parsed = new URL(url);
  const host = parsed.hostname;
  const segments = parsed.pathname
    .split('/')
    .filter(Boolean)
    .map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });

  if (host === 'instagram.com' || host.endsWith('.instagram.com')) {
    result.platform = 'instagram';
    const igTypes = {
      p: '貼文',
      reel: 'Reel',
      reels: 'Reel',
      tv: '影片',
      stories: '限時動態'
    };
    if (segments.length >= 2 && igTypes[segments[0]]) {
      result.type = igTypes[segments[0]];
      if (segments[0] === 'stories') {
        result.author = cleanHandle(segments[1]);
        result.postId = segments[2] || '';
      } else {
        result.postId = segments[1];
      }
    } else if (segments.length >= 3 && igTypes[segments[1]]) {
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
    if (
      segments.length >= 3 &&
      segments[0].startsWith('@') &&
      segments[1] === 'post'
    ) {
      result.author = cleanHandle(segments[0]);
      result.type = '貼文';
      result.postId = segments[2];
    } else if (segments.length >= 2 && segments[0] === 't') {
      result.type = '貼文';
      result.postId = segments[1];
    } else if (segments.length >= 1 && segments[0].startsWith('@')) {
      result.author = cleanHandle(segments[0]);
      result.type = '帳號';
    }
  } else {
    result.type = '連結';
  }
  return result;
}

export function dedupeKey(rawUrl) {
  const parsed = parsePostUrl(rawUrl);
  if (parsed.platform !== 'other' && parsed.postId) {
    return `${parsed.platform}:${parsed.postId}`;
  }
  return `url:${parsed.url}`;
}

/* ---------- item shaping ---------- */

function normalizeTags(input) {
  const parts = Array.isArray(input)
    ? input
    : String(input || '').split(/[,，、\s]+/);
  const seen = new Set();
  const out = [];
  for (const part of parts) {
    const tag = String(part).trim().replace(/^#/, '');
    if (tag && !seen.has(tag)) {
      seen.add(tag);
      out.push(tag);
    }
  }
  return out;
}

/* Accept { url } or share-style { text } / { title } containing the link. */
function resolveSharedUrl(body) {
  return (
    extractUrls(body.url)[0] ||
    extractUrls(body.text)[0] ||
    extractUrls(body.title)[0] ||
    normalizeUrl(body.url) ||
    ''
  );
}

function parseJsonArray(value) {
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : [];
  } catch {
    return [];
  }
}

export function normalizeMediaUrls(input) {
  let values = input;
  if (typeof values === 'string') {
    try { values = JSON.parse(values || '[]'); } catch { values = []; }
  }
  if (!Array.isArray(values)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of values) {
    const rawUrl = typeof entry === 'string' ? entry : entry && entry.url;
    const url = String(rawUrl || '').trim();
    if (!/^https:\/\//i.test(url) && !/^data:image\/(jpeg|png|webp);base64,/i.test(url)) continue;
    let key = url;
    try {
      const parsed = new URL(url);
      key = parsed.pathname;
    } catch { /* data URL */ }
    if (seen.has(key)) continue;
    seen.add(key);
    const type = entry && entry.type === 'video' ? 'video' : 'image';
    const stored = { url: url.slice(0, 4000), type };
    // KV key of the permanently stored copy (images only; videos are
    // too large for the free KV tier and stay URL-only).
    if (type === 'image' && entry && isStoredImageKey(entry.img)) {
      stored.img = entry.img;
    }
    out.push(stored);
    if (out.length >= 20) break;
  }
  return out;
}

function rowToItem(row) {
  const tags = parseJsonArray(row.tags);
  return {
    id: row.id,
    url: row.url,
    platform: row.platform,
    author: row.author || '',
    type: row.type || '',
    postId: row.post_id || '',
    title: row.title || '',
    notes: row.notes || '',
    tags: Array.isArray(tags) ? tags : [],
    collection: row.collection || '',
    status: row.status || '待看',
    priority: row.priority || '中',
    reviewDate: row.review_date || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastReviewedAt: row.last_reviewed_at || '',
    source: row.source || '',
    previewUrl: row.preview_url || '',
    previewImg: isStoredImageKey(row.preview_img) ? row.preview_img : '',
    mediaUrls: normalizeMediaUrls(row.media_urls),
    aiSummary: row.ai_summary || '',
    keyPoints: parseJsonArray(row.key_points),
    transcript: row.transcript || '',
    caption: row.caption || '',
    fetchStatus: row.fetch_status || 'pending',
    analysisStatus: row.analysis_status || 'pending',
    mediaType: row.media_type || '',
    fetchError: row.fetch_error || '',
    enrichStartedAt: row.enrich_started_at || '',
    isDemo: false
  };
}

/* ---------- HTTP helpers ---------- */

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Max-Age': '86400'
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS
    }
  });
}

function isAuthorized(request, env) {
  if (!env.API_TOKEN) return false; // fail closed when the secret is unset
  const header = request.headers.get('Authorization') || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  // Constant-time-ish comparison.
  const provided = match[1].trim();
  const expected = String(env.API_TOKEN);
  if (provided.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < provided.length; i++) {
    diff |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

/* ---------- media extraction (batch download) ---------- */

export const MEDIA_RESOLVE_MAX_URLS = 50;
const MEDIA_PER_POST_MAX = 20;
const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

/* Only IG/Threads post pages may be fetched by /media/resolve. */
export function isAllowedPostUrl(raw) {
  let url;
  try {
    url = new URL(String(raw || ''));
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  const host = url.hostname.toLowerCase();
  return (
    host === 'instagram.com' ||
    host.endsWith('.instagram.com') ||
    host === 'threads.com' ||
    host.endsWith('.threads.com') ||
    host === 'threads.net' ||
    host.endsWith('.threads.net')
  );
}

/* Only Meta CDN hosts count as post media in resolve results. */
export function isAllowedMediaUrl(raw) {
  let url;
  try {
    url = new URL(String(raw || ''));
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase();
  return (
    host === 'cdninstagram.com' ||
    host.endsWith('.cdninstagram.com') ||
    host === 'fbcdn.net' ||
    host.endsWith('.fbcdn.net')
  );
}

/*
 * GET /img?u=<meta-cdn-image-url> — image proxy with edge caching.
 *
 * Card/detail images are full-size Meta CDN originals (often 300KB+)
 * spread across many scontent subdomains, and the signed URLs reject
 * size-parameter edits (stp changes return 403), so thumbnails cannot
 * be derived by rewriting the URL. Proxying through this Worker puts
 * every image on one HTTP/2 host, lets Cloudflare's edge cache serve
 * repeats, and sends a long immutable Cache-Control so the browser /
 * service-worker cache can keep them. Cached copies also keep working
 * after the signed CDN URL expires.
 *
 * No auth: <img> tags cannot send the bearer <redacted>. Abuse surface is
 * bounded by the strict allowlist — https only, Meta CDN hosts only,
 * GET only, image content-type only, size capped, no cookies or
 * credentials forwarded upstream.
 */
const IMG_CACHE_CONTROL = 'public, max-age=604800, immutable';
const IMG_FETCH_TIMEOUT_MS = 15000;

export async function proxyImage(request, fetchImpl = fetch, ctx = null) {
  if (request.method !== 'GET') {
    return json({ error: '只支援 GET' }, 405);
  }
  const target = new URL(request.url).searchParams.get('u') || '';
  if (!isAllowedMediaUrl(target)) {
    return json({ error: '只允許 Meta CDN 圖片網址' }, 400);
  }

  const cache =
    typeof caches !== 'undefined' && caches.default ? caches.default : null;
  const cacheKey = new Request(request.url, { method: 'GET' });
  if (cache) {
    const hit = await cache.match(cacheKey).catch(() => null);
    if (hit) {
      const headers = new Headers(hit.headers);
      headers.set('X-Img-Cache', 'HIT');
      return new Response(hit.body, { status: hit.status, headers });
    }
  }

  let upstream;
  try {
    upstream = await fetchImpl(target, {
      method: 'GET',
      headers: {
        'User-Agent': BROWSER_UA,
        Accept: 'image/avif,image/webp,image/*,*/*;q=0.8'
      },
      signal: AbortSignal.timeout(IMG_FETCH_TIMEOUT_MS),
      cf: { cacheEverything: true, cacheTtl: 604800 }
    });
  } catch {
    return json({ error: '圖片抓取失敗' }, 502);
  }
  const contentType = upstream.headers.get('Content-Type') || '';
  if (!upstream.ok || !contentType.toLowerCase().startsWith('image/')) {
    return json({ error: '圖片抓取失敗' }, 502);
  }
  const declared = Number(upstream.headers.get('Content-Length') || 0);
  if (declared > MAX_IMAGE_BYTES) {
    return json({ error: '圖片過大' }, 502);
  }

  // Stream the body through (tee'd into the edge cache) instead of
  // buffering, so the browser starts receiving bytes immediately.
  const headers = {
    'Content-Type': contentType,
    'Cache-Control': IMG_CACHE_CONTROL,
    'Access-Control-Allow-Origin': '*',
    'X-Img-Cache': 'MISS'
  };
  if (declared > 0) headers['Content-Length'] = String(declared);
  const response = new Response(upstream.body, { status: 200, headers });
  if (cache) {
    const put = cache.put(cacheKey, response.clone()).catch(() => {});
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(put);
    else await put;
  }
  return response;
}

/*
 * Permanent image storage in KV (binding IMAGES).
 *
 * Meta CDN URLs are signed and expire within days (the `oe` param);
 * the edge-cache proxy only helps images fetched before expiry, so
 * older saves lose their photos. Enrichment therefore downloads every
 * post image into KV while the URL is fresh, keyed by a hash of the
 * CDN pathname (the same file dedupes across posts and re-fetches).
 * The frontend serves /img?id=<key> first and falls back to the proxy
 * / original URL. Videos are not stored (free KV is 1GB total).
 *
 * Caps: one image <= 3MB; usage is tracked in D1 (kv_image_usage),
 * updated once per enrich batch — never as a KV meta key, because
 * the KV free tier allows only 1,000 writes/day (and 1,000 list
 * ops/day; reads are 100,000/day). So storing one new image costs
 * exactly one KV write, existence checks use get (not list), and
 * duplicate images within a post are deduped before downloading.
 * Past 850MB only previews are stored, past 950MB nothing new is
 * stored (CDN fallback keeps working). Deleting an item leaves its
 * KV copies behind: keys are content-addressed and may be shared.
 */
export const MAX_STORED_IMAGE_BYTES = 3 * 1024 * 1024;
const KV_PREVIEW_ONLY_BYTES = 850 * 1024 * 1024;
const KV_STOP_BYTES = 950 * 1024 * 1024;
const STORED_IMAGE_CACHE_CONTROL = 'public, max-age=31536000, immutable';

export function isStoredImageKey(value) {
  return typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
}

export async function storedImageKeyFor(url) {
  let seed = String(url || '');
  try {
    seed = new URL(seed).pathname;
  } catch {
    /* data URL: hash the whole string */
  }
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(seed)
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 40);
}

async function kvUsageRow(env) {
  if (!env.DB) return null;
  try {
    return await env.DB.prepare(
      'SELECT bytes, count FROM kv_image_usage WHERE id = 1'
    ).first();
  } catch {
    return null; /* table not created yet (ensureSchema runs first) */
  }
}

async function kvSetUsage(env, bytes, count) {
  if (!env.DB) return;
  try {
    await env.DB.prepare(
      `INSERT INTO kv_image_usage (id, bytes, count, updated_at)
       VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         bytes = excluded.bytes, count = excluded.count,
         updated_at = excluded.updated_at`
    )
      .bind(bytes, count, new Date().toISOString())
      .run();
  } catch {
    /* counter is advisory; backfill recomputes it from list() */
  }
}

/*
 * Current stored bytes from the D1 counter. On first use (no D1 row
 * yet) it seeds once from the legacy KV `meta:usage` counter written
 * by the old per-image accounting — a KV read, never a KV write.
 * The legacy key is left in place; nothing reads it after seeding.
 */
export async function kvUsageBytes(env) {
  const row = await kvUsageRow(env);
  if (row && Number.isFinite(row.bytes)) return row.bytes;
  let bytes = 0;
  let count = 0;
  try {
    const raw = env.IMAGES ? await env.IMAGES.get('meta:usage') : null;
    const parsed = raw ? JSON.parse(raw) : null;
    if (parsed) {
      bytes = parsed.bytes || 0;
      count = parsed.count || 0;
    }
  } catch {
    /* no legacy counter */
  }
  if (env.DB) {
    try {
      await env.DB.prepare(
        `INSERT OR IGNORE INTO kv_image_usage (id, bytes, count, updated_at)
         VALUES (1, ?, ?, ?)`
      )
        .bind(bytes, count, new Date().toISOString())
        .run();
      const seeded = await kvUsageRow(env);
      if (seeded && Number.isFinite(seeded.bytes)) return seeded.bytes;
    } catch {
      /* fall through to the legacy value */
    }
  }
  return bytes;
}

/*
 * Add one enrich batch's new images to the D1 counter (one D1 write
 * per batch, zero KV writes). Seeds from the legacy counter first so
 * pre-existing usage is not lost.
 */
export async function kvAddUsage(env, bytes, count) {
  if (!env.DB || (!bytes && !count)) return;
  try {
    await kvUsageBytes(env);
    await env.DB.prepare(
      `INSERT INTO kv_image_usage (id, bytes, count, updated_at)
       VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         bytes = bytes + excluded.bytes, count = count + excluded.count,
         updated_at = excluded.updated_at`
    )
      .bind(bytes, count, new Date().toISOString())
      .run();
  } catch {
    /* counter is advisory; backfill recomputes it from list() */
  }
}

/* Exact usage from KV list metadata; refreshes the D1 counter. */
export async function kvImageUsage(env) {
  if (!env.IMAGES) return { bytes: 0, count: 0 };
  let bytes = 0;
  let count = 0;
  let cursor;
  do {
    const page = await env.IMAGES.list({
      prefix: 'img:',
      limit: 1000,
      cursor
    });
    for (const key of page.keys) {
      count += 1;
      bytes += (key.metadata && key.metadata.size) || 0;
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  await kvSetUsage(env, bytes, count);
  return { bytes, count };
}

/*
 * Existing KV copy for a key, or null. Uses get (100k reads/day on
 * the free tier), never list (only 1k/day) — and a hit means the
 * caller must not spend a KV write re-storing the same image.
 */
async function existingStoredImage(env, key) {
  const found = await env.IMAGES.getWithMetadata('img:' + key, {
    type: 'arrayBuffer'
  }).catch(() => null);
  if (!found || !found.value) return null;
  return {
    key,
    bytes: (found.metadata || {}).size || found.value.byteLength || 0,
    existed: true
  };
}

/*
 * Store one image's bytes in KV. Returns { key, bytes, existed } or
 * null (non-image, oversize, no KV binding). Checks existence first
 * so an already-stored image costs no KV write. Does NOT update the
 * usage counter — callers batch that into D1 once (kvAddUsage).
 * `knownAbsent` skips the existence re-check when the caller just
 * verified absence itself.
 */
export async function storeImageBytes(env, key, bytes, contentType, options = {}) {
  if (!env.IMAGES || !isStoredImageKey(key)) return null;
  if (!bytes || !bytes.byteLength || bytes.byteLength > MAX_STORED_IMAGE_BYTES)
    return null;
  if (!String(contentType || '').toLowerCase().startsWith('image/'))
    return null;
  if (!options.knownAbsent) {
    const existing = await existingStoredImage(env, key);
    if (existing) return existing;
  }
  await env.IMAGES.put('img:' + key, bytes, {
    metadata: {
      contentType,
      size: bytes.byteLength,
      storedAt: new Date().toISOString()
    }
  });
  return { key, bytes: bytes.byteLength, existed: false };
}

/*
 * External link-preview thumbnails (fbcdn /emg1/) embed the original
 * image URL double-encoded in the `url` param, and the fbcdn copy
 * itself 403s. Decode the original so it can be stored directly.
 */
export function decodeExternalPreviewUrl(url) {
  try {
    const parsed = new URL(url);
    if (!parsed.pathname.startsWith('/emg1/')) return '';
    let raw = (parsed.searchParams.get('url') || '').replace(
      /\\u0025/gi,
      '%'
    );
    for (let i = 0; i < 2; i++) {
      try {
        raw = decodeURIComponent(raw);
      } catch {
        break;
      }
    }
    const original = new URL(raw);
    return original.protocol === 'https:' ? original.toString() : '';
  } catch {
    return '';
  }
}

async function downloadImageForStore(url, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        'User-Agent': BROWSER_UA,
        Accept: 'image/avif,image/webp,image/*,*/*;q=0.8',
        Referer: 'https://www.instagram.com/'
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(IMG_FETCH_TIMEOUT_MS)
    });
  } catch {
    return null;
  }
  const contentType = response.headers.get('Content-Type') || '';
  if (!response.ok || !contentType.toLowerCase().startsWith('image/')) {
    return null;
  }
  const declared = Number(response.headers.get('Content-Length') || 0);
  if (declared > MAX_STORED_IMAGE_BYTES) return null;
  const bytes = await response.arrayBuffer().catch(() => null);
  if (!bytes || bytes.byteLength > MAX_STORED_IMAGE_BYTES) return null;
  return { bytes, contentType };
}

export async function storeImageFromUrl(env, url, fetchImpl = fetch) {
  if (!env.IMAGES || !isAllowedMediaUrl(url)) return null;
  const key = await storedImageKeyFor(url);
  // Already stored (same file from another post / earlier enrich)?
  // A KV get (cheap read quota) avoids both the download and a
  // redundant KV write.
  const existing = await existingStoredImage(env, key);
  if (existing) return existing;
  let downloaded = await downloadImageForStore(url, fetchImpl);
  if (!downloaded) {
    // Link-preview thumbnail: fall back to the embedded original.
    const original = decodeExternalPreviewUrl(url);
    if (original) downloaded = await downloadImageForStore(original, fetchImpl);
  }
  if (!downloaded) return null;
  return storeImageBytes(env, key, downloaded.bytes, downloaded.contentType, {
    knownAbsent: true
  });
}

/*
 * Store every image of one item (preview first, then media in order,
 * 4 downloads at a time). Mutates copies: returns
 * { previewImg, mediaUrls, stored, failed, bytes } where media entries
 * gain `img` keys. Entries that already have `img` are kept as-is.
 * `budget` caps new downloads for this call (subrequest limits).
 */
export async function storeItemImages(env, item, fetchImpl = fetch, budget = {}) {
  const mediaUrls = normalizeMediaUrls(item.mediaUrls || []);
  const result = {
    previewImg: isStoredImageKey(item.previewImg) ? item.previewImg : '',
    mediaUrls,
    stored: 0,
    failed: 0,
    bytes: 0,
    downloads: 0
  };
  if (!env.IMAGES) return result;
  const usage = await kvUsageBytes(env);
  if (usage >= KV_STOP_BYTES) return result;
  const previewOnly = usage >= KV_PREVIEW_ONLY_BYTES;
  const maxDownloads =
    typeof budget.maxDownloads === 'number' ? budget.maxDownloads : 24;

  const previewPath = (() => {
    try {
      return new URL(item.previewUrl || '').pathname;
    } catch {
      return '';
    }
  })();
  const previewEntry = mediaUrls.find((m) => {
    if (m.type !== 'image') return false;
    try {
      return new URL(m.url).pathname === previewPath && previewPath;
    } catch {
      return false;
    }
  });
  if (!result.previewImg && previewEntry && previewEntry.img) {
    result.previewImg = previewEntry.img;
  }

  const jobs = [];
  if (!result.previewImg && item.previewUrl && !previewEntry) {
    jobs.push({ url: item.previewUrl, preview: true });
  }
  if (!previewOnly) {
    for (const entry of mediaUrls) {
      if (entry.type === 'image' && !entry.img) jobs.push({ entry });
    }
  } else if (previewEntry && !previewEntry.img) {
    jobs.push({ entry: previewEntry });
  }
  // Preview's own entry first so cards heal even if the rest time out.
  jobs.sort((a, b) =>
    a.preview || a.entry === previewEntry
      ? -1
      : b.preview || b.entry === previewEntry
        ? 1
        : 0
  );

  // Dedupe within the post by stored-image key (same pathname =
  // same file): one download and at most one KV write per unique
  // image, however many entries reference it.
  for (const job of jobs) {
    job.url = job.preview ? job.url : job.entry.url;
    job.key = await storedImageKeyFor(job.url);
  }
  const uniqueJobs = [];
  const seenKeys = new Set();
  for (const job of jobs) {
    if (seenKeys.has(job.key)) continue;
    seenKeys.add(job.key);
    uniqueJobs.push(job);
  }

  const storedByKey = new Map();
  let newBytes = 0;
  let newCount = 0;
  for (let i = 0; i < uniqueJobs.length; i += 4) {
    const chunk = uniqueJobs.slice(i, i + 4).filter(() => {
      if (result.downloads >= maxDownloads) return false;
      result.downloads += 1;
      return true;
    });
    if (!chunk.length) break;
    const settled = await Promise.all(
      chunk.map(async (job) => {
        const url = job.url;
        // Uploaded screenshots live as data URLs; store those bytes too.
        const dataMatch = String(url).match(
          /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/
        );
        if (dataMatch) {
          try {
            const binary = atob(dataMatch[2]);
            const bytes = new Uint8Array(binary.length);
            for (let j = 0; j < binary.length; j++) {
              bytes[j] = binary.charCodeAt(j);
            }
            return storeImageBytes(env, job.key, bytes.buffer, dataMatch[1]);
          } catch {
            return null;
          }
        }
        return storeImageFromUrl(env, url, fetchImpl);
      })
    );
    settled.forEach((stored, j) => {
      storedByKey.set(chunk[j].key, stored);
      if (stored && !stored.existed) {
        newBytes += stored.bytes;
        newCount += 1;
      }
    });
  }
  for (const job of jobs) {
    if (!storedByKey.has(job.key)) continue; /* over download budget */
    const stored = storedByKey.get(job.key);
    if (stored) {
      result.stored += 1;
      if (job.preview) result.previewImg = stored.key;
      else job.entry.img = stored.key;
    } else {
      result.failed += 1;
    }
  }
  result.bytes = newBytes;
  // One D1 counter update for the whole batch; zero KV writes here.
  if (newCount) await kvAddUsage(env, newBytes, newCount);
  if (!result.previewImg && previewEntry && previewEntry.img) {
    result.previewImg = previewEntry.img;
  }
  return result;
}

/* GET /img?id=<key> — serve the KV copy (no auth, immutable). */
export async function serveStoredImage(request, env, ctx = null) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json({ error: '只支援 GET' }, 405);
  }
  const id = new URL(request.url).searchParams.get('id') || '';
  if (!isStoredImageKey(id) || !env.IMAGES) {
    return json({ error: '找不到這張圖片' }, 404);
  }
  const cache =
    typeof caches !== 'undefined' && caches.default ? caches.default : null;
  const cacheKey = new Request(request.url, { method: 'GET' });
  if (cache && request.method === 'GET') {
    const hit = await cache.match(cacheKey).catch(() => null);
    if (hit) {
      const headers = new Headers(hit.headers);
      headers.set('X-Img-Cache', 'HIT');
      return new Response(hit.body, { status: hit.status, headers });
    }
  }
  const found = await env.IMAGES.getWithMetadata('img:' + id, {
    type: 'arrayBuffer'
  }).catch(() => null);
  if (!found || !found.value) {
    return json({ error: '找不到這張圖片' }, 404);
  }
  const metadata = found.metadata || {};
  const headers = {
    'Content-Type': metadata.contentType || 'image/jpeg',
    'Content-Length': String(found.value.byteLength),
    'Cache-Control': STORED_IMAGE_CACHE_CONTROL,
    'Access-Control-Allow-Origin': '*',
    'X-Img-Cache': 'MISS'
  };
  const response = new Response(
    request.method === 'HEAD' ? null : found.value,
    { status: 200, headers }
  );
  if (cache && request.method === 'GET') {
    const put = cache.put(cacheKey, response.clone()).catch(() => {});
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(put);
    else await put;
  }
  return response;
}

function unescapeMediaText(text) {
  return String(text || '')
    .replace(/\\u0026/gi, '&')
    .replace(/\\\//g, '/')
    .replace(/&amp;/gi, '&')
    .replace(/&#0?38;/g, '&')
    .replace(/&quot;/gi, '"')
    .replace(/\\"/g, '"');
}

function mediaTypeOf(url) {
  const path = (() => {
    try {
      return new URL(url).pathname.toLowerCase();
    } catch {
      return String(url).toLowerCase();
    }
  })();
  if (/\.(mp4|mov|webm|m4v)$/.test(path)) return 'video';
  return 'image';
}

/* Parse one JSON-ish candidate object list: [{width,height,url}, ...]. */
function parseCandidates(segment) {
  const out = [];
  const objectRe = /\{[^{}]*\}/g;
  let match;
  while ((match = objectRe.exec(segment))) {
    const obj = match[0];
    const urlMatch = obj.match(/"(?:url|src)"\s*:\s*"([^"]+)"/);
    if (!urlMatch) continue;
    const width = Number((obj.match(/"(?:width|config_width)"\s*:\s*(\d+)/) || [])[1] || 0);
    const height = Number((obj.match(/"(?:height|config_height)"\s*:\s*(\d+)/) || [])[1] || 0);
    out.push({ url: unescapeMediaText(urlMatch[1]), width, height });
  }
  return out;
}

function bestCandidate(candidates) {
  let best = null;
  for (const c of candidates) {
    if (!best || c.width * c.height > best.width * best.height) best = c;
  }
  return best;
}

/*
 * Extract media URLs from a public IG/Threads post page's HTML.
 * Pure function (fixture-testable). Strategy:
 *   1. Embedded JSON: image_versions2.candidates / video_versions /
 *      display_resources / display_url (IG + Threads share this schema,
 *      carousel children each carry their own blocks).
 *   2. Fallback: og:video / og:image / twitter:image meta tags.
 * Results are filtered to Meta CDN hosts and deduped by URL pathname
 * (signed query strings differ between copies of the same file).
 */
export function extractMediaFromHtml(html) {
  const text = unescapeMediaText(html);
  // Entries carry document position + source priority so carousel order
  // is preserved while the highest-quality copy of each file wins.
  // IG carousel: carousel_media[] / edge_sidecar_to_children edges, each
  // child with image_versions2.candidates or display_resources/display_url
  // (video children: video_versions / video_url). Threads carousel_media
  // uses the same image_versions2 schema. Logged-in pages embed this JSON
  // quote-escaped inside __bbox/data-sjs — unescapeMediaText normalizes it.
  const entries = [];
  const push = (url, type, pos, priority, width, height) => {
    if (!url) return;
    if (/profile_pic/i.test(url)) return; // avatar, not post media
    entries.push({
      url,
      type,
      pos,
      priority,
      width: width || undefined,
      height: height || undefined
    });
  };

  const structuredRe =
    /"(image_versions2|display_resources|video_versions)"\s*:\s*(?:\{\s*"candidates"\s*:\s*)?\[([^\]]*)\]/g;
  let match;
  while ((match = structuredRe.exec(text))) {
    const type = match[1] === 'video_versions' ? 'video' : 'image';
    const best = bestCandidate(parseCandidates(match[2]));
    if (best) push(best.url, type, match.index, 3, best.width, best.height);
  }

  const singleRe =
    /"(display_url|video_url|thumbnail_url|preview_url|poster_url|image_url)"\s*:\s*"([^"]+)"/g;
  while ((match = singleRe.exec(text))) {
    const type = match[1] === 'video_url' ? 'video' : 'image';
    push(match[2], type, match.index, match[1] === 'display_url' ? 2 : 1);
  }

  let media = entries;
  const needsOgFallback =
    media.length === 0 ||
    !media.some((m) => m.type === 'image') ||
    !media.some((m) => m.type === 'video');
  if (needsOgFallback) {
    const ogMedia = [];
    const metaRe =
      /<meta[^>]+(?:property|name)\s*=\s*"(og:video(?::secure_url|:url)?|og:image(?::secure_url)?|twitter:image|twitter:player:stream)"[^>]+content\s*=\s*"([^"]+)"/gi;
    const metaReAlt =
      /<meta[^>]+content\s*=\s*"([^"]+)"[^>]+(?:property|name)\s*=\s*"(og:video(?::secure_url|:url)?|og:image(?::secure_url)?|twitter:image|twitter:player:stream)"/gi;
    let m;
    while ((m = metaRe.exec(text))) {
      ogMedia.push({
        url: m[2],
        type: /video|stream/.test(m[1]) ? 'video' : mediaTypeOf(m[2]),
        pos: m.index,
        priority: 0
      });
    }
    while ((m = metaReAlt.exec(text))) {
      ogMedia.push({
        url: m[1],
        type: /video|stream/.test(m[2]) ? 'video' : mediaTypeOf(m[1]),
        pos: m.index,
        priority: 0
      });
    }
    // og tags only fill a missing kind (e.g. a reel's og:image cover when
    // only video_versions parsed, or the single og:image of a shell page).
    for (const candidate of ogMedia) {
      if (!media.some((entry) => entry.type === candidate.type)) {
        media = [...media, candidate];
      }
    }
  }

  return dedupeMedia(media);
}

/*
 * Dedupe media by CDN pathname (signed query strings differ between
 * copies of the same file), keeping the highest-priority copy at the
 * earliest position it appeared. Filters to Meta CDN hosts, caps count.
 */
export function dedupeMedia(media) {
  const byKey = new Map();
  for (const item of media || []) {
    if (!item || !item.url || !isAllowedMediaUrl(item.url)) continue;
    let key;
    try {
      const parsed = new URL(item.url);
      key = parsed.pathname;
    } catch {
      continue;
    }
    const entry = {
      url: item.url,
      type: item.type === 'video' ? 'video' : 'image',
      pos: typeof item.pos === 'number' ? item.pos : Number.MAX_SAFE_INTEGER,
      priority: item.priority || 0,
      width: item.width || undefined,
      height: item.height || undefined,
      img: isStoredImageKey(item.img) ? item.img : undefined
    };
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, entry);
    } else {
      const keep =
        entry.priority > existing.priority ||
        (entry.priority === existing.priority &&
          (entry.width || 0) * (entry.height || 0) >
            (existing.width || 0) * (existing.height || 0))
          ? entry
          : existing;
      keep.pos = Math.min(existing.pos, entry.pos);
      // A stored KV copy from either side survives the merge.
      keep.img = keep.img || existing.img || entry.img;
      byKey.set(key, keep);
    }
  }
  return [...byKey.values()]
    .sort((a, b) => a.pos - b.pos)
    .slice(0, MEDIA_PER_POST_MAX)
    .map(({ url, type, width, height, img }) =>
      img ? { url, type, width, height, img } : { url, type, width, height }
    );
}

/* Union of two media lists (anonymous + session/embed), order kept. */
export function mergeMedia(first, second) {
  const tag = (list, offset) =>
    (list || []).map((m, i) => ({ ...m, pos: offset + i, priority: 2 }));
  return dedupeMedia([...tag(first, 0), ...tag(second, 1000)]);
}


/* ---------- metadata extraction (auto 主旨) ---------- */

function decodeHtmlEntities(text) {
  return String(text || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) =>
      String.fromCodePoint(parseInt(hex, 16))
    )
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&');
}

/* Decode a JSON string body captured from embedded page JSON. */
function decodeJsonString(raw) {
  try {
    return JSON.parse('"' + raw + '"');
  } catch {
    return String(raw || '')
      .replace(/\\u([0-9a-f]{4})/gi, (_, hex) =>
        String.fromCharCode(parseInt(hex, 16))
      )
      .replace(/\\\//g, '/')
      .replace(/\\n/g, '\n')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
  }
}

function metaContent(html, names) {
  const wanted = new Set(names);
  const tagRe = /<meta\b[^>]*>/gi;
  let tag;
  while ((tag = tagRe.exec(html))) {
    const attrs = {};
    const attrRe = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let attr;
    while ((attr = attrRe.exec(tag[0]))) {
      attrs[attr[1].toLowerCase()] = attr[2] !== undefined ? attr[2] : attr[3];
    }
    const key = (attrs.property || attrs.name || '').toLowerCase();
    if (wanted.has(key) && attrs.content) {
      return decodeHtmlEntities(attrs.content).trim();
    }
  }
  return '';
}

function firstJsonString(html, patterns) {
  for (const re of patterns) {
    const match = html.match(re);
    if (match && match[1]) {
      const value = decodeJsonString(match[1]).trim();
      if (value) return value;
    }
  }
  return '';
}

function embeddedCaption(html) {
  const raw = String(html || '');
  // Logged-in pages embed JSON inside __bbox/data-sjs script blocks where
  // quotes are backslash-escaped (\"caption\":{\"text\":\"...\"}); try
  // both the raw and the unescaped variant.
  const variants = [raw];
  if (raw.includes('\\"')) {
    variants.push(
      raw.replace(/\\"/g, '"').replace(/\\\\/g, '\\')
    );
  }
  for (const text of variants) {
    const caption = firstJsonString(text, [
      /"edge_media_to_caption"\s*:\s*\{\s*"edges"\s*:\s*\[\s*\{\s*"node"\s*:\s*\{\s*"text"\s*:\s*"((?:\\.|[^"\\])*)"/,
      /"caption"\s*:\s*\{[^{}]*?"text"\s*:\s*"((?:\\.|[^"\\])*)"/,
      /"post_text"\s*:\s*"((?:\\.|[^"\\])*)"/
    ]);
    if (caption) return caption;
  }
  const html2 = variants[variants.length - 1];
  // Threads text posts sometimes carry the text as plaintext fragments.
  const fragments = [];
  const fragmentRe = /"plaintext"\s*:\s*"((?:\\.|[^"\\])*)"/g;
  let match;
  while ((match = fragmentRe.exec(html2)) && fragments.length < 20) {
    const value = decodeJsonString(match[1]);
    if (value.trim()) fragments.push(value);
  }
  if (fragments.length) return fragments.join('').trim();
  return firstJsonString(html, [
    /"accessibility_caption"\s*:\s*"((?:\\.|[^"\\])*)"/
  ]);
}

function embeddedAuthor(html, metaTitle, url) {
  const fromJson = firstJsonString(html, [
    /"owner"\s*:\s*\{[^{}]*?"username"\s*:\s*"((?:\\.|[^"\\])*)"/,
    /"user"\s*:\s*\{[^{}]*?"username"\s*:\s*"((?:\\.|[^"\\])*)"/,
    /"username"\s*:\s*"((?:\\.|[^"\\])*)"/
  ]);
  if (fromJson) return cleanHandle(fromJson);
  const atHandle = String(metaTitle || '').match(/\(@([\w.]+)\)/);
  if (atHandle) return cleanHandle(atHandle[1]);
  const igHandle = String(metaTitle || '').match(
    /^([\w.]+)(?:\s*\([^)]*\))?\s+on Instagram/i
  );
  if (igHandle) return cleanHandle(igHandle[1]);
  return parsePostUrl(url || '').author || '';
}

/*
 * Turn a raw caption / og:description into clean text: strip the IG
 * "N likes, M comments - user on Instagram: " boilerplate, surrounding
 * quotes, and trailing hashtag blocks. Line breaks are preserved so the
 * title can come from the first meaningful line.
 */
export function cleanCaptionText(raw) {
  let text = decodeHtmlEntities(String(raw || ''))
    .replace(/\r\n?/g, '\n')
    .trim();
  if (!text) return '';

  const boilerplate = text.match(
    /^(?:[\d,.]+\s+likes?,\s*[\d,.]+\s+comments?\s*-\s*)?[\w.]+\s+on Instagram\s*:\s*([\s\S]*)$/i
  );
  if (boilerplate) text = boilerplate[1].trim();
  const zhBoilerplate = text.match(
    /^[\d,.]+\s+likes?,\s*[\d,.]+\s+comments?\s*-\s*[\w.]+\s+於\s+[^:：]+[:：]\s*([\s\S]*)$/i
  );
  if (zhBoilerplate) text = zhBoilerplate[1].trim();
  text = text.replace(/^["“「『]([\s\S]*)["”」』]$/, '$1').trim();

  // Drop trailing lines that are only hashtags / mentions, then any
  // trailing run of hashtags on the last remaining line.
  const lines = text.split('\n').map((line) => line.trim());
  while (lines.length) {
    const last = lines[lines.length - 1];
    if (!last || /^(?:[#@][\w\u4e00-\u9fff.]+\s*)+$/u.test(last)) {
      lines.pop();
    } else {
      break;
    }
  }
  text = lines.join('\n').trim();
  text = text.replace(/(?:\s+#[^\s#]+)+\s*$/u, '').trim();
  return text;
}

function isBoilerplateTitle(text) {
  return (
    !text ||
    /^(instagram|threads)$/i.test(text) ||
    /\bon (instagram|threads)\.?$/i.test(text) ||
    /^photo by\b/i.test(text) ||
    /^may be an image\b/i.test(text)
  );
}

function truncateText(text, max) {
  const value = String(text || '').trim();
  if (value.length <= max) return value;
  const cut = value.slice(0, max);
  const boundary = Math.max(
    cut.lastIndexOf('。'),
    cut.lastIndexOf('！'),
    cut.lastIndexOf('？'),
    cut.lastIndexOf('. '),
    cut.lastIndexOf(' ')
  );
  return (boundary > max * 0.5 ? cut.slice(0, boundary + 1) : cut).trim() + '…';
}

function deriveTitle(cleaned) {
  if (!cleaned) return '';
  for (const line of cleaned.split('\n')) {
    const candidate = line.trim();
    // Skip hashtag/mention-only, emoji/punctuation-only, and boilerplate lines.
    if (!candidate) continue;
    if (/^(?:[#@][\w\u4e00-\u9fff.]+\s*)+$/u.test(candidate)) continue;
    if (!/[\p{L}\p{N}]/u.test(candidate)) continue;
    if (isBoilerplateTitle(candidate)) continue;
    return truncateText(candidate, 60);
  }
  return '';
}

/*
 * Extract 主旨 metadata from a public IG/Threads post page's HTML.
 * Pure function (fixture-testable). The summary is extractive — the
 * cleaned caption/description truncated — not an AI rewrite.
 */
export function extractMetadataFromHtml(html, url = '') {
  const text = String(html || '');
  const ogTitle = metaContent(text, ['og:title', 'twitter:title']);
  const ogDescription = metaContent(text, [
    'og:description',
    'twitter:description',
    'description'
  ]);
  // URL author wins: on logged-in pages the first JSON username is
  // often the viewer (the alt account), not the post author.
  const author =
    parsePostUrl(url || '').author ||
    embeddedAuthor(text, ogTitle, url) ||
    cleanHandle(metaContent(text, ['author']));

  const candidates = [
    embeddedCaption(text),
    ogDescription
  ]
    .map(cleanCaptionText)
    .filter((value) => value && !isBoilerplateTitle(value));
  const caption = candidates[0] || '';

  let title = deriveTitle(caption);
  if (!title && !isBoilerplateTitle(ogTitle)) {
    title = truncateText(cleanCaptionText(ogTitle), 60);
  }
  const summary = caption
    ? truncateText(caption.replace(/\s*\n\s*/g, ' '), 300)
    : '';
  return { title, summary, author, caption: caption.slice(0, 6000) };
}

/*
 * Embed-page fallback: when the main post page comes back as a shell
 * (author only, no caption/media — common for anonymous datacenter-IP
 * fetches), the public embed page often still carries the caption text
 * and a preview image. Anonymous only; no account, no cookies.
 */
export function embedUrlForPost(rawUrl) {
  const parsed = parsePostUrl(rawUrl || '');
  if (!parsed.postId) return '';
  if (parsed.platform === 'instagram') {
    const kind = parsed.type === 'Reel' || parsed.type === '影片' ? 'reel' : 'p';
    return `https://www.instagram.com/${kind}/${parsed.postId}/embed/captioned/`;
  }
  if (parsed.platform === 'threads' && parsed.author) {
    return `https://www.threads.com/@${parsed.author}/post/${parsed.postId}/embed/`;
  }
  return '';
}

function stripHtmlTags(html) {
  return decodeHtmlEntities(
    String(html || '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li)>/gi, '\n')
      .replace(/<[^>]+>/g, '')
  )
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/*
 * Parse an IG/Threads embed page: caption block + preview image.
 * Pure function (fixture-testable).
 */
export function extractEmbedMetadata(html, url = '') {
  const text = String(html || '');
  const base = extractMetadataFromHtml(text, url);
  let caption = base.caption;
  let author = base.author;

  if (!caption) {
    // IG embed: <div class="Caption"><a class="CaptionUsername">user</a> text
    //   <div class="CaptionComments">…</div></div>
    const block = text.match(
      /<div[^>]*class="[^"]*\bCaption\b[^"]*"[^>]*>([\s\S]*?)(?:<div[^>]*class="[^"]*CaptionComments|$)/i
    );
    if (block) {
      let inner = block[1];
      const userLink = inner.match(
        /<a[^>]*class="[^"]*CaptionUsername[^"]*"[^>]*>([\s\S]*?)<\/a>/i
      );
      if (userLink) {
        if (!author) author = cleanHandle(stripHtmlTags(userLink[1]));
        inner = inner.replace(userLink[0], '');
      }
      caption = cleanCaptionText(stripHtmlTags(inner));
    }
  }
  if (!caption) {
    // Threads embed / generic: visible text containers.
    const alt = text.match(
      /<(?:div|span)[^>]*class="[^"]*(?:Caption|caption|post-text|PostText)[^"]*"[^>]*>([\s\S]*?)<\/(?:div|span)>/i
    );
    if (alt) caption = cleanCaptionText(stripHtmlTags(alt[1]));
  }
  caption = (caption || '').slice(0, 6000);

  let previewUrl = '';
  const img =
    text.match(/<img[^>]*class="[^"]*EmbeddedMediaImage[^"]*"[^>]*\bsrc="([^"]+)"/i) ||
    text.match(/<img[^>]*\bsrc="([^"]+)"[^>]*class="[^"]*EmbeddedMediaImage[^"]*"/i) ||
    text.match(/<video[^>]*\bposter="([^"]+)"/i);
  if (img) previewUrl = decodeHtmlEntities(img[1]).replace(/\\\//g, '/');
  if (!previewUrl) {
    const media = extractMediaFromHtml(text);
    const image = media.find((m) => m.type === 'image');
    if (image) previewUrl = image.url;
  }
  if (previewUrl && !isAllowedMediaUrl(previewUrl)) previewUrl = '';

  const title = base.title || deriveTitle(caption);
  const summary = caption
    ? truncateText(caption.replace(/\s*\n\s*/g, ' '), 300)
    : base.summary;
  return { title, summary, author, caption, previewUrl };
}

async function fetchEmbedFallback(url, fetchImpl, timeoutMs = 10000, sessionCookie = '') {
  const embedUrl = embedUrlForPost(url);
  if (!embedUrl) return null;
  try {
    let response;
    if (sessionCookie) {
      ({ response } = await fetchFollowingRedirects(
        embedUrl,
        fetchImpl,
        sessionHeaders(embedUrl, sessionCookie),
        timeoutMs
      ));
    } else {
      response = await fetchImpl(embedUrl, {
        headers: {
          'User-Agent': BROWSER_UA,
          Accept:
            'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8'
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs)
      });
    }
    if (!response.ok) return null;
    const html = await response.text();
    const meta = extractEmbedMetadata(html, url);
    const media = extractMediaFromHtml(html);
    if (!meta.caption && !meta.previewUrl && !media.length) return null;
    return { ...meta, media };
  } catch {
    return null;
  }
}

/*
 * Optional logged-in fallback: when anonymous fetching gets only a shell
 * page (audience-restricted posts), retry the main page once with the
 * owner's alt-account session cookie from the META_SESSION_COOKIE Worker
 * secret. The cookie value is only ever sent to the platform as a Cookie
 * header — never returned, logged, or included in error messages.
 */

/*
 * Normalize a user-pasted Cookie header value: strip an accidental
 * "Cookie:" prefix, surrounding quotes, and newlines. Returns '' when
 * nothing usable remains. Never log the result.
 */
export function normalizeSessionCookie(raw) {
  let value = String(raw || '').trim();
  value = value.replace(/^cookie\s*:\s*/i, '').trim();
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1).trim();
  }
  value = value.replace(/[\r\n]+/g, ' ').replace(/\s*;\s*/g, '; ').trim();
  return value;
}

/* Cookie names/format only — safe to report, contains no values. */
export function sessionCookieInfo(raw) {
  const original = String(raw || '');
  const normalized = normalizeSessionCookie(original);
  const names = normalized
    ? normalized
        .split(';')
        .map((part) => part.split('=')[0].trim())
        .filter(Boolean)
    : [];
  return {
    configured: Boolean(normalized),
    cookieNames: names,
    hasSessionId: names.includes('sessionid'),
    hasDsUserId: names.includes('ds_user_id'),
    hasCsrfToken: names.includes('csrftoken'),
    hadCookiePrefix: /^\s*cookie\s*:/i.test(original),
    hadNewlines: /[\r\n]/.test(original.trim())
  };
}

function sessionHeaders(url, sessionCookie) {
  let host = '';
  try {
    host = new URL(url).hostname;
  } catch {
    /* keep empty */
  }
  const headers = {
    'User-Agent': BROWSER_UA,
    Accept:
      'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8',
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
    Cookie: sessionCookie
  };
  if (host.endsWith('instagram.com')) {
    headers.Referer = 'https://www.instagram.com/';
    headers['x-ig-app-id'] = '936619743392459';
  } else if (host.endsWith('threads.com') || host.endsWith('threads.net')) {
    headers.Referer = 'https://www.threads.com/';
  }
  return headers;
}

/*
 * Follow redirects manually so the manually-set Cookie header is
 * re-sent on every hop (threads.com -> www.threads.com). The fetch
 * spec may drop sensitive headers on redirect, which silently turned
 * the logged-in retry back into an anonymous shell fetch. Only
 * IG/Threads hosts are followed; chain entries carry host+path only.
 */
async function fetchFollowingRedirects(url, fetchImpl, headers, timeoutMs) {
  const chain = [];
  let target = url;
  for (let hop = 0; hop <= 5; hop++) {
    const response = await fetchImpl(target, {
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs)
    });
    let parsed = null;
    try {
      parsed = new URL(target);
    } catch {
      /* ignore */
    }
    chain.push({
      status: response.status,
      host: parsed ? parsed.hostname : '',
      path: parsed ? parsed.pathname : ''
    });
    const location = response.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) {
      return { response, chain, finalUrl: target };
    }
    let next;
    try {
      next = new URL(location, target);
    } catch {
      return { response, chain, finalUrl: target };
    }
    if (!isAllowedPostUrl(next.toString())) {
      return { response, chain, finalUrl: target };
    }
    target = next.toString();
  }
  throw new Error('too many redirects');
}

export function hasLoggedInMarkers(html) {
  const text = String(html || '');
  return (
    /"is_logged_in"\s*:\s*true/.test(text) ||
    /ds_user_id/.test(text) ||
    /"viewer"\s*:\s*\{\s*"id"/.test(text) ||
    /"current_user"\s*:\s*\{/.test(text) ||
    /accounts\/logout|\/logout\//.test(text)
  );
}

const SESSION_EXPIRED_ERROR =
  '登入 session 可能已過期或被平台限制，貼文文字暫時抓不到；' +
  '請更新後端 META_SESSION_COOKIE secret，或上傳截圖補齊';

function isLoginWallHtml(html) {
  return /accounts\/login|Log in to Instagram|登入.*Threads|加入 Threads|Threads\s*[•·-]\s*登入/i.test(
    String(html || '')
  );
}

const SESSION_RESTRICTED_ERROR =
  '已用登入 session 抓取，但該帳號仍看不到這篇貼文文字' +
  '（可能未通過敏感內容確認、帳號年齡不足，或需追蹤作者）；' +
  '請用小號在手機上開啟這篇確認能看，或上傳截圖補齊';

async function fetchWithSession(url, fetchImpl, timeoutMs, sessionCookie) {
  const target = cleanPostUrl(url);
  let response;
  try {
    ({ response } = await fetchFollowingRedirects(
      target,
      fetchImpl,
      sessionHeaders(target, sessionCookie),
      timeoutMs
    ));
  } catch {
    return { media: [], meta: null, sessionError: SESSION_EXPIRED_ERROR };
  }
  if (!response.ok) {
    // 401/403/429 (or anything else): do not retry — the session is likely
    // expired or the account is being rate-limited/restricted.
    return { media: [], meta: null, sessionError: SESSION_EXPIRED_ERROR };
  }
  const html = await response.text();
  const media = extractMediaFromHtml(html);
  const meta = extractMetadataFromHtml(html, url);
  if (meta.caption || media.length) {
    return { media, meta, sessionError: '' };
  }
  const loggedIn = hasLoggedInMarkers(html);
  if (isLoginWallHtml(html) && !loggedIn) {
    return { media: [], meta, sessionError: SESSION_EXPIRED_ERROR };
  }
  // Main page still empty: one embed attempt with the session, then stop.
  const embed = await fetchEmbedFallback(url, fetchImpl, 10000, sessionCookie);
  if (embed && (embed.caption || embed.previewUrl || (embed.media || []).length)) {
    return {
      media: mergeMedia(
        embed.media || [],
        embed.previewUrl ? [{ url: embed.previewUrl, type: 'image' }] : []
      ),
      meta: {
        title: embed.title || meta.title,
        summary: embed.summary || meta.summary,
        author: embed.author || meta.author,
        caption: embed.caption || ''
      },
      sessionError: ''
    };
  }
  // 200 but empty: distinguish "session not recognized" from "logged in
  // but this account still cannot see the post" so the owner knows
  // whether to refresh the cookie or fix the account's settings.
  return {
    media: [],
    meta,
    sessionError: loggedIn
      ? SESSION_RESTRICTED_ERROR
      : SESSION_EXPIRED_ERROR
  };
}

/*
 * Fetch a post's text/media: anonymous main page first, anonymous embed
 * fallback when caption/preview is missing, and — only when both came up
 * empty and a session cookie is configured — one logged-in retry.
 * Returns merged { ok, media, meta, loginWall, error, sessionError }
 * and never throws.
 */
export async function fetchPostContent(
  url,
  fetchImpl,
  timeoutMs = 15000,
  sessionCookie = ''
) {
  const emptyMeta = { title: '', summary: '', author: '', caption: '' };
  let media = [];
  let meta = { ...emptyMeta };
  let loginWall = false;
  let error = '';
  let sessionError = '';
  const imageCount = () => media.filter((m) => m.type === 'image').length;
  const hasVideo = () => media.some((m) => m.type === 'video');
  // Enough to settle: caption plus (video or >1 image). A single image
  // may be an og-only shell hiding a carousel, so keep looking then.
  const sufficient = () =>
    Boolean(meta.caption) && (hasVideo() || imageCount() > 1);
  const mergeMeta = (incoming) => {
    if (!incoming) return;
    for (const key of ['caption', 'title', 'summary', 'author']) {
      if (!meta[key] && incoming[key]) meta[key] = incoming[key];
    }
  };

  // Session first when configured: the logged-in page is one fast
  // request (~1-3s), while anonymous multi-UA + embed probing takes
  // tens of seconds and background waitUntil jobs get killed before
  // they can settle (the stuck 分析逾時 items).
  const cookie = normalizeSessionCookie(sessionCookie);
  if (cookie) {
    const session = await fetchWithSession(url, fetchImpl, timeoutMs, cookie);
    mergeMeta(session.meta);
    if (session.media.length) media = mergeMedia(media, session.media);
    if (session.sessionError) sessionError = session.sessionError;
    if (meta.caption && media.length) {
      return { ok: true, media, meta, loginWall: false, error: '', sessionError: '' };
    }
  }

  const fetched = await fetchPostHtml(url, fetchImpl, timeoutMs);
  if (fetched.ok) {
    media = mergeMedia(media, extractMediaFromHtml(fetched.html));
    mergeMeta(extractMetadataFromHtml(fetched.html, url));
    loginWall =
      isLoginWallHtml(fetched.html) && media.length === 0 && !meta.caption;
  } else {
    error = fetched.error;
  }
  const rateLimited = /HTTP 429/.test(error);
  if (!sufficient() && !rateLimited) {
    const embed = await fetchEmbedFallback(url, fetchImpl);
    if (embed) {
      mergeMeta(embed);
      media = mergeMedia(
        media,
        mergeMedia(
          embed.media || [],
          embed.previewUrl ? [{ url: embed.previewUrl, type: 'image' }] : []
        )
      );
    }
  }
  if (meta.caption || media.length) {
    loginWall = false;
    error = '';
    sessionError = '';
  }
  return {
    ok: fetched.ok || Boolean(meta.caption || media.length),
    media,
    meta,
    loginWall,
    error,
    sessionError
  };
}

const CRAWLER_UA =
  'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';
const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) ' +
  'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

/* Strip share-tracking params (xmt, gwpx, igsh…) — they can trigger
 * platform rate-limit/login responses and are never needed to fetch. */
export function cleanPostUrl(raw) {
  try {
    const url = new URL(String(raw || ''));
    url.search = '';
    url.hash = '';
    // Canonical host: share links use threads.com / threads.net, which
    // redirect to www.threads.com — a hop where a manually-set Cookie
    // header can be dropped. Go straight to the canonical host.
    const host = url.hostname.toLowerCase();
    if (host === 'threads.com' || host.endsWith('.threads.net') || host === 'threads.net') {
      url.hostname = 'www.threads.com';
    } else if (host === 'instagram.com') {
      url.hostname = 'www.instagram.com';
    }
    return url.toString();
  } catch {
    return String(raw || '');
  }
}

function htmlUsefulness(html) {
  const text = String(html || '');
  let score = 0;
  if (/property="og:(title|description)"/.test(text)) score += 2;
  if (/property="og:(image|video)"/.test(text)) score += 3;
  if (/"caption"\s*:\s*\{\s*"text"/.test(text)) score += 3;
  if (/image_versions2|video_versions|display_resources/.test(text)) score += 3;
  if (/加入 Threads|Threads • 登入|Log in to Instagram/.test(text)) score -= 2;
  return score;
}

async function fetchPostHtml(url, fetchImpl, timeoutMs = 15000) {
  const clean = cleanPostUrl(url);
  const uas = [CRAWLER_UA, BROWSER_UA, MOBILE_UA];
  // Parallel, not sequential: three slow shell responses in series
  // burned ~36s and background enrich jobs were killed mid-flight.
  const attempts = await Promise.all(
    uas.map(async (ua) => {
      try {
        const response = await fetchImpl(clean, {
          headers: {
            'User-Agent': ua,
            Accept:
              'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8'
          },
          redirect: 'follow',
          signal: AbortSignal.timeout(timeoutMs)
        });
        if (!response.ok) return { ok: false, status: response.status };
        const html = await response.text();
        return { ok: true, html, score: htmlUsefulness(html) };
      } catch {
        return { ok: false, status: 0 };
      }
    })
  );
  const good = attempts.filter((a) => a.ok).sort((a, b) => b.score - a.score);
  if (good.length) return { ok: true, html: good[0].html, error: '' };
  const rateLimited = attempts.some((a) => a.status === 429);
  const httpError = attempts.find((a) => a.status > 0);
  return {
    ok: false,
    html: '',
    error: rateLimited
      ? '貼文頁面回傳 HTTP 429（可能已被刪除或平台擋下）'
      : httpError
        ? `貼文頁面回傳 HTTP ${httpError.status}（可能已被刪除或平台擋下）`
        : '連不上貼文頁面（逾時或網路錯誤），可按重新分析再試一次'
  };
}

/*
 * Best-effort: fill empty title/notes/author on an item from its post
 * page. Returns true when something changed. Never throws — saving a
 * post must succeed even when the platform blocks the fetch.
 */
async function enrichItemFields(item, fetchImpl) {
  if (item.title && item.notes && item.author) return false;
  if (!isAllowedPostUrl(item.url)) return false;
  try {
    const fetched = await fetchPostHtml(item.url, fetchImpl, 10000);
    if (!fetched.ok) return false;
    const meta = extractMetadataFromHtml(fetched.html, item.url);
    let changed = false;
    if (!item.title && meta.title) {
      item.title = meta.title;
      changed = true;
    }
    if (!item.notes && meta.summary) {
      item.notes = meta.summary;
      changed = true;
    }
    if (!item.author && meta.author) {
      item.author = meta.author;
      changed = true;
    }
    return changed;
  } catch {
    return false;
  }
}


/* ---------- AI analysis + background enrichment ---------- */

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

const CATEGORY_KEYWORDS = [
  ['釜山', /釜山|busan|부산|海雲台|西面|廣安里|南浦洞/i],
  ['心理', /心理|關係|伴侶|情侶|吵架|分手|情感|人生|勵志|療癒|焦慮|溝通/i],
  ['料理', /食譜|料理|做法|氣炸|蛤蜊|烹飪|食材|調味|烤箱|電鍋/i],
  ['美食', /美食|餐廳|燒肉|生魚片|拉麵|壽司|omakase|咖啡|小吃|好吃|必吃/i],
  ['程式', /程式|github|ai 工具|程式代理|repo|軟體|開發|api|自動化/i]
];

export function classifyByKeywords(text) {
  const value = String(text || '');
  for (const [category, re] of CATEGORY_KEYWORDS) {
    if (re.test(value)) return category;
  }
  return '';
}

function extractiveAnalysis(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  const sentences = clean
    .split(/(?<=[。！？.!?])\s+|\n+/)
    .map((part) => part.trim())
    .filter((part) => part.length >= 8);
  return {
    summary: truncateText(clean, 280),
    keyPoints: sentences.slice(0, 5).map((part) => truncateText(part, 120)),
    category: classifyByKeywords(clean),
    title: ''
  };
}

function parseAiJson(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') {
    if (raw.summary || raw.keyPoints || raw.category) return raw;
    const choice =
      raw.choices && raw.choices[0] &&
      (raw.choices[0].message || raw.choices[0].delta || raw.choices[0]);
    raw =
      raw.response ||
      raw.text ||
      raw.output_text ||
      (choice && (choice.content || choice.text)) ||
      (raw.result && (raw.result.response || raw.result.text)) ||
      JSON.stringify(raw);
    if (raw && typeof raw === 'object') return parseAiJson(raw);
    if (Array.isArray(raw)) {
      raw = raw.map((part) => part.text || part.content || '').join('');
    }
  }
  const text = String(raw || '');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

function normalizeAnalysis(value, fallbackText) {
  const fallback = extractiveAnalysis(fallbackText);
  if (!value || typeof value !== 'object') return { ...fallback, ai: false };
  const keyPoints = Array.isArray(value.keyPoints)
    ? value.keyPoints.map((v) => truncateText(String(v || ''), 160)).filter(Boolean).slice(0, 8)
    : [];
  return {
    summary: truncateText(String(value.summary || fallback.summary || ''), 600),
    keyPoints: keyPoints.length ? keyPoints : fallback.keyPoints,
    category: CATEGORIES.includes(value.category)
      ? value.category
      : fallback.category,
    title: truncateText(String(value.title || ''), 60),
    ai: Boolean(value.summary || keyPoints.length)
  };
}

/* Workers AI text summary. No AI binding / quota exhausted / model error
 * all degrade to the extractive summary — saving never depends on AI. */
export async function analyzeText(env, input) {
  const text = [
    input.title ? `標題：${input.title}` : '',
    input.author ? `作者：@${input.author}` : '',
    input.caption ? `貼文文字：\n${input.caption}` : '',
    input.transcript ? `影片逐字稿：\n${input.transcript}` : '',
    input.extraText ? `補充內容：\n${input.extraText}` : ''
  ]
    .filter(Boolean)
    .join('\n\n')
    .slice(0, 12000);
  const plainText = [input.caption, input.transcript, input.extraText]
    .filter(Boolean)
    .join('\n')
    .slice(0, 12000);
  if (!text.trim()) return { summary: '', keyPoints: [], category: '', title: '', ai: false };
  if (!env || !env.AI || typeof env.AI.run !== 'function') {
    return { ...extractiveAnalysis(plainText || text), ai: false };
  }
  const messages = [
    {
      role: 'system',
      content:
        '你是收藏整理助理。只根據提供的貼文文字或逐字稿，用繁體中文整理。' +
        '不要捏造店名、地址、價格或內容。分類只能從「釜山、心理、美食、料理、程式」選一個，' +
        '不確定就回傳空字串。只回傳 JSON，不要 Markdown。'
    },
    {
      role: 'user',
      content:
        '請輸出 {"title":"60字內標題","summary":"2-4句摘要",' +
        '"keyPoints":["重點1","重點2"],"category":"分類或空字串"}。\n\n' +
        text
    }
  ];
  for (const model of TEXT_MODELS) {
    try {
      const response = await env.AI.run(model, {
        messages,
        max_tokens: 700,
        temperature: 0.2
      });
      const parsed = parseAiJson(response);
      if (!parsed || !(parsed.summary || parsed.keyPoints)) {
        console.error(
          'Workers AI text model unparseable',
          model,
          JSON.stringify(response).slice(0, 500)
        );
      }
      if (parsed && (parsed.summary || parsed.keyPoints)) {
        return normalizeAnalysis(parsed, plainText || text);
      }
    } catch (err) {
      console.error('Workers AI text model failed', model, String(err && err.message || err));
    }
  }
  return { ...extractiveAnalysis(plainText || text), ai: false };
}

export async function transcribeBytes(env, bytes) {
  if (!env || !env.AI || typeof env.AI.run !== 'function') return '';
  if (!bytes || bytes.length === 0 || bytes.length > MAX_VIDEO_BYTES) return '';
  try {
    const response = await env.AI.run(WHISPER_MODEL, {
      audio: bytesToBase64(bytes),
      task: 'transcribe',
      vad_filter: true
    });
    if (response && response.text) return String(response.text).trim();
  } catch {
    /* fall through to the original Whisper model */
  }
  try {
    const response = await env.AI.run(WHISPER_FALLBACK_MODEL, {
      audio: [...bytes]
    });
    return response && response.text ? String(response.text).trim() : '';
  } catch {
    return '';
  }
}

async function downloadMediaBytes(url, fetchImpl) {
  if (!isAllowedMediaUrl(url)) return null;
  try {
    const response = await fetchImpl(url, {
      headers: {
        'User-Agent': BROWSER_UA,
        Referer: 'https://www.instagram.com/'
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(30000)
    });
    if (!response.ok) return null;
    const declared = Number(response.headers.get('content-length') || 0);
    if (declared > MAX_VIDEO_BYTES) return null;
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > MAX_VIDEO_BYTES) return null;
    return new Uint8Array(buffer);
  } catch {
    return null;
  }
}

async function updateItemColumns(env, id, columns) {
  const entries = Object.entries(columns);
  if (!entries.length) return;
  const sets = entries.map(([column]) => `${column} = ?`).join(', ');
  await env.DB.prepare(`UPDATE items SET ${sets} WHERE id = ?`)
    .bind(...entries.map(([, value]) => value), id)
    .run();
}

async function loadItemRow(env, id) {
  return env.DB.prepare('SELECT * FROM items WHERE id = ?').bind(id).first();
}

/* Resolve to fallback after ms so a hung stage cannot wedge enrichment
 * in fetching/analyzing forever (waitUntil can also be killed). */
export function withTimeout(promise, ms, fallback) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms);
    })
  ]);
}

export const STALE_ENRICH_MS = 10 * 60 * 1000;

/* A row stuck in fetching/analyzing past the stale window: its enrich
 * job died (timeout/killed/throw) and nothing will finish it. */
export function isStaleEnrichRow(row, nowMs = Date.now()) {
  if (!row) return false;
  if (row.fetch_status !== 'fetching' && row.analysis_status !== 'analyzing')
    return false;
  const started = Date.parse(
    row.enrich_started_at || row.updated_at || row.created_at || ''
  );
  if (!Number.isFinite(started)) return false;
  return nowMs - started > STALE_ENRICH_MS;
}

/*
 * Full enrichment for one saved item: fetch post page -> preview/caption/
 * media -> Whisper transcript when a reachable video is small enough ->
 * AI summary/key points/category. Existing user fields are preserved;
 * a curated ai_summary is preserved unless force=true (重新分析).
 */
export async function enrichAndAnalyzeItem(env, id, fetchImpl = fetch, options = {}) {
  const row = await loadItemRow(env, id);
  if (!row) return null;
  const item = rowToItem(row);
  const now = new Date().toISOString();
  await updateItemColumns(env, id, {
    fetch_status: 'fetching',
    analysis_status: 'analyzing',
    enrich_started_at: now,
    updated_at: now
  });
  try {
    return await enrichAndAnalyzeInner(env, id, item, fetchImpl, options);
  } catch (err) {
    // Any unexpected failure must still settle the statuses — never
    // leave an item in fetching/analyzing forever.
    console.error('enrich failed', id, String((err && err.message) || err));
    try {
      await updateItemColumns(env, id, {
        fetch_status: item.caption || item.previewUrl ? 'partial' : 'failed',
        analysis_status: item.aiSummary ? 'done' : 'failed',
        fetch_error:
          '自動抓取中斷（逾時或後端錯誤），可按重新分析再試一次',
        updated_at: new Date().toISOString()
      });
    } catch {
      /* DB itself failing: stale repair will retry on next list */
    }
    const settled = await loadItemRow(env, id);
    return settled ? rowToItem(settled) : null;
  }
}

async function enrichAndAnalyzeInner(env, id, item, fetchImpl, options) {

  let fetchStatus = 'failed';
  let fetchError = '';
  let media = [];
  let meta = { title: '', summary: '', author: '', caption: '' };
  if (isAllowedPostUrl(item.url)) {
    const content = await withTimeout(
      fetchPostContent(item.url, fetchImpl, 10000, env.META_SESSION_COOKIE || ''),
      25000,
      {
        ok: false,
        media: [],
        meta: { title: '', summary: '', author: '', caption: '' },
        loginWall: false,
        error: '抓取逾時，平台回應太慢；可按重新分析再試一次',
        sessionError: ''
      }
    );
    media = content.media;
    meta = content.meta;
    if (meta.caption || media.length) {
      fetchStatus = 'done';
    } else if (content.sessionError) {
      fetchStatus = content.ok ? 'partial' : 'failed';
      fetchError = content.sessionError;
    } else if (content.loginWall) {
      fetchError = '平台要求登入或受眾限制，後端抓不到內容；可上傳截圖或影片分析';
    } else if (content.ok) {
      fetchStatus = 'partial';
      fetchError = '只抓到作者等基本資訊，貼文文字暫時抓不到；可重新分析或上傳截圖補齊';
    } else {
      fetchError = content.error;
    }
  } else {
    fetchStatus = item.caption || item.transcript ? 'uploaded' : 'not_applicable';
  }

  if (
    fetchStatus === 'failed' &&
    (item.caption || item.previewUrl || (item.mediaUrls || []).length)
  ) {
    // A thin/failed re-fetch must not erase a previously good state.
    fetchStatus = 'partial';
    fetchError = fetchError || '這次重新抓取失敗，保留先前抓到的內容';
  }
  const preview =
    (media.find((m) => m.type === 'image') || {}).url || item.previewUrl || '';
  const video = media.find((m) => m.type === 'video');
  const mediaType = video
    ? 'video'
    : media.length
      ? 'image'
      : item.mediaType || (meta.caption ? 'text' : '');
  const caption = meta.caption || item.caption || '';
  let mergedMedia = media.length
    ? normalizeMediaUrls(mergeMedia(media, item.mediaUrls || []))
    : item.mediaUrls || [];
  let previewImg = item.previewImg || '';
  // Settle fetch results immediately: if the background job is killed
  // during transcript/AI, content is saved and fetch_status is final
  // instead of wedging in fetching/analyzing.
  await updateItemColumns(env, id, {
    author: item.author || meta.author || '',
    preview_url: preview,
    media_urls: JSON.stringify(mergedMedia),
    caption,
    media_type: mediaType,
    fetch_status: fetchStatus,
    fetch_error: fetchStatus === 'done' ? '' : fetchError,
    // Extractive summary now, AI upgrades later: a killed background
    // job still leaves a settled, readable item.
    ...(item.aiSummary
      ? { analysis_status: 'done' }
      : caption
        ? {
            ai_summary: extractiveAnalysis(caption).summary,
            key_points: JSON.stringify(extractiveAnalysis(caption).keyPoints),
            analysis_status: 'partial',
            ...(item.collection
              ? {}
              : extractiveAnalysis(caption).category
                ? { collection: extractiveAnalysis(caption).category }
                : {})
          }
        : { analysis_status: 'failed' }),
    updated_at: new Date().toISOString()
  }).catch(() => {});

  // Permanently store the images in KV while the signed CDN URLs are
  // fresh — they expire within days and the photos would break.
  // Bounded so a slow CDN cannot wedge the rest of enrichment;
  // whatever did not store retries on the next enrich/backfill.
  if (env.IMAGES && (preview || mergedMedia.length)) {
    const storedImages = await withTimeout(
      storeItemImages(
        env,
        { previewUrl: preview, previewImg, mediaUrls: mergedMedia },
        fetchImpl
      ).catch(() => null),
      25000,
      null
    );
    if (storedImages) {
      previewImg = storedImages.previewImg || previewImg;
      mergedMedia = storedImages.mediaUrls;
      await updateItemColumns(env, id, {
        preview_img: previewImg,
        media_urls: JSON.stringify(mergedMedia),
        updated_at: new Date().toISOString()
      }).catch(() => {});
    }
  }

  const preserveSummary = Boolean(item.aiSummary) && !options.force;

  let transcript = item.transcript || '';
  if (video && !preserveSummary && env.AI) {
    const heard = await withTimeout(
      (async () => {
        const bytes = await downloadMediaBytes(video.url, fetchImpl);
        return bytes ? transcribeBytes(env, bytes) : '';
      })(),
      15000,
      ''
    );
    if (heard) transcript = heard.slice(0, 30000);
  }

  let analysis = null;
  if (!preserveSummary) {
    analysis = await withTimeout(
      analyzeText(env, {
        title: item.title || meta.title,
        author: item.author || meta.author,
        caption,
        transcript,
        extraText: item.notes
      }),
      15000,
      null
    );
    if (!analysis) {
      // AI timed out: extractive fallback so the item still settles.
      analysis = { ...extractiveAnalysis(caption || transcript), ai: false };
    }
  }

  const columns = {
    author: item.author || meta.author || '',
    title: item.title || meta.title || (analysis && analysis.title) || '',
    notes: item.notes || meta.summary || '',
    preview_url: preview,
    preview_img: previewImg,
    media_urls: JSON.stringify(mergedMedia),
    caption,
    transcript,
    media_type: mediaType,
    fetch_status: fetchStatus,
    fetch_error: fetchStatus === 'done' ? '' : fetchError,
    updated_at: new Date().toISOString()
  };
  if (analysis) {
    columns.ai_summary = analysis.summary || item.aiSummary || '';
    columns.key_points = JSON.stringify(
      analysis.keyPoints.length ? analysis.keyPoints : item.keyPoints
    );
    columns.analysis_status = analysis.summary
      ? analysis.ai
        ? 'done'
        : 'partial'
      : 'failed';
    if (!item.collection && analysis.category) {
      columns.collection = analysis.category;
    }
  } else {
    columns.analysis_status = item.aiSummary
      ? 'done'
      : caption || transcript
        ? 'partial'
        : 'failed';
  }
  await updateItemColumns(env, id, columns);
  const updated = await loadItemRow(env, id);
  return updated ? rowToItem(updated) : null;
}

function scheduleEnrichment(env, id, fetchImpl, ctx, options = {}) {
  const job = enrichAndAnalyzeItem(env, id, fetchImpl, options).catch(
    () => null
  );
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(job);
  return job;
}

async function resolveOneMedia(rawUrl, fetchImpl) {
  const url = String(rawUrl || '');
  const emptyMeta = { title: '', summary: '', author: '', caption: '', previewUrl: '', mediaType: '' };
  if (!isAllowedPostUrl(url)) {
    return {
      url,
      ok: false,
      media: [],
      ...emptyMeta,
      error: '只支援 Instagram / Threads 貼文連結'
    };
  }
  const fetched = await fetchPostHtml(url, fetchImpl);
  if (!fetched.ok) {
    return { url, ok: false, media: [], ...emptyMeta, error: fetched.error };
  }
  const media = extractMediaFromHtml(fetched.html);
  const meta = extractMetadataFromHtml(fetched.html, url);
  if (media.length === 0) {
    const loginWall = /accounts\/login|Log in to Instagram|登入.*Threads/i.test(
      fetched.html
    );
    return {
      url,
      ok: false,
      media: [],
      ...meta,
      error: loginWall
        ? '平台要求登入才能看這篇（私人帳號或被擋下），抓不到媒體'
        : '這篇貼文找不到可下載的圖片或影片（純文字貼文或格式不支援）'
    };
  }
  return {
    url,
    ok: true,
    media,
    ...meta,
    previewUrl: (media.find((m) => m.type === 'image') || {}).url || '',
    mediaUrls: normalizeMediaUrls(media),
    mediaType: media.some((m) => m.type === 'video') ? 'video' : 'image',
    error: ''
  };
}

async function resolveMedia(request, env, fetchImpl = fetch) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: '要求內容必須是 JSON' }, 400);
  }
  const urls = body && Array.isArray(body.urls) ? body.urls : null;
  if (!urls || urls.length === 0) {
    return json({ error: '請提供 urls 陣列' }, 400);
  }
  if (urls.length > MEDIA_RESOLVE_MAX_URLS) {
    return json(
      { error: `一次最多解析 ${MEDIA_RESOLVE_MAX_URLS} 篇，請分批或縮小篩選範圍` },
      400
    );
  }
  const results = new Array(urls.length);
  const CONCURRENCY = 5;
  for (let i = 0; i < urls.length; i += CONCURRENCY) {
    const chunk = urls.slice(i, i + CONCURRENCY);
    const settled = await Promise.all(
      chunk.map((u) => resolveOneMedia(u, fetchImpl))
    );
    settled.forEach((result, j) => {
      results[i + j] = result;
    });
  }
  return json({ results });
}

/* ---------- route handlers ---------- */

/*
 * Re-enrich items stuck in fetching/analyzing (dead background job).
 * Bounded per call so a list/sync never triggers a fetch burst.
 */
export async function repairStaleItems(env, fetchImpl = fetch, ctx = null, rows = null, options = {}) {
  let candidates = rows;
  if (!candidates) {
    const { results } = await env.DB.prepare(
      "SELECT * FROM items WHERE fetch_status = 'fetching' OR analysis_status = 'analyzing'"
    ).all();
    candidates = results || [];
  }
  const stale = candidates
    .filter((row) => isStaleEnrichRow(row))
    .slice(0, options.limit || 3);
  if (options.sync) {
    // Awaited repair (POST /items/repair-stale): each item settles
    // before responding, so the next list read shows final status.
    for (const row of stale) {
      await enrichAndAnalyzeItem(env, row.id, fetchImpl, {
        force: true
      }).catch(() => null);
    }
  } else {
    for (const row of stale) {
      scheduleEnrichment(env, row.id, fetchImpl, ctx, { force: true });
    }
  }
  return stale.map((row) => row.id);
}

async function listItems(env, fetchImpl = fetch, ctx = null) {
  const { results } = await env.DB.prepare(
    'SELECT * FROM items ORDER BY created_at DESC'
  ).all();
  // Self-heal stuck enrichments whenever the app syncs.
  await repairStaleItems(env, fetchImpl, ctx, results || []).catch(() => []);
  return json({ items: (results || []).map(rowToItem) });
}

async function repairStale(request, env, fetchImpl, ctx) {
  const repaired = await repairStaleItems(env, fetchImpl, ctx, null, {
    sync: true,
    limit: 6
  });
  return json({ repaired });
}

function itemNeedsImageBackfill(item) {
  if (item.previewUrl && !item.previewImg) return true;
  return (item.mediaUrls || []).some(
    (m) => m.type === 'image' && !m.img
  );
}

/*
 * POST /items/backfill-images — store missing images into KV.
 * First tries the stored CDN URLs; when those already expired
 * (preview still unstored), re-enriches the post for fresh URLs
 * (which itself stores images) and retries once. A few items per
 * call to stay inside subrequest limits; repeat until remaining=0.
 * Body: { limit?: 1-4, ids?: [...] }
 */
export async function backfillImages(env, fetchImpl = fetch, options = {}) {
  if (!env.IMAGES) {
    return { error: '後端尚未綁定 KV（IMAGES），無法永久保存圖片', status: 500 };
  }
  const { results: rows } = await env.DB.prepare(
    'SELECT * FROM items ORDER BY created_at DESC'
  ).all();
  let items = (rows || []).map(rowToItem);
  if (Array.isArray(options.ids) && options.ids.length) {
    const wanted = new Set(options.ids.map(String));
    items = items.filter((item) => wanted.has(item.id));
  }
  if (Array.isArray(options.excludeIds) && options.excludeIds.length) {
    const excluded = new Set(options.excludeIds.map(String));
    items = items.filter((item) => !excluded.has(item.id));
  }
  const pending = items.filter(itemNeedsImageBackfill);
  const limit = Math.max(1, Math.min(4, options.limit || 2));
  const batch = pending.slice(0, limit);
  const results = [];
  for (const item of batch) {
    const report = {
      id: item.id,
      author: item.author,
      stored: 0,
      failed: 0,
      refetched: false,
      previewStored: Boolean(item.previewImg),
      error: ''
    };
    try {
      let current = item;
      let stored = await storeItemImages(env, current, fetchImpl);
      report.stored += stored.stored;
      report.failed += stored.failed;
      if (
        ((current.previewUrl && !stored.previewImg) || stored.failed > 0) &&
        isAllowedPostUrl(current.url)
      ) {
        // CDN URLs expired (or an external link-preview image that
        // will never store): re-fetch the post for fresh ones. Enrich
        // stores images itself; then mop up anything still missing.
        report.refetched = true;
        const refreshed = await enrichAndAnalyzeItem(env, current.id, fetchImpl, {
          force: false
        }).catch(() => null);
        if (refreshed) {
          current = refreshed;
          stored = await storeItemImages(env, current, fetchImpl);
          report.stored += stored.stored;
          report.failed += stored.failed;
        }
      }
      // After a successful re-fetch, image entries that still have no
      // stored copy are dead expired URLs (the fresh fetch superseded
      // them); keeping them would re-trigger backfill forever and show
      // broken slides. Prune them once the preview is safely stored.
      let mediaUrls = stored.mediaUrls;
      if (
        report.refetched &&
        (stored.previewImg || current.previewImg)
      ) {
        // Prune only entries known dead: everything unstored when the
        // preview itself had expired (fresh fetch superseded them),
        // and external link-preview images (emg1) that never store.
        // A normal image that failed transiently stays for retry.
        const previewWasMissing = !item.previewImg;
        const pruned = mediaUrls.filter((m) => {
          if (m.type !== 'image' || m.img) return true;
          if (previewWasMissing) return false;
          try {
            return !new URL(m.url).pathname.startsWith('/emg1/');
          } catch {
            return true;
          }
        });
        report.pruned = mediaUrls.length - pruned.length;
        mediaUrls = pruned;
      }
      await updateItemColumns(env, current.id, {
        preview_img: stored.previewImg || current.previewImg || '',
        media_urls: JSON.stringify(mediaUrls),
        updated_at: new Date().toISOString()
      });
      report.previewStored = Boolean(
        stored.previewImg || current.previewImg
      );
      if (!report.previewStored && current.previewUrl) {
        report.error = report.refetched
          ? '重新抓取後仍存不到預覽圖（貼文可能已刪除、私人或受眾限制）'
          : '預覽圖下載失敗且無法重新抓取';
      }
    } catch (err) {
      report.error = String((err && err.message) || err);
    }
    results.push(report);
  }
  const usage = await kvImageUsage(env).catch(() => null);
  return {
    processed: results.length,
    remaining: pending.length - batch.length,
    results,
    usage
  };
}

async function backfillImagesRoute(request, env, fetchImpl) {
  let body = {};
  try {
    body = await request.json();
  } catch {
    /* empty body is fine */
  }
  const result = await backfillImages(env, fetchImpl, {
    limit: body && body.limit,
    ids: body && body.ids,
    excludeIds: body && body.excludeIds
  });
  if (result.error) return json({ error: result.error }, result.status || 500);
  return json(result);
}

function validPreviewUrl(value) {
  const url = String(value || '');
  if (/^https:\/\//i.test(url)) return url.slice(0, 4000);
  if (/^data:image\/(jpeg|png|webp);base64,/i.test(url) && url.length <= MAX_PREVIEW_DATA_URL)
    return url;
  return '';
}

function providedAiFields(body) {
  return {
    previewUrl: validPreviewUrl(body.previewUrl),
    mediaUrls: normalizeMediaUrls(body.mediaUrls),
    aiSummary: String(body.aiSummary || body.description || '').slice(0, 4000),
    keyPoints: parseJsonArray(body.keyPoints).slice(0, 8),
    transcript: String(body.transcript || '').slice(0, 30000),
    caption: String(body.caption || '').slice(0, 6000),
    mediaType: ['video', 'image', 'text'].includes(body.mediaType)
      ? body.mediaType
      : ''
  };
}

async function createItem(request, env, fetchImpl = fetch, ctx = null) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: '要求內容必須是 JSON' }, 400);
  }
  if (!body || typeof body !== 'object') {
    return json({ error: '要求內容必須是 JSON 物件' }, 400);
  }
  const parsed = parsePostUrl(resolveSharedUrl(body));
  if (!parsed.url) {
    return json(
      { error: '找不到有效的貼文連結（url 或 text 裡要有連結）' },
      400
    );
  }

  const key = dedupeKey(parsed.url);
  const existing = await env.DB.prepare(
    'SELECT * FROM items WHERE dedupe_key = ?'
  )
    .bind(key)
    .first();
  if (existing) {
    const existingItem = rowToItem(existing);
    // Import/re-share may carry curated fields: fill blanks, never
    // overwrite what is already stored.
    const provided = providedAiFields(body);
    const columns = {};
    if (!existingItem.title && body.title && !extractUrls(body.title).length)
      columns.title = String(body.title);
    if (!existingItem.notes && body.notes) columns.notes = String(body.notes);
    if (!existingItem.author && body.author)
      columns.author = cleanHandle(String(body.author).split(/[\s（(]/)[0]);
    const chosenCollection = normalizeCollectionChoice(body.collection);
    if (!existingItem.collection && chosenCollection)
      columns.collection = chosenCollection;
    if (!existingItem.previewUrl && provided.previewUrl)
      columns.preview_url = provided.previewUrl;
    if (!(existingItem.mediaUrls || []).length && provided.mediaUrls.length)
      columns.media_urls = JSON.stringify(provided.mediaUrls);
    if (!existingItem.aiSummary && provided.aiSummary)
      columns.ai_summary = provided.aiSummary;
    if (!existingItem.keyPoints.length && provided.keyPoints.length)
      columns.key_points = JSON.stringify(provided.keyPoints);
    if (!existingItem.caption && provided.caption)
      columns.caption = provided.caption;
    if (Object.keys(columns).length) {
      columns.updated_at = new Date().toISOString();
      await updateItemColumns(env, existingItem.id, columns);
    }
    if (!body.skipEnrich && existingItem.fetchStatus !== 'done') {
      scheduleEnrichment(env, existingItem.id, fetchImpl, ctx);
    }
    const refreshed = await loadItemRow(env, existingItem.id);
    return json({
      item: refreshed ? rowToItem(refreshed) : existingItem,
      created: false,
      duplicate: true
    });
  }

  const now = new Date().toISOString();
  const item = {
    id: typeof body.id === 'string' && body.id ? body.id : crypto.randomUUID(),
    url: parsed.url,
    platform: parsed.platform,
    author: cleanHandle(String(body.author || '').split(/[\s（(]/)[0]) || parsed.author,
    type: body.type || parsed.type,
    postId: parsed.postId,
    title: String(
      body.title && !extractUrls(body.title).length ? body.title : ''
    ),
    notes: String(body.notes || ''),
    tags: normalizeTags(body.tags || []),
    collection: normalizeCollectionChoice(body.collection),
    status: STATUSES.includes(body.status) ? body.status : '待看',
    priority: PRIORITIES.includes(body.priority) ? body.priority : '中',
    reviewDate: /^\d{4}-\d{2}-\d{2}$/.test(body.reviewDate || '')
      ? body.reviewDate
      : '',
    ...providedAiFields(body),
    fetchStatus: 'pending',
    analysisStatus: providedAiFields(body).aiSummary ? 'done' : 'pending',
    fetchError: '',
    createdAt: body.createdAt || now,
    updatedAt: body.updatedAt || body.createdAt || now,
    lastReviewedAt: body.lastReviewedAt || '',
    source: String(body.source || '')
  };

  // Shared text (e.g. from the iOS Shortcut) often carries the post
  // caption — Threads blocks anonymous fetching, so this is the most
  // reliable title source there. Use it when the caller gave no title.
  const sharedText = cleanCaptionText(
    String(body.text || '').replace(/https?:\/\/\S+/g, ' ')
  );
  if (sharedText && sharedText.length >= 4 && !isBoilerplateTitle(sharedText)) {
    if (!item.notes) item.notes = truncateText(sharedText, 300);
    if (!item.title) item.title = deriveTitle(sharedText);
  }

  await env.DB.prepare(
    `INSERT INTO items
        (id, url, dedupe_key, platform, author, type, post_id, title, notes,
         tags, collection, status, priority, review_date, source,
         created_at, updated_at, last_reviewed_at,
         preview_url, ai_summary, key_points, transcript, caption,
         fetch_status, analysis_status, media_type, fetch_error, media_urls)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      item.id,
      item.url,
      key,
      item.platform,
      item.author,
      item.type,
      item.postId,
      item.title,
      item.notes,
      JSON.stringify(item.tags),
      item.collection,
      item.status,
      item.priority,
      item.reviewDate,
      item.source,
      item.createdAt,
      item.updatedAt,
      item.lastReviewedAt,
      item.previewUrl,
      item.aiSummary,
      JSON.stringify(item.keyPoints),
      item.transcript,
      item.caption,
      item.fetchStatus,
      item.analysisStatus,
      item.mediaType,
      item.fetchError,
      JSON.stringify(item.mediaUrls || [])
    )
    .run();

  // Background enrichment (preview/caption/video transcript/AI summary).
  // The save response never waits for Meta or Workers AI.
  if (!body.skipEnrich) scheduleEnrichment(env, item.id, fetchImpl, ctx);

  return json({ item: { ...item, isDemo: false }, created: true }, 201);
}

const UPDATABLE = {
  title: ['title', (v) => String(v ?? '')],
  notes: ['notes', (v) => String(v ?? '')],
  tags: ['tags', (v) => JSON.stringify(normalizeTags(v || []))],
  collection: ['collection', (v) => String(v ?? '')],
  status: ['status', (v) => (STATUSES.includes(v) ? v : '待看')],
  priority: ['priority', (v) => (PRIORITIES.includes(v) ? v : '中')],
  reviewDate: [
    'review_date',
    (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v || '') ? v : '')
  ],
  author: ['author', (v) => cleanHandle(String(v ?? '').split(/[\s（(]/)[0])],
  lastReviewedAt: ['last_reviewed_at', (v) => String(v ?? '')],
  source: ['source', (v) => String(v ?? '')],
  previewUrl: ['preview_url', (v) => validPreviewUrl(v)],
  previewImg: ['preview_img', (v) => (isStoredImageKey(v) ? v : '')],
  mediaUrls: ['media_urls', (v) => JSON.stringify(normalizeMediaUrls(v))],
  aiSummary: ['ai_summary', (v) => String(v ?? '').slice(0, 4000)],
  keyPoints: ['key_points', (v) => JSON.stringify(parseJsonArray(v).slice(0, 8))],
  transcript: ['transcript', (v) => String(v ?? '').slice(0, 30000)],
  caption: ['caption', (v) => String(v ?? '').slice(0, 6000)],
  mediaType: [
    'media_type',
    (v) => (['video', 'image', 'text'].includes(v) ? v : '')
  ]
};

async function updateItem(request, env, id) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: '要求內容必須是 JSON' }, 400);
  }
  const existing = await env.DB.prepare('SELECT * FROM items WHERE id = ?')
    .bind(id)
    .first();
  if (!existing) return json({ error: '找不到這篇收藏' }, 404);

  const sets = [];
  const values = [];
  // Enriched fields: an empty client value (stale local copy pushed
  // whole) must not wipe what the backend already fetched.
  const ENRICHED = {
    previewUrl: existing.preview_url,
    previewImg: existing.preview_img,
    mediaUrls: existing.media_urls,
    aiSummary: existing.ai_summary,
    keyPoints: existing.key_points,
    transcript: existing.transcript,
    caption: existing.caption,
    mediaType: existing.media_type
  };
  for (const [field, [column, coerce]] of Object.entries(UPDATABLE)) {
    if (body && Object.prototype.hasOwnProperty.call(body, field)) {
      const value = coerce(body[field]);
      const isEmpty =
        value === '' || value === '[]' || value === null || value === undefined;
      if (isEmpty && field in ENRICHED && ENRICHED[field] && ENRICHED[field] !== '[]') {
        continue;
      }
      sets.push(`${column} = ?`);
      values.push(value);
    }
  }
  // Allow correcting the URL itself (re-parse + re-dedupe).
  if (body && body.url) {
    const parsed = parsePostUrl(body.url);
    if (!parsed.url) return json({ error: '連結格式不正確' }, 400);
    const key = dedupeKey(parsed.url);
    const clash = await env.DB.prepare(
      'SELECT * FROM items WHERE dedupe_key = ?'
    )
      .bind(key)
      .first();
    if (clash && clash.id !== id) {
      return json(
        { error: '收藏庫裡已經有同一篇貼文', item: rowToItem(clash) },
        409
      );
    }
    sets.push(
      'url = ?',
      'dedupe_key = ?',
      'platform = ?',
      'type = ?',
      'post_id = ?'
    );
    values.push(parsed.url, key, parsed.platform, parsed.type, parsed.postId);
    if (
      !Object.prototype.hasOwnProperty.call(body, 'author') &&
      parsed.author
    ) {
      sets.push('author = ?');
      values.push(parsed.author);
    }
  }
  sets.push('updated_at = ?');
  values.push(
    body && body.updatedAt ? String(body.updatedAt) : new Date().toISOString()
  );
  values.push(id);

  await env.DB.prepare(`UPDATE items SET ${sets.join(', ')} WHERE id = ?`)
    .bind(...values)
    .run();

  const updated = await env.DB.prepare('SELECT * FROM items WHERE id = ?')
    .bind(id)
    .first();
  return json({ item: rowToItem(updated) });
}

async function deleteItem(env, id) {
  const existing = await env.DB.prepare('SELECT * FROM items WHERE id = ?')
    .bind(id)
    .first();
  if (!existing) return json({ error: '找不到這篇收藏' }, 404);
  await env.DB.prepare('DELETE FROM items WHERE id = ?').bind(id).run();
  return json({ deleted: true, id });
}


async function batchDeleteItems(request, env) {
  let body;
  try { body = await request.json(); } catch {
    return json({ error: '要求內容必須是 JSON' }, 400);
  }
  const ids = Array.isArray(body && body.ids)
    ? [...new Set(body.ids.map((id) => String(id || '')).filter(Boolean))]
    : [];
  if (!ids.length) return json({ error: '請提供要刪除的 ids 陣列' }, 400);
  if (ids.length > 200) return json({ error: '一次最多刪除 200 篇' }, 400);
  const deleted = [];
  const missing = [];
  for (const id of ids) {
    const existing = await env.DB.prepare('SELECT id FROM items WHERE id = ?')
      .bind(id).first();
    if (!existing) { missing.push(id); continue; }
    await env.DB.prepare('DELETE FROM items WHERE id = ?').bind(id).run();
    deleted.push(id);
  }
  return json({ deleted: deleted.length, deletedIds: deleted, missing });
}

/* ---------- custom categories (fixed five live in CATEGORIES) ---------- */

export function normalizeCategoryName(raw) {
  return String(raw || '').trim().replace(/\s+/g, ' ').slice(0, 20);
}

async function listCustomCategories(env) {
  const { results } = await env.DB.prepare(
    'SELECT name FROM custom_categories ORDER BY created_at ASC, name ASC'
  ).all();
  return (results || []).map((row) => row.name).filter(Boolean);
}

async function getCategories(env) {
  return json({ categories: await listCustomCategories(env) });
}

async function createCategory(request, env) {
  let body;
  try { body = await request.json(); } catch {
    return json({ error: '要求內容必須是 JSON' }, 400);
  }
  const name = normalizeCategoryName(body && body.name);
  if (!name) return json({ error: '請輸入類別名稱' }, 400);
  if (CATEGORIES.includes(name) || name === '未分類' || name === '全部') {
    return json({ error: '這個類別已經存在' }, 409);
  }
  const existing = await listCustomCategories(env);
  if (!existing.includes(name)) {
    await env.DB.prepare(
      'INSERT OR IGNORE INTO custom_categories (name, created_at) VALUES (?, ?)'
    ).bind(name, new Date().toISOString()).run();
  }
  return json(
    { category: name, categories: await listCustomCategories(env) },
    existing.includes(name) ? 200 : 201
  );
}

async function deleteCategory(env, rawName) {
  const name = normalizeCategoryName(rawName);
  if (!name || CATEGORIES.includes(name)) {
    return json({ error: '固定類別不能刪除' }, 400);
  }
  const { results } = await env.DB.prepare(
    'SELECT id FROM items WHERE collection = ?'
  ).bind(name).all();
  const affected = results || [];
  for (const row of affected) {
    await env.DB.prepare(
      "UPDATE items SET collection = '', updated_at = ? WHERE id = ?"
    ).bind(new Date().toISOString(), row.id).run();
  }
  await env.DB.prepare('DELETE FROM custom_categories WHERE name = ?')
    .bind(name).run();
  return json({
    deleted: true,
    category: name,
    uncategorized: affected.length,
    categories: await listCustomCategories(env)
  });
}


/* ---------- upload fallback + reanalyze ---------- */

async function analyzeUploadedFile(env, item, file, posterUrl) {
  const type = String(file.type || '');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const columns = {
    fetch_status: 'uploaded',
    fetch_error: '',
    analysis_status: 'analyzing',
    updated_at: new Date().toISOString()
  };
  let extraText = '';
  let transcript = item.transcript || '';

  if (type.startsWith('image/')) {
    if (bytes.length > MAX_IMAGE_BYTES) {
      return { error: '截圖太大了（上限 8MB），請先壓縮或裁切後再上傳', status: 413 };
    }
    columns.media_type = 'image';
    const dataUrl = `data:${type};base64,${bytesToBase64(bytes)}`;
    if (dataUrl.length <= MAX_PREVIEW_DATA_URL) {
      columns.preview_url = dataUrl;
      columns.media_urls = JSON.stringify([{ url: dataUrl, type: 'image' }]);
    }
    // Permanently store the screenshot in KV too (data URLs bloat D1
    // and are capped); the frontend prefers /img?id= when present.
    if (env.IMAGES) {
      const key = await storedImageKeyFor(dataUrl).catch(() => '');
      const stored = key
        ? await storeImageBytes(env, key, bytes.buffer, type).catch(() => null)
        : null;
      if (stored && !stored.existed) {
        await kvAddUsage(env, stored.bytes, 1);
      }
      if (stored) {
        columns.preview_img = stored.key;
        if (dataUrl.length <= MAX_PREVIEW_DATA_URL) {
          columns.media_urls = JSON.stringify([
            { url: dataUrl, type: 'image', img: stored.key }
          ]);
        }
        // Oversize screenshot: preview_img alone carries it (the
        // frontend renders /img?id= without a previewUrl).
      }
    }
    if (!env.AI) {
      columns.analysis_status = 'failed';
      columns.fetch_error = '後端尚未啟用 Workers AI，截圖已保存但無法分析文字';
      await updateItemColumns(env, item.id, columns);
      return { item: rowToItem(await loadItemRow(env, item.id)) };
    }
    try {
      const response = await env.AI.run(VISION_MODEL, {
        messages: [
          {
            role: 'user',
            content:
              '這是一張社群貼文截圖。請用繁體中文擷取畫面中所有重要文字，' +
              '並描述圖片內容、店名、地點、價格、步驟等關鍵資訊。不要捏造看不到的內容。'
          }
        ],
        image: dataUrl,
        max_tokens: 900
      });
      extraText = String(
        (response && (response.response || response.text)) || ''
      ).trim();
    } catch {
      extraText = '';
    }
    if (!extraText) {
      columns.analysis_status = 'failed';
      columns.fetch_error = 'AI 看圖分析失敗（可能是免費額度用完或模型忙碌），截圖已保存，可稍後重新分析';
      await updateItemColumns(env, item.id, columns);
      return { item: rowToItem(await loadItemRow(env, item.id)) };
    }
    columns.caption = extraText.slice(0, 6000);
  } else if (type.startsWith('video/') || type.startsWith('audio/')) {
    if (bytes.length > MAX_VIDEO_BYTES) {
      return {
        error: '影片／音訊太大了（上限 25MB）。請先裁短，或用螢幕錄影只錄重點片段再上傳',
        status: 413
      };
    }
    columns.media_type = 'video';
    if (posterUrl) columns.preview_url = validPreviewUrl(posterUrl);
    transcript = (await transcribeBytes(env, bytes)).slice(0, 30000);
    if (!transcript) {
      columns.analysis_status = 'failed';
      columns.fetch_error = env.AI
        ? '語音轉文字失敗（可能是免費額度用完、影片沒有聲音或格式不支援）'
        : '後端尚未啟用 Workers AI，無法轉錄影片';
      await updateItemColumns(env, item.id, columns);
      return { item: rowToItem(await loadItemRow(env, item.id)) };
    }
    columns.transcript = transcript;
  } else {
    return { error: '只支援截圖（圖片）或影片／音訊檔案', status: 400 };
  }

  const analysis = await analyzeText(env, {
    title: item.title,
    author: item.author,
    caption: columns.caption || item.caption,
    transcript,
    extraText: item.notes
  });
  columns.ai_summary = analysis.summary;
  columns.key_points = JSON.stringify(analysis.keyPoints);
  columns.analysis_status = analysis.summary
    ? analysis.ai
      ? 'done'
      : 'partial'
    : 'failed';
  if (!item.title && analysis.title) columns.title = analysis.title;
  if (!item.collection && analysis.category) columns.collection = analysis.category;
  columns.updated_at = new Date().toISOString();
  await updateItemColumns(env, item.id, columns);
  return { item: rowToItem(await loadItemRow(env, item.id)) };
}

async function uploadToItem(request, env, id) {
  const row = await loadItemRow(env, id);
  if (!row) return json({ error: '找不到這篇收藏' }, 404);
  let form;
  try {
    form = await request.formData();
  } catch {
    return json({ error: '上傳格式必須是 multipart/form-data' }, 400);
  }
  const file = form.get('file');
  if (!file || typeof file.arrayBuffer !== 'function') {
    return json({ error: '請附上截圖或影片檔案（欄位名 file）' }, 400);
  }
  const result = await analyzeUploadedFile(
    env,
    rowToItem(row),
    file,
    String(form.get('posterUrl') || '')
  );
  if (result.error) return json({ error: result.error }, result.status || 400);
  return json({ item: result.item });
}

async function uploadNewItem(request, env, fetchImpl, ctx) {
  let form;
  try {
    form = await request.formData();
  } catch {
    return json({ error: '上傳格式必須是 multipart/form-data' }, 400);
  }
  const file = form.get('file');
  if (!file || typeof file.arrayBuffer !== 'function') {
    return json({ error: '請附上截圖或影片檔案（欄位名 file）' }, 400);
  }
  const rawUrl = String(form.get('url') || '');
  let item = null;
  if (rawUrl) {
    const parsed = parsePostUrl(rawUrl);
    if (!parsed.url) return json({ error: '連結格式不正確' }, 400);
    const existing = await env.DB.prepare(
      'SELECT * FROM items WHERE dedupe_key = ?'
    )
      .bind(dedupeKey(parsed.url))
      .first();
    if (existing) {
      item = rowToItem(existing);
    } else {
      const created = await createItem(
        new Request(request.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: parsed.url,
            title: String(form.get('title') || ''),
            collection: CATEGORIES.includes(form.get('collection'))
              ? form.get('collection')
              : '',
            source: 'upload',
            skipEnrich: true
          })
        }),
        env,
        fetchImpl,
        ctx
      );
      const data = await created.json();
      if (!created.ok) return json(data, created.status);
      item = data.item;
    }
  } else {
    const id = crypto.randomUUID();
    const url = `https://saved-post-vault.local/upload/${id}`;
    const now = new Date().toISOString();
    await env.DB.prepare(
      `INSERT INTO items
        (id, url, dedupe_key, platform, author, type, post_id, title, notes,
         tags, collection, status, priority, review_date, source,
         created_at, updated_at, last_reviewed_at,
         preview_url, ai_summary, key_points, transcript, caption,
         fetch_status, analysis_status, media_type, fetch_error, media_urls)
       VALUES (?, ?, ?, 'other', '', '上傳', '', ?, '', '[]', ?, '待看', '中', '', 'upload', ?, ?, '', '', '', '[]', '', '', 'uploaded', 'pending', '', '', '[]')`
    )
      .bind(
        id,
        url,
        `url:${url}`,
        String(form.get('title') || ''),
        CATEGORIES.includes(form.get('collection')) ? form.get('collection') : '',
        now,
        now
      )
      .run();
    item = rowToItem(await loadItemRow(env, id));
  }
  const result = await analyzeUploadedFile(
    env,
    item,
    file,
    String(form.get('posterUrl') || '')
  );
  if (result.error) return json({ error: result.error, item }, result.status || 400);
  return json({ item: result.item }, 201);
}

async function reanalyzeItem(request, env, id, fetchImpl) {
  const row = await loadItemRow(env, id);
  if (!row) return json({ error: '找不到這篇收藏' }, 404);
  let preserveSummary = false;
  try {
    const body = await request.json();
    preserveSummary = Boolean(body && body.preserveSummary);
  } catch {
    /* empty body is fine */
  }
  const item = await enrichAndAnalyzeItem(env, id, fetchImpl, {
    force: !preserveSummary
  });
  return json({ item });
}


/* ---------- one-time pairing code ---------- */

const PAIR_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PAIR_TTL_MS = 30 * 60 * 1000;
const PAIR_MAX_ATTEMPTS = 5;

export function normalizePairCode(raw) {
  return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function generatePairCode() {
  const bytes = new Uint8Array(10);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => PAIR_ALPHABET[b % PAIR_ALPHABET.length]).join('');
}

async function hashPairCode(code) {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(normalizePairCode(code))
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function hashesEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function createPairCode(env) {
  const code = generatePairCode();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + PAIR_TTL_MS).toISOString();
  // Single-row table: replacing it invalidates any previous unused code.
  await env.DB.prepare(
    `INSERT OR REPLACE INTO pairing_codes
       (id, code_hash, expires_at, attempts, used_at, created_at)
     VALUES (1, ?, ?, 0, '', ?)`
  )
    .bind(await hashPairCode(code), expiresAt, now.toISOString())
    .run();
  return json({ code, expiresAt });
}

async function claimPairCode(request, env) {
  const invalid = () =>
    json({ error: '配對碼無效或已過期，請重新取得配對碼' }, 401);
  let body = null;
  try {
    body = await request.json();
  } catch {
    return invalid();
  }
  const code = normalizePairCode(body && body.code);
  if (!code) return invalid();
  const row = await env.DB.prepare(
    'SELECT * FROM pairing_codes WHERE id = 1'
  ).first();
  if (!row || row.used_at) return invalid();
  if (Number(row.attempts || 0) >= PAIR_MAX_ATTEMPTS) return invalid();
  if (new Date(row.expires_at).getTime() <= Date.now()) return invalid();
  if (!hashesEqual(await hashPairCode(code), String(row.code_hash || ''))) {
    await env.DB.prepare(
      'UPDATE pairing_codes SET attempts = attempts + 1 WHERE id = 1'
    ).run();
    return invalid();
  }
  await env.DB.prepare(
    'UPDATE pairing_codes SET used_at = ? WHERE id = 1'
  )
    .bind(new Date().toISOString())
    .run();
  return json({ token: String(env.API_TOKEN), backendUrl: new URL(request.url).origin });
}


/* ---------- session diagnostics (auth, booleans/status only) ---------- */

export function diagnoseHtml(html, url = '') {
  const text = String(html || '');
  const meta = extractMetadataFromHtml(text, url);
  const media = extractMediaFromHtml(text);
  return {
    length: text.length,
    loginWall: isLoginWallHtml(text),
    loggedInMarkers: hasLoggedInMarkers(text),
    hasDsUserId: /ds_user_id/.test(text),
    hasIsLoggedIn: /"is_logged_in"\s*:\s*true/.test(text),
    hasUsernameField: /"username"\s*:/.test(text),
    hasOgTitle: Boolean(metaContent(text, ['og:title'])),
    hasOgDescription: Boolean(metaContent(text, ['og:description'])),
    hasOgImage: Boolean(metaContent(text, ['og:image'])),
    hasCaptionMarker: /caption/.test(text),
    hasPlaintextMarker: /"plaintext"\s*:/.test(text) || /\\"plaintext\\"\s*:/.test(text),
    hasSensitiveMarker:
      /sensitive|敏感內容|受眾|age.?restrict|年齡限制/i.test(text),
    hasCheckpointMarker: /checkpoint|challenge_required|two_factor/i.test(text),
    parsedCaptionLength: meta.caption ? meta.caption.length : 0,
    parsedAuthor: meta.author || '',
    mediaCount: media.length,
    hasPreviewImage: media.some((m) => m.type === 'image')
  };
}

async function diagnoseFetch(target, fetchImpl, headers, timeoutMs) {
  try {
    const { response, chain, finalUrl } = await fetchFollowingRedirects(
      target,
      fetchImpl,
      headers,
      timeoutMs
    );
    const html = await response.text();
    let finalPath = '';
    try {
      const parsed = new URL(finalUrl);
      finalPath = parsed.hostname + parsed.pathname;
    } catch {
      /* ignore */
    }
    const setCookie = response.headers.get('set-cookie') || '';
    return {
      httpStatus: response.status,
      redirectChain: chain,
      finalUrl: finalPath,
      setCookieNames: setCookie
        ? [...setCookie.matchAll(/(?:^|,\s*)([A-Za-z0-9_]+)=/g)].map(
            (m) => m[1]
          )
        : [],
      ...diagnoseHtml(html, target)
    };
  } catch (err) {
    return {
      httpStatus: 0,
      error: 'fetch failed (timeout or network)',
      redirectChain: [],
      finalUrl: '',
      length: 0
    };
  }
}

/*
 * GET /session/check[?url=<post url>] — verify the configured session
 * cookie actually logs the backend in. Reports only status/booleans/
 * lengths; never the cookie value or page HTML.
 */
async function sessionCheck(request, env, fetchImpl) {
  const cookie = normalizeSessionCookie(env.META_SESSION_COOKIE);
  const info = sessionCookieInfo(env.META_SESSION_COOKIE);
  const requested = new URL(request.url).searchParams.get('url') || '';
  let target = 'https://www.threads.com/';
  if (requested) {
    if (!isAllowedPostUrl(requested)) {
      return json(
        { error: 'url 只接受 IG/Threads 貼文連結' },
        400
      );
    }
    target = cleanPostUrl(requested);
  }
  const result = { cookie: info, target, session: null, anonymous: null };
  if (cookie) {
    result.session = await diagnoseFetch(
      target,
      fetchImpl,
      sessionHeaders(target, cookie),
      15000
    );
  }
  result.anonymous = await diagnoseFetch(
    target,
    fetchImpl,
    {
      'User-Agent': BROWSER_UA,
      Accept:
        'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8'
    },
    15000
  );
  return json(result);
}

export async function handleRequest(request, env, fetchImpl = fetch, ctx = null) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';

  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (path === '/health' && request.method === 'GET') {
    return json({
      ok: true,
      service: 'saved-post-vault',
      version: 2,
      ai: Boolean(env.AI),
      imageStore: Boolean(env.IMAGES),
      sessionConfigured: Boolean(
        String(env.META_SESSION_COOKIE || '').trim()
      )
    });
  }
  if (path === '/img') {
    if (url.searchParams.has('id')) {
      return serveStoredImage(request, env, ctx);
    }
    return proxyImage(request, fetchImpl, ctx);
  }
  if (!env.DB) {
    return json(
      { error: '後端尚未綁定 D1 資料庫（DB），請檢查 wrangler 設定' },
      500
    );
  }
  if (!env.API_TOKEN) {
    return json(
      { error: '後端尚未設定 API_TOKEN secret，請先設定後再使用' },
      500
    );
  }
  await ensureSchema(env);
  if (path === '/pair/claim' && request.method === 'POST') {
    return claimPairCode(request, env);
  }
  if (!isAuthorized(request, env)) {
    return json(
      { error: '未授權：需要正確的 Authorization: Bearer <token>' },
      401
    );
  }

  if (path === '/session/check' && request.method === 'GET') {
    return sessionCheck(request, env, fetchImpl);
  }
  if (path === '/pair/create' && request.method === 'POST') {
    return createPairCode(env);
  }
  if (path === '/media/resolve' && request.method === 'POST') {
    return resolveMedia(request, env, fetchImpl);
  }
  if (path === '/items' && request.method === 'GET')
    return listItems(env, fetchImpl, ctx);
  if (path === '/items/repair-stale' && request.method === 'POST')
    return repairStale(request, env, fetchImpl, ctx);
  if (path === '/items/backfill-images' && request.method === 'POST')
    return backfillImagesRoute(request, env, fetchImpl);
  if (path === '/items' && request.method === 'POST')
    return createItem(request, env, fetchImpl, ctx);
  if (path === '/upload' && request.method === 'POST')
    return uploadNewItem(request, env, fetchImpl, ctx);

  if (path === '/items/batch-delete' && request.method === 'POST') {
    return batchDeleteItems(request, env);
  }
  if (path === '/categories' && request.method === 'GET') {
    return getCategories(env);
  }
  if (path === '/categories' && request.method === 'POST') {
    return createCategory(request, env);
  }
  const categoryMatch = path.match(/^\/categories\/(.+)$/);
  if (categoryMatch && request.method === 'DELETE') {
    return deleteCategory(env, decodeURIComponent(categoryMatch[1]));
  }
  const actionMatch = path.match(/^\/items\/(.+)\/(reanalyze|upload)$/);
  if (actionMatch && request.method === 'POST') {
    const id = decodeURIComponent(actionMatch[1]);
    if (actionMatch[2] === 'reanalyze')
      return reanalyzeItem(request, env, id, fetchImpl);
    return uploadToItem(request, env, id);
  }
  const itemMatch = path.match(/^\/items\/(.+)$/);
  if (itemMatch) {
    const id = decodeURIComponent(itemMatch[1]);
    if (request.method === 'PUT' || request.method === 'PATCH') {
      return updateItem(request, env, id);
    }
    if (request.method === 'DELETE') return deleteItem(env, id);
  }
  return json({ error: '找不到這個路徑' }, 404);
}

export default {
  fetch(request, env, ctx) {
    return handleRequest(request, env, fetch, ctx);
  }
};
