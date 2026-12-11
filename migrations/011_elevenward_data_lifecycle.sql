-- RevenueCat webhook outcomes, event ordering and purchasers not yet linked to an account.
ALTER TABLE elevenward.webhook_receipts ADD COLUMN IF NOT EXISTS outcome text;
ALTER TABLE elevenward.entitlements ADD COLUMN IF NOT EXISTS last_event_at timestamptz;

-- Entitlement changes for RevenueCat customers (for example anonymous guest
-- purchasers) that do not resolve to an Elevenward account yet. They are applied
-- when a later event or TRANSFER links one of these app user IDs to an account.
CREATE TABLE IF NOT EXISTS elevenward.revenuecat_pending_events (
  event_id text PRIMARY KEY,
  app_user_ids text[] NOT NULL CHECK (cardinality(app_user_ids) BETWEEN 1 AND 100),
  entitlement_id text NOT NULL,
  product_id text NOT NULL,
  source_store text NOT NULL CHECK (source_store IN ('app_store', 'play_store', 'promotional')),
  transaction_id text NOT NULL,
  state text NOT NULL CHECK (state IN ('active', 'refunded', 'revoked', 'expired')),
  purchased_at timestamptz,
  event_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS elevenward_revenuecat_pending_ids_idx
  ON elevenward.revenuecat_pending_events USING gin (app_user_ids);
CREATE INDEX IF NOT EXISTS elevenward_revenuecat_pending_received_idx
  ON elevenward.revenuecat_pending_events (received_at);

-- Bounded failure categories only: no payloads, tokens or customer identifiers.
CREATE TABLE IF NOT EXISTS elevenward.webhook_failures (
  id bigserial PRIMARY KEY,
  event_id text,
  event_type text,
  reason text NOT NULL CHECK (reason ~ '^[a-z_]{1,64}$'),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS elevenward_webhook_failures_created_idx
  ON elevenward.webhook_failures (created_at DESC);

-- Durable best-effort provider revocation after account deletion. The payload
-- (encrypted Apple refresh token or RevenueCat app user ID) is erased as soon as
-- the job completes or is abandoned.
CREATE TABLE IF NOT EXISTS elevenward.provider_revocation_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  deletion_audit_id uuid REFERENCES elevenward.deletion_audits(id) ON DELETE SET NULL,
  kind text NOT NULL CHECK (kind IN ('apple_refresh_token', 'revenuecat_customer')),
  payload text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'abandoned')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error text CHECK (last_error ~ '^[a-z0-9_]{1,64}$'),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  CHECK ((status = 'pending') = (payload IS NOT NULL)),
  CHECK ((status = 'pending') = (finished_at IS NULL))
);
CREATE INDEX IF NOT EXISTS elevenward_revocation_jobs_due_idx
  ON elevenward.provider_revocation_jobs (next_attempt_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS elevenward_revocation_jobs_finished_idx
  ON elevenward.provider_revocation_jobs (finished_at) WHERE status <> 'pending';

-- Evidence that scheduled maintenance actually runs in each environment.
CREATE TABLE IF NOT EXISTS elevenward.maintenance_runs (
  job text PRIMARY KEY CHECK (job ~ '^[a-z_]{1,64}$'),
  last_started_at timestamptz,
  last_finished_at timestamptz,
  last_ok boolean,
  last_counts jsonb NOT NULL DEFAULT '{}'::jsonb
);
