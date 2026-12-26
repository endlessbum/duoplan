-- Binary chunks for originals larger than the SDK single-value limit.
CREATE TABLE IF NOT EXISTS photo_data_chunks (
  photo_id INTEGER NOT NULL,
  chunk_index INTEGER NOT NULL,
  size INTEGER NOT NULL,
  data BLOB NOT NULL,
  PRIMARY KEY (photo_id, chunk_index)
);
