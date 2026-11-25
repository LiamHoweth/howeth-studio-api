-- Install-bound account sessions (docs/ELEVENWARD_SESSIONS.md "Install-bound sessions").
--
-- On iOS a Keychain token survives app deletion; the app sandbox does not. A client that sends
-- x-elevenward-install (a random ID it keeps in its sandbox) when it signs in gets a session bound to the
-- SHA-256 of that ID. A later request that presents the token with a different or missing install ID is a
-- reinstall (or a copied token): the server revokes that session and answers 401, so it can never resume.
--
-- Additive and nullable: every existing session (including 1.0-era token-only sessions) stays unbound and
-- keeps today's rules. No row is rewritten.
ALTER TABLE elevenward.sessions
  ADD COLUMN IF NOT EXISTS install_id_hash text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'elevenward_sessions_install_id_hash_format'
      AND conrelid = 'elevenward.sessions'::regclass
  ) THEN
    ALTER TABLE elevenward.sessions
      ADD CONSTRAINT elevenward_sessions_install_id_hash_format
      CHECK (install_id_hash IS NULL OR install_id_hash ~ '^[0-9a-f]{64}$');
  END IF;
END $$;
