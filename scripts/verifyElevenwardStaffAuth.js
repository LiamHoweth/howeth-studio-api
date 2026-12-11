// Real-PostgreSQL verification for per-person staff identity (migration 017,
// docs/ELEVENWARD_STAFF_IDENTITY.md): sign-in, roles, CSRF, sessions, replay and
// lockout, audit rows that name the person, break-glass, retention and the CLI.
// Requires a migrated, disposable, loopback TASK_TEST_DATABASE_URL (the owner or
// a scoped elevenward_app member). Uses fresh emails, so it can run repeatedly.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import pg from "pg";
import { createApp } from "../src/app.js";
import { createElevenwardDatabase } from "../src/elevenwardDatabase.js";
import {
  CSRF_HEADER, SESSION_IDLE_MS, encryptTotpSecret, generateTotpSecret, hashStaffPassword, totpCode, totpStep
} from "../src/elevenwardStaffAuth.js";

const url = process.env.TASK_TEST_DATABASE_URL;
if (!url || !["127.0.0.1", "localhost"].includes(new URL(url).hostname)) {
  throw new Error("Use an explicit disposable local TASK_TEST_DATABASE_URL");
}
const SECRET_KEY = randomBytes(32).toString("base64url");
const PASSWORD = "staff verification password";
const run = randomBytes(4).toString("hex");
const pool = new pg.Pool({ connectionString: url });
const db = createElevenwardDatabase(url);
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const results = [];
const check = (name) => results.push(name);
let clock = Date.now();

async function staff(role) {
  const secret = generateTotpSecret();
  const email = `${role}-${run}@example.test`;
  const user = await db.createStaffUser({
    email, role, passwordHash: await hashStaffPassword(PASSWORD),
    totpSecretCiphertext: encryptTotpSecret(secret, { ELEVENWARD_STAFF_SECRET_KEY: SECRET_KEY })
  });
  return { ...user, secret };
}

const servers = [];
async function start(env = {}) {
  const app = createApp({
    database: { async ping() { return true; } },
    env: { ELEVENWARD_STAFF_SECRET_KEY: SECRET_KEY, ADMIN_DASHBOARD_USER: "studio", ADMIN_DASHBOARD_PASSWORD: "shared-password-value", ...env },
    providerAuth: {},
    elevenwardDatabase: db,
    elevenwardProviderAuth: {},
    elevenwardContentStore: { async put() { return "https://x"; }, async get() { return "{}"; }, async head() { return true; } },
    elevenwardContentSigner: { sign() { return "sig"; } },
    elevenwardHealth: { accessImpl: async () => undefined, cacheMs: 0 },
    elevenwardStaffNow: () => clock
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}/v1/elevenward`;
  const call = (path, { headers = {}, ...init } = {}) => fetch(base + path, { ...init, headers: { "content-type": "application/json", ...headers } });
  call.base = `http://127.0.0.1:${server.address().port}`;
  return call;
}

async function signIn(call, user, stepOffset = 0) {
  const response = await call("/staff/sessions", {
    method: "POST",
    body: JSON.stringify({ email: user.email, password: PASSWORD, code: totpCode(user.secret, totpStep(clock) + stepOffset) })
  });
  const body = await response.json();
  return { status: response.status, body, cookies: response.headers.getSetCookie().map((line) => line.split(";")[0]).join("; "), csrf: body.csrfToken };
}

const BASIC = `Basic ${Buffer.from("studio:shared-password-value").toString("base64")}`;
let failed = false;
try {
  // Break-glass while no staff member exists (fresh database) is covered by the unit tests; here the
  // real count decides once people exist.
  const viewer = await staff("viewer");
  const operator = await staff("operator");
  const admin = await staff("admin");
  const call = await start();

  const v = await signIn(call, viewer);
  assert.equal(v.status, 201, JSON.stringify(v.body));
  const token = v.cookies.match(/__Host-elw_staff=([^;]+)/)[1];
  const stored = await pool.query("SELECT token_hash, csrf_hash FROM elevenward.staff_sessions WHERE staff_user_id=$1", [viewer.id]);
  assert.deepEqual(stored.rows, [{ token_hash: sha256(token), csrf_hash: sha256(v.csrf) }]);
  const leaked = await pool.query(
    "SELECT count(*)::int AS n FROM elevenward.staff_sessions WHERE token_hash=$1 OR csrf_hash=$2", [token, v.csrf]
  );
  assert.equal(leaked.rows[0].n, 0);
  const userRow = (await pool.query("SELECT password_hash, totp_secret_ciphertext, totp_confirmed_at FROM elevenward.staff_users WHERE id=$1", [viewer.id])).rows[0];
  assert.ok(userRow.password_hash.startsWith("scrypt$") && !userRow.totp_secret_ciphertext.includes(viewer.secret));
  assert.ok(userRow.totp_confirmed_at, "the first good code confirms enrolment");
  check("sign-in stores only SHA-256 hashes of the session and CSRF tokens; the password is scrypt and the TOTP secret is ciphertext");

  assert.equal((await call("/admin/operations", { headers: { cookie: v.cookies } })).status, 200);
  const viewerWrite = await call("/admin/content/releases/9.9.9/publish", { method: "POST", headers: { cookie: v.cookies, [CSRF_HEADER]: v.csrf } });
  assert.equal(viewerWrite.status, 403);
  check("a viewer reads operations and is refused a write (403)");

  const o = await signIn(call, operator);
  const noCsrf = await call("/admin/username-reports/1", { method: "PATCH", body: JSON.stringify({ action: "dismiss" }), headers: { cookie: o.cookies } });
  assert.equal(noCsrf.status, 403);
  const withCsrf = await call("/admin/username-reports/00000000-0000-4000-8000-000000000000", { method: "PATCH", body: JSON.stringify({ action: "dismiss" }), headers: { cookie: o.cookies, [CSRF_HEADER]: o.csrf } });
  assert.equal(withCsrf.status, 404, "past the gate, the unknown report is a 404");
  assert.equal((await call("/admin/staff", { headers: { cookie: o.cookies } })).status, 403);
  check("an operator write without the CSRF header is 403; with it the request reaches the route; staff administration needs admin");

  // Elevenward feedback triage (migration 018): reads and status changes name the person.
  const feedbackId = (await pool.query(
    `INSERT INTO elevenward.feedback_inbox (id, category, message, source, platform, app_version, product)
     VALUES (gen_random_uuid(), 'bug', 'staff triage probe', 'settings', 'ios', '1.2.1', 'elevenward') RETURNING id`
  )).rows[0].id;
  const inbox = await call("/admin/feedback?status=new", { headers: { cookie: v.cookies } });
  assert.equal(inbox.status, 200);
  assert.ok((await inbox.json()).submissions.some((row) => row.id === feedbackId));
  assert.equal((await call(`/admin/feedback/${feedbackId}`, { method: "PATCH", body: JSON.stringify({ status: "reviewed" }), headers: { cookie: v.cookies, [CSRF_HEADER]: v.csrf } })).status, 403);
  const triage = await call(`/admin/feedback/${feedbackId}`, { method: "PATCH", body: JSON.stringify({ status: "reviewed" }), headers: { cookie: o.cookies, [CSRF_HEADER]: o.csrf } });
  assert.equal(triage.status, 200, await triage.clone().text());
  assert.equal((await pool.query("SELECT status FROM elevenward.feedback_inbox WHERE id=$1", [feedbackId])).rows[0].status, "reviewed");
  const feedbackTrail = await pool.query(
    `SELECT action, actor_staff_id, resource_type, metadata FROM elevenward.staff_actions
     WHERE (action='feedback_status_changed' AND resource_id=$1) OR (action='feedback_inbox_viewed' AND actor_staff_id=$2) ORDER BY id`,
    [feedbackId, viewer.id]
  );
  assert.deepEqual(feedbackTrail.rows, [
    { action: "feedback_inbox_viewed", actor_staff_id: viewer.id, resource_type: "feedback_inbox", metadata: feedbackTrail.rows[0].metadata },
    { action: "feedback_status_changed", actor_staff_id: operator.id, resource_type: "feedback_submission", metadata: { from: "new", to: "reviewed" } }
  ]);
  check("Elevenward feedback: a viewer reads (audited with actor_staff_id), cannot change a status (403); an operator's change is stored and audited with actor_staff_id and from/to");

  // Migration 019: the change and its audit row are one transaction. An audit row the database refuses (an
  // actor hash that fails its CHECK) leaves the status unchanged.
  await assert.rejects(db.updateElevenwardFeedbackStatus(feedbackId, "resolved", { actorHash: "not-a-hash", actorStaffId: null }));
  assert.equal((await pool.query("SELECT status FROM elevenward.feedback_inbox WHERE id=$1", [feedbackId])).rows[0].status, "reviewed");
  check("a status change whose audit row cannot be written is rolled back (status unchanged)");

  // A player's erasure request: operator + CSRF + confirm; the ticket's personal data is blanked and audited.
  await pool.query("UPDATE elevenward.feedback_inbox SET status='reviewed' WHERE id=$1", [feedbackId]);
  const eraseUrl = `/admin/feedback/${feedbackId}/erasure`;
  const eraseBody = JSON.stringify({ confirm: "erase" });
  assert.equal((await call(eraseUrl, { method: "POST", body: eraseBody, headers: { cookie: v.cookies, [CSRF_HEADER]: v.csrf } })).status, 403);
  assert.equal((await call(eraseUrl, { method: "POST", body: eraseBody, headers: { cookie: o.cookies } })).status, 403);
  assert.equal((await call(eraseUrl, { method: "POST", body: "{}", headers: { cookie: o.cookies, [CSRF_HEADER]: o.csrf } })).status, 400);
  const erasure = await call(eraseUrl, { method: "POST", body: eraseBody, headers: { cookie: o.cookies, [CSRF_HEADER]: o.csrf } });
  assert.equal(erasure.status, 200, await erasure.clone().text());
  assert.equal((await erasure.json()).erasure.hadMessage, true);
  const erasedRow = await pool.query("SELECT message, contact_email, diagnostics, status FROM elevenward.feedback_inbox WHERE id=$1", [feedbackId]);
  assert.deepEqual(erasedRow.rows[0], { message: "[erased on request]", contact_email: null, diagnostics: {}, status: "reviewed" });
  const erasureTrail = await pool.query(
    "SELECT actor_staff_id, resource_type, metadata FROM elevenward.staff_actions WHERE action='feedback_erased' AND resource_id=$1",
    [feedbackId]
  );
  assert.deepEqual(erasureTrail.rows, [{ actor_staff_id: operator.id, resource_type: "feedback_submission", metadata: { contactEmail: false, message: true } }]);
  assert.equal((await call("/admin/feedback/00000000-0000-4000-8000-000000000000/erasure", { method: "POST", body: eraseBody, headers: { cookie: o.cookies, [CSRF_HEADER]: o.csrf } })).status, 404);
  await pool.query("DELETE FROM public.feedback_submissions WHERE id=$1", [feedbackId]).catch(() => {});
  check("erasure request: a viewer (403), a missing CSRF header (403) and a missing confirmation (400) are refused; an operator blanks the message, contact email and diagnostics, keeps the status, and the audit row names the person");

  // The studio console page opens with the staff session alone, scoped to Elevenward.
  const root = (path, headers = {}) => fetch(new URL(path, (call.base ?? "")).toString(), { headers });
  const consolePage = await root("/admin", { cookie: v.cookies });
  assert.equal(consolePage.status, 200);
  const directory = await (await root("/api/v1/admin/apps", { cookie: v.cookies })).json();
  assert.deepEqual(directory.apps.map((app) => app.id), ["elevenward"]);
  assert.equal(directory.session.staff.email, viewer.email);
  check("the studio console (/admin) opens with a staff session and no shared credential; its app directory lists only Elevenward");

  const a = await signIn(call, admin);
  const changed = await call(`/admin/staff/${operator.id}`, { method: "PATCH", body: JSON.stringify({ role: "viewer" }), headers: { cookie: a.cookies, [CSRF_HEADER]: a.csrf } });
  assert.equal(changed.status, 200);
  const trail = await pool.query(
    `SELECT a.action, a.actor_staff_id, a.actor_hash, a.metadata FROM elevenward.staff_actions a
     WHERE a.resource_id=$1 AND a.action='staff_role_changed'`, [operator.id]
  );
  assert.deepEqual(trail.rows, [{ action: "staff_role_changed", actor_staff_id: admin.id, actor_hash: sha256(`staff-user:${admin.id}`), metadata: { from: "operator", to: "viewer" } }]);
  assert.equal((await call("/admin/operations", { headers: { cookie: o.cookies } })).status, 401, "a role change ends the person's sessions");
  const listed = await (await call("/admin/operations", { headers: { cookie: a.cookies } })).json();
  assert.ok(listed.actions.some((row) => row.action === "staff_role_changed" && row.actor.email === admin.email));
  check("the role change is audited with actor_staff_id = the admin, ends the changed person's sessions, and the operations feed names the person");

  // Replay: two concurrent sign-ins with the same code; exactly one wins.
  const code = totpCode(admin.secret, totpStep(clock) + 1);
  const pair = await Promise.all([1, 2].map(() => call("/staff/sessions", { method: "POST", body: JSON.stringify({ email: admin.email, password: PASSWORD, code }) })));
  assert.deepEqual(pair.map((r) => r.status).sort(), [201, 401]);
  check("the same TOTP code used concurrently signs in exactly once (compare-and-set on totp_last_step)");

  // Lockout persists in the database.
  for (let i = 0; i < 5; i += 1) {
    await call("/staff/sessions", { method: "POST", body: JSON.stringify({ email: viewer.email, password: "not the password", code: "000000" }) });
  }
  const locked = (await pool.query("SELECT locked_until FROM elevenward.staff_users WHERE id=$1", [viewer.id])).rows[0].locked_until;
  assert.ok(new Date(locked).getTime() > Date.now());
  clock += 31_000;
  assert.equal((await signIn(call, viewer)).status, 401, "locked");
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM elevenward.staff_actions WHERE actor_staff_id=$1 AND action='staff_sign_in_failed'", [viewer.id])).rows[0].n, 5);
  check("five failures lock the person for 15 minutes; failures are audited against the person");

  // Idle expiry and disabled people.
  await pool.query("UPDATE elevenward.staff_sessions SET last_seen_at = now() - ($1::int * interval '1 millisecond') - interval '1 second' WHERE staff_user_id=$2", [SESSION_IDLE_MS, admin.id]);
  assert.equal((await call("/admin/operations", { headers: { cookie: a.cookies } })).status, 401);
  clock += 31_000;
  const a2 = await signIn(call, admin);
  assert.equal(a2.status, 201);
  await pool.query("UPDATE elevenward.staff_users SET disabled_at = now() WHERE id=$1", [admin.id]);
  assert.equal((await call("/admin/operations", { headers: { cookie: a2.cookies } })).status, 401);
  await pool.query("UPDATE elevenward.staff_users SET disabled_at = NULL WHERE id=$1", [admin.id]);
  check("a session idle for 30 minutes, or of a disabled person, is refused");

  // Break-glass with the real count.
  assert.ok(await db.countActiveStaffUsers() >= 1);
  assert.equal((await call("/admin/operations", { headers: { authorization: BASIC } })).status, 401);
  const forced = await start({ ELEVENWARD_STAFF_BREAK_GLASS: "1" });
  assert.equal((await forced("/admin/operations", { headers: { authorization: BASIC } })).status, 200);
  check("with staff enrolled, the shared Basic credential is refused unless ELEVENWARD_STAFF_BREAK_GLASS=1");

  // Audit rows anchor people: a staff member with audit rows cannot be deleted.
  await assert.rejects(pool.query("DELETE FROM elevenward.staff_users WHERE id=$1", [admin.id]), (error) => error.code === "23503" || error.code === "42501");
  check("a staff member referenced by audit rows cannot be deleted (FK RESTRICT, or no DELETE right as the scoped role)");

  // Retention: old sessions are purged.
  await pool.query("UPDATE elevenward.staff_sessions SET expires_at = now() - interval '31 days' WHERE staff_user_id=$1", [viewer.id]);
  const purge = await db.purgeExpiredData();
  assert.ok(purge.staff_sessions >= 1);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM elevenward.staff_sessions WHERE staff_user_id=$1", [viewer.id])).rows[0].n, 0);
  check("the retention purge removes staff sessions 30 days after expiry");

  // The enrolment CLI (password on stdin, URI printed once, audited).
  const cliEnv = { ...process.env, ELEVENWARD_DATABASE_URL: url, DATABASE_URL: url, ELEVENWARD_STAFF_SECRET_KEY: SECRET_KEY };
  const cliEmail = `cli-${run}@example.test`;
  const out = execFileSync(process.execPath, ["scripts/elevenwardStaff.js", "add", "--email", cliEmail, "--role", "operator"], { env: cliEnv, input: PASSWORD, encoding: "utf8" });
  const uri = out.match(/otpauth:\/\/totp\/[^\s]+/)[0];
  const cliUser = { email: cliEmail, secret: new URL(uri).searchParams.get("secret") };
  // A fresh server: the sign-in rate limit (12 per 15 minutes per client) is spent above.
  const throttled = await call("/staff/sessions", { method: "POST", body: JSON.stringify({ email: cliEmail, password: PASSWORD, code: "000000" }) });
  assert.equal(throttled.status, 429);
  const cliCall = await start();
  assert.equal((await signIn(cliCall, cliUser)).status, 201);
  execFileSync(process.execPath, ["scripts/elevenwardStaff.js", "disable", "--email", cliEmail], { env: cliEnv, encoding: "utf8" });
  const cliTrail = await pool.query(
    `SELECT a.action FROM elevenward.staff_actions a JOIN elevenward.staff_users u ON u.id::text = a.resource_id
     WHERE u.email=$1 ORDER BY a.id`, [cliEmail]
  );
  assert.deepEqual(cliTrail.rows.map((row) => row.action), ["staff_created", "staff_signed_in", "staff_disabled"]);
  assert.throws(() => execFileSync(process.execPath, ["scripts/elevenwardStaff.js", "add", "--email", `x-${cliEmail}`, "--role", "viewer"], { env: cliEnv, input: "short", encoding: "utf8", stdio: "pipe" }));
  check("the 13th sign-in attempt from one client within 15 minutes is rate-limited (429)");
  check("CLI: add (password from stdin, enrolment URI shown once) lets the person sign in; disable is audited; a short password is refused");
} catch (error) {
  failed = true;
  console.error(error);
} finally {
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  await db.close();
  await pool.end();
}
for (const name of results) console.log(`ok - ${name}`);
console.log(`${failed ? "FAILED" : "passed"}: ${results.length} staff identity checks`);
process.exitCode = failed ? 1 : 0;
