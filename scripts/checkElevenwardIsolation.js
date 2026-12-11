// Read-only isolation probes for the API's two scoped database connections
// (docs/ELEVENWARD_DB_ROLES.md). Safe against staging and production: every probe
// runs inside one transaction that is always rolled back, reads no row content
// and changes nothing. Run with the API's own connection strings:
//
//   ELEVENWARD_DATABASE_URL=... STUDIO_DATABASE_URL=... node scripts/checkElevenwardIsolation.js
//
// With ELEVENWARD_DATABASE_URL it passes only when that connection is a scoped
// member of elevenward_app: other products' tables and all DDL are refused, and the
// feedback view is limited to Elevenward rows. With STUDIO_DATABASE_URL it passes
// only when that connection is a scoped member of studio_app: nothing in the
// elevenward schema is reachable, and the shared feedback inbox hides and refuses
// Elevenward rows. Set both to check both directions (each one that is set must
// pass). scripts/verifyElevenwardIsolation.js and scripts/verifyStudioIsolation.js
// run the same probes on a disposable database, plus the write checks.
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import pg from "pg";

const quoteIdent = (value) => `"${value.replaceAll('"', '""')}"`;

async function refused(client, sql, code = "42501") {
  await client.query("SAVEPOINT probe");
  try {
    await client.query(sql);
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT probe");
    assert.equal(error.code, code, `${sql}: expected SQLSTATE ${code}, got ${error.code} (${error.message})`);
    return;
  }
  await client.query("ROLLBACK TO SAVEPOINT probe");
  assert.fail(`${sql}: expected SQLSTATE ${code}, but it succeeded`);
}

/** Runs every read-only probe on one pooled connection; returns the names of the passed checks. */
export async function readOnlyIsolationProbes(pool) {
  const passed = [];
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ WRITE");
    const me = (await client.query(
      `SELECT r.rolname, r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb,
              pg_has_role(current_user, 'elevenward_app', 'USAGE') AS member
       FROM pg_roles r WHERE r.rolname = current_user`
    )).rows[0];
    assert.equal(me.rolsuper, false, "the connection is a superuser");
    assert.equal(me.rolbypassrls, false, "the connection bypasses row-level security");
    assert.equal(me.rolcreaterole, false, "the connection can create roles");
    assert.equal(me.rolcreatedb, false, "the connection can create databases");
    assert.equal(me.member, true, "the connection is not a member of elevenward_app");
    const owned = (await client.query(
      `SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE pg_has_role(current_user, c.relowner, 'USAGE') AND n.nspname IN ('public', 'elevenward')`
    )).rows[0].n;
    assert.equal(owned, 0, "the connection owns (or inherits ownership of) tables, so it can run DDL");
    passed.push("connection is a non-privileged member of elevenward_app and owns no public or elevenward relation");

    // pg_tables lists every table whatever the caller may read; information_schema would hide them.
    const tables = (await client.query(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'schema_migrations' ORDER BY tablename"
    )).rows.map((row) => row.tablename);
    assert.ok(tables.length > 0, "no other public tables found");
    for (const table of tables) await refused(client, `SELECT 1 FROM public.${quoteIdent(table)} LIMIT 1`);
    passed.push(`SELECT refused on all ${tables.length} other public tables`);

    await refused(client, "CREATE TABLE public.elevenward_isolation_check (id int)");
    await refused(client, "CREATE TABLE elevenward.isolation_check (id int)");
    await refused(client, "DROP TABLE elevenward.accounts");
    await refused(client, "ALTER TABLE elevenward.accounts ADD COLUMN isolation_check int");
    await refused(client, "TRUNCATE elevenward.accounts");
    await refused(client, "CREATE ROLE elevenward_isolation_check");
    passed.push("CREATE TABLE (public and elevenward), DROP, ALTER, TRUNCATE and CREATE ROLE refused");

    const foreign = (await client.query(
      "SELECT count(*)::int AS n FROM elevenward.feedback_inbox WHERE product IS DISTINCT FROM 'elevenward'"
    )).rows[0].n;
    assert.equal(foreign, 0);
    passed.push("elevenward.feedback_inbox exposes no other product's rows");
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
  return passed;
}

/**
 * The other direction: the studio routes' connection (a member of studio_app) reaches nothing of Elevenward.
 * Runs on one pooled connection inside a rolled-back transaction; returns the names of the passed checks.
 */
export async function readOnlyStudioProbes(pool) {
  const passed = [];
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ WRITE");
    const me = (await client.query(
      `SELECT r.rolname, r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb,
              pg_has_role(current_user, 'studio_app', 'USAGE') AS member,
              pg_has_role(current_user, 'elevenward_app', 'USAGE') AS elevenward_member
       FROM pg_roles r WHERE r.rolname = current_user`
    )).rows[0];
    assert.equal(me.rolsuper, false, "the connection is a superuser");
    assert.equal(me.rolbypassrls, false, "the connection bypasses row-level security");
    assert.equal(me.rolcreaterole, false, "the connection can create roles");
    assert.equal(me.rolcreatedb, false, "the connection can create databases");
    assert.equal(me.member, true, "the connection is not a member of studio_app");
    assert.equal(me.elevenward_member, false, "the connection is also a member of elevenward_app");
    const owned = (await client.query(
      `SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE pg_has_role(current_user, c.relowner, 'USAGE') AND n.nspname IN ('public', 'elevenward')`
    )).rows[0].n;
    assert.equal(owned, 0, "the connection owns (or inherits ownership of) tables, so it bypasses row-level security and can run DDL");
    passed.push("connection is a non-privileged member of studio_app (not of elevenward_app) and owns no public or elevenward relation");

    const schema = (await client.query(
      "SELECT has_schema_privilege(current_user, 'elevenward', 'USAGE') AS usage, has_schema_privilege(current_user, 'elevenward', 'CREATE') AS create"
    )).rows[0];
    assert.deepEqual(schema, { usage: false, create: false }, "the connection has rights on schema elevenward");
    const relations = (await client.query(
      `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'elevenward' AND c.relkind IN ('r', 'v', 'p') ORDER BY c.relname`
    )).rows.map((row) => row.relname);
    assert.ok(relations.length >= 25, "elevenward tables not found");
    for (const relation of relations) await refused(client, `SELECT 1 FROM elevenward.${quoteIdent(relation)} LIMIT 1`);
    passed.push(`no USAGE on schema elevenward: SELECT refused on all ${relations.length} elevenward tables and views (accounts, sessions, staff, entitlements and the feedback views included)`);
    const functions = (await client.query(
      "SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'elevenward'"
    )).rows[0].n;
    await refused(client, "SELECT * FROM elevenward.erase_feedback_submission(NULL::uuid)");
    await refused(client, "SELECT elevenward.apply_app_role_grants()");
    passed.push(`no elevenward function is callable without schema USAGE (${functions} in the schema; the erasure and grant functions probed)`);

    const elevenwardRows = (await client.query(
      "SELECT count(*)::int AS n FROM public.feedback_submissions WHERE product = 'elevenward'"
    )).rows[0].n;
    assert.equal(elevenwardRows, 0, "Elevenward feedback rows are visible in the shared inbox");
    await refused(
      client,
      `INSERT INTO public.feedback_submissions (id, category, message, source, platform, app_version, product)
       VALUES (gen_random_uuid(), 'other', 'isolation check', 'settings', 'ios', '0.0.0', 'elevenward')`
    );
    passed.push("the shared feedback inbox hides Elevenward rows and refuses a new one (row-level security)");

    await refused(client, "CREATE TABLE public.studio_isolation_check (id int)");
    await refused(client, "CREATE TABLE elevenward.studio_isolation_check (id int)");
    await refused(client, "ALTER TABLE public.feedback_submissions DISABLE ROW LEVEL SECURITY");
    await refused(client, "DROP POLICY feedback_other_products ON public.feedback_submissions");
    await refused(client, "CREATE ROLE studio_isolation_check");
    await refused(client, "SET ROLE elevenward_app");
    passed.push("CREATE TABLE (public and elevenward), disabling row-level security, dropping its policy, CREATE ROLE and SET ROLE elevenward_app refused");
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
  return passed;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const targets = [
    ["ELEVENWARD_DATABASE_URL", "Elevenward routes (elevenward_app)", readOnlyIsolationProbes],
    ["STUDIO_DATABASE_URL", "other products' routes (studio_app)", readOnlyStudioProbes]
  ].filter(([name]) => process.env[name]);
  if (!targets.length) throw new Error("Set ELEVENWARD_DATABASE_URL and/or STUDIO_DATABASE_URL (the API's scoped connection strings)");
  for (const [name, label, probes] of targets) {
    const pool = new pg.Pool({ connectionString: process.env[name], max: 1 });
    try {
      console.log(`# ${label}`);
      for (const check of await probes(pool)) console.log(`ok - ${check}`);
      console.log(`passed: ${name}`);
    } catch (error) {
      console.error(`FAILED: ${name}: ${error.message}`);
      process.exitCode = 1;
    } finally {
      await pool.end();
    }
  }
}
