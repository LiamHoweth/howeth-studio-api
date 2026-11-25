// Real-PostgreSQL proof of the second isolation direction (migration 019,
// docs/ELEVENWARD_DB_ROLES.md): the other products' routes can run as the scoped
// `studio_app` role, and that role cannot read or change any Elevenward data,
// including Elevenward rows of the shared feedback inbox.
//
// Requires a migrated, disposable, loopback TASK_TEST_DATABASE_URL whose user can
// create roles (the migrating owner). The script creates a temporary LOGIN member
// of `studio_app`, runs every check as that member, then drops it.
// STUDIO_ISOLATION_KEEP_PROBE=1 keeps the member (as `studio_isolation_probe`, no
// password: use trust auth on the disposable cluster) for other scripts.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { createDatabase, studioDatabaseUrl } from "../src/database.js";
import { readOnlyStudioProbes } from "./checkElevenwardIsolation.js";

const url = process.env.TASK_TEST_DATABASE_URL;
if (!url || !["127.0.0.1", "localhost"].includes(new URL(url).hostname)) {
  throw new Error("Use an explicit disposable local TASK_TEST_DATABASE_URL");
}
const STUDIO_ROLE = "studio_app";
const keepProbe = process.env.STUDIO_ISOLATION_KEEP_PROBE === "1";
const probeRole = keepProbe ? "studio_isolation_probe" : `studio_isolation_probe_${randomBytes(4).toString("hex")}`;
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
let studioDb;
let failed = false;
const seeded = { elevenward: randomUUID(), football: randomUUID() };
try {
  // --- The role exists and is not privileged ------------------------------------
  const role = await owner.query(
    "SELECT rolcanlogin, rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolreplication FROM pg_roles WHERE rolname=$1",
    [STUDIO_ROLE]
  );
  assert.equal(role.rowCount, 1, `role ${STUDIO_ROLE} does not exist (migration 019 not applied, or the migrating user cannot create roles)`);
  assert.deepEqual(role.rows[0], {
    rolcanlogin: false, rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolbypassrls: false, rolreplication: false
  });
  check(`${STUDIO_ROLE} exists as a NOLOGIN group role with no superuser, role, database, replication or RLS-bypass rights`);

  await owner.query(`DROP ROLE IF EXISTS ${quoteIdent(probeRole)}`);
  await owner.query(`CREATE ROLE ${quoteIdent(probeRole)} LOGIN INHERIT PASSWORD '${probePassword}' IN ROLE ${STUDIO_ROLE}`);
  const scopedUrl = new URL(url);
  scopedUrl.username = probeRole;
  scopedUrl.password = probePassword;
  scoped = new pg.Pool({ connectionString: scopedUrl.toString() });
  assert.equal((await scoped.query("SELECT current_user AS user")).rows[0].user, probeRole);
  check("a LOGIN member of studio_app connects");

  // Seed one Elevenward and one Football Era feedback row, as the owner.
  await owner.query(
    `INSERT INTO feedback_submissions (id, category, message, contact_email, source, platform, app_version, product)
     VALUES ($1, 'bug', 'elevenward isolation probe', 'player@example.test', 'settings', 'ios', '1.2.0', 'elevenward'),
            ($2, 'other', 'football isolation probe', NULL, 'settings', 'ios', '1.0.0', 'football_era')`,
    [seeded.elevenward, seeded.football]
  );
  for (const name of await readOnlyStudioProbes(scoped)) check(`read-only probe (production-safe): ${name}`);

  // --- Negative: every Elevenward relation, for every DML verb ---------------------
  const elevenwardTables = (await owner.query(
    `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'elevenward' AND c.relkind IN ('r', 'v', 'p') ORDER BY c.relname`
  )).rows.map((row) => row.relname);
  for (const table of elevenwardTables) {
    for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) {
      const allowed = await owner.query("SELECT has_table_privilege($1, $2, $3) AS ok", [probeRole, `elevenward.${quoteIdent(table)}`, privilege]);
      assert.equal(allowed.rows[0].ok, false, `${privilege} on elevenward.${table} must not be granted to studio_app`);
    }
  }
  const sequences = (await owner.query(
    "SELECT sequence_name FROM information_schema.sequences WHERE sequence_schema='elevenward' ORDER BY sequence_name"
  )).rows.map((row) => row.sequence_name);
  for (const sequence of sequences) {
    const allowed = await owner.query("SELECT has_sequence_privilege($1, $2, 'USAGE') AS ok", [probeRole, `elevenward.${quoteIdent(sequence)}`]);
    assert.equal(allowed.rows[0].ok, false, `USAGE on elevenward.${sequence}`);
  }
  check(`no privilege of any kind on the ${elevenwardTables.length} elevenward tables and views or the ${sequences.length} elevenward sequences`);

  const client = await scoped.connect();
  try {
    await client.query("BEGIN");
    for (const table of ["accounts", "sessions", "auth_identities", "career_slots", "entitlements", "staff_users", "staff_actions", "feedback_inbox"]) {
      await denied(client, `SELECT 1 FROM elevenward.${table} LIMIT 1`);
      await denied(client, `DELETE FROM elevenward.${table}`);
      await denied(client, `UPDATE elevenward.${table} SET id = id`);
    }
    await denied(client, "INSERT INTO elevenward.staff_actions (actor_hash, action, resource_type, resource_id) VALUES ('x', 'staff_signed_in', 'staff_user', 'x')");
    check("SELECT, UPDATE, DELETE and INSERT refused (42501) on Elevenward accounts, sessions, identities, career slots, entitlements, staff and the feedback view");

    // --- Negative: Elevenward rows of the shared feedback inbox -------------------
    assert.equal((await client.query("SELECT 1 FROM public.feedback_submissions WHERE id=$1", [seeded.elevenward])).rowCount, 0);
    assert.equal((await client.query("SELECT count(*)::int AS n FROM public.feedback_submissions WHERE product='elevenward'")).rows[0].n, 0);
    assert.equal((await client.query("SELECT 1 FROM public.feedback_submissions WHERE id=$1", [seeded.football])).rowCount, 1);
    assert.equal((await client.query("UPDATE public.feedback_submissions SET status='resolved', contact_email=NULL WHERE id=$1", [seeded.elevenward])).rowCount, 0);
    assert.equal((await client.query("DELETE FROM public.feedback_submissions WHERE id=$1", [seeded.elevenward])).rowCount, 0);
    assert.equal((await client.query("DELETE FROM public.feedback_submissions WHERE product='elevenward'")).rowCount, 0);
    await denied(
      client,
      `INSERT INTO public.feedback_submissions (id, category, message, source, platform, app_version, product)
       VALUES ($1, 'other', 'x', 'settings', 'ios', '1.0.0', 'elevenward')`,
      [randomUUID()]
    );
    await denied(client, "UPDATE public.feedback_submissions SET product='elevenward' WHERE id=$1", [seeded.football]);
    check("the shared inbox: an Elevenward row is invisible, cannot be updated or deleted (0 rows), a new Elevenward row is refused, and another product's row cannot be moved into Elevenward (row-level security, 42501)");

    // --- Negative: escalation -------------------------------------------------------
    await denied(client, "ALTER TABLE public.feedback_submissions DISABLE ROW LEVEL SECURITY");
    await denied(client, "ALTER TABLE public.feedback_submissions NO FORCE ROW LEVEL SECURITY");
    await denied(client, "DROP POLICY feedback_other_products ON public.feedback_submissions");
    await denied(client, "CREATE POLICY studio_probe ON public.feedback_submissions USING (true)");
    await denied(client, "CREATE TABLE public.studio_isolation_probe (id int)");
    await denied(client, "CREATE TABLE elevenward.studio_isolation_probe (id int)");
    await denied(client, "DROP TABLE public.installations");
    await denied(client, "TRUNCATE public.feedback_submissions");
    await denied(client, "GRANT elevenward_app TO CURRENT_USER");
    await denied(client, "SET ROLE elevenward_app");
    const ownerName = (await owner.query("SELECT current_user AS name")).rows[0].name;
    await denied(client, `SET ROLE ${quoteIdent(ownerName)}`);
    await denied(client, "SELECT public.apply_studio_role_grants()");
    await denied(client, "SELECT * FROM elevenward.erase_feedback_submission($1::uuid)", [seeded.elevenward]);
    await denied(client, "INSERT INTO public.schema_migrations (name) VALUES ('999_probe.sql')");
    await client.query("COMMIT");
    check("disabling or dropping the inbox policy, DDL in either schema, TRUNCATE, joining elevenward_app, SET ROLE to it or the owner, the grant and erasure functions and writing schema_migrations are all refused");
  } finally {
    client.release();
  }
  const elevenwardRow = await owner.query("SELECT status, contact_email, message FROM feedback_submissions WHERE id=$1", [seeded.elevenward]);
  assert.deepEqual(elevenwardRow.rows[0], { status: "new", contact_email: "player@example.test", message: "elevenward isolation probe" });
  check("the Elevenward feedback row is untouched (as the owner sees it)");

  // --- Positive: the studio routes' database layer as studio_app -----------------
  assert.equal(studioDatabaseUrl({ STUDIO_DATABASE_URL: "a", DATABASE_URL: "b" }), "a");
  assert.equal(studioDatabaseUrl({ DATABASE_URL: "b" }), "b");
  studioDb = createDatabase(scopedUrl.toString());
  assert.equal(await studioDb.ping(), true);
  const installation = await studioDb.createInstallation({ tokenHash: hash(`install-${randomUUID()}`), platform: "ios", appVersion: "1.0.0" });
  assert.ok(installation.id);
  check("ping and installation registration (Football Era) work as studio_app");

  const feedbackId = randomUUID();
  assert.ok(await studioDb.createFeedback({
    submissionId: feedbackId, category: "other", message: "studio probe", contactEmail: null, source: "settings", platform: "ios", appVersion: "1.0.0"
  }));
  const all = await studioDb.getFeedback({ limit: 100 });
  assert.ok(all.some((row) => row.id === feedbackId));
  assert.ok(all.every((row) => row.product !== "elevenward"), "no Elevenward row in the all-products list");
  assert.equal((await studioDb.getFeedback({ product: "elevenward", limit: 100 })).length, 0);
  assert.equal((await studioDb.getFeedbackSummary({ product: "elevenward" })).total, 0);
  assert.equal((await studioDb.updateFeedbackStatus(feedbackId, "reviewed")).status, "reviewed");
  assert.equal(await studioDb.updateFeedbackStatus(seeded.elevenward, "resolved"), null);
  check("the studio feedback inbox: create, list, summarise and triage Football Era feedback; Elevenward rows never listed and their status cannot change");

  const raw = randomBytes(32).toString("base64url");
  const account = await studioDb.createAccountSession({
    identity: { provider: "apple", subject: `studio-isolation-${randomUUID()}`, email: null },
    tokenHash: hash(raw),
    expiresAt: new Date(Date.now() + 86_400_000)
  });
  assert.equal((await studioDb.findAccountBySessionTokenHash(hash(raw)))?.id, account.id);
  await studioDb.revokeAccountSession(hash(raw));
  await studioDb.deleteAccount(account.id);
  check("Football Era account session create, lookup, revoke and account deletion");

  for (const read of ["getOverview", "getRetention", "getFunnel", "getBalance", "getLeaderboardHealth"]) {
    assert.ok(await studioDb[read](), read);
  }
  assert.ok(Array.isArray(await studioDb.getUsernameReports({ status: "new" })));
  check("studio console statistics and username reports read as studio_app");

  await owner.query("UPDATE feedback_submissions SET created_at = now() - interval '13 months' WHERE id = ANY($1::uuid[])", [[seeded.elevenward, feedbackId]]);
  const purge = await studioDb.purgeExpiredData();
  assert.ok(purge.feedback >= 1);
  const left = await owner.query("SELECT id FROM feedback_submissions WHERE id = ANY($1::uuid[])", [[seeded.elevenward, feedbackId]]);
  assert.deepEqual(left.rows.map((row) => row.id), [seeded.elevenward]);
  check("the shared retention purge as studio_app removes expired Football Era feedback and cannot remove Elevenward feedback (the Elevenward purge owns those rows)");

  await studioDb.deleteInstallation(installation.id);
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  if (studioDb) await studioDb.close();
  if (scoped) await scoped.end();
  await owner.query("DELETE FROM feedback_submissions WHERE id = ANY($1::uuid[])", [[seeded.elevenward, seeded.football]]).catch(() => {});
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
