// Real-PostgreSQL verification for the readiness probe's migration level, the
// account session rules (docs/ELEVENWARD_SESSIONS.md, including install-bound
// sessions from migration 015) and analytics consent
// policy versions. Requires a migrated, disposable, loopback
// TASK_TEST_DATABASE_URL. It runs the global retention purge, so never point it
// at a shared database.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import pg from "pg";
import { createApp } from "../src/app.js";
import { createElevenwardDatabase } from "../src/elevenwardDatabase.js";
import { createHealthProbe } from "../src/elevenwardHealth.js";

const url = process.env.TASK_TEST_DATABASE_URL;
if (!url || !["127.0.0.1", "localhost"].includes(new URL(url).hostname)) {
  throw new Error("Use an explicit disposable local TASK_TEST_DATABASE_URL");
}
const pool = new pg.Pool({ connectionString: url });
const db = createElevenwardDatabase(url);
const results = [];
const check = (name) => results.push(name);
const hash = (value) => createHash("sha256").update(value).digest("hex");
const token = () => `${randomUUID()}${randomUUID()}`.replaceAll("-", "").slice(0, 43);
const DAY = 86_400_000;

async function session(tokenHash) {
  const row = await pool.query("SELECT expires_at, revoked_at, last_seen_at FROM elevenward.sessions WHERE token_hash=$1", [tokenHash]);
  return row.rows[0] ?? null;
}

async function signIn(subject, raw, installIdHash = undefined) {
  const identity = { provider: "apple", subject, email: null, refreshTokenCiphertext: null };
  return db.createAccountSession({ identity, tokenHash: hash(raw), expiresAt: new Date(Date.now() + 90 * DAY), installIdHash });
}

let server;
try {
  // --- Migration level -------------------------------------------------------
  const files = readdirSync(new URL("../migrations/", import.meta.url)).filter((name) => name.endsWith(".sql")).sort();
  const applied = await db.appliedMigrations();
  assert.deepEqual(files.filter((name) => !applied.includes(name)), []);
  check(`appliedMigrations reports all ${files.length} migration files`);
  const probe = createHealthProbe({ database: db, env: {}, cacheMs: 0 });
  const ready = await probe.run();
  assert.equal(ready.httpStatus, 200, JSON.stringify(ready.body));
  assert.equal(ready.body.checks.database, "ok");
  assert.equal(ready.body.checks.migrations, "ok");
  assert.deepEqual(ready.body.migrations, { expected: files.length, applied: files.length, latest: files.at(-1), current: true });
  check("health probe is ready against the migrated database with the latest migration named");
  const behindProbe = createHealthProbe({ database: db, env: {}, cacheMs: 0, readdirImpl: async () => [...files, "999_not_applied.sql"] });
  const behind = await behindProbe.run();
  assert.equal(behind.httpStatus, 503);
  assert.equal(behind.body.checks.migrations, "behind");
  check("health probe reports 503 'behind' when the image carries an unapplied migration");

  // --- Sessions: sliding expiry ------------------------------------------------
  const subject = `ops-${randomUUID()}`;
  const a = token();
  const account = await signIn(subject, a);
  await pool.query("UPDATE elevenward.sessions SET expires_at = now() + interval '1 day' WHERE token_hash=$1", [hash(a)]);
  assert.equal((await db.findAccountBySessionTokenHash(hash(a)))?.id, account.id);
  const slid = await session(hash(a));
  assert.ok(new Date(slid.expires_at).getTime() > Date.now() + 89 * DAY);
  check("a valid session slides its expiry to 90 days on use");

  // --- Expired sessions stay dead ---------------------------------------------
  const expired = token();
  await signIn(subject, expired);
  await pool.query("UPDATE elevenward.sessions SET expires_at = now() - interval '1 second' WHERE token_hash=$1", [hash(expired)]);
  const before = await session(hash(expired));
  assert.equal(await db.findAccountBySessionTokenHash(hash(expired)), null);
  assert.deepEqual(await session(hash(expired)), before);
  check("an expired session is refused and the lookup never extends it");

  // --- A 1.0-era token is just a session row: valid while unexpired ---------------
  const legacy = token();
  await signIn(subject, legacy);
  await pool.query(
    "UPDATE elevenward.sessions SET created_at = now() - interval '400 days', last_seen_at = now() - interval '60 days', expires_at = now() + interval '30 days' WHERE token_hash=$1",
    [hash(legacy)]
  );
  assert.equal((await db.findAccountBySessionTokenHash(hash(legacy)))?.id, account.id);
  const dormant = token();
  await signIn(subject, dormant);
  await pool.query(
    "UPDATE elevenward.sessions SET created_at = now() - interval '400 days', last_seen_at = now() - interval '91 days', expires_at = now() - interval '1 day' WHERE token_hash=$1",
    [hash(dormant)]
  );
  assert.equal(await db.findAccountBySessionTokenHash(hash(dormant)), null);
  check("an old token is accepted only while unexpired; one unused for 90 days is refused (no client-version exception)");

  // --- Revocation, other devices, re-sign-in ------------------------------------
  const b = token();
  const other = token();
  await signIn(subject, b);
  await signIn(subject, other);
  await db.revokeSession(hash(b));
  const revoked = await session(hash(b));
  assert.ok(revoked.revoked_at);
  assert.equal(await db.findAccountBySessionTokenHash(hash(b)), null);
  await db.revokeSession(hash(b));
  assert.deepEqual(await session(hash(b)), revoked);
  assert.equal((await db.findAccountBySessionTokenHash(hash(other)))?.id, account.id);
  const c = token();
  await signIn(subject, c);
  assert.equal(await db.findAccountBySessionTokenHash(hash(b)), null);
  assert.equal((await db.findAccountBySessionTokenHash(hash(c)))?.id, account.id);
  check("sign-out revokes only that token, is idempotent, and a later sign-in never revives it");

  // --- HTTP: a revoked or deleted session gets 401 on every account route -------
  const app = createApp({
    database: { async ping() { return true; } },
    env: {},
    elevenwardDatabase: db,
    elevenwardProviderAuth: {
      async verifyApple() { return { provider: "apple", subject: `http-${subject}`, email: null, refreshTokenCiphertext: null }; },
      async verifyGoogle() { throw new Error("identity unavailable"); },
      async revokeApple() {}
    },
    elevenwardContentStore: { configured: false },
    elevenwardContentSigner: { sign() { return "unused"; } },
    elevenwardRevocationWorker: { async runDue() { return { completed: 0, retried: 0, abandoned: 0 }; } }
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${server.address().port}/v1/elevenward`;
  const call = (path, raw, init = {}) => fetch(`${origin}${path}`, {
    ...init, headers: { authorization: `Bearer ${raw}`, "content-type": "application/json", ...(init.headers ?? {}) }
  });
  const signInHttp = async () => {
    const response = await fetch(`${origin}/auth/apple`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ identityToken: "x".repeat(120), authorizationCode: "y".repeat(20), nonce: "n".repeat(64) })
    });
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).accessToken;
  };
  const first = await signInHttp();
  assert.equal((await call("/account", first)).status, 200);
  assert.equal((await call("/auth/sign-out", first, { method: "POST" })).status, 204);
  for (const [path, init] of [["/account", {}], ["/career-slots", {}], ["/auth/sign-out", { method: "POST" }],
    ["/analytics/consent", { method: "PUT", body: JSON.stringify({ state: "denied", policyVersion: "2026-09" }) }]]) {
    assert.equal((await call(path, first, init)).status, 401, path);
  }
  check("after sign-out the token gets 401 on account, slots, consent and a repeated sign-out");
  const second = await signInHttp();
  const third = await signInHttp();
  assert.equal((await call("/account", second)).status, 200);
  assert.equal((await call("/account", second, { method: "DELETE" })).status, 204);
  for (const raw of [second, third, first]) assert.equal((await call("/account", raw)).status, 401);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM elevenward.sessions WHERE token_hash = ANY($1)", [[hash(second), hash(third)]])).rows[0].n, 0);
  const fresh = await signInHttp();
  assert.equal((await call("/account", fresh)).status, 200);
  assert.equal((await call("/account", second)).status, 401);
  check("account deletion removes every session row; a later sign-in gets a fresh token and old tokens stay 401");

  // --- Purge removes dead sessions; they stay dead ------------------------------
  await pool.query("UPDATE elevenward.sessions SET revoked_at = now() - interval '31 days' WHERE token_hash=$1", [hash(b)]);
  await db.purgeExpiredData();
  assert.equal(await session(hash(b)), null);
  assert.equal(await session(hash(expired)), null);
  assert.equal(await db.findAccountBySessionTokenHash(hash(b)), null);
  assert.ok(await session(hash(c)));
  check("the retention purge deletes expired and long-revoked sessions and keeps live ones");

  // --- Install-bound sessions (migration 015): a reinstall can never resume ------------
  const installA = "Zk3pQ0vW8yL2nR5tX7aB9c";
  const installB = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const boundSubject = `install-${randomUUID()}`;
  const bound = token();
  const boundAccount = await signIn(boundSubject, bound, hash(installA));
  await pool.query("UPDATE elevenward.sessions SET expires_at = now() + interval '1 day' WHERE token_hash=$1", [hash(bound)]);
  assert.equal((await db.findAccountBySessionTokenHash(hash(bound), hash(installA)))?.id, boundAccount.id);
  assert.ok((await session(hash(bound))).expires_at.getTime() > Date.now() + 89 * DAY, "the bound session slides like any other");
  assert.equal(await db.findAccountBySessionTokenHash(hash(bound), hash(installB)), null);
  assert.ok((await session(hash(bound))).revoked_at, "a foreign install revokes the session");
  assert.equal(await db.findAccountBySessionTokenHash(hash(bound), hash(installA)), null, "never resurrected");
  const headerless = token();
  await signIn(boundSubject, headerless, hash(installA));
  assert.equal(await db.findAccountBySessionTokenHash(hash(headerless)), null);
  assert.ok((await session(hash(headerless))).revoked_at, "a bound session presented without its install ID is revoked");
  const unbound = token();
  await signIn(boundSubject, unbound);
  assert.equal((await db.findAccountBySessionTokenHash(hash(unbound), hash(installB)))?.id, boundAccount.id);
  assert.equal((await db.findAccountBySessionTokenHash(hash(unbound)))?.id, boundAccount.id);
  assert.equal((await pool.query("SELECT install_id_hash FROM elevenward.sessions WHERE token_hash=$1", [hash(unbound)])).rows[0].install_id_hash, null);
  await assert.rejects(pool.query("UPDATE elevenward.sessions SET install_id_hash=$2 WHERE token_hash=$1", [hash(unbound), installA]),
    /elevenward_sessions_install_id_hash_format/, "only a SHA-256 hex digest can be stored, never the raw install ID");
  const httpBound = await (await fetch(`${origin}/auth/apple`, {
    method: "POST", headers: { "content-type": "application/json", "x-elevenward-install": installA },
    body: JSON.stringify({ identityToken: "x".repeat(120), authorizationCode: "y".repeat(20), nonce: "n".repeat(64) })
  })).json();
  const storedInstall = await pool.query("SELECT install_id_hash FROM elevenward.sessions WHERE token_hash=$1", [hash(httpBound.accessToken)]);
  assert.equal(storedInstall.rows[0].install_id_hash, hash(installA));
  assert.equal((await call("/account", httpBound.accessToken, { headers: { "x-elevenward-install": installA } })).status, 200);
  assert.equal((await call("/career-slots", httpBound.accessToken, { headers: { "x-elevenward-install": installB } })).status, 401);
  assert.equal((await call("/account", httpBound.accessToken, { headers: { "x-elevenward-install": installA } })).status, 401);
  assert.equal((await call("/auth/sign-out", httpBound.accessToken, { method: "POST", headers: { "x-elevenward-install": installA } })).status, 401);
  check("install-bound sessions: a different or missing install ID revokes the session for good; unbound sessions ignore the header");

  // --- Consent policy versions ---------------------------------------------------
  const consentAccount = await signIn(`consent-${randomUUID()}`, token());
  const event = () => ({ eventId: randomUUID(), eventName: "app_started", occurredAt: new Date().toISOString(), properties: {} });
  await db.setAnalyticsConsent(consentAccount.id, { state: "granted", policyVersion: "2026-09" });
  assert.deepEqual(await db.insertAnalyticsEvents(consentAccount.id, [event()], { policyVersions: ["2026-09"] }), { consent: true, accepted: 1 });
  await pool.query("UPDATE elevenward.analytics_consents SET policy_version='2025-01' WHERE account_id=$1", [consentAccount.id]);
  assert.deepEqual(await db.insertAnalyticsEvents(consentAccount.id, [event()], { policyVersions: ["2026-09"] }), { consent: false, accepted: 0 });
  await db.setAnalyticsConsent(consentAccount.id, { state: "denied", policyVersion: "2026-09" });
  assert.deepEqual(await db.insertAnalyticsEvents(consentAccount.id, [event()], { policyVersions: ["2026-09"] }), { consent: false, accepted: 0 });
  const stored = await pool.query("SELECT count(*)::int AS n FROM elevenward.analytics_events WHERE account_id=$1", [consentAccount.id]);
  assert.equal(stored.rows[0].n, 1);
  check("events need a grant under a listed policy version; a stale-version grant or a denial stores nothing");

  console.log(results.map((name) => `ok - ${name}`).join("\n"));
  console.log(`${results.length} operations checks passed`);
} finally {
  if (server) await new Promise((resolve) => server.close(resolve));
  await pool.end();
}
process.exit(0);
