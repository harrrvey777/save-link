-- Saved Post Vault — D1 schema (v2, free Albo-style upgrade).
-- Apply with:  npx wrangler d1 execute saved-post-vault --remote --file=./schema.sql
-- Existing databases: run worker/migrations/0002_ai_fields.sql instead,
-- or just deploy the new Worker — it adds missing columns at startup.

CREATE TABLE IF NOT EXISTS items (
  id               TEXT PRIMARY KEY,
  url              TEXT NOT NULL,
  dedupe_key       TEXT NOT NULL UNIQUE,
  platform         TEXT NOT NULL DEFAULT 'other',
  author           TEXT NOT NULL DEFAULT '',
  type             TEXT NOT NULL DEFAULT '',
  post_id          TEXT NOT NULL DEFAULT '',
  title            TEXT NOT NULL DEFAULT '',
  notes            TEXT NOT NULL DEFAULT '',
  tags             TEXT NOT NULL DEFAULT '[]',
  collection       TEXT NOT NULL DEFAULT '',
  status           TEXT NOT NULL DEFAULT '待看',
  priority         TEXT NOT NULL DEFAULT '中',
  review_date      TEXT NOT NULL DEFAULT '',
  source           TEXT NOT NULL DEFAULT '',
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  last_reviewed_at TEXT NOT NULL DEFAULT '',
  preview_url      TEXT NOT NULL DEFAULT '',
  ai_summary       TEXT NOT NULL DEFAULT '',
  key_points       TEXT NOT NULL DEFAULT '[]',
  transcript       TEXT NOT NULL DEFAULT '',
  caption          TEXT NOT NULL DEFAULT '',
  fetch_status     TEXT NOT NULL DEFAULT 'pending',
  analysis_status  TEXT NOT NULL DEFAULT 'pending',
  media_type       TEXT NOT NULL DEFAULT '',
  fetch_error      TEXT NOT NULL DEFAULT '',
  media_urls       TEXT NOT NULL DEFAULT '[]',
  enrich_started_at TEXT NOT NULL DEFAULT '',
  preview_img      TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS custom_categories (
  name       TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);

-- KV image usage counter. Kept in D1 (not a KV meta key) because the
-- KV free tier allows only 1,000 writes/day; updated once per enrich
-- batch. Seeded from the legacy KV meta:usage counter on first use.
CREATE TABLE IF NOT EXISTS kv_image_usage (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  bytes      INTEGER NOT NULL DEFAULT 0,
  count      INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_items_created_at ON items (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_items_status ON items (status);
