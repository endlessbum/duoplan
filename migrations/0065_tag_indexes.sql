CREATE INDEX IF NOT EXISTS idx_task_tags_task ON task_tags(task_id);
CREATE INDEX IF NOT EXISTS idx_task_tags_tag ON task_tags(tag_id);
CREATE INDEX IF NOT EXISTS idx_date_tags_date ON date_tags(date_id);
CREATE INDEX IF NOT EXISTS idx_date_tags_tag ON date_tags(tag_id);
CREATE INDEX IF NOT EXISTS idx_memory_tags_memory ON memory_tags(memory_id);
CREATE INDEX IF NOT EXISTS idx_memory_tags_tag ON memory_tags(tag_id);
CREATE INDEX IF NOT EXISTS idx_memories_pair_day ON memories(pair_id, day, id);
CREATE INDEX IF NOT EXISTS idx_memory_attachments_owner ON memory_attachments(pair_id, memory_id);
