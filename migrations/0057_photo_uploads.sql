-- Temporary resumable photo uploads for Telegram Serverless.
CREATE TABLE IF NOT EXISTS photo_uploads (
  id TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL,
  pair_id INTEGER NOT NULL,
  entity_type TEXT NOT NULL DEFAULT 'memory',
  entity_id INTEGER NOT NULL,
  filename TEXT NOT NULL,
  extension TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  chunk_size INTEGER NOT NULL,
  total_chunks INTEGER NOT NULL,
  sha256 TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_photo_uploads_expires ON photo_uploads(expires_at);
CREATE TABLE IF NOT EXISTS photo_upload_chunks (
  upload_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL,
  size INTEGER NOT NULL,
  data BLOB NOT NULL,
  PRIMARY KEY (upload_id, chunk_index)
);
