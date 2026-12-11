-- Content signing key IDs (key rotation). Releases signed before this
-- migration keep key_id NULL and stay unkeyed: clients verify them with the
-- original pinned public key. Never backfill or rewrite existing rows.
ALTER TABLE elevenward.content_releases
  ADD COLUMN IF NOT EXISTS key_id text
    CONSTRAINT elevenward_content_releases_key_id_format
    CHECK (key_id IS NULL OR key_id ~ '^[A-Za-z0-9._-]{1,64}$');
