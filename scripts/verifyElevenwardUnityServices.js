// Real-PostgreSQL verification of the server side the Unity 2.0 services client relies on, over HTTP through the real
// app with the Unity client headers: session issue and sliding refresh, expiry, install binding at sign-in and for an
// adopted (Flutter or 1.0-era) session, reinstall refusal, and the consent replay of every final migration vector.
// Requires a migrated, disposable, loopback TASK_TEST_DATABASE_URL.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { createApp } from "../src/app.js";
import { createElevenwardDatabase } from "../src/elevenwardDatabase.js";

const url = process.env.TASK_TEST_DATABASE_URL;
if (!url || !["127.0.0.1", "localhost"].includes(new URL(url).hostname)) {
  throw new Error("Use an explicit disposable local TASK_TEST_DATABASE_URL");
}
const pool = new pg.Pool({ connectionString: url });
const db = createElevenwardDatabase(url);
const results = [];
const check = (name) => { results.push(name); console.log(`ok - ${name}`); };
const sha = (value) => createHash("sha256").update(value).digest("hex");
const UNITY = { "x-elevenward-client": "unity; version=2.0.0; build=1; platform=ios",
  "x-elevenward-save-capabilities": "rules=2026.1..2026.7; schema=1-14; franchise=franchise.2026.1..franchise.2026.5" };
const install = () => randomBytes(16).toString("base64url");
const vectors = JSON.parse(readFileSync(new URL("../test/fixtures/consent-migration/vectors.json", import.meta.url), "utf8"));

let server;
try {
  const app = createApp({
    database: { async ping() { return true; } },
    env: { ELEVENWARD_ANALYTICS_POLICY_VERSIONS: "2026-09" },
    elevenwardDatabase: db,
    // Provider verification is covered by test/elevenwardSignInWithApple.test.js; here the subject is the token's tail.
    elevenwardProviderAuth: {
      async verifyApple({ identityToken }) { return { provider: "apple", subject: identityToken.split(".").at(-1), email: null, refreshTokenCiphertext: null }; },
      async verifyGoogle({ idToken }) { return { provider: "google", subject: idToken.split(".").at(-1), email: null, refreshTokenCiphertext: null }; },
      async revokeApple() { return { status: "revoked" }; }
    },
    elevenwardContentStore: { configured: false },
    elevenwardContentSigner: { sign() { return "unused"; } },
    elevenwardRevocationWorker: { async runDue() { return { completed: 0, retried: 0, abandoned: 0 }; } }
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${server.address().port}/v1/elevenward`;
  const call = async (path, { token, installId, headers = {}, body, method = body === undefined ? "GET" : "POST" } = {}) => {
    const response = await fetch(`${origin}${path}`, {
      method,
      headers: { ...UNITY, "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(installId ? { "x-elevenward-install": installId } : {}), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const signIn = (subject, installId) => call("/auth/apple", { installId, body: {
    identityToken: `${"h".repeat(110)}.${subject}`, authorizationCode: "auth-code-0001", nonce: "n".repeat(64) } });
  const session = async (token) => (await pool.query(
    "SELECT expires_at, revoked_at, install_id_hash, last_seen_at FROM elevenward.sessions WHERE token_hash=$1", [sha(token)])).rows[0];

  // --- Issue and refresh ------------------------------------------------------------------------------------------
  const deviceA = install();
  const issued = await signIn(`unity-${randomUUID()}`, deviceA);
  assert.equal(issued.status, 200);
  const token = issued.body.accessToken;
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  const issuedAt = Date.now();
  assert.ok(Math.abs(new Date(issued.body.expiresAt).getTime() - (issuedAt + 90 * 86_400_000)) < 120_000, "90 days");
  assert.equal((await session(token)).install_id_hash, sha(deviceA));
  await pool.query("UPDATE elevenward.sessions SET expires_at = now() + interval '1 day' WHERE token_hash=$1", [sha(token)]);
  const refreshed = await call("/account", { token, installId: deviceA });
  assert.equal(refreshed.status, 200);
  assert.ok(new Date(refreshed.body.expiresAt).getTime() > Date.now() + 89 * 86_400_000, "GET /account slides the expiry back to 90 days");
  assert.ok(new Date((await session(token)).expires_at).getTime() > Date.now() + 89 * 86_400_000);
  check("a Unity sign-in issues a 43-character bearer bound to the install; any authenticated call slides it to 90 days");

  await pool.query("UPDATE elevenward.sessions SET expires_at = now() - interval '1 second' WHERE token_hash=$1", [sha(token)]);
  assert.equal((await call("/account", { token, installId: deviceA })).status, 401);
  assert.ok(new Date((await session(token)).expires_at).getTime() < Date.now(), "an expired lookup never extends it");
  check("an expired Unity session gets 401 and is never extended");

  // --- Reinstall, sign-out ----------------------------------------------------------------------------------------
  const subject = `unity-${randomUUID()}`;
  const first = (await signIn(subject, deviceA)).body;
  const bound = first.accessToken;
  assert.equal((await call("/account", { token: bound, installId: install() })).status, 401);
  assert.ok((await session(bound)).revoked_at, "revoked in the database");
  assert.equal((await call("/account", { token: bound, installId: deviceA })).status, 401);
  const again = await signIn(subject, deviceA);
  assert.notEqual(again.body.accessToken, bound);
  assert.equal(again.body.account.id, first.account.id, "the same account");
  assert.equal((await call("/auth/sign-out", { token: again.body.accessToken, installId: deviceA, body: {} })).status, 204);
  assert.equal((await call("/account", { token: again.body.accessToken, installId: deviceA })).status, 401);
  check("a reinstall (new install ID) revokes a bound session for good; a new sign-in issues a new token; sign-out is final");

  // --- Adopted sessions: Flutter 1.2.0 (headerless sign-in) and a 1.0-era token-only row -------------------------
  const flutter = await fetch(`${origin}/auth/apple`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ identityToken: `${"h".repeat(110)}.flutter-${randomUUID()}`, authorizationCode: "auth-code-0001", nonce: "n".repeat(64) }) });
  const flutterToken = (await flutter.json()).accessToken;
  assert.equal((await session(flutterToken)).install_id_hash, null, "a headerless sign-in is unbound");
  const unityInstall = install();
  assert.equal((await call("/account", { token: flutterToken, installId: unityInstall })).status, 200, "Unity validates the adopted token");
  const adopted = await call("/auth/session/install", { token: flutterToken, installId: unityInstall, body: {} });
  assert.equal(adopted.status, 200);
  assert.deepEqual(adopted.body, { installBound: true, alreadyBound: false });
  assert.equal((await session(flutterToken)).install_id_hash, sha(unityInstall));
  assert.deepEqual((await call("/auth/session/install", { token: flutterToken, installId: unityInstall, body: {} })).body,
    { installBound: true, alreadyBound: true });
  assert.equal((await call("/account", { token: flutterToken, installId: install() })).status, 401, "a later reinstall is detected");
  assert.equal((await call("/account", { token: flutterToken, installId: unityInstall })).status, 401, "and never resurrected");

  const legacyRaw = randomBytes(32).toString("base64url");
  const legacyAccount = await db.createAccountSession({
    identity: { provider: "apple", subject: `one-oh-${randomUUID()}`, email: null, refreshTokenCiphertext: null },
    tokenHash: sha(legacyRaw), expiresAt: new Date(Date.now() + 30 * 86_400_000)
  });
  await pool.query("UPDATE elevenward.sessions SET created_at = now() - interval '300 days' WHERE token_hash=$1", [sha(legacyRaw)]);
  const legacyInstall = install();
  assert.equal((await call("/account", { token: legacyRaw, installId: legacyInstall })).body.account.id, legacyAccount.id);
  assert.equal((await call("/auth/session/install", { token: legacyRaw, installId: legacyInstall, body: {} })).status, 200);
  assert.equal((await session(legacyRaw)).install_id_hash, sha(legacyInstall));
  assert.equal((await call("/auth/session/install", { token: legacyRaw, body: {} })).status, 401, "a bound session without its install ID is refused");
  check("an adopted Flutter 1.2.0 or 1.0-era token-only session validates, binds once (idempotent) and is then reinstall-safe");

  // A concurrent bind from two installs (a copied token) fails closed: one wins, the other gets 401 and the session
  // is revoked.
  const copiedRaw = randomBytes(32).toString("base64url");
  await db.createAccountSession({ identity: { provider: "google", subject: `copied-${randomUUID()}`, email: null, refreshTokenCiphertext: null },
    tokenHash: sha(copiedRaw), expiresAt: new Date(Date.now() + 86_400_000) });
  const raced = await Promise.all([install(), install()].map((id) => call("/auth/session/install", { token: copiedRaw, installId: id, body: {} })));
  assert.deepEqual(raced.map((response) => response.status).sort(), [200, 401]);
  assert.ok((await session(copiedRaw)).revoked_at, "the copied session is revoked");
  assert.equal((await call("/auth/session/install", { token: randomBytes(32).toString("base64url"), installId: install(), body: {} })).status, 401);
  check("two installs binding one token at once fail closed; an unknown token can't be bound");

  // --- Consent replay: every final migration vector ---------------------------------------------------------------
  assert.equal(vectors.status, "final");
  let replays = 0;
  for (const vector of vectors.cases) {
    const id = install();
    // Sessions straight from the database: 29 HTTP sign-ins would trip the /auth rate limit (30 per 15 minutes).
    const user = randomBytes(32).toString("base64url");
    await db.createAccountSession({ identity: { provider: "apple", subject: `consent-${randomUUID()}`, email: null, refreshTokenCiphertext: null },
      tokenHash: sha(user), expiresAt: new Date(Date.now() + 86_400_000), installIdHash: sha(id) });
    const { replayBeforeFirstEvent } = vector.expect;
    // The device's resulting choice: a kept Unity choice is the Unity store's; "unasked*" outcomes replay nothing.
    const outcome = vector.expect.outcome === "unity_choice_kept" ? vector.unity : vector.expect.outcome;
    if (replayBeforeFirstEvent) {
      assert.ok(["granted", "denied"].includes(outcome), vector.name);
      const put = await call("/analytics/consent", { token: user, installId: id, method: "PUT",
        body: { state: outcome, policyVersion: vector.unityPolicyVersion } });
      assert.equal(put.status, 200, `${vector.name}: ${JSON.stringify(put.body)}`);
      assert.deepEqual([put.body.state, put.body.policyVersion], [outcome, vector.unityPolicyVersion], vector.name);
      replays += 1;
    }
    const stored = (await pool.query("SELECT state FROM elevenward.analytics_consents WHERE account_id=(SELECT account_id FROM elevenward.sessions WHERE token_hash=$1)", [sha(user)])).rows[0];
    assert.equal(stored?.state ?? "unasked", replayBeforeFirstEvent ? outcome : "unasked", vector.name);
    if (!replayBeforeFirstEvent) assert.match(outcome, /^unasked/, vector.name);
    const events = await call("/analytics/events", { token: user, installId: id, body: { events: [
      { eventId: randomUUID(), eventName: "app_started", occurredAt: new Date().toISOString(), properties: {} }] } });
    assert.equal(events.status, outcome === "granted" && replayBeforeFirstEvent ? 202 : 403, `${vector.name}: events`);
  }
  check(`all ${vectors.cases.length} final consent vectors replay as specified (${replays} replays); events flow only under a 2026-09 grant`);

  console.log(`${results.length} Unity services checks passed`);
} finally {
  server?.close();
  await pool.end();
  await db.close();
}
