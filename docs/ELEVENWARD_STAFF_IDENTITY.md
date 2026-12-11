# Elevenward staff identity

The Elevenward staff API (`/v1/elevenward/admin/*`: content releases, moderation,
operations, staff administration) used one shared Basic credential or
`ADMIN_API_KEY`, so an audit row could not say who acted. Migration
`017_elevenward_staff_identities.sql` and `src/elevenwardStaffAuth.js` add a
per-person identity with roles, MFA and audited sessions; migration
`018_elevenward_feedback_triage.sql` moves Elevenward feedback triage onto it. The
client API is unchanged.

## Model

- **People** (`elevenward.staff_users`): email, role, scrypt password hash, TOTP
  secret encrypted with AES-256-GCM under `ELEVENWARD_STAFF_SECRET_KEY`, the last
  TOTP step used, failed-attempt counter and lock, `disabled_at`. Rows are never
  deleted; access ends by disabling. Audit rows reference the person with
  `ON DELETE RESTRICT`.
- **Roles:** `viewer` (read staff endpoints, the Elevenward feedback inbox
  included, validate and preview content), `operator` (also create, publish and
  roll back content, resolve moderation reports, change a feedback item's
  status, erase a feedback item's personal data on request), `admin` (also list people, change roles, disable and enable).
- **Sessions** (`elevenward.staff_sessions`): only SHA-256 hashes of the session
  token and the CSRF token. 12-hour absolute lifetime, 30-minute idle limit.
  Role changes, disabling and an MFA reset revoke the person's sessions at once.
- **Audit** (`elevenward.staff_actions`): `actor_staff_id` names the person.
  Sign-in, sign-in failure, sign-out, content release actions, moderation,
  every read of the Elevenward feedback inbox (`feedback_inbox_viewed`), every
  feedback status change (`feedback_status_changed`, with from/to), every
  erasure (`feedback_erased`) and every staff-account change are recorded.
  Feedback changes and their audit rows are written in one transaction. Rows
  written through the break-glass credential keep `actor_staff_id` NULL.
  `GET /admin/operations` shows the person's email for each recent action. The
  table is append-only for the API's roles (migration 019: no update, and no
  delete before the 24-month retention period).

## Sign-in

`GET /v1/elevenward/staff/sign-in` serves a small page (its script is a separate
same-origin file, so the default Content-Security-Policy applies).
`POST /v1/elevenward/staff/sessions` takes `{ email, password, code }`:

- every failure answers `401 {"error":"staff_sign_in_failed"}`; an unknown email
  costs the same scrypt work as a wrong password;
- five failures lock the person for 15 minutes; the route shares the
  12-per-15-minutes sensitive rate limit;
- a TOTP code is accepted in the current 30-second step or the one either side,
  and only once (compare-and-set on the last step);
- a browser request whose `Origin` is not this host is refused (login CSRF);
- on success: `201` with `{ staff, csrfToken, expiresAt }` and two cookies.

`GET /staff/session` returns the signed-in person; `DELETE /staff/session` signs
out (it needs the CSRF header like any write).

## Session and CSRF review

| Concern | Control |
| --- | --- |
| Token theft from storage | Only SHA-256 hashes are stored; tokens are 256-bit random. |
| Cookie scope | `__Host-elw_staff`: `HttpOnly; Secure; SameSite=Strict; Path=/`, no `Domain`, so no subdomain can set or read it. |
| Cross-site writes | Double-submit: every non-GET staff request needs `x-elevenward-csrf` equal to the `__Host-elw_staff_csrf` cookie, and its hash must match the one stored with the session. `SameSite=Strict` is a second layer. |
| Login CSRF | `Origin` must match the host on sign-in. |
| Replay of MFA codes | Each step is consumed once per person. |
| Guessing | Lockout after five failures, rate limit per client, generic errors. |
| Stale privilege | Any role or access change revokes that person's sessions. |
| Long-lived sessions | 12 hours absolute, 30 minutes idle; expired and revoked rows are purged after 30 days. |
| Self-lockout | An admin cannot remove their own admin role or disable themselves through the API. |
| Bearer clients | `ADMIN_API_KEY` requests carry no cookie, so CSRF does not apply; they are break-glass only. |

## Studio console

The studio console (`/admin`) opens with either credential:

- **A staff session** (no shared credential needed). After sign-in the page sends
  the person to `/admin#/elevenward/overview`. `/api/v1/admin/apps` then lists
  only Elevenward, and every view calls the Elevenward staff API: operations,
  content releases, username moderation and the feedback inbox. The other
  products' `/api/v1/admin/*` data routes stay on the shared credential and answer
  401 to a staff session. The top bar names the person and offers sign-out. The
  console sends the CSRF header on every write.
- **The shared studio credential** (Basic): every app, as before. Its Elevenward
  views use the same staff API, so they follow the break-glass rule below; the top
  bar links to staff sign-in.

Without either, `/admin` answers 401 with a link to the staff sign-in page.

### Elevenward feedback inbox

Player messages and their optional contact email are read and triaged only
through the staff API:

- `GET /v1/elevenward/admin/feedback[?status=new|reviewed|resolved]` (viewer):
  up to 100 recent items and the totals; audited as `feedback_inbox_viewed`.
- `PATCH /v1/elevenward/admin/feedback/:id` `{ "status": "reviewed" }` (operator,
  CSRF): audited as `feedback_status_changed` with `{ from, to }`.
- `POST /v1/elevenward/admin/feedback/:id/erasure` `{ "confirm": "erase" }`
  (operator, CSRF): a player's erasure request. Blanks the item's contact email,
  message and diagnostics (category, status, support code and dates stay) and
  answers `{ "erasure": { id, hadContactEmail, hadMessage, erasedAt } }`;
  audited as `feedback_erased`. Repeating it is harmless. The console shows it as
  "Erase personal data" on each Elevenward item, behind a confirmation.

They run on the scoped database role through `elevenward.feedback_inbox`
(migration 018 grants `UPDATE (status, updated_at)` there and nothing more) and
`elevenward.erase_feedback_submission` (migration 019, fixed values only). The
shared inbox route `/api/v1/admin/feedback` applies the break-glass rule to
Elevenward rows: once break-glass is closed it answers
`401 {"error":"staff_sign_in_required"}` for `?product=elevenward`, leaves
Elevenward rows out of the all-apps list, and will not change an Elevenward
row's status.

## Break-glass

The shared Basic credential and `ADMIN_API_KEY` still work on the Elevenward staff
API (and on Elevenward rows of the shared feedback inbox) only while break-glass
is open. They keep working for every other product in the studio console, so the
studio credential is not retired by enrolling staff:

- `ELEVENWARD_STAFF_BREAK_GLASS` unset: open while no enabled, enrolled staff
  member exists (checked at most once a minute), closed afterwards;
- `ELEVENWARD_STAFF_BREAK_GLASS=1`: open (emergencies; audit rows name no person);
- `ELEVENWARD_STAFF_BREAK_GLASS=0`: closed.

A refused break-glass request answers `401 {"error":"staff_sign_in_required"}`
and raises the `staff_break_glass_refused` alert.

## Enrolment

`scripts/elevenwardStaff.js` runs where the database is reachable. The password is
read from standard input, never from an argument:

```bash
read -rs STAFF_PASSWORD   # at least 12 characters
printf '%s' "$STAFF_PASSWORD" | node scripts/elevenwardStaff.js add --email person@example.com --role admin
unset STAFF_PASSWORD
```

It prints an `otpauth://` URI once for the person's authenticator app. The first
successful sign-in confirms the enrolment. Other commands: `list`,
`role --email --role`, `disable --email`, `enable --email`, `reset-mfa --email`.
Every change is audited.

## Configuration

- `ELEVENWARD_STAFF_SECRET_KEY` (required for staff sign-in): at least 32 random
  bytes. Staff sign-in answers 503 without it. Rotation: set the new key and list
  the old one in `ELEVENWARD_STAFF_SECRET_KEY_PREVIOUS` (comma-separated) until
  every person has had `reset-mfa`.
- `ELEVENWARD_STAFF_BREAK_GLASS`: see above.

## Verification

- `test/elevenwardStaffAuth.test.js`: RFC 6238 vectors, password hashing, role
  order, sign-in and its failures, cookies, CSRF, roles, audit actor, sign-out,
  idle expiry, disabled people, break-glass, the sign-in page, the console with a
  staff session (scoped directory, no other product's data) and the audited
  feedback triage.
- `scripts/verifyElevenwardStaffAuth.js` (disposable, migrated, loopback
  PostgreSQL; passes as the owner and as the scoped `elevenward_app` role).
