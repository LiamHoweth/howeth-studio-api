-- Franchise cloud saves (contract elevenward-franchise-sync/1, docs/ELEVENWARD_FRANCHISE_SYNC.md).
--
-- Franchise is its own namespace inside the existing account service: separate slot, conflict and
-- idempotency tables, so equal slot indexes and request IDs can never collide with Career saves. Career tables
-- and rows are untouched.
--
-- The snapshot is stored as the exact UTF-8 text the Unity core wrote (FranchiseSnapshot.Encode()), never as
-- jsonb, because jsonb reorders keys and the App only opens canonical bytes. snapshot_sha256 is the SHA-256 of
-- that text, the same value FranchiseSaveStore records in its local envelope. revision is the cloud CAS revision;
-- snapshot_revision, season and week are the save's own counters and are never merged or rewritten.
--
-- content_pin is the content binding the uploading installation claimed (from a .4 snapshot's own pin, or from
-- its verified local origin). It is provenance metadata only, never attestation: see the provenance policy.
CREATE TABLE IF NOT EXISTS elevenward.franchise_slots (
  account_id uuid NOT NULL REFERENCES elevenward.accounts(id) ON DELETE CASCADE,
  slot_index smallint NOT NULL CHECK (slot_index BETWEEN 0 AND 4),
  franchise_id text NOT NULL CHECK (franchise_id ~ '^[A-Za-z0-9._:#-]{1,64}$'),
  schema_version integer NOT NULL CHECK (schema_version = 1),
  rules_version text NOT NULL CHECK (
    rules_version IN ('franchise.2026.1', 'franchise.2026.2', 'franchise.2026.3', 'franchise.2026.4')
  ),
  snapshot_revision integer NOT NULL CHECK (snapshot_revision >= 0),
  season integer NOT NULL CHECK (season >= 1),
  week smallint NOT NULL CHECK (week BETWEEN 1 AND 18),
  season_complete boolean NOT NULL,
  club_id text NOT NULL CHECK (char_length(club_id) BETWEEN 1 AND 96),
  snapshot_source text NOT NULL CHECK (octet_length(snapshot_source) <= 2097152),
  snapshot_sha256 text NOT NULL CHECK (snapshot_sha256 ~ '^[a-f0-9]{64}$'),
  content_pin jsonb,
  pin_source text CHECK (pin_source IN ('snapshot', 'device_origin')),
  revision bigint NOT NULL CHECK (revision >= 1),
  client_updated_at timestamptz NOT NULL,
  server_updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, slot_index),
  CONSTRAINT franchise_slots_account_franchise_key UNIQUE (account_id, franchise_id),
  CONSTRAINT franchise_slots_pin_pair CHECK ((content_pin IS NULL) = (pin_source IS NULL))
);

-- At most one pending conflict per Franchise slot. A NULL local_source is a deletion the client asked for.
CREATE TABLE IF NOT EXISTS elevenward.franchise_conflicts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES elevenward.accounts(id) ON DELETE CASCADE,
  slot_index smallint NOT NULL CHECK (slot_index BETWEEN 0 AND 4),
  base_revision bigint NOT NULL CHECK (base_revision >= 0),
  remote_revision bigint NOT NULL CHECK (remote_revision >= 0),
  -- *_meta: the indexed summary of each side (IDs, rules, counters, claimed pin), so refusals and summaries never
  -- re-parse snapshot text.
  local_source text CHECK (local_source IS NULL OR octet_length(local_source) <= 2097152),
  local_sha256 text CHECK (local_sha256 IS NULL OR local_sha256 ~ '^[a-f0-9]{64}$'),
  local_meta jsonb,
  local_client_updated_at timestamptz,
  remote_source text CHECK (remote_source IS NULL OR octet_length(remote_source) <= 2097152),
  remote_sha256 text CHECK (remote_sha256 IS NULL OR remote_sha256 ~ '^[a-f0-9]{64}$'),
  remote_meta jsonb,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'resolved')),
  resolution text CHECK (resolution IN ('local', 'remote')),
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  CONSTRAINT franchise_conflicts_local_pair CHECK (
    (local_source IS NULL) = (local_sha256 IS NULL) AND (local_source IS NULL) = (local_meta IS NULL) AND
    (local_source IS NULL) = (local_client_updated_at IS NULL)
  ),
  CONSTRAINT franchise_conflicts_remote_pair CHECK (
    (remote_source IS NULL) = (remote_sha256 IS NULL) AND (remote_source IS NULL) = (remote_meta IS NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS elevenward_one_pending_franchise_conflict_idx
  ON elevenward.franchise_conflicts (account_id, slot_index) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS elevenward_franchise_conflicts_resolved_idx
  ON elevenward.franchise_conflicts (resolved_at) WHERE status = 'resolved';

-- Franchise write receipts. Response bodies hold summaries only, never snapshot text.
CREATE TABLE IF NOT EXISTS elevenward.franchise_idempotency_keys (
  account_id uuid NOT NULL REFERENCES elevenward.accounts(id) ON DELETE CASCADE,
  idempotency_key uuid NOT NULL,
  request_hash text NOT NULL,
  response_status integer NOT NULL,
  response_body jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '7 days',
  PRIMARY KEY (account_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS elevenward_franchise_idempotency_expiry_idx
  ON elevenward.franchise_idempotency_keys (expires_at);
