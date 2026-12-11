# Elevenward database roles

The studio API serves several products from one PostgreSQL database. Elevenward's
tables live in the `elevenward` schema; other products use `public`, and the
feedback inbox `public.feedback_submissions` is shared (one `product` column).

Two scoped roles keep the products apart at the database level, one for each
direction:

- `elevenward_app` (migration 016): the Elevenward routes cannot read or change
  other products' data.
- `studio_app` (migration 019): the other products' routes cannot read or change
  Elevenward data, including Elevenward rows of the shared inbox.

Isolation holds in a direction only once the API connects through that direction's
role. With neither variable set, both sets of routes use the owner `DATABASE_URL`
and isolation is enforced only by the code, as before these migrations. Set both
`ELEVENWARD_DATABASE_URL` and `STUDIO_DATABASE_URL` for isolation in both
directions, and confirm it with the read-only probes (below) against the deployed
configuration.

## Roles

| Role | Login | What it can do |
| --- | --- | --- |
| Owner (the `DATABASE_URL` user) | yes | Everything. Runs `npm run db:migrate` and owns every table, so it is the only role that runs DDL; it bypasses the row-level security below. Used by the API only for a direction whose scoped variable is unset. |
| `elevenward_app` | no (group role) | `USAGE` on schema `elevenward`; `SELECT, INSERT, UPDATE, DELETE` on its tables, except `staff_actions` (append-only: `SELECT, INSERT, DELETE`, see below); `USAGE, SELECT` on its sequences; on the view `elevenward.feedback_inbox` `SELECT, INSERT` and `UPDATE (status, updated_at)`; on the view `elevenward.feedback_expired` `SELECT, DELETE`; `EXECUTE` on `elevenward.erase_feedback_submission(uuid)`; `SELECT` on `public.schema_migrations`. Nothing else in `public`. |
| `studio_app` | no (group role) | `USAGE` on schema `public`; `SELECT, INSERT, UPDATE, DELETE` on its tables and `USAGE, SELECT` on its sequences; `SELECT` only on `schema_migrations`. No right of any kind in schema `elevenward` (no `USAGE`, so no table, view, sequence or function there). In the shared inbox, row-level security hides and refuses rows whose product is `elevenward`. |
| LOGIN members (for example `elevenward_api`, `studio_api`) | yes | Inherit their group role. The API uses them through `ELEVENWARD_DATABASE_URL` and `STUDIO_DATABASE_URL`. |

Neither group role has `TRUNCATE`, `REFERENCES` or `TRIGGER`, owns anything, or can
create tables, schemas, indexes, policies or roles; neither is a member of the
other. Default privileges give each the same DML on any table or sequence the
migrating owner creates later in its schema, and `scripts/migrate.js` re-runs
`elevenward.apply_app_role_grants()` and `public.apply_studio_role_grants()` after
every migration run (a warning, never a failed deploy, if it cannot), so a future
migration needs no new grant. Keep running migrations as the same owner role:
default privileges belong to the role that set them, and the owner is the role
that bypasses row-level security. Migrations 016 and 019 transfer no ownership and
rewrite no rows.

### Shared and protected objects

- **Feedback inbox, Elevenward side.** Elevenward has no right on
  `public.feedback_submissions` itself and reaches it only through:
  - `elevenward.feedback_inbox`, an auto-updatable view of the rows with
    `product = 'elevenward'`, `WITH CASCADED CHECK OPTION`: add, read, and change a
    row's triage `status`; never another product's rows or any other column;
  - `elevenward.feedback_expired`, the Elevenward rows older than 12 months
    (id, product and date only): `SELECT` and `DELETE`, for the Elevenward
    retention purge;
  - `elevenward.erase_feedback_submission(uuid)`, a `SECURITY DEFINER` function
    with a pinned `search_path` that blanks one Elevenward row's contact email,
    message and diagnostics to fixed values (a player's erasure request; see
    `docs/ELEVENWARD_DATA_LIFECYCLE.md`). It touches nothing else.

  The views and the function run with the owner's rights, so `elevenward_app` needs
  nothing on the table itself. Staff read, triage and erase Elevenward feedback
  through `/v1/elevenward/admin/feedback` (per-person and audited; see
  `docs/ELEVENWARD_STAFF_IDENTITY.md`).
- **Feedback inbox, other products' side.** Row-level security on the table
  (policy `feedback_other_products`, `TO PUBLIC`) limits every role except the
  owner to rows whose product is not `elevenward`, for reads, inserts, updates and
  deletes, so `studio_app` cannot see, add, change, move into or delete Elevenward
  rows. The studio console's other inboxes and the shared retention purge keep
  working as `studio_app` for every other product. The studio routes never offer
  Elevenward feedback while `STUDIO_DATABASE_URL` is set.
- **Staff audit.** Row-level security on `elevenward.staff_actions` makes it
  append-only for every role except the owner: rows can be read and added (with no
  backdated `created_at`), deleted only once past the 24-month retention period,
  and never updated. `elevenward_app` also has no `UPDATE` on it.
- **`schema_migrations`.** Read-only to both roles, for the readiness probe.

## Configuration

- `DATABASE_URL`: the owner. Migrations always use it.
- `ELEVENWARD_DATABASE_URL` (optional): a LOGIN member of `elevenward_app`. When
  set, every Elevenward route, the Elevenward retention purge, the deletion worker
  and the readiness probe use it.
- `STUDIO_DATABASE_URL` (optional): a LOGIN member of `studio_app`. When set, the
  other products' routes, the studio console's data routes and the shared
  retention purge use it.

Either variable, when unset, falls back to `DATABASE_URL`, exactly as before.

## Setting it up

1. Deploy a build that contains migrations 016 and 019. If the migrating user can
   create roles, the migrations create `elevenward_app` and `studio_app` and apply
   the grants. If it cannot, each logs a NOTICE; create the roles as a user that
   can (`CREATE ROLE elevenward_app NOLOGIN; CREATE ROLE studio_app NOLOGIN;`) and
   run `SELECT elevenward.apply_app_role_grants(), public.apply_studio_role_grants();`
   as the owner.
2. Create one login member per role, as a superuser or as the role that created
   the group roles (on PostgreSQL 16 and later only a role with the ADMIN option on
   a group role can grant membership). Create them without a password in the SQL,
   then set the password with `psql`'s `\password`, which sends only a SCRAM hash,
   so the password never appears in the server's statement log:

   ```sql
   CREATE ROLE elevenward_api LOGIN INHERIT CONNECTION LIMIT 40 IN ROLE elevenward_app;
   CREATE ROLE studio_api LOGIN INHERIT CONNECTION LIMIT 20 IN ROLE studio_app;
   \password elevenward_api
   \password studio_api
   ```

   Use a generated password of at least 32 random characters for each, typed only
   into the `\password` prompt and the API service's variables, never into a
   ticket or chat.
3. Check both before the API uses them, with the read-only probes (they run in a
   rolled-back transaction, read no row content and change nothing):

   ```bash
   ELEVENWARD_DATABASE_URL='postgresql://elevenward_api:...@host:port/db' \
   STUDIO_DATABASE_URL='postgresql://studio_api:...@host:port/db' \
     node scripts/checkElevenwardIsolation.js
   ```

   Each connection that is set must pass. The probes fail for the owner, for a
   superuser, and for a member of the wrong role.
4. Set `ELEVENWARD_DATABASE_URL` and `STUDIO_DATABASE_URL` on the API service and
   redeploy. `/health` and the Elevenward readiness endpoint must stay ready.
5. Run the read-only probes again against the deployed configuration, in staging
   (if one exists) and in production.

On PostgreSQL 14 or older, `PUBLIC` can create tables in `public`, so the probes
fail on `CREATE TABLE public...`. Upgrade, or revoke that right from `PUBLIC`
after checking nothing else relies on it.

## Rolling back

Unset either variable and redeploy: those routes return to the owner connection.
The roles, grants and row-level security policies are harmless if left in place
(the owner bypasses the policies).

## Verification

- `scripts/verifyElevenwardIsolation.js` (disposable, migrated, loopback
  PostgreSQL; creates and drops a temporary LOGIN member of `elevenward_app`): the
  read-only probes, `DELETE` refused on every other public table, direct inserts
  into the shared inbox refused, the views' limits, the append-only staff audit,
  the erasure function's reach, privileges on every Elevenward table and
  sequence, default privileges for a later table, and the API's database layer
  (sessions, consent, feedback, triage, erasure, staff audit, operational summary,
  retention purge, account deletion) working as the role.
- `scripts/verifyStudioIsolation.js` (the same, for a temporary member of
  `studio_app`): no privilege on any Elevenward table, view or sequence; every
  verb refused on Elevenward accounts, sessions, identities, slots, entitlements,
  staff and the feedback view; Elevenward inbox rows invisible, not updatable or
  deletable, not insertable, and no other row movable into Elevenward; the inbox
  policy cannot be dropped or switched off; no escalation to `elevenward_app` or
  the owner; and the studio database layer (installations, feedback inbox and
  triage, Football Era accounts, console statistics, username reports, retention
  purge) working as the role.
- `scripts/checkElevenwardIsolation.js`: the read-only subset of both, safe against
  staging and production.
- The fallback path (a migrating user without CREATEROLE: migrations 016 and 019
  skip the roles with a NOTICE, the roles are created afterwards and the owner
  runs both grant functions) is exercised on PostgreSQL 17 with the same scripts.
