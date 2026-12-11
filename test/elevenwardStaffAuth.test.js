// Per-person staff identity (migration 017, docs/ELEVENWARD_STAFF_IDENTITY.md):
// sign-in with password + TOTP, roles, session cookie, double-submit CSRF,
// audit rows naming the person, and the break-glass rule for the shared
// credential. scripts/verifyElevenwardStaffAuth.js repeats the flow on PostgreSQL.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, describe, it } from "node:test";
import { createApp } from "../src/app.js";
import {
  CSRF_COOKIE, CSRF_HEADER, SESSION_COOKIE, SESSION_IDLE_MS, base32Decode, base32Encode, encryptTotpSecret,
  generateTotpSecret, hashStaffPassword, roleAllows, totpCode, totpStep, verifyStaffPassword, verifyTotp
} from "../src/elevenwardStaffAuth.js";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const SECRET_KEY = "staff-secret-key-for-tests-0123456789abcdef";
const BASIC = `Basic ${Buffer.from("studio:shared-dashboard-password").toString("base64")}`;
const PASSWORD = "correct horse battery staple";

function fakeDatabase() {
  const users = new Map();
  const sessions = new Map();
  const actions = [];
  const feedback = new Map([["fb-1", { id: "fb-1", product: "elevenward", status: "new", message: "Hi", contact_email: "player@example.test" }]]);
  let clock = Date.now();
  const db = {
    users, sessions, actions, feedback, auditArguments: [],
    advance(ms) { clock += ms; },
    now: () => clock,
    async ping() { return true; },
    async appliedMigrations() { return []; },
    async getOperationalSummary() { return { accounts: 0 }; },
    async listStaffActions() { return actions.slice().reverse(); },
    async recordStaffAction(row) { actions.push({ actorStaffId: null, ...row }); },
    async listContentReleases() { return []; },
    async publishContentRelease(version) {
      return { release_version: version, min_client_version: "1.0.0", checksum: "a".repeat(64), signature: "s", locales: ["en"], public_url: "https://x/y", status: "published", published_at: new Date() };
    },
    async resolveUsernameReport(id) { return { id, status: "dismissed" }; },
    async getElevenwardFeedbackInbox({ status = null } = {}) {
      const rows = [...feedback.values()].filter((row) => !status || row.status === status);
      return { summary: { total: feedback.size, unread: [...feedback.values()].filter((row) => row.status === "new").length }, submissions: rows };
    },
    // Like the PostgreSQL layer, the change and its audit row (when an actor is given) are one unit.
    async updateElevenwardFeedbackStatus(id, status, audit = null) {
      const row = feedback.get(id);
      if (!row) return null;
      db.auditArguments.push(["status", audit]);
      const before = { id, status: row.status };
      row.status = status;
      if (audit) actions.push({ ...audit, action: "feedback_status_changed", resourceType: "feedback_submission", resourceId: id, metadata: { from: before.status, to: status } });
      return { before, after: { id, status } };
    },
    async eraseElevenwardFeedback(id, audit = null) {
      const row = feedback.get(id);
      if (!row) return null;
      db.auditArguments.push(["erase", audit]);
      const erased = { id, hadContactEmail: row.contact_email !== null, hadMessage: row.message !== "[erased on request]", erasedAt: new Date(clock).toISOString() };
      Object.assign(row, { contact_email: null, message: "[erased on request]", diagnostics: {} });
      if (audit) actions.push({ ...audit, action: "feedback_erased", resourceType: "feedback_submission", resourceId: id, metadata: { contactEmail: erased.hadContactEmail, message: erased.hadMessage } });
      return erased;
    },
    async countActiveStaffUsers() { return [...users.values()].filter((u) => !u.disabled_at && u.totp_secret_ciphertext).length; },
    async findStaffUserByEmail(email) { return [...users.values()].find((u) => u.email === email) ?? null; },
    async recordStaffSignInFailure(id, { maxFailures, lockoutMs }) {
      const u = users.get(id);
      u.failed_sign_ins += 1;
      if (u.failed_sign_ins >= maxFailures) { u.failed_sign_ins = 0; u.locked_until = new Date(clock + lockoutMs); }
    },
    async completeStaffSignIn({ staffUserId, step, tokenHash, csrfHash, expiresAt }) {
      const u = users.get(staffUserId);
      if (u.disabled_at || (u.totp_last_step != null && u.totp_last_step >= step)) return null;
      Object.assign(u, { totp_last_step: step, failed_sign_ins: 0, locked_until: null });
      sessions.set(tokenHash, { staffUserId, csrfHash, expiresAt: expiresAt.getTime(), lastSeen: clock, revoked: false });
      return { id: randomUUID(), expires_at: expiresAt };
    },
    async findStaffSession(tokenHash, { idleMs }) {
      const s = sessions.get(tokenHash);
      const u = s && users.get(s.staffUserId);
      if (!s || s.revoked || s.expiresAt <= clock || s.lastSeen <= clock - idleMs || u.disabled_at) return null;
      s.lastSeen = clock;
      return { csrfHash: s.csrfHash, staff: { id: u.id, email: u.email, role: u.role } };
    },
    async revokeStaffSession(tokenHash) { const s = sessions.get(tokenHash); if (s) s.revoked = true; },
    async listStaffUsers() { return [...users.values()].map((u) => ({ id: u.id, email: u.email, role: u.role })); },
    async updateStaffUser(id, { role, disabled }) {
      const u = users.get(id);
      if (!u) return null;
      const before = { id, role: u.role, disabledAt: u.disabled_at };
      if (role) u.role = role;
      if (typeof disabled === "boolean") u.disabled_at = disabled ? new Date() : null;
      for (const s of sessions.values()) if (s.staffUserId === id) s.revoked = true;
      return { before, after: { id, email: u.email, role: u.role, disabledAt: u.disabled_at } };
    }
  };
  return db;
}

async function addStaff(db, email, role, { disabled = false } = {}) {
  const secret = generateTotpSecret();
  const id = randomUUID();
  db.users.set(id, {
    id, email, role, password_hash: await hashStaffPassword(PASSWORD),
    totp_secret_ciphertext: encryptTotpSecret(secret, { ELEVENWARD_STAFF_SECRET_KEY: SECRET_KEY }),
    totp_last_step: null, failed_sign_ins: 0, locked_until: null, disabled_at: disabled ? new Date() : null
  });
  return { id, email, secret };
}

const servers = [];
async function start(db, envOverrides = {}, { database = { async ping() { return true; } } } = {}) {
  const env = {
    ELEVENWARD_STAFF_SECRET_KEY: SECRET_KEY,
    ADMIN_DASHBOARD_USER: "studio",
    ADMIN_DASHBOARD_PASSWORD: "shared-dashboard-password",
    ADMIN_API_KEY: "admin-api-key-value-for-tests",
    ...envOverrides
  };
  const app = createApp({
    database,
    env,
    providerAuth: {},
    elevenwardDatabase: db,
    elevenwardProviderAuth: {},
    elevenwardContentStore: { async put() { return "https://x"; }, async get() { return "{}"; }, async head() { return true; } },
    elevenwardContentSigner: { sign() { return "sig"; } },
    elevenwardHealth: { accessImpl: async () => undefined, cacheMs: 0 },
    elevenwardStaffNow: db.now
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  servers.push(server);
  const origin = `http://127.0.0.1:${server.address().port}`;
  const base = `${origin}/v1/elevenward`;
  const call = (path, { headers = {}, ...init } = {}) => fetch(base + path, { ...init, headers: { "content-type": "application/json", ...headers } });
  // The studio console and its /api/v1/admin directory live outside /v1/elevenward.
  call.root = (path, { headers = {}, ...init } = {}) => fetch(origin + path, { ...init, headers: { "content-type": "application/json", ...headers } });
  return call;
}
after(() => Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve)))));

/** Signs in and returns the cookie header, the CSRF token and the raw Set-Cookie lines. */
async function signIn(call, db, staff, { code } = {}) {
  const response = await call("/staff/sessions", {
    method: "POST",
    body: JSON.stringify({ email: staff.email, password: PASSWORD, code: code ?? totpCode(staff.secret, totpStep(db.now())) })
  });
  const setCookie = response.headers.getSetCookie();
  const body = await response.json();
  const cookies = setCookie.map((line) => line.split(";")[0]).join("; ");
  return { response, body, setCookie, cookies, csrf: body.csrfToken };
}

describe("staff identity primitives", () => {
  it("computes RFC 6238 SHA-1 codes (Appendix B vectors, 6 digits)", () => {
    const secret = base32Encode(Buffer.from("12345678901234567890"));
    assert.equal(secret, "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    assert.deepEqual(base32Decode(secret), Buffer.from("12345678901234567890"));
    assert.equal(totpCode(secret, totpStep(59_000)), "287082");
    assert.equal(totpCode(secret, totpStep(1_111_111_109_000)), "081804");
    assert.equal(totpCode(secret, totpStep(2_000_000_000_000)), "279037");
  });

  it("accepts the adjacent step, refuses replays and malformed codes", () => {
    const secret = generateTotpSecret();
    const now = 1_800_000_000_000;
    const step = totpStep(now);
    assert.equal(verifyTotp(secret, totpCode(secret, step - 1), now), step - 1);
    assert.equal(verifyTotp(secret, totpCode(secret, step + 2), now), null);
    assert.equal(verifyTotp(secret, totpCode(secret, step), now, step), null);
    assert.equal(verifyTotp(secret, "12345", now), null);
    assert.equal(verifyTotp(secret, "abcdef", now), null);
  });

  it("hashes passwords with scrypt and verifies them", async () => {
    const stored = await hashStaffPassword(PASSWORD);
    assert.match(stored, /^scrypt\$32768\$8\$1\$/);
    assert.equal(await verifyStaffPassword(PASSWORD, stored), true);
    assert.equal(await verifyStaffPassword(`${PASSWORD}!`, stored), false);
    assert.equal(await verifyStaffPassword(PASSWORD, "plain"), false);
    await assert.rejects(hashStaffPassword("short"));
  });

  it("orders roles viewer < operator < admin", () => {
    assert.ok(roleAllows("admin", "operator") && roleAllows("operator", "viewer"));
    assert.ok(!roleAllows("viewer", "operator") && !roleAllows("operator", "admin") && !roleAllows("nobody", "viewer"));
  });
});

describe("staff sessions on the Elevenward staff API", () => {
  it("refuses a request with no session and no credential (401)", async () => {
    const call = await start(fakeDatabase());
    assert.equal((await call("/admin/operations")).status, 401);
    assert.equal((await call("/staff/session")).status, 401);
  });

  it("signs in with password + TOTP and sets a __Host- HttpOnly SameSite=Strict session cookie", async () => {
    const db = fakeDatabase();
    const staff = await addStaff(db, "ops@example.test", "operator");
    const call = await start(db);
    const { response, body, setCookie, cookies } = await signIn(call, db, staff);
    assert.equal(response.status, 201);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(body.staff, { id: staff.id, email: staff.email, role: "operator" });
    const session = setCookie.find((line) => line.startsWith(`${SESSION_COOKIE}=`));
    const csrf = setCookie.find((line) => line.startsWith(`${CSRF_COOKIE}=`));
    for (const attribute of ["Path=/", "Secure", "SameSite=Strict"]) {
      assert.ok(session.includes(attribute) && csrf.includes(attribute), attribute);
    }
    assert.ok(session.includes("HttpOnly"));
    assert.ok(!csrf.includes("HttpOnly"), "the console reads the CSRF cookie");
    assert.ok(!/Domain=/i.test(session));
    // Only hashes are stored.
    const token = session.split(";")[0].split("=")[1];
    assert.ok(db.sessions.has(sha256(token)));
    assert.equal(db.sessions.get(sha256(token)).csrfHash, sha256(body.csrfToken));
    const me = await call("/staff/session", { headers: { cookie: cookies } });
    assert.deepEqual((await me.json()).staff, body.staff);
    assert.equal(db.actions.at(-1).action, "staff_signed_in");
    assert.equal(db.actions.at(-1).actorStaffId, staff.id);
  });

  it("answers every sign-in failure the same way, refuses replayed codes and cross-origin sign-in", async () => {
    const db = fakeDatabase();
    const staff = await addStaff(db, "ops@example.test", "operator");
    const call = await start(db);
    const post = (body, headers = {}) => call("/staff/sessions", { method: "POST", body: JSON.stringify(body), headers });
    const code = totpCode(staff.secret, totpStep(db.now()));
    const wrongCode = code === "000000" ? "111111" : "000000";
    for (const body of [
      { email: staff.email, password: PASSWORD, code: wrongCode },
      { email: staff.email, password: "wrong password value", code },
      { email: "nobody@example.test", password: PASSWORD, code }
    ]) {
      const response = await post(body);
      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), { error: "staff_sign_in_failed" });
    }
    assert.equal(db.actions.filter((a) => a.action === "staff_sign_in_failed").length, 2);
    assert.equal((await post({ email: staff.email, password: PASSWORD, code })).status, 201);
    assert.equal((await post({ email: staff.email, password: PASSWORD, code })).status, 401, "a used code is a replay");
    assert.equal((await post({ email: staff.email, password: PASSWORD, code }, { origin: "https://evil.example" })).status, 403);
  });

  it("locks the account for 15 minutes after five failures", async () => {
    const db = fakeDatabase();
    const staff = await addStaff(db, "ops@example.test", "operator");
    const call = await start(db);
    for (let i = 0; i < 5; i += 1) {
      await call("/staff/sessions", { method: "POST", body: JSON.stringify({ email: staff.email, password: "wrong password value", code: "000000" }) });
    }
    assert.ok(db.users.get(staff.id).locked_until);
    const { response } = await signIn(call, db, staff);
    assert.equal(response.status, 401, "correct credentials are refused while locked");
  });

  it("enforces roles: a viewer reads but cannot write; an operator cannot administer staff", async () => {
    const db = fakeDatabase();
    const viewer = await addStaff(db, "viewer@example.test", "viewer");
    const operator = await addStaff(db, "ops@example.test", "operator");
    const call = await start(db);
    const v = await signIn(call, db, viewer);
    assert.equal((await call("/admin/operations", { headers: { cookie: v.cookies } })).status, 200);
    const publish = await call("/admin/content/releases/2026.5.0/publish", { method: "POST", headers: { cookie: v.cookies, [CSRF_HEADER]: v.csrf } });
    assert.equal(publish.status, 403);
    assert.equal((await publish.json()).error, "staff_role_insufficient");
    db.advance(31_000);
    const o = await signIn(call, db, operator);
    assert.equal((await call("/admin/staff", { headers: { cookie: o.cookies } })).status, 403);
    const patch = await call(`/admin/staff/${viewer.id}`, { method: "PATCH", body: JSON.stringify({ role: "admin" }), headers: { cookie: o.cookies, [CSRF_HEADER]: o.csrf } });
    assert.equal(patch.status, 403);
  });

  it("requires the double-submit CSRF token on writes and audits the person", async () => {
    const db = fakeDatabase();
    const operator = await addStaff(db, "ops@example.test", "operator");
    const call = await start(db);
    const o = await signIn(call, db, operator);
    const url = "/admin/content/releases/2026.5.0/publish";
    assert.equal((await call(url, { method: "POST", headers: { cookie: o.cookies } })).status, 403, "missing header");
    assert.equal((await call(url, { method: "POST", headers: { cookie: o.cookies, [CSRF_HEADER]: "x".repeat(43) } })).status, 403, "wrong token");
    const sessionOnly = o.cookies.split("; ").filter((c) => c.startsWith(`${SESSION_COOKIE}=`)).join("; ");
    assert.equal((await call(url, { method: "POST", headers: { cookie: sessionOnly, [CSRF_HEADER]: o.csrf } })).status, 403, "header without the cookie");
    const ok = await call(url, { method: "POST", headers: { cookie: o.cookies, [CSRF_HEADER]: o.csrf } });
    assert.equal(ok.status, 200);
    const audit = db.actions.at(-1);
    assert.equal(audit.action, "content_release_published");
    assert.equal(audit.actorStaffId, operator.id);
    assert.equal(audit.actorHash, sha256(`staff-user:${operator.id}`));
    const moderation = await call("/admin/username-reports/42", { method: "PATCH", body: JSON.stringify({ action: "dismiss" }), headers: { cookie: o.cookies, [CSRF_HEADER]: o.csrf } });
    assert.equal(moderation.status, 200);
    assert.deepEqual(
      { action: db.actions.at(-1).action, resourceType: db.actions.at(-1).resourceType, actorStaffId: db.actions.at(-1).actorStaffId },
      { action: "username_report_resolved", resourceType: "username_report", actorStaffId: operator.id }
    );
  });

  it("lets an admin change roles (audited, sessions revoked) but never lock themselves out", async () => {
    const db = fakeDatabase();
    const admin = await addStaff(db, "admin@example.test", "admin");
    const operator = await addStaff(db, "ops@example.test", "operator");
    const call = await start(db);
    const o = await signIn(call, db, operator);
    db.advance(31_000);
    const a = await signIn(call, db, admin);
    const headers = { cookie: a.cookies, [CSRF_HEADER]: a.csrf };
    const changed = await call(`/admin/staff/${operator.id}`, { method: "PATCH", body: JSON.stringify({ role: "viewer" }), headers });
    assert.equal(changed.status, 200);
    assert.deepEqual(db.actions.at(-1).metadata, { from: "operator", to: "viewer" });
    assert.equal(db.actions.at(-1).actorStaffId, admin.id);
    assert.equal((await call("/admin/operations", { headers: { cookie: o.cookies } })).status, 401, "the changed person's session ended");
    const self = await call(`/admin/staff/${admin.id}`, { method: "PATCH", body: JSON.stringify({ disabled: true }), headers });
    assert.equal(self.status, 409);
    const bad = await call(`/admin/staff/${operator.id}`, { method: "PATCH", body: JSON.stringify({ role: "owner" }), headers });
    assert.equal(bad.status, 400);
  });

  it("ends sessions on sign-out, after 30 idle minutes, and when the person is disabled", async () => {
    const db = fakeDatabase();
    const staff = await addStaff(db, "ops@example.test", "operator");
    const call = await start(db);
    const first = await signIn(call, db, staff);
    assert.equal((await call("/staff/session", { method: "DELETE", headers: { cookie: first.cookies } })).status, 403, "sign-out needs CSRF");
    assert.equal((await call("/staff/session", { method: "DELETE", headers: { cookie: first.cookies, [CSRF_HEADER]: first.csrf } })).status, 204);
    assert.equal((await call("/admin/operations", { headers: { cookie: first.cookies } })).status, 401);
    db.advance(31_000);
    const second = await signIn(call, db, staff);
    db.advance(SESSION_IDLE_MS + 1);
    assert.equal((await call("/admin/operations", { headers: { cookie: second.cookies } })).status, 401, "idle");
    const third = await signIn(call, db, staff);
    db.users.get(staff.id).disabled_at = new Date();
    assert.equal((await call("/admin/operations", { headers: { cookie: third.cookies } })).status, 401, "disabled");
  });

  it("shows health detail to a signed-in viewer", async () => {
    const db = fakeDatabase();
    const viewer = await addStaff(db, "viewer@example.test", "viewer");
    const call = await start(db, { ELEVENWARD_STAFF_BREAK_GLASS: "0" });
    const anonymous = await (await call("/health")).json();
    const v = await signIn(call, db, viewer);
    const detailed = await (await call("/health", { headers: { cookie: v.cookies } })).json();
    assert.ok(Object.keys(detailed).length > Object.keys(anonymous).length);
    const basic = await (await call("/health", { headers: { authorization: BASIC } })).json();
    assert.deepEqual(Object.keys(basic).sort(), Object.keys(anonymous).sort(), "break-glass off: Basic adds nothing");
  });
});

describe("break-glass shared credential", () => {
  it("accepts Basic and ADMIN_API_KEY while no staff member exists (unset flag)", async () => {
    const call = await start(fakeDatabase());
    assert.equal((await call("/admin/operations", { headers: { authorization: BASIC } })).status, 200);
    assert.equal((await call("/admin/operations", { headers: { authorization: "Bearer admin-api-key-value-for-tests" } })).status, 200);
  });

  it("refuses Basic once a staff member exists (unset flag), and always when the flag is 0", async () => {
    const db = fakeDatabase();
    await addStaff(db, "admin@example.test", "admin");
    const call = await start(db);
    const refused = await call("/admin/operations", { headers: { authorization: BASIC } });
    assert.equal(refused.status, 401);
    assert.equal((await refused.json()).error, "staff_sign_in_required");
    const off = await start(fakeDatabase(), { ELEVENWARD_STAFF_BREAK_GLASS: "0" });
    assert.equal((await off("/admin/operations", { headers: { authorization: BASIC } })).status, 401);
  });

  it("re-opens only when the owner sets the flag to 1; those audit rows carry no person", async () => {
    const db = fakeDatabase();
    await addStaff(db, "admin@example.test", "admin");
    const call = await start(db, { ELEVENWARD_STAFF_BREAK_GLASS: "1" });
    const ok = await call("/admin/content/releases/2026.5.0/publish", { method: "POST", headers: { authorization: BASIC } });
    assert.equal(ok.status, 200);
    assert.equal(db.actions.at(-1).actorStaffId, null);
  });

  it("refuses staff sign-in when the TOTP encryption key is not configured", async () => {
    const db = fakeDatabase();
    const staff = await addStaff(db, "ops@example.test", "operator");
    const call = await start(db, { ELEVENWARD_STAFF_SECRET_KEY: "" });
    const { response } = await signIn(call, db, staff);
    assert.equal(response.status, 503);
  });
});

describe("staff console and sign-in page", () => {
  it("serves a sign-in page whose script is same-origin and the console echoes the CSRF cookie", async () => {
    const call = await start(fakeDatabase());
    const page = await call("/staff/sign-in");
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.ok(html.includes('src="/v1/elevenward/staff/sign-in.js"'));
    assert.ok(!/<script>[^<]/.test(html), "no inline script (CSP script-src 'self')");
    assert.equal((await call("/staff/sign-in.js")).status, 200);
    const console = readFileSync(new URL("../src/admin/dashboard.js", import.meta.url), "utf8");
    assert.ok(console.includes("__Host-elw_staff_csrf") && console.includes("x-elevenward-csrf"));
  });
});

describe("studio console with an Elevenward staff session (no shared credential)", () => {
  it("opens /admin and its assets with a staff session; without one the 401 page points to staff sign-in", async () => {
    const db = fakeDatabase();
    const viewer = await addStaff(db, "viewer@example.test", "viewer");
    const call = await start(db);
    const anonymous = await call.root("/admin");
    assert.equal(anonymous.status, 401);
    assert.match(await anonymous.text(), /\/v1\/elevenward\/staff\/sign-in/);
    const v = await signIn(call, db, viewer);
    for (const path of ["/admin", "/admin/dashboard.css", "/admin/dashboard.js"]) {
      assert.equal((await call.root(path, { headers: { cookie: v.cookies } })).status, 200, path);
    }
    const stale = v.cookies.replace(/__Host-elw_staff=[^;]+/, `__Host-elw_staff=${"A".repeat(43)}`);
    assert.equal((await call.root("/admin", { headers: { cookie: stale } })).status, 401, "an unknown session token opens nothing");
  });

  it("scopes the console directory to Elevenward and opens no other product's data", async () => {
    const db = fakeDatabase();
    const viewer = await addStaff(db, "viewer@example.test", "viewer");
    const call = await start(db, {}, { database: { async ping() { return true; }, async getFeedback() { throw new Error("must not be read"); }, async getFeedbackSummary() { throw new Error("must not be read"); } } });
    const v = await signIn(call, db, viewer);
    const directory = await call.root("/api/v1/admin/apps", { headers: { cookie: v.cookies } });
    assert.equal(directory.status, 200);
    const body = await directory.json();
    assert.deepEqual(body.apps.map((app) => app.id), ["elevenward"]);
    assert.deepEqual(body.session, { kind: "elevenward_staff", staff: { id: viewer.id, email: viewer.email, role: "viewer" } });
    for (const path of ["/api/v1/admin/feedback", "/api/v1/admin/feedback?product=elevenward", "/api/v1/admin/stats/overview", "/api/v1/admin/username-reports"]) {
      assert.equal((await call.root(path, { headers: { cookie: v.cookies } })).status, 401, path);
    }
  });

  it("triages Elevenward feedback behind roles and CSRF, and every read and change names the person", async () => {
    const db = fakeDatabase();
    const viewer = await addStaff(db, "viewer@example.test", "viewer");
    const operator = await addStaff(db, "ops@example.test", "operator");
    const call = await start(db);
    const v = await signIn(call, db, viewer);
    const read = await call("/admin/feedback", { headers: { cookie: v.cookies } });
    assert.equal(read.status, 200);
    assert.equal(read.headers.get("cache-control"), "no-store");
    const inbox = await read.json();
    assert.deepEqual(inbox.summary, { total: 1, unread: 1 });
    assert.equal(inbox.submissions[0].contact_email, "player@example.test");
    assert.deepEqual(
      { action: db.actions.at(-1).action, resourceType: db.actions.at(-1).resourceType, actorStaffId: db.actions.at(-1).actorStaffId },
      { action: "feedback_inbox_viewed", resourceType: "feedback_inbox", actorStaffId: viewer.id }
    );
    assert.equal((await call("/admin/feedback?status=bogus", { headers: { cookie: v.cookies } })).status, 400);
    const viewerWrite = await call("/admin/feedback/fb-1", { method: "PATCH", body: JSON.stringify({ status: "reviewed" }), headers: { cookie: v.cookies, [CSRF_HEADER]: v.csrf } });
    assert.equal(viewerWrite.status, 403);
    db.advance(31_000);
    const o = await signIn(call, db, operator);
    assert.equal((await call("/admin/feedback/fb-1", { method: "PATCH", body: JSON.stringify({ status: "reviewed" }), headers: { cookie: o.cookies } })).status, 403, "no CSRF header");
    assert.equal((await call("/admin/feedback/fb-1", { method: "PATCH", body: JSON.stringify({ status: "deleted" }), headers: { cookie: o.cookies, [CSRF_HEADER]: o.csrf } })).status, 400);
    assert.equal((await call("/admin/feedback/missing", { method: "PATCH", body: JSON.stringify({ status: "reviewed" }), headers: { cookie: o.cookies, [CSRF_HEADER]: o.csrf } })).status, 404);
    const changed = await call("/admin/feedback/fb-1", { method: "PATCH", body: JSON.stringify({ status: "reviewed" }), headers: { cookie: o.cookies, [CSRF_HEADER]: o.csrf } });
    assert.equal(changed.status, 200);
    assert.deepEqual(await changed.json(), { id: "fb-1", status: "reviewed" });
    const audit = db.actions.at(-1);
    assert.deepEqual(
      { action: audit.action, resourceType: audit.resourceType, resourceId: audit.resourceId, actorStaffId: audit.actorStaffId, metadata: audit.metadata },
      { action: "feedback_status_changed", resourceType: "feedback_submission", resourceId: "fb-1", actorStaffId: operator.id, metadata: { from: "new", to: "reviewed" } }
    );
  });

  it("hands the acting person to the status change itself, so the change and its audit row commit together", async () => {
    const db = fakeDatabase();
    const operator = await addStaff(db, "ops@example.test", "operator");
    const call = await start(db);
    const o = await signIn(call, db, operator);
    const changed = await call("/admin/feedback/fb-1", { method: "PATCH", body: JSON.stringify({ status: "resolved" }), headers: { cookie: o.cookies, [CSRF_HEADER]: o.csrf } });
    assert.equal(changed.status, 200);
    assert.deepEqual(db.auditArguments, [["status", { actorHash: sha256(`staff-user:${operator.id}`), actorStaffId: operator.id }]]);
    assert.equal(db.actions.filter((row) => row.action === "feedback_status_changed").length, 1, "exactly one audit row");
  });

  it("erases a ticket's reply email, message and diagnostics on request (operator + CSRF + confirm), audited with the person", async () => {
    const db = fakeDatabase();
    const viewer = await addStaff(db, "viewer@example.test", "viewer");
    const operator = await addStaff(db, "ops@example.test", "operator");
    const call = await start(db);
    const erase = (id, headers, body = { confirm: "erase" }) => call(`/admin/feedback/${id}/erasure`, { method: "POST", body: JSON.stringify(body), headers });
    const v = await signIn(call, db, viewer);
    assert.equal((await erase("fb-1", { cookie: v.cookies, [CSRF_HEADER]: v.csrf })).status, 403, "a viewer cannot erase");
    db.advance(31_000);
    const o = await signIn(call, db, operator);
    assert.equal((await erase("fb-1", { cookie: o.cookies })).status, 403, "no CSRF header");
    assert.equal((await erase("fb-1", { cookie: o.cookies, [CSRF_HEADER]: o.csrf }, {})).status, 400, "explicit confirmation required");
    assert.equal((await erase("missing", { cookie: o.cookies, [CSRF_HEADER]: o.csrf })).status, 404);
    assert.equal(db.feedback.get("fb-1").contact_email, "player@example.test", "nothing erased by refused requests");
    const erased = await erase("fb-1", { cookie: o.cookies, [CSRF_HEADER]: o.csrf });
    assert.equal(erased.status, 200);
    assert.equal(erased.headers.get("cache-control"), "no-store");
    const body = await erased.json();
    assert.deepEqual({ id: body.erasure.id, hadContactEmail: body.erasure.hadContactEmail, hadMessage: body.erasure.hadMessage }, { id: "fb-1", hadContactEmail: true, hadMessage: true });
    assert.deepEqual({ email: db.feedback.get("fb-1").contact_email, message: db.feedback.get("fb-1").message }, { email: null, message: "[erased on request]" });
    const audit = db.actions.at(-1);
    assert.deepEqual(
      { action: audit.action, resourceType: audit.resourceType, resourceId: audit.resourceId, actorStaffId: audit.actorStaffId, metadata: audit.metadata },
      { action: "feedback_erased", resourceType: "feedback_submission", resourceId: "fb-1", actorStaffId: operator.id, metadata: { contactEmail: true, message: true } }
    );
    const again = await (await erase("fb-1", { cookie: o.cookies, [CSRF_HEADER]: o.csrf })).json();
    assert.deepEqual({ hadContactEmail: again.erasure.hadContactEmail, hadMessage: again.erasure.hadMessage }, { hadContactEmail: false, hadMessage: false });
    const console = readFileSync(new URL("../src/admin/dashboard.js", import.meta.url), "utf8");
    assert.ok(console.includes('"/erasure"') && console.includes("Erase personal data"), "the console offers the erasure on Elevenward tickets");
  });

  it("never offers Elevenward feedback through the studio routes when they run as the scoped studio role", async () => {
    const queries = [];
    const shared = {
      async ping() { return true; },
      async getFeedback(options) { queries.push(["list", options.product, options.excludeProduct ?? null]); return []; },
      async getFeedbackSummary(options) { queries.push(["summary", options.product, options.excludeProduct ?? null]); return { total: 0, unread: 0 }; },
      async updateFeedbackStatus(id, status, options = {}) { queries.push(["update", id, options.excludeProduct ?? null]); return null; }
    };
    // No staff member yet (break-glass open), but STUDIO_DATABASE_URL is set.
    const call = await start(fakeDatabase(), { STUDIO_DATABASE_URL: "postgresql://studio_api@127.0.0.1:1/db" }, { database: shared });
    const basic = { authorization: BASIC };
    assert.equal((await call.root("/api/v1/admin/feedback?product=elevenward", { headers: basic })).status, 401);
    assert.equal((await call.root("/api/v1/admin/feedback", { headers: basic })).status, 200);
    assert.equal((await call.root("/api/v1/admin/feedback/fb-1", { method: "PATCH", body: JSON.stringify({ status: "resolved" }), headers: basic })).status, 404);
    assert.deepEqual(queries, [["summary", null, "elevenward"], ["list", null, "elevenward"], ["update", "fb-1", "elevenward"]]);
  });

  it("keeps Elevenward feedback off the shared credential once a staff member exists, unless break-glass is forced", async () => {
    const queries = [];
    const shared = {
      async ping() { return true; },
      async getFeedback(options) { queries.push(["list", options.product, options.excludeProduct ?? null]); return []; },
      async getFeedbackSummary(options) { queries.push(["summary", options.product, options.excludeProduct ?? null]); return { total: 0, unread: 0 }; },
      async updateFeedbackStatus(id, status, options = {}) { queries.push(["update", id, options.excludeProduct ?? null]); return null; }
    };
    const db = fakeDatabase();
    await addStaff(db, "admin@example.test", "admin");
    const call = await start(db, {}, { database: shared });
    const basic = { authorization: BASIC };
    const scoped = await call.root("/api/v1/admin/feedback?product=elevenward", { headers: basic });
    assert.equal(scoped.status, 401);
    assert.equal((await scoped.json()).error, "staff_sign_in_required");
    assert.equal((await call("/admin/feedback", { headers: basic })).status, 401);
    assert.equal((await call.root("/api/v1/admin/feedback", { headers: basic })).status, 200);
    assert.equal((await call.root("/api/v1/admin/feedback/fb-1", { method: "PATCH", body: JSON.stringify({ status: "resolved" }), headers: basic })).status, 404);
    assert.deepEqual(queries, [["summary", null, "elevenward"], ["list", null, "elevenward"], ["update", "fb-1", "elevenward"]]);

    queries.length = 0;
    const forced = await start(db, { ELEVENWARD_STAFF_BREAK_GLASS: "1" }, { database: shared });
    assert.equal((await forced.root("/api/v1/admin/feedback?product=elevenward", { headers: basic })).status, 200);
    assert.equal((await forced("/admin/feedback", { headers: basic })).status, 200);
    assert.equal(db.actions.at(-1).actorStaffId, null, "break-glass reads are audited without a person");
    assert.deepEqual(queries, [["summary", "elevenward", null], ["list", "elevenward", null]]);
  });

  it("sends a signed-in person to the Elevenward console, which triages through the staff API", async () => {
    const { staffSignInScript } = await import("../src/elevenwardStaffSignInPage.js");
    assert.ok(staffSignInScript.includes('window.location.assign("/admin#/elevenward/overview")'));
    const console = readFileSync(new URL("../src/admin/dashboard.js", import.meta.url), "utf8");
    assert.ok(console.includes('"/v1/elevenward/admin/feedback"'), "Elevenward feedback reads and writes go through the staff API");
    assert.ok(console.includes("exclude=elevenward"), "the studio-wide inbox leaves Elevenward rows to the staff API");
  });
});
