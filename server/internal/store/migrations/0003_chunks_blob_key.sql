-- 0003_chunks_blob_key: index chunks by blob key, so the maintenance
-- runner's orphaned-blob sweep can ask which blob files still have a row
-- without scanning chunks once per batch. An index only, so an older binary
-- (whose migration runner skips versions it does not know) still starts on
-- this schema.

CREATE INDEX chunks_blob_key ON chunks (blob_key);
