-- PD-PHOTOS-006: idempotent upload completion and DB-level memory photo limit.
CREATE TABLE IF NOT EXISTS photos (id INTEGER PRIMARY KEY AUTOINCREMENT,pair_id INTEGER NOT NULL,owner_id INTEGER NOT NULL,entity_type TEXT NOT NULL DEFAULT 'memory',entity_id INTEGER NOT NULL,filename TEXT NOT NULL,extension TEXT NOT NULL,mime_type TEXT NOT NULL,size INTEGER NOT NULL,sha256 TEXT NOT NULL,data BLOB NOT NULL,operation_id TEXT,created_at INTEGER NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS idx_photos_operation ON photos(pair_id,operation_id) WHERE operation_id IS NOT NULL;

ALTER TABLE photo_uploads ADD COLUMN operation_id TEXT;
ALTER TABLE photo_uploads ADD COLUMN status TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE photo_uploads ADD COLUMN result_photo_id INTEGER;
ALTER TABLE photo_uploads ADD COLUMN result_json TEXT;
ALTER TABLE photo_uploads ADD COLUMN started_at INTEGER;
ALTER TABLE photo_uploads ADD COLUMN completed_at INTEGER;

CREATE TRIGGER IF NOT EXISTS photos_memory_limit_before_insert
BEFORE INSERT ON photos
WHEN NEW.entity_type='memory' AND (SELECT COUNT(*) FROM photos WHERE entity_type='memory' AND entity_id=NEW.entity_id) >= 5
BEGIN
  SELECT RAISE(ABORT, 'PHOTO_LIMIT_REACHED');
END;
