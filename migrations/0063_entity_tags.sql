-- Tags for tasks, dates and memories, scoped to a pair.
CREATE TABLE IF NOT EXISTS tags (id INTEGER PRIMARY KEY AUTOINCREMENT,pair_id INTEGER NOT NULL,label TEXT NOT NULL,label_norm TEXT NOT NULL,created_by INTEGER NOT NULL,created_at INTEGER NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tags_pair_norm ON tags(pair_id,label_norm);
CREATE TABLE IF NOT EXISTS task_tags (task_id INTEGER NOT NULL,tag_id INTEGER NOT NULL,pair_id INTEGER NOT NULL,PRIMARY KEY (task_id,tag_id));
CREATE TABLE IF NOT EXISTS date_tags (date_id INTEGER NOT NULL,tag_id INTEGER NOT NULL,pair_id INTEGER NOT NULL,PRIMARY KEY (date_id,tag_id));
CREATE TABLE IF NOT EXISTS memory_tags (memory_id INTEGER NOT NULL,tag_id INTEGER NOT NULL,pair_id INTEGER NOT NULL,PRIMARY KEY (memory_id,tag_id));
