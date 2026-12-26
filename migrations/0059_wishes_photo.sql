-- PD-PHOTOS-002: фотография желания хранится в photos (entity_type='wish').
ALTER TABLE wishes ADD COLUMN photo_id INTEGER;

CREATE TRIGGER IF NOT EXISTS wishes_after_delete_cleanup
AFTER DELETE ON wishes
BEGIN
  DELETE FROM photo_data_chunks WHERE photo_id IN (SELECT id FROM photos WHERE entity_type='wish' AND entity_id=OLD.id);
  DELETE FROM photos WHERE entity_type='wish' AND entity_id=OLD.id;
END;
