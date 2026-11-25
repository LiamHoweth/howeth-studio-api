// Real-PostgreSQL proof that the Elevenward API can run as the scoped database
// role from migration 016 (docs/ELEVENWARD_DB_ROLES.md) and that the role cannot
// read or change other studio products' data or the schema.
//
// Requires a migrated, disposable, loopback TASK_TEST_DATABASE_URL whose user can
// create roles (the migrating owner). The script creates a temporary LOGIN member
// of `elevenward_app`, runs every check as that member, then drops it.
// ELEVENWARD_ISOLATION_KEEP_PROBE=1 keeps the member and prints its URL (without
// a password: use trust auth on the disposable cluster) so other verification
// scripts can run as the scoped role.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import pg from "pg";
import { createElevenwardDatabase } from "../src/elevenwardDatabase.js";
import { createHealthProbe } from "../src/elevenwardHealth.js";
import { readOnlyIsolationProbes } from "./checkElevenwardIsolation.js";

const url = process.env.TASK_TEST_DATABASE_URL;
if (!url || !["127.0.0.1", "localhost"].includes(new URL(url).hostname)) {
  throw new Error("Use an explicit disposable local TASK_TEST_DATABASE_URL");
}
const APP_ROLE = "elevenward_app";
const keepProbe = process.env.ELEVENWARD_ISOLATION_KEEP_PROBE === "1";
const probeRole = keepProbe ? "elevenward_isolation_probe" : `elevenward_isolation_probe_${randomBytes(4).toString("hex")}`;
const probePassword = randomBytes(24).toString("base64url");
const owner = new pg.Pool({ connectionString: url });
const results = [];
const check = (name) => results.push(name);
const hash = (value) => createHash("sha256").update(value).digest("hex");
const quoteIdent = (value) => `"${value.replaceAll('"', '""')}"`;

async function denied(client, sql, params = [], code = "42501") {
  await client.query("SAVEPOINT probe");
  try {
    await client.query(sql, params);
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT probe");
    assert.equal(error.code, code, `${sql}: expected SQLSTATE ${code}, got ${error.code} (${error.message})`);
    return;
  }
  await client.query("ROLLBACK TO SAVEPOINT probe");
  assert.fail(`${sql}: expected SQLSTATE ${code}, but it succeeded`);
}

let scoped;
let scopedDb;
let failed = false;
try {
  // --- The role exists and is not privileged ------------------------------------
  const role = await owner.query(
    "SELECT rolcanlogin, rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolreplication FROM pg_roles WHERE rolname=$1",
    [APP_ROLE]
  );
  assert.equal(role.rowCount, 1, `role ${APP_ROLE} does not exist (migration 016 not applied, or the migrating user cannot create roles)`);
  assert.deepEqual(role.rows[0], {
    rolcanlogin: false, rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolbypassrls: false, rolreplication: false
  });
  check(`${APP_ROLE} exists as a NOLOGIN group role with no superuser, role, database, replication or RLS-bypass rights`);

  const serverVersion = Number((await owner.query("SHOW server_version_num")).rows[0].server_version_num);
  check(`server_version_num ${serverVersion}`);

  // --- A temporary login member ---------------------------------------------------
  await owner.query(`DROP ROLE IF EXISTS ${quoteIdent(probeRole)}`);
  await owner.query(`CREATE ROLE ${quoteIdent(probeRole)} LOGIN INHERIT PASSWORD '${probePassword}' IN ROLE ${APP_ROLE}`);
  const scopedUrl = new URL(url);
  scopedUrl.username = probeRole;
  scopedUrl.password = probePassword;
  scoped = new pg.Pool({ connectionString: scopedUrl.toString() });
  assert.equal((await scoped.query("SELECT current_user AS user")).rows[0].user, probeRole);
  check("a LOGIN member of elevenward_app connects");
  for (const name of await readOnlyIsolationProbes(scoped)) check(`read-only probe (production-safe): ${name}`);

  // Seed a row another product owns, as the owner.
  const footballFeedback = randomUUID();
  await owner.query(
    `INSERT INTO feedback_submissions (id, category, message, source, platform, app_version, product)
     VALUES ($1, 'other', 'isolation probe (football)', 'settings', 'ios', '1.0.0', 'football_era')`,
    [footballFeedback]
  );

  // --- Negative: other products' tables -------------------------------------------
  const publicTables = (await owner.query(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY table_name`
  )).rows.map((row) => row.table_name);
  assert.ok(publicTables.includes("feedback_submissions") && publicTables.includes("installations"));
  const client = await scoped.connect();
  try {
    await client.query("BEGIN");
    for (const table of publicTables) {
      if (table === "schema_migrations") continue;
      await denied(client, `SELECT 1 FROM public.${quoteIdent(table)} LIMIT 1`);
      await denied(client, `DELETE FROM public.${quoteIdent(table)}`);
    }
    check(`SELECT and DELETE are refused (42501) on all ${publicTables.length - 1} other public tables, Football Era accounts, installations, analytics and the shared feedback inbox included`);

    await denied(
      client,
      `INSERT INTO public.feedback_submissions (id, category, message, source, platform, app_version, product)
       VALUES ($1, 'other', 'x', 'settings', 'ios', '1.0.0', 'elevenward')`,
      [randomUUID()]
    );
    check("INSERT into the shared feedback table directly is refused");

    // schema_migrations: read-only, for the readiness probe.
    await client.query("SELECT name FROM public.schema_migrations LIMIT 1");
    await denied(client, "INSERT INTO public.schema_migrations (name) VALUES ('999_probe.sql')");
    await denied(client, "DELETE FROM public.schema_migrations");
    check("schema_migrations is readable (readiness probe) but INSERT and DELETE are refused");

    // --- Negative: DDL anywhere, and privileged commands --------------------------
    await denied(client, "CREATE TABLE public.elevenward_isolation_probe (id int)");
    await denied(client, "CREATE TABLE elevenward.isolation_probe (id int)");
    await denied(client, "CREATE SCHEMA elevenward_probe");
    await denied(client, "DROP TABLE elevenward.accounts");
    await denied(client, "ALTER TABLE elevenward.accounts ADD COLUMN probe int");
    await denied(client, "TRUNCATE elevenward.accounts");
    await denied(client, "CREATE INDEX probe_idx ON elevenward.accounts (alias)");
    await denied(client, "ALTER TABLE public.feedback_submissions DISABLE ROW LEVEL SECURITY");
    await denied(client, "CREATE ROLE elevenward_probe_escalation");
    await denied(client, `ALTER ROLE ${APP_ROLE} CREATEROLE`);
    const ownerName = (await owner.query("SELECT current_user AS name")).rows[0].name;
    await denied(client, `SET ROLE ${quoteIdent(ownerName)}`);
    check("CREATE TABLE (public and elevenward), CREATE SCHEMA, DROP, ALTER, TRUNCATE, CREATE INDEX and CREATE ROLE are refused; the role cannot raise its own rights or SET ROLE to the owner");

    // --- The scoped feedback view ---------------------------------------------------
    const visible = await client.query("SELECT DISTINCT product FROM elevenward.feedback_inbox");
    assert.ok(visible.rows.every((row) => row.product === "elevenward"));
    assert.equal((await client.query("SELECT 1 FROM elevenward.feedback_inbox WHERE id=$1", [footballFeedback])).rowCount, 0);
    await denied(
      client,
      `INSERT INTO elevenward.feedback_inbox (id, category, message, source, platform, app_version, product)
       VALUES ($1, 'other', 'x', 'settings', 'ios', '1.0.0', 'football_era')`,
      [randomUUID()],
      "44000"
    );
    // Migration 018: staff triage may change status and updated_at only, and never reaches another product's rows.
    const otherProduct = await client.query("UPDATE elevenward.feedback_inbox SET status='resolved' WHERE id=$1 RETURNING id", [footballFeedback]);
    assert.equal(otherProduct.rowCount, 0, "another product's row is outside the view");
    await denied(client, "UPDATE elevenward.feedback_inbox SET message='x' WHERE id=$1", [footballFeedback], "42501");
    await denied(client, "UPDATE elevenward.feedback_inbox SET contact_email='x@example.test' WHERE id=$1", [footballFeedback], "42501");
    await denied(client, "UPDATE elevenward.feedback_inbox SET product='football_era' WHERE id=$1", [footballFeedback], "42501");
    await denied(client, "DELETE FROM elevenward.feedback_inbox", [], "42501");

    // Migration 019: the staff audit is append-only, and only expired rows may be deleted.
    const auditRow = await client.query(
      `INSERT INTO elevenward.staff_actions (actor_hash, action, resource_type, resource_id)
       VALUES ($1, 'staff_signed_in', 'staff_user', 'isolation-probe') RETURNING id`, [hash("isolation-audit")]
    );
    await denied(client, "UPDATE elevenward.staff_actions SET action='staff_signed_out' WHERE id=$1", [auditRow.rows[0].id]);
    assert.equal((await client.query("DELETE FROM elevenward.staff_actions WHERE id=$1", [auditRow.rows[0].id])).rowCount, 0, "a fresh audit row cannot be deleted");
    await denied(
      client,
      `INSERT INTO elevenward.staff_actions (actor_hash, action, resource_type, resource_id, created_at)
       VALUES ($1, 'staff_signed_in', 'staff_user', 'isolation-probe', now() - interval '25 months')`, [hash("isolation-audit")]
    );
    await denied(client, "ALTER TABLE elevenward.staff_actions DISABLE ROW LEVEL SECURITY");
    await denied(client, "DROP POLICY staff_actions_expire ON elevenward.staff_actions");

    // Migration 019: expired Elevenward feedback may be deleted (retention); nothing else through that view.
    assert.equal((await client.query("SELECT count(*)::int AS n FROM elevenward.feedback_expired WHERE product IS DISTINCT FROM 'elevenward'")).rows[0].n, 0);
    assert.equal((await client.query("DELETE FROM elevenward.feedback_expired WHERE id=$1", [footballFeedback])).rowCount, 0);
    await denied(client, "UPDATE elevenward.feedback_expired SET product='elevenward'");
    await denied(client, "INSERT INTO elevenward.feedback_expired (id, product, created_at) VALUES ($1, 'elevenward', now())", [randomUUID()]);
    // The erasure function reaches Elevenward rows only.
    assert.equal((await client.query("SELECT * FROM elevenward.erase_feedback_submission($1::uuid)", [footballFeedback])).rowCount, 0);
    await denied(client, "SELECT public.apply_studio_role_grants()");
    await client.query("COMMIT");
    check("staff_actions is append-only for the role: UPDATE refused, a fresh row is not deletable, a backdated insert is refused, and RLS cannot be switched off");
    check("elevenward.feedback_expired allows DELETE of expired Elevenward rows only (no INSERT or UPDATE, no other product); the erasure function ignores another product's row; the studio grant function is not executable");
    check("elevenward.feedback_inbox shows only Elevenward rows, refuses a row for another product (WITH CHECK OPTION, 44000), allows UPDATE of status/updated_at only (message, contact_email, product refused), reaches no other product's row, and allows no DELETE");
  } finally {
    client.release();
  }
  assert.equal((await owner.query("SELECT status FROM feedback_submissions WHERE id=$1", [footballFeedback])).rows[0].status, "new");
  check("the Football Era feedback row is untouched");

  // --- Positive: every Elevenward table and sequence is usable ---------------------
  const tables = (await owner.query(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema='elevenward' AND table_type='BASE TABLE' ORDER BY table_name`
  )).rows.map((row) => row.table_name);
  for (const table of tables) {
    for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
      const allowed = await owner.query("SELECT has_table_privilege($1, $2, $3) AS ok", [probeRole, `elevenward.${quoteIdent(table)}`, privilege]);
      // Migration 019: the staff audit is append-only for the role (no UPDATE; early DELETE refused by RLS).
      const expected = !(table === "staff_actions" && privilege === "UPDATE");
      assert.equal(allowed.rows[0].ok, expected, `${privilege} on elevenward.${table}`);
    }
    for (const privilege of ["TRUNCATE", "REFERENCES", "TRIGGER"]) {
      const allowed = await owner.query("SELECT has_table_privilege($1, $2, $3) AS ok", [probeRole, `elevenward.${quoteIdent(table)}`, privilege]);
      assert.equal(allowed.rows[0].ok, false, `${privilege} on elevenward.${table} must not be granted`);
    }
  }
  const sequences = (await owner.query(
    "SELECT sequence_name FROM information_schema.sequences WHERE sequence_schema='elevenward' ORDER BY sequence_name"
  )).rows.map((row) => row.sequence_name);
  for (const sequence of sequences) {
    const allowed = await owner.query("SELECT has_sequence_privilege($1, $2, 'USAGE') AS ok", [probeRole, `elevenward.${quoteIdent(sequence)}`]);
    assert.equal(allowed.rows[0].ok, true, `USAGE on elevenward.${sequence}`);
  }
  check(`DML (and no TRUNCATE/REFERENCES/TRIGGER) on all ${tables.length} elevenward tables, except UPDATE on the append-only staff_actions; USAGE on all ${sequences.length} elevenward sequences`);

  // A table added later by the migrating owner inherits the grants (default privileges).
  // Created as the schema's owner (the migrating role), whose default privileges apply.
  const schemaOwner = (await owner.query("SELECT nspowner::regrole::text AS name FROM pg_namespace WHERE nspname='elevenward'")).rows[0].name;
  const ddl = await owner.connect();
  try {
    await ddl.query("BEGIN");
    await ddl.query(`SET LOCAL ROLE ${schemaOwner}`);
    await ddl.query("CREATE TABLE elevenward.isolation_future_probe (id bigserial PRIMARY KEY, note text)");
    await ddl.query("COMMIT");
  } catch (error) {
    await ddl.query("ROLLBACK");
    throw error;
  } finally {
    ddl.release();
  }
  try {
    await scoped.query("INSERT INTO elevenward.isolation_future_probe (note) VALUES ('ok')");
    assert.equal((await scoped.query("SELECT count(*)::int AS n FROM elevenward.isolation_future_probe")).rows[0].n, 1);
  } finally {
    await owner.query("DROP TABLE elevenward.isolation_future_probe");
  }
  check("a table and sequence the owner creates later in elevenward are usable by the role without a new grant (default privileges)");

  // --- Positive: the API's database layer as the scoped role --------------------
  scopedDb = createElevenwardDatabase(scopedUrl.toString());
  assert.equal(await scopedDb.ping(), true);
  const files = readdirSync(new URL("../migrations/", import.meta.url)).filter((name) => name.endsWith(".sql")).sort();
  assert.deepEqual(await scopedDb.appliedMigrations(), files);
  const ready = await createHealthProbe({ database: scopedDb, env: {}, cacheMs: 0 }).run();
  assert.equal(ready.body.checks.database, "ok");
  assert.equal(ready.body.checks.migrations, "ok");
  check("readiness: database and migrations checks are ok as the scoped role");

  const raw = randomBytes(32).toString("base64url");
  const account = await scopedDb.createAccountSession({
    identity: { provider: "apple", subject: `isolation-${randomUUID()}`, email: null, refreshTokenCiphertext: null },
    tokenHash: hash(raw),
    expiresAt: new Date(Date.now() + 86_400_000)
  });
  assert.equal((await scopedDb.findAccountBySessionTokenHash(hash(raw)))?.id, account.id);
  await scopedDb.setAnalyticsConsent(account.id, { state: "denied", policyVersion: "2026-09" });
  check("sign-in session create and lookup, analytics consent write");

  const submissionId = randomUUID();
  const feedback = {
    submissionId, category: "bug", message: "isolation probe", contactEmail: null, platform: "ios",
    appVersion: "1.2.1", supportCode: "EW-ABCDEF012345", diagnostics: {}
  };
  assert.deepEqual(await scopedDb.createElevenwardFeedback(feedback), { created: true, supportCode: "EW-ABCDEF012345" });
  assert.deepEqual(await scopedDb.createElevenwardFeedback(feedback), { created: false, supportCode: "EW-ABCDEF012345" });
  assert.deepEqual(await scopedDb.createElevenwardFeedback({ ...feedback, submissionId: footballFeedback }), { conflict: true });
  const stored = await owner.query("SELECT product FROM feedback_submissions WHERE id=$1", [submissionId]);
  assert.equal(stored.rows[0].product, "elevenward");
  check("feedback through the scoped view: create, idempotent replay, and an ID owned by another product reports a conflict without reading it");

  const triaged = await scopedDb.updateElevenwardFeedbackStatus(submissionId, "reviewed");
  assert.deepEqual({ before: triaged.before.status, after: triaged.after.status }, { before: "new", after: "reviewed" });
  assert.equal(await scopedDb.updateElevenwardFeedbackStatus(footballFeedback, "resolved"), null);
  const inbox = await scopedDb.getElevenwardFeedbackInbox({ status: "reviewed" });
  assert.ok(inbox.submissions.some((row) => row.id === submissionId) && inbox.submissions.every((row) => row.product === "elevenward"));
  assert.equal((await owner.query("SELECT status FROM feedback_submissions WHERE id=$1", [footballFeedback])).rows[0].status, "new");
  check("staff triage through the scoped view: list and change an Elevenward row's status; another product's row is reported missing and stays untouched");

  const erased = await scopedDb.eraseElevenwardFeedback(submissionId, { actorHash: hash("isolation"), actorStaffId: null });
  assert.deepEqual({ id: erased.id, hadMessage: erased.hadMessage }, { id: submissionId, hadMessage: true });
  const blanked = await owner.query("SELECT message, contact_email, diagnostics, status, support_code FROM feedback_submissions WHERE id=$1", [submissionId]);
  assert.deepEqual(blanked.rows[0], { message: "[erased on request]", contact_email: null, diagnostics: {}, status: "reviewed", support_code: "EW-ABCDEF012345" });
  assert.equal(await scopedDb.eraseElevenwardFeedback(footballFeedback, null), null);
  assert.ok((await scopedDb.listStaffActions(10)).some((row) => row.action === "feedback_erased" && row.resourceId === submissionId));
  check("erasure through the scoped role: an Elevenward ticket's message, contact and diagnostics are blanked (status and support code kept) with its audit row; another product's row is reported missing");

  await scopedDb.recordStaffAction({ actorHash: hash("isolation"), action: "content_release_published", resourceType: "content_release", resourceId: "probe" });
  assert.ok((await scopedDb.listStaffActions(5)).some((row) => row.resourceId === "probe"));
  assert.ok(await scopedDb.getOperationalSummary());
  const purge = await scopedDb.purgeExpiredData();
  assert.equal(typeof purge, "object");
  assert.notEqual(purge.skipped, "not_configured");
  check("staff audit write and read, operational summary, retention purge");

  const deletion = await scopedDb.deleteAccount(account.id, hash(account.id));
  assert.ok(deletion);
  assert.equal(await scopedDb.findAccountBySessionTokenHash(hash(raw)), null);
  check("account deletion cascade");
  await owner.query("DELETE FROM feedback_submissions WHERE id = ANY($1::uuid[])", [[footballFeedback, submissionId]]);
  await owner.query("DELETE FROM elevenward.staff_actions WHERE resource_id IN ('isolation-probe', 'probe') OR resource_id = $1", [submissionId]);
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  if (scopedDb) await scopedDb.close();
  if (scoped) await scoped.end();
  if (keepProbe && !failed) {
    await owner.query(`ALTER ROLE ${quoteIdent(probeRole)} PASSWORD NULL`);
    const kept = new URL(url);
    kept.username = probeRole;
    kept.password = "";
    console.log(`probe kept: ${kept.toString()}`);
  } else {
    await owner.query(`DROP ROLE IF EXISTS ${quoteIdent(probeRole)}`).catch(() => {});
  }
  await owner.end();
}
for (const name of results) console.log(`ok - ${name}`);
console.log(`${failed ? "FAILED" : "passed"}: ${results.length} checks`);
process.exitCode = failed ? 1 : 0;
