-- Transport state lives separately from career, purchased progression, and public boards.
CREATE TABLE elevenward.pvp_profiles (
  account_id uuid PRIMARY KEY REFERENCES elevenward.accounts(id) ON DELETE CASCADE,
  age_band text NOT NULL DEFAULT 'unknown' CHECK (age_band IN ('unknown','under13','13to17','18plus')),
  pvp_allowed boolean NOT NULL DEFAULT false,
  display_kind text NOT NULL DEFAULT 'generated' CHECK (display_kind IN ('generated','alias')),
  generated_name text NOT NULL,
  cooldown_until timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (age_band <> 'under13' OR display_kind = 'generated')
);

CREATE TABLE elevenward.pvp_seasons (
  id text PRIMARY KEY,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  online_rules jsonb NOT NULL,
  rules_hash text NOT NULL CHECK (rules_hash ~ '^[a-f0-9]{64}$'),
  status text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','active','closed')),
  CHECK (ends_at > starts_at)
);

CREATE TABLE elevenward.pvp_ratings (
  account_id uuid NOT NULL REFERENCES elevenward.accounts(id) ON DELETE CASCADE,
  season_id text NOT NULL REFERENCES elevenward.pvp_seasons(id),
  pool text NOT NULL CHECK (pool IN ('quick','ranked')),
  rating double precision NOT NULL DEFAULT 1500,
  rd double precision NOT NULL DEFAULT 350,
  volatility double precision NOT NULL DEFAULT 0.06,
  games integer NOT NULL DEFAULT 0,
  wins integer NOT NULL DEFAULT 0,
  draws integer NOT NULL DEFAULT 0,
  losses integer NOT NULL DEFAULT 0,
  last_played_at timestamptz,
  PRIMARY KEY (account_id,season_id,pool)
);

CREATE TABLE elevenward.pvp_matches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  creation_request_id uuid NOT NULL UNIQUE,
  mode text NOT NULL CHECK (mode IN ('friendly','quick','ranked')),
  season_id text NOT NULL REFERENCES elevenward.pvp_seasons(id),
  region text NOT NULL,
  compat_key text NOT NULL,
  seed bigint NOT NULL,
  rules_hash text NOT NULL CHECK (rules_hash ~ '^[a-f0-9]{64}$'),
  online_rules jsonb NOT NULL,
  home_account_id uuid REFERENCES elevenward.accounts(id) ON DELETE SET NULL,
  away_account_id uuid REFERENCES elevenward.accounts(id) ON DELETE SET NULL,
  host_seat text NOT NULL CHECK (host_seat IN ('home','away','server')),
  invite_id uuid,
  status text NOT NULL DEFAULT 'starting' CHECK (status IN ('starting','live','finalized','void')),
  home_score smallint CHECK (home_score BETWEEN 0 AND 99),
  away_score smallint CHECK (away_score BETWEEN 0 AND 99),
  outcome text CHECK (outcome IN ('home','away','draw','void')),
  end_reason text CHECK (end_reason IN ('fulltime','forfeit_home','forfeit_away','abandoned','relay_lost','no_start')),
  event_hash text,
  integrity_flags text[] NOT NULL DEFAULT '{}',
  observer_checkpoint jsonb CHECK (octet_length(observer_checkpoint::text) <= 2048),
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  ended_at timestamptz,
  finalized_at timestamptz,
  CHECK (home_account_id <> away_account_id),
  CHECK ((mode = 'friendly') = (invite_id IS NOT NULL))
);
CREATE INDEX elevenward_pvp_matches_live_idx ON elevenward.pvp_matches(status,created_at)
  WHERE status IN ('starting','live');
CREATE INDEX elevenward_pvp_matches_home_idx ON elevenward.pvp_matches(home_account_id,created_at DESC);
CREATE INDEX elevenward_pvp_matches_away_idx ON elevenward.pvp_matches(away_account_id,created_at DESC);
CREATE UNIQUE INDEX elevenward_pvp_matches_invite_idx ON elevenward.pvp_matches(invite_id) WHERE invite_id IS NOT NULL;

-- The account key is the cross-instance double-match guard. The seat-local
-- epoch survives relay restarts and is advanced with a compare-and-set.
CREATE TABLE elevenward.pvp_active (
  account_id uuid PRIMARY KEY REFERENCES elevenward.accounts(id) ON DELETE CASCADE,
  match_id uuid NOT NULL REFERENCES elevenward.pvp_matches(id) ON DELETE CASCADE,
  resume_epoch integer NOT NULL DEFAULT 0 CHECK (resume_epoch >= 0),
  resume_request_id uuid
);
CREATE INDEX elevenward_pvp_active_match_idx ON elevenward.pvp_active(match_id);

-- Signed ticket IDs are random and contain no account data. Idempotent match
-- creation is keyed separately so another relay cannot replay a consumed ticket.
CREATE TABLE elevenward.pvp_used_tickets (
  jti uuid PRIMARY KEY,
  match_id uuid NOT NULL REFERENCES elevenward.pvp_matches(id) ON DELETE CASCADE,
  consumed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX elevenward_pvp_used_tickets_consumed_idx ON elevenward.pvp_used_tickets(consumed_at);

CREATE TABLE elevenward.pvp_match_reports (
  match_id uuid NOT NULL REFERENCES elevenward.pvp_matches(id) ON DELETE CASCADE,
  reporter text NOT NULL CHECK (reporter IN ('home','away','relay')),
  reporter_account_id uuid REFERENCES elevenward.accounts(id) ON DELETE CASCADE,
  report jsonb NOT NULL CHECK (octet_length(report::text) <= 16384),
  report_hash text NOT NULL CHECK (report_hash ~ '^[a-f0-9]{64}$'),
  received_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((reporter = 'relay') = (reporter_account_id IS NULL)),
  PRIMARY KEY (match_id,reporter)
);
CREATE INDEX elevenward_pvp_match_reports_time_idx ON elevenward.pvp_match_reports(received_at);

CREATE TABLE elevenward.pvp_rating_changes (
  match_id uuid NOT NULL REFERENCES elevenward.pvp_matches(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES elevenward.accounts(id) ON DELETE CASCADE,
  pool text NOT NULL CHECK (pool IN ('quick','ranked')),
  before jsonb NOT NULL,
  after jsonb NOT NULL,
  PRIMARY KEY (match_id,account_id)
);

CREATE TABLE elevenward.pvp_invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  from_account_id uuid NOT NULL REFERENCES elevenward.accounts(id) ON DELETE CASCADE,
  to_account_id uuid NOT NULL REFERENCES elevenward.accounts(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','declined','cancelled','expired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  CHECK (from_account_id <> to_account_id)
);
CREATE UNIQUE INDEX elevenward_pvp_invite_pending_idx ON elevenward.pvp_invites(
  LEAST(from_account_id,to_account_id),GREATEST(from_account_id,to_account_id)) WHERE status = 'pending';
CREATE INDEX elevenward_pvp_invite_inbox_idx ON elevenward.pvp_invites(to_account_id,expires_at);
CREATE INDEX elevenward_pvp_invite_outbox_idx ON elevenward.pvp_invites(from_account_id,expires_at);
CREATE INDEX elevenward_pvp_invite_expiry_idx ON elevenward.pvp_invites(expires_at);

CREATE TABLE elevenward.pvp_leaves (
  account_id uuid NOT NULL REFERENCES elevenward.accounts(id) ON DELETE CASCADE,
  match_id uuid NOT NULL REFERENCES elevenward.pvp_matches(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('left','timeout','afk')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id,match_id)
);
CREATE INDEX elevenward_pvp_leaves_account_time_idx ON elevenward.pvp_leaves(account_id,created_at DESC);

CREATE TABLE elevenward.pvp_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reporter_id uuid NOT NULL REFERENCES elevenward.accounts(id) ON DELETE CASCADE,
  reported_id uuid NOT NULL REFERENCES elevenward.accounts(id) ON DELETE CASCADE,
  match_id uuid REFERENCES elevenward.pvp_matches(id) ON DELETE SET NULL,
  reason text NOT NULL CHECK (reason IN ('offensive_name','cheating','unsporting','other')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','actioned','dismissed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (reporter_id <> reported_id),
  UNIQUE (reporter_id,match_id)
);
CREATE INDEX elevenward_pvp_reports_status_idx ON elevenward.pvp_reports(status,created_at DESC);

CREATE TABLE elevenward.pvp_sanctions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES elevenward.accounts(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('ranked_ban','online_ban','name_reset')),
  reason text NOT NULL,
  starts_at timestamptz NOT NULL DEFAULT now(),
  ends_at timestamptz,
  staff_actor_hash text NOT NULL CHECK (staff_actor_hash ~ '^[a-f0-9]{64}$'),
  CHECK (ends_at > starts_at)
);
CREATE INDEX elevenward_pvp_sanctions_account_idx ON elevenward.pvp_sanctions(account_id,kind,starts_at);

CREATE INDEX elevenward_friend_blocks_target_idx ON elevenward.friend_blocks(blocked_account_id,account_id);

ALTER TABLE elevenward.staff_actions DROP CONSTRAINT staff_actions_resource_type_check;
ALTER TABLE elevenward.staff_actions ADD CONSTRAINT staff_actions_resource_type_check
  CHECK (resource_type IN ('content_release','pvp'));
ALTER TABLE elevenward.staff_actions DROP CONSTRAINT staff_actions_action_check;
ALTER TABLE elevenward.staff_actions ADD CONSTRAINT staff_actions_action_check CHECK (action IN (
  'content_release_created','content_release_published','content_release_rollback',
  'pvp_overview_read','pvp_reports_read','pvp_sanction_requested','pvp_sanction_created'
));
