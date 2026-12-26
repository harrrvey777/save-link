-- KV image usage counter moves from a KV meta key to D1: the KV free
-- tier allows only 1,000 writes/day, and updating meta:usage per
-- image doubled the write cost of storing photos. The Worker also
-- creates this table at startup via ensureSchema() and seeds it once
-- from the legacy KV meta:usage counter (read-only).
CREATE TABLE IF NOT EXISTS kv_image_usage (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  bytes      INTEGER NOT NULL DEFAULT 0,
  count      INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT ''
);
