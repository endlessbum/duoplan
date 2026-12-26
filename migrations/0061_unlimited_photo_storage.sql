-- Unlimited attachment storage: remove the product-level five-photo limit.
-- The application no longer caps the number of attachments; the old trigger
-- is dropped so existing databases accept more photos per memory.
DROP TRIGGER IF EXISTS photos_memory_limit_before_insert;
