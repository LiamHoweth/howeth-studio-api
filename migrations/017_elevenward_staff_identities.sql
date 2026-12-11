-- Per-person staff identities (docs/ELEVENWARD_STAFF_IDENTITY.md).
--
-- staff_users: one row per person. Rows are never deleted (they anchor the audit trail); access ends with
-- disabled_at. Passwords are scrypt hashes; TOTP secrets are AES-256-GCM ciphertext under
-- ELEVENWARD_STAFF_SECRET_KEY. totp_last_step blocks code replay.
-- staff_sessions: only SHA-256 hashes of the session token and the CSRF token are stored.
-- staff_actions gains actor_staff_id, so an audit row names the person; rows written through the shared
-- break-glass credential keep actor_staff_id NULL. Existing audit rows are not rewritten.
-- Grants for elevenward_app come from migration 016's default privileges.

CREATE TABLE IF NOT EXISTS elevenward.staff_users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 254 AND email ~ '^[^[:space:]@]+@[^[:space:]@]+$'),
  role text NOT NULL CHECK (role IN ('viewer', 'operator', 'admin')),
  password_hash text NOT NULL CHECK (password_hash LIKE 'scrypt$%'),
  totp_secret_ciphertext text,
  totp_confirmed_at timestamptz,
  totp_last_step bigint,
  failed_sign_ins integer NOT NULL DEFAULT 0 CHECK (failed_sign_ins >= 0),
  locked_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  disabled_at timestamptz
);

CREATE TABLE IF NOT EXISTS elevenward.staff_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  staff_user_id uuid NOT NULL REFERENCES elevenward.staff_users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  csrf_hash text NOT NULL CHECK (csrf_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);

CREATE INDEX IF NOT EXISTS elevenward_staff_sessions_user_idx ON elevenward.staff_sessions (staff_user_id);
CREATE INDEX IF NOT EXISTS elevenward_staff_sessions_expiry_idx ON elevenward.staff_sessions (expires_at);

ALTER TABLE elevenward.staff_actions
  ADD COLUMN IF NOT EXISTS actor_staff_id uuid REFERENCES elevenward.staff_users(id) ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS elevenward_staff_actions_actor_idx
  ON elevenward.staff_actions (actor_staff_id, created_at DESC) WHERE actor_staff_id IS NOT NULL;

-- Widen the audit vocabulary: moderation and staff-account events are audited too.
ALTER TABLE elevenward.staff_actions DROP CONSTRAINT IF EXISTS staff_actions_action_check;
ALTER TABLE elevenward.staff_actions ADD CONSTRAINT staff_actions_action_check CHECK (action IN (
  'content_release_created', 'content_release_published', 'content_release_rollback',
  'username_report_resolved',
  'staff_signed_in', 'staff_signed_out', 'staff_sign_in_failed',
  'staff_created', 'staff_role_changed', 'staff_disabled', 'staff_enabled', 'staff_mfa_reset'
));
ALTER TABLE elevenward.staff_actions DROP CONSTRAINT IF EXISTS staff_actions_resource_type_check;
ALTER TABLE elevenward.staff_actions ADD CONSTRAINT staff_actions_resource_type_check CHECK (
  resource_type IN ('content_release', 'username_report', 'staff_user')
);
