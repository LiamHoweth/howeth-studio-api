// Single source of truth for Elevenward retention. Every table in the
// `elevenward` schema, plus Elevenward rows in the shared feedback inbox, must have
// an entry (scripts/verifyElevenwardDataLifecycle.js checks the live catalog).
// Periods are documented engineering defaults pending owner and legal sign-off;
// docs/ELEVENWARD_DATA_LIFECYCLE.md mirrors this table and a unit test keeps the two
// aligned. `policy` names the published privacy-policy section that covers it.

export const RETENTION_SIGNOFF = "documented default, pending owner/legal sign-off";

export const RETENTION_POLICY = Object.freeze([
  // Account-owned durable data: kept while the account exists, removed by deletion cascade.
  { id: "accounts", table: "elevenward.accounts", period: "until account deletion", policy: "Optional accounts; Retention and deletion", purge: null },
  { id: "auth_identities", table: "elevenward.auth_identities", period: "until account deletion (Apple token revoked afterwards, see provider_revocation_jobs)", policy: "Optional accounts; Retention and deletion", purge: null },
  { id: "career_slots", table: "elevenward.career_slots", period: "until slot or account deletion", policy: "Optional accounts; Retention and deletion", purge: null },
  { id: "franchise_slots", table: "elevenward.franchise_slots", period: "until slot or account deletion", policy: "Optional accounts; Retention and deletion", purge: null },
  { id: "career_archives", table: "elevenward.career_archives", period: "until archive or account deletion", policy: "Optional accounts; Retention and deletion", purge: null },
  { id: "leaderboard_submissions", table: "elevenward.leaderboard_submissions", period: "while the career is synced and sharing is on; removed on account deletion", policy: "Public leaderboards", purge: null },
  { id: "entitlements", table: "elevenward.entitlements", period: "until account deletion (storefront keeps its own transaction records)", policy: "Purchases; Retention and deletion", purge: null },
  { id: "analytics_consents", table: "elevenward.analytics_consents", period: "until account deletion (proof of the consent choice)", policy: "Analytics; Retention and deletion", purge: null },
  { id: "friend_blocks", table: "elevenward.friend_blocks", period: "until unblocked or account deletion", policy: "Optional accounts (friends)", purge: null },
  { id: "content_releases", table: "elevenward.content_releases", period: "indefinite: no personal data; old content pins must stay executable", policy: "not personal data", purge: null },
  { id: "weekly_challenges", table: "elevenward.weekly_challenges", period: "indefinite: no personal data; immutable challenge definitions", policy: "not personal data", purge: null },
  { id: "maintenance_runs", table: "elevenward.maintenance_runs", period: "one row per job, overwritten: no personal data", policy: "not personal data", purge: null },
  { id: "staff_users", table: "elevenward.staff_users", period: "while the person has staff access; disabled rows stay to name the actor in the staff audit", policy: "not player data (staff identity)", purge: null },

  // Time-bounded data purged by the scheduled job.
  { id: "sessions", table: "elevenward.sessions", period: "until expiry (90-day sliding) or 30 days after sign-out", policy: "Optional accounts",
    purge: "DELETE FROM elevenward.sessions WHERE expires_at < now() OR revoked_at < now() - interval '30 days'" },
  { id: "idempotency_keys", table: "elevenward.idempotency_keys", period: "7 days", policy: "Optional accounts",
    purge: "DELETE FROM elevenward.idempotency_keys WHERE expires_at < now()" },
  { id: "sync_conflicts", table: "elevenward.sync_conflicts", period: "pending: until resolved or account deletion; resolved: 30 days after resolution", policy: "Optional accounts",
    purge: "DELETE FROM elevenward.sync_conflicts WHERE status = 'resolved' AND resolved_at < now() - interval '30 days'" },
  { id: "franchise_idempotency_keys", table: "elevenward.franchise_idempotency_keys", period: "7 days", policy: "Optional accounts",
    purge: "DELETE FROM elevenward.franchise_idempotency_keys WHERE expires_at < now()" },
  { id: "franchise_conflicts", table: "elevenward.franchise_conflicts", period: "pending: until resolved or account deletion; resolved: 30 days after resolution", policy: "Optional accounts",
    purge: "DELETE FROM elevenward.franchise_conflicts WHERE status = 'resolved' AND resolved_at < now() - interval '30 days'" },
  { id: "analytics_events", table: "elevenward.analytics_events", period: "13 months", policy: "Analytics",
    purge: "DELETE FROM elevenward.analytics_events WHERE occurred_at < now() - interval '13 months'" },
  { id: "deletion_challenges", table: "elevenward.deletion_challenges", period: "until expiry (15 minutes)", policy: "Retention and deletion",
    purge: "DELETE FROM elevenward.deletion_challenges WHERE expires_at < now()" },
  { id: "deletion_audits", table: "elevenward.deletion_audits", period: "24 months (hashed account ID, method and time only)", policy: "Retention and deletion",
    purge: "DELETE FROM elevenward.deletion_audits WHERE completed_at < now() - interval '24 months'" },
  { id: "provider_revocation_jobs", table: "elevenward.provider_revocation_jobs", period: "payload erased on completion or after 30 days of retries; job row 90 days after finishing", policy: "Retention and deletion",
    purge: "DELETE FROM elevenward.provider_revocation_jobs WHERE status <> 'pending' AND finished_at < now() - interval '90 days'" },
  { id: "staff_sessions", table: "elevenward.staff_sessions", period: "12 hours (30-minute idle limit); expired or revoked rows 30 days", policy: "not player data (staff identity)",
    purge: "DELETE FROM elevenward.staff_sessions WHERE expires_at < now() - interval '30 days' OR revoked_at < now() - interval '30 days'" },
  { id: "staff_actions", table: "elevenward.staff_actions", period: "24 months", policy: "not player data (staff audit)",
    purge: "DELETE FROM elevenward.staff_actions WHERE created_at < now() - interval '24 months'" },
  { id: "leaderboard_username_reports", table: "elevenward.leaderboard_username_reports", period: "12 months after the report", policy: "Public leaderboards",
    purge: "DELETE FROM elevenward.leaderboard_username_reports WHERE created_at < now() - interval '12 months'" },
  { id: "friend_invites", table: "elevenward.friend_invites", period: "until expiry (24 hours)", policy: "Optional accounts (friends)",
    purge: "DELETE FROM elevenward.friend_invites WHERE expires_at < now()" },
  { id: "friendships", table: "elevenward.friendships", period: "accepted: until removed or account deletion; rejected: 30 days; unanswered: 90 days", policy: "Optional accounts (friends)",
    purge: "DELETE FROM elevenward.friendships WHERE (status = 'rejected' AND updated_at < now() - interval '30 days') OR (status = 'pending' AND created_at < now() - interval '90 days')" },
  { id: "challenge_attempts", table: "elevenward.challenge_attempts", period: "submitted: until account deletion; unsubmitted: 30 days after the challenge ends", policy: "Public leaderboards",
    purge: "DELETE FROM elevenward.challenge_attempts t USING elevenward.weekly_challenges c WHERE t.challenge_id = c.id AND t.status = 'enrolled' AND c.ends_at < now() - interval '30 days'" },
  { id: "webhook_receipts", table: "elevenward.webhook_receipts", period: "13 months (event ID, type and checksum only)", policy: "Purchases",
    purge: "DELETE FROM elevenward.webhook_receipts WHERE received_at < now() - interval '13 months'" },
  { id: "revenuecat_pending_events", table: "elevenward.revenuecat_pending_events", period: "13 months unless linked to an account sooner", policy: "Purchases",
    purge: "DELETE FROM elevenward.revenuecat_pending_events WHERE received_at < now() - interval '13 months'" },
  { id: "webhook_failures", table: "elevenward.webhook_failures", period: "90 days (failure category only)", policy: "Purchases",
    purge: "DELETE FROM elevenward.webhook_failures WHERE created_at < now() - interval '90 days'" },

  // PvP uses its own injected clock in the relay maintenance path.
  { id: "pvp_profiles", table: "elevenward.pvp_profiles", period: "until account deletion", policy: "Online play and moderation (pending publication)", purge: null },
  { id: "pvp_seasons", table: "elevenward.pvp_seasons", period: "indefinite for historical season rules", policy: "Online play and moderation (pending publication)", purge: null },
  { id: "pvp_ratings", table: "elevenward.pvp_ratings", period: "until account deletion", policy: "Online play and moderation (pending publication)", purge: null },
  { id: "pvp_matches", table: "elevenward.pvp_matches", period: "history retained with deleted participants cleared", policy: "Online play and moderation (pending publication)", purge: null },
  { id: "pvp_active", table: "elevenward.pvp_active", period: "until the match ends or account deletion", policy: "Online play and moderation (pending publication)", purge: null },
  { id: "pvp_used_tickets", table: "elevenward.pvp_used_tickets", period: "90 days after use", policy: "Online play and moderation (pending publication)", purge: null,
    pvpPurge: "DELETE FROM elevenward.pvp_used_tickets WHERE consumed_at<$1::timestamptz-interval '90 days'" },
  { id: "pvp_match_reports", table: "elevenward.pvp_match_reports", period: "90 days after receipt; player reports also removed on account deletion", policy: "Online play and moderation (pending publication)", purge: null,
    pvpPurge: "DELETE FROM elevenward.pvp_match_reports WHERE received_at<$1::timestamptz-interval '90 days'" },
  { id: "pvp_rating_changes", table: "elevenward.pvp_rating_changes", period: "until account deletion", policy: "Online play and moderation (pending publication)", purge: null },
  { id: "pvp_invites", table: "elevenward.pvp_invites", period: "until expiry or account deletion", policy: "Online play and moderation (pending publication)", purge: null,
    pvpPurge: "DELETE FROM elevenward.pvp_invites WHERE expires_at<=$1" },
  { id: "pvp_leaves", table: "elevenward.pvp_leaves", period: "30 days or account deletion", policy: "Online play and moderation (pending publication)", purge: null,
    pvpPurge: "DELETE FROM elevenward.pvp_leaves WHERE created_at<$1::timestamptz-interval '30 days'" },
  { id: "pvp_reports", table: "elevenward.pvp_reports", period: "open until resolved; resolved purged when report age exceeds 12 months; removed on account deletion", policy: "Online play and moderation (pending publication)", purge: null,
    pvpPurge: "DELETE FROM elevenward.pvp_reports WHERE status<>'open' AND created_at<$1::timestamptz-interval '12 months'" },
  { id: "pvp_sanctions", table: "elevenward.pvp_sanctions", period: "until account deletion", policy: "Online play and moderation (pending publication)", purge: null },

  // Shared studio inbox: purged by database.purgeExpiredData() (every product while it runs as the owner; only
  // other products' rows as studio_app, migration 019), and its Elevenward rows by this job through
  // elevenward.feedback_expired. A player's erasure request blanks one ticket earlier (POST
  // /admin/feedback/:id/erasure).
  { id: "feedback_submissions", table: "public.feedback_submissions", period: "12 months (no account link; optional contact email)", policy: "Contact / support (not yet stated in the Elevenward policy)",
    purge: null, purgedBy: "shared database.purgeExpiredData: DELETE FROM feedback_submissions WHERE created_at < now() - interval '12 months'; Elevenward rows also by feedback_expired below" },
  { id: "feedback_expired", table: "elevenward.feedback_expired", period: "12 months (the Elevenward rows of public.feedback_submissions)", policy: "Contact / support (not yet stated in the Elevenward policy)",
    purge: "DELETE FROM elevenward.feedback_expired WHERE created_at < now() - interval '12 months'" }
]);

export const RETENTION_PURGES = RETENTION_POLICY.filter((entry) => entry.purge);

export const PVP_RETENTION_PURGES = RETENTION_POLICY.filter((entry) => entry.pvpPurge);
