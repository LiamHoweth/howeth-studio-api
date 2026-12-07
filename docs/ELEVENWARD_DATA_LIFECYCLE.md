# Elevenward data lifecycle

Covers RevenueCat webhook processing, account deletion with provider revocation,
and scheduled retention. Code: `src/elevenwardRevenueCat.js`,
`src/elevenwardDeletionWorker.js`, `src/elevenwardRetention.js`,
`src/elevenwardDatabase.js`; schema: `migrations/011_elevenward_data_lifecycle.sql`.

## RevenueCat webhooks

`POST /v1/elevenward/webhooks/revenuecat` (bearer `REVENUECAT_WEBHOOK_SECRET`).
RevenueCat counts only HTTP 200 as delivered and retries anything else about five
times over roughly 80 minutes, reusing the event `id`.

| Event | Server behaviour | HTTP |
| --- | --- | --- |
| `INITIAL_PURCHASE`, `NON_RENEWING_PURCHASE`, `RENEWAL`, `UNCANCELLATION`, `REFUND_REVERSED`, `SUBSCRIPTION_EXTENDED` | entitlement `active` | 200 |
| `CANCELLATION` with `cancel_reason=CUSTOMER_SUPPORT` (refund), legacy `REFUND` | `refunded` | 200 |
| other `CANCELLATION` (permanent products: revocation) | `revoked` | 200 |
| `EXPIRATION` | `expired` | 200 |
| `TRANSFER` | entitlements of accounts in `transferred_from` move to the first account in `transferred_to`; if the target is not an account yet they wait as pending events for those IDs | 200 |
| `TEST`, `BILLING_ISSUE`, `PRODUCT_CHANGE`, `TEMPORARY_ENTITLEMENT_GRANT`, other informational and unknown future types, products of other apps | acknowledged, no change | 200 |
| supported product from an unsupported store (Stripe, Amazon, ...) | acknowledged, failure recorded, alert | 200 |
| malformed, or entitlement contradicts the product mapping | failure recorded, alert | 400 |
| processing error (for example database unavailable) | failure recorded, alert; RevenueCat retries | 500 |

- Customers are resolved from `app_user_id`, `original_app_user_id` and every
  entry of `aliases`; the first one that is an existing account UUID wins.
- Events for customers with no account (anonymous `$RCAnonymousID:` guests) are
  stored in `revenuecat_pending_events`. They are applied, oldest first, as soon
  as a later event or `TRANSFER` links one of their IDs to an account, so a guest
  purchase followed by sign-in and a refund ends refunded on the account.
- `event_timestamp_ms` is stored as `entitlements.last_event_at`; an older event
  never overwrites a newer state (delayed delivery).
- A store transaction belongs to one customer: applying it releases any other
  account's row for the same transaction.
- Events for an account that was deleted are acknowledged (outcome
  `ignored:deleted_account`) and never stored. This includes a `TRANSFER` whose
  target is a deleted account's ID: the moved purchases leave their sources and no
  pending row names the deleted account.
- Receipts are idempotent by event ID and record the outcome.
- Sandbox purchases are processed like production ones (RevenueCat sends both to
  this webhook; the `environment` field is not read), so a tester's sandbox pass
  shows in `GET /entitlements`. Entitlements are informational for the clients.

### Sandbox matrix replay fixtures

`test/fixtures/revenuecat-sandbox-matrix/matrix.json` holds one scenario per row
of the StoreKit sandbox purchase matrix that has a server side (purchases, All-Access,
Ask to Buy, refund, revocation, refund reversal, delayed and duplicate delivery,
guest purchase then sign-in by transfer or by alias, account switch with and without
a transfer, cross-device restore, deletion with a late event, the legacy slots pass,
and the informational types), with the expected outcome of every delivery and the
final `GET /entitlements` rows. `test/revenueCatSandboxMatrix.test.js` checks them
without a database; `scripts/replayRevenueCatMatrix.js` replays them over HTTP on a
disposable PostgreSQL, and with `--events <dir>` replays webhook bodies exported from
a real sandbox run (one JSON file each) and prints each outcome for triage.

A guest purchase is linked when an event names the account: RevenueCat's `TRANSFER`
on Restore, or any later event whose `aliases` include the account. If RevenueCat
only aliases the anonymous ID at sign-in and sends nothing, the server row waits in
`revenuecat_pending_events` until the next such event (matrix row 17, variant b).

## Account deletion

`DELETE /v1/elevenward/account` and `POST /v1/elevenward/account/deletion-confirm`
always complete when the account exists:

1. One transaction locks the account, writes the hashed deletion audit, enqueues
   provider jobs in `provider_revocation_jobs`, removes pending RevenueCat events
   naming the account, and deletes the account. Every account-owned table
   (sessions, identities, slots, conflicts, idempotency keys, leaderboard entries,
   archives, friendships, blocks, invites, challenge attempts, username reports,
   entitlements, consent and analytics) is removed by `ON DELETE CASCADE`.
   Shared PvP match rows clear the deleted account's seat. The remaining
   participant can still see the result with a generic opponent label.
2. After commit the route gives the jobs a bounded attempt
   (`elevenwardImmediateRevocationMs`, default 3 s) and returns 204 regardless.
3. The server retries pending jobs every 15 minutes with exponential backoff
   (1 minute doubling to 12 hours). Jobs failing for 30 days, or holding an Apple
   token that no configured key can decrypt, are abandoned with an alert. The job
   payload is erased when a job completes or is abandoned.

Feedback tickets are not linked to accounts, so account deletion does not reach
them. A player who asks for a ticket's personal data to be erased is handled by
staff: `POST /v1/elevenward/admin/feedback/{id}/erasure` with
`{"confirm":"erase"}` (operator role and CSRF token, or the console's "Erase
personal data" button) blanks that ticket's reply email, message and diagnostics
through `elevenward.erase_feedback_submission`, keeps its category, status,
support code and dates, and writes a `feedback_erased` staff audit row in the same
transaction. Repeating it is harmless. Elevenward tickets are otherwise purged 12
months after they arrive.

Provider jobs:

- `apple_refresh_token`: Apple `/auth/revoke`. `invalid_grant` means already gone.
- `revenuecat_customer`: RevenueCat REST v1 `DELETE /subscribers/{app_user_id}`
  with `REVENUECAT_SECRET_API_KEY` (optional `REVENUECAT_API_BASE_URL`, https
  only). 200 queues deletion at RevenueCat; 404 means already deleted.
- Google: the server stores no Google access or refresh token (ID-token sign-in
  only), so there is nothing to revoke server-side. The app disconnects Google.

### Encryption key rotation

Apple refresh tokens in `auth_identities` and pending revocation jobs are
encrypted with `AUTH_ENCRYPTION_KEY`. To rotate without breaking deletion:

1. Set the new value as `AUTH_ENCRYPTION_KEY` and the old value in
   `AUTH_ENCRYPTION_KEY_PREVIOUS` (comma-separated list). Decryption tries the
   current key, then each previous key; new tokens use the current key.
2. Deploy, then run `node scripts/reencryptProviderTokens.js` with the same
   variables and `DATABASE_URL`. It re-encrypts every stored token with the
   current key and reports only counts. Use `--dry-run` first.
3. When it reports zero tokens still on a previous key, remove
   `AUTH_ENCRYPTION_KEY_PREVIOUS`.

## Alerts

Every alert is one JSON log line with `"level":"alert"` and a bounded `code`
(`revenuecat_webhook_failure`, `provider_revocation_failing`,
`provider_revocation_abandoned`, `provider_revocation_worker_error`,
`retention_purge_failed`). If `ELEVENWARD_ALERT_WEBHOOK_URL` (https) is set, a
Slack-compatible message is also posted, throttled to one per code per 10
minutes. Alerts carry categories and counts only. `GET /v1/elevenward/admin/operations`
also reports webhook failures in the last 24 hours, unlinked purchase events,
pending and abandoned provider revocations, and the last retention purge.

## Retention schedule

Periods are documented engineering defaults pending owner and legal sign-off.
`src/elevenwardRetention.js` is the source of truth; this table must match it
(`test/elevenwardRetention.test.js`). The purge runs at server start and every
24 hours, once across replicas (advisory lock), and records its last run and
per-table counts in `maintenance_runs`. The PvP maintenance job applies its separate periods on the same schedule.

| Table | Retention | Mechanism | Privacy-policy section |
| --- | --- | --- | --- |
| `elevenward.accounts` | until account deletion | account deletion / none | Optional accounts; Retention and deletion |
| `elevenward.auth_identities` | until account deletion (Apple token revoked afterwards, see provider_revocation_jobs) | account deletion / none | Optional accounts; Retention and deletion |
| `elevenward.career_slots` | until slot or account deletion | account deletion / none | Optional accounts; Retention and deletion |
| `elevenward.franchise_slots` | until slot or account deletion | account deletion / none | Optional accounts; Retention and deletion |
| `elevenward.career_archives` | until archive or account deletion | account deletion / none | Optional accounts; Retention and deletion |
| `elevenward.leaderboard_submissions` | while the career is synced and sharing is on; removed on account deletion | account deletion / none | Public leaderboards |
| `elevenward.entitlements` | until account deletion (storefront keeps its own transaction records) | account deletion / none | Purchases; Retention and deletion |
| `elevenward.analytics_consents` | until account deletion (proof of the consent choice) | account deletion / none | Analytics; Retention and deletion |
| `elevenward.friend_blocks` | until unblocked or account deletion | account deletion / none | Optional accounts (friends) |
| `elevenward.content_releases` | indefinite: no personal data; old content pins must stay executable | account deletion / none | not personal data |
| `elevenward.weekly_challenges` | indefinite: no personal data; immutable challenge definitions | account deletion / none | not personal data |
| `elevenward.maintenance_runs` | one row per job, overwritten: no personal data | account deletion / none | not personal data |
| `elevenward.staff_users` | while the person has staff access; disabled rows stay to name the actor in the staff audit | account deletion / none | not player data (staff identity) |
| `elevenward.sessions` | until expiry (90-day sliding) or 30 days after sign-out | scheduled purge | Optional accounts |
| `elevenward.idempotency_keys` | 7 days | scheduled purge | Optional accounts |
| `elevenward.sync_conflicts` | pending: until resolved or account deletion; resolved: 30 days after resolution | scheduled purge | Optional accounts |
| `elevenward.franchise_idempotency_keys` | 7 days | scheduled purge | Optional accounts |
| `elevenward.franchise_conflicts` | pending: until resolved or account deletion; resolved: 30 days after resolution | scheduled purge | Optional accounts |
| `elevenward.analytics_events` | 13 months | scheduled purge | Analytics |
| `elevenward.deletion_challenges` | until expiry (15 minutes) | scheduled purge | Retention and deletion |
| `elevenward.deletion_audits` | 24 months (hashed account ID, method and time only) | scheduled purge | Retention and deletion |
| `elevenward.provider_revocation_jobs` | payload erased on completion or after 30 days of retries; job row 90 days after finishing | scheduled purge | Retention and deletion |
| `elevenward.staff_sessions` | 12 hours (30-minute idle limit); expired or revoked rows 30 days | scheduled purge | not player data (staff identity) |
| `elevenward.staff_actions` | 24 months | scheduled purge | not player data (staff audit) |
| `elevenward.leaderboard_username_reports` | 12 months after the report | scheduled purge | Public leaderboards |
| `elevenward.friend_invites` | until expiry (24 hours) | scheduled purge | Optional accounts (friends) |
| `elevenward.friendships` | accepted: until removed or account deletion; rejected: 30 days; unanswered: 90 days | scheduled purge | Optional accounts (friends) |
| `elevenward.challenge_attempts` | submitted: until account deletion; unsubmitted: 30 days after the challenge ends | scheduled purge | Public leaderboards |
| `elevenward.webhook_receipts` | 13 months (event ID, type and checksum only) | scheduled purge | Purchases |
| `elevenward.revenuecat_pending_events` | 13 months unless linked to an account sooner | scheduled purge | Purchases |
| `elevenward.webhook_failures` | 90 days (failure category only) | scheduled purge | Purchases |
| `elevenward.pvp_profiles` | until account deletion | match lifecycle / account deletion / retained history | Online play and moderation (pending publication) |
| `elevenward.pvp_seasons` | indefinite for historical season rules | match lifecycle / account deletion / retained history | Online play and moderation (pending publication) |
| `elevenward.pvp_ratings` | until account deletion | match lifecycle / account deletion / retained history | Online play and moderation (pending publication) |
| `elevenward.pvp_matches` | history retained with deleted participants cleared | match lifecycle / account deletion / retained history | Online play and moderation (pending publication) |
| `elevenward.pvp_active` | until the match ends or account deletion | match lifecycle / account deletion / retained history | Online play and moderation (pending publication) |
| `elevenward.pvp_used_tickets` | 90 days after use | scheduled PvP purge | Online play and moderation (pending publication) |
| `elevenward.pvp_match_reports` | 90 days after receipt; player reports also removed on account deletion | scheduled PvP purge | Online play and moderation (pending publication) |
| `elevenward.pvp_rating_changes` | until account deletion | match lifecycle / account deletion / retained history | Online play and moderation (pending publication) |
| `elevenward.pvp_invites` | until expiry or account deletion | scheduled PvP purge | Online play and moderation (pending publication) |
| `elevenward.pvp_leaves` | 30 days or account deletion | scheduled PvP purge | Online play and moderation (pending publication) |
| `elevenward.pvp_reports` | open until resolved; resolved purged when report age exceeds 12 months; removed on account deletion | scheduled PvP purge | Online play and moderation (pending publication) |
| `elevenward.pvp_sanctions` | until account deletion | match lifecycle / account deletion / retained history | Online play and moderation (pending publication) |
| `public.feedback_submissions` | 12 months (no account link; optional contact email) | shared purge | Contact / support (not yet stated in the Elevenward policy) |
| `elevenward.feedback_expired` | 12 months (the Elevenward rows of public.feedback_submissions) | scheduled purge (view over the shared inbox) | Contact / support (not yet stated in the Elevenward policy) |

