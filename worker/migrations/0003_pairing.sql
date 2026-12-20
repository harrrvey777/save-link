-- One-time pairing codes (single active code, hash only).
CREATE TABLE IF NOT EXISTS pairing_codes (
  id INTEGER PRIMARY KEY,
  code_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  used_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
