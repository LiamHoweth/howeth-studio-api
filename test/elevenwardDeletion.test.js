import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { createApp } from "../src/app.js";
import { encryptProviderToken } from "../src/providerAuth.js";

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const TOKEN = "d".repeat(43);
const TOKEN_HASH = createHash("sha256").update(TOKEN).digest("hex");
const KEY = "current-deletion-test-encryption-key";

// In-memory model of the durable revocation queue and the account rows.
function createFakeDatabase() {
  const state = { accounts: new Set([ACCOUNT]), jobs: [], audits: [], challenges: new Map() };
  const ciphertext = encryptProviderToken("apple-refresh-token", KEY);
  function enqueue(accountId, method) {
    state.audits.push({ hash: createHash("sha256").update(accountId).digest("hex"), method });
    const ids = [];
    for (const [kind, payload] of [["apple_refresh_token", ciphertext], ["revenuecat_customer", accountId]]) {
      const job = { id: `job-${state.jobs.length + 1}`, kind, payload, status: "pending", attempts: 0, created_at: new Date(), due: 0, last_error: null };
      state.jobs.push(job);
      ids.push(job.id);
    }
    state.accounts.delete(accountId);
    return { deleted: true, jobIds: ids };
  }
  return {
    state,
    async ping() { return true; },
    async findAccountBySessionTokenHash(hash) {
      return hash === TOKEN_HASH && state.accounts.has(ACCOUNT)
        ? { id: ACCOUNT, alias: "Swift Falcon 01234", provider: "apple", expires_at: new Date(Date.now() + 86_400_000) }
        : null;
    },
    // The previous route revoked Apple first using these identities and aborted on failure.
    async getAccountIdentities() {
      return [{ provider: "apple", provider_subject: "apple-subject", apple_refresh_token_ciphertext: ciphertext }];
    },
    async deleteAccount(accountId) { return enqueue(accountId, "app"); },
    async createDeletionChallenge(accountId, codeHash, expiresAt) {
      state.challenges.set(accountId, codeHash);
      return { expires_at: expiresAt };
    },
    async verifyDeletionChallenge(accountId, codeHash) { return state.challenges.get(accountId) === codeHash; },
    async confirmDeletion(accountId, codeHash) {
      if (state.challenges.get(accountId) !== codeHash || !state.accounts.has(accountId)) return false;
      return enqueue(accountId, "web");
    },
    async claimRevocationJob({ ids = null } = {}) {
      const job = state.jobs.find((item) => item.status === "pending" && item.due <= Date.now() && (!ids || ids.includes(item.id)));
      if (!job) return null;
      job.attempts += 1;
      job.due = Date.now() + 600_000;
      return { ...job };
    },
    async finishRevocationJob(id, status, error = null) {
      const job = state.jobs.find((item) => item.id === id);
      Object.assign(job, { status, payload: null, last_error: error });
    },
    async rescheduleRevocationJob(id, error, delaySeconds) {
      const job = state.jobs.find((item) => item.id === id);
      Object.assign(job, { last_error: error, due: Date.now() + delaySeconds * 1000, delaySeconds });
    }
  };
}

function appleEnv() {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return {
    ELEVENWARD_APPLE_CLIENT_ID: "com.example.elevenward",
    APPLE_CLIENT_ID: "com.example.elevenward",
    APPLE_TEAM_ID: "TEAMID1234",
    APPLE_KEY_ID: "KEYID12345",
    APPLE_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }),
    AUTH_ENCRYPTION_KEY: KEY
  };
}

async function startApp({ database, fetchImpl, env = {} }) {
  const alerts = [];
  const { createProviderAuth } = await import("../src/providerAuth.js");
  const { createRevenueCatClient } = await import("../src/elevenwardRevenueCat.js");
  const fullEnv = { ...appleEnv(), REVENUECAT_SECRET_API_KEY: "sk_test_placeholder", ...env };
  const app = createApp({
    database: {},
    env: fullEnv,
    elevenwardDatabase: database,
    elevenwardProviderAuth: createProviderAuth({ ...fullEnv, APPLE_CLIENT_ID: fullEnv.ELEVENWARD_APPLE_CLIENT_ID }, fetchImpl),
    elevenwardRevenueCat: createRevenueCatClient(fullEnv, fetchImpl),
    elevenwardAlerts: { remoteConfigured: false, sent: alerts, async notify(code, details) { alerts.push({ code, ...details }); } },
    elevenwardImmediateRevocationMs: 2_000
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  return { server, alerts, worker: app.locals.elevenward.revocationWorker, origin: `http://127.0.0.1:${server.address().port}` };
}

describe("Elevenward account deletion during a provider outage", () => {
  let ctx;
  let database;
  let providersUp = false;
  const providerCalls = [];

  before(async () => {
    database = createFakeDatabase();
    ctx = await startApp({
      database,
      fetchImpl: async (url, init) => {
        providerCalls.push({ url: String(url), method: init.method, authorization: init.headers?.authorization ?? null });
        if (!providersUp) return new Response("unavailable", { status: 503 });
        return String(url).includes("revenuecat")
          ? Response.json({ app_user_id: ACCOUNT, deleted: true })
          : new Response("", { status: 200 });
      }
    });
  });

  after(() => new Promise((resolve) => ctx.server.close(resolve)));

  it("deletes the account with 204 even though Apple and RevenueCat are down", async () => {
    const response = await fetch(`${ctx.origin}/v1/elevenward/account`, {
      method: "DELETE", headers: { authorization: `Bearer ${TOKEN}` }
    });
    assert.equal(response.status, 204);
    assert.equal(database.state.accounts.has(ACCOUNT), false);
    assert.deepEqual(database.state.audits.map((audit) => audit.method), ["app"]);
    assert.deepEqual(database.state.jobs.map((job) => [job.kind, job.status, job.last_error]), [
      ["apple_refresh_token", "pending", "provider_unavailable"],
      ["revenuecat_customer", "pending", "provider_unavailable"]
    ]);
    assert.ok(database.state.jobs.every((job) => job.delaySeconds === 60));
    const revenueCatCall = providerCalls.find((call) => call.url.includes("revenuecat"));
    assert.equal(revenueCatCall.method, "DELETE");
    assert.equal(revenueCatCall.url, `https://api.revenuecat.com/v1/subscribers/${ACCOUNT}`);
    assert.equal(revenueCatCall.authorization, "Bearer sk_test_placeholder");
    assert.ok(providerCalls.some((call) => call.url === "https://appleid.apple.com/auth/revoke"));
  });

  it("completes queued revocations once the providers recover and erases job payloads", async () => {
    providersUp = true;
    for (const job of database.state.jobs) job.due = 0;
    const counts = await ctx.worker.runDue();
    assert.deepEqual(counts, { completed: 2, retried: 0, abandoned: 0 });
    assert.ok(database.state.jobs.every((job) => job.status === "completed" && job.payload === null));
  });
});

describe("Elevenward web deletion confirmation during a provider outage", () => {
  it("confirms the code and deletes even when Apple revocation fails", async () => {
    const database = createFakeDatabase();
    const ctx = await startApp({ database, fetchImpl: async () => { throw new TypeError("fetch failed"); } });
    try {
      const challenge = await fetch(`${ctx.origin}/v1/elevenward/account/deletion-challenge`, {
        method: "POST", headers: { authorization: `Bearer ${TOKEN}` }
      });
      const { accountId, deletionCode } = await challenge.json();
      const confirmed = await fetch(`${ctx.origin}/v1/elevenward/account/deletion-confirm`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accountId, deletionCode })
      });
      assert.equal(confirmed.status, 204);
      assert.equal(database.state.accounts.has(ACCOUNT), false);
      assert.deepEqual(database.state.audits.map((audit) => audit.method), ["web"]);
      assert.ok(database.state.jobs.every((job) => job.status === "pending"));
    } finally {
      await new Promise((resolve) => ctx.server.close(resolve));
    }
  });
});

describe("Provider revocation worker", async () => {
  const { createProviderRevocationWorker, revocationRetryDelaySeconds } = await import("../src/elevenwardDeletionWorker.js");

  function queue(jobs) {
    const database = createFakeDatabase();
    database.state.jobs.push(...jobs.map((job, index) => ({
      id: `w-${index}`, status: "pending", attempts: 0, due: 0, created_at: new Date(), last_error: null, ...job
    })));
    return database;
  }

  it("backs off exponentially up to twelve hours", () => {
    assert.deepEqual([1, 2, 3, 10, 11, 30].map(revocationRetryDelaySeconds), [60, 120, 240, 30_720, 43_200, 43_200]);
  });

  it("treats a RevenueCat 404 and an already invalid Apple grant as completed", async () => {
    const database = queue([
      { kind: "revenuecat_customer", payload: ACCOUNT },
      { kind: "apple_refresh_token", payload: "cipher" }
    ]);
    const worker = createProviderRevocationWorker({
      database,
      providerAuth: { async revokeApple() { return { status: "already_invalid" }; } },
      revenueCat: { async deleteCustomer() { return { status: "not_found" }; } }
    });
    assert.deepEqual(await worker.runDue(), { completed: 2, retried: 0, abandoned: 0 });
  });

  it("abandons undecryptable tokens immediately and alerts without exposing the payload", async () => {
    const alerts = [];
    const database = queue([{ kind: "apple_refresh_token", payload: "secret-ciphertext" }]);
    const worker = createProviderRevocationWorker({
      database,
      providerAuth: { async revokeApple() { throw Object.assign(new Error("x"), { code: "undecryptable_token" }); } },
      revenueCat: {},
      alerts: { async notify(code, details) { alerts.push({ code, ...details }); } }
    });
    assert.deepEqual(await worker.runDue(), { completed: 0, retried: 0, abandoned: 1 });
    assert.equal(database.state.jobs.at(-1).payload, null);
    assert.equal(alerts[0].code, "provider_revocation_abandoned");
    assert.equal(JSON.stringify(alerts).includes("secret-ciphertext"), false);
  });

  it("abandons a job after thirty days of failures and alerts when credentials are missing", async () => {
    const alerts = [];
    const old = new Date(Date.now() - 31 * 86_400_000);
    const database = queue([
      { kind: "revenuecat_customer", payload: ACCOUNT, created_at: old },
      { kind: "revenuecat_customer", payload: ACCOUNT }
    ]);
    const worker = createProviderRevocationWorker({
      database,
      providerAuth: {},
      revenueCat: { async deleteCustomer() { throw Object.assign(new Error("x"), { code: "not_configured" }); } },
      alerts: { async notify(code, details) { alerts.push({ code, ...details }); } }
    });
    assert.deepEqual(await worker.runDue(), { completed: 0, retried: 1, abandoned: 1 });
    assert.deepEqual(alerts.map((alert) => alert.code).sort(), ["provider_revocation_abandoned", "provider_revocation_failing"]);
  });
});

describe("RevenueCat customer deletion client", async () => {
  const { createRevenueCatClient } = await import("../src/elevenwardRevenueCat.js");

  it("reports not_configured without a secret key and never calls the network", async () => {
    let called = false;
    const client = createRevenueCatClient({}, async () => { called = true; });
    assert.equal(client.configured, false);
    await assert.rejects(client.deleteCustomer(ACCOUNT), { code: "not_configured" });
    assert.equal(called, false);
  });

  it("classifies provider responses for the retry queue without echoing the key", async () => {
    for (const [status, expected] of [[500, "provider_unavailable"], [429, "provider_unavailable"], [401, "provider_rejected"]]) {
      const client = createRevenueCatClient({ REVENUECAT_SECRET_API_KEY: "sk_test_hidden" }, async () => new Response("", { status }));
      await assert.rejects(client.deleteCustomer(ACCOUNT), (error) => error.code === expected && !error.message.includes("sk_test_hidden"));
    }
  });

  it("encodes the app user ID and honours a configurable https base URL", async () => {
    let requested;
    const client = createRevenueCatClient(
      { REVENUECAT_SECRET_API_KEY: "sk_test", REVENUECAT_API_BASE_URL: "https://rc.example.test/v1/" },
      async (url) => { requested = String(url); return new Response("{}", { status: 200 }); }
    );
    assert.deepEqual(await client.deleteCustomer("$RCAnonymousID:abc"), { status: "deleted" });
    assert.equal(requested, "https://rc.example.test/v1/subscribers/%24RCAnonymousID%3Aabc");
    assert.equal(createRevenueCatClient({ REVENUECAT_SECRET_API_KEY: "k", REVENUECAT_API_BASE_URL: "http://plain" }).configured, false);
  });
});

describe("Apple refresh token revocation and key rotation", async () => {
  const { createProviderAuth, decryptProviderToken, reencryptProviderToken } = await import("../src/providerAuth.js");

  it("revokes with a previous key during rotation and re-encrypts with the current key", async () => {
    const oldCipher = encryptProviderToken("refresh", "retired-encryption-key-value");
    const env = { ...appleEnv(), AUTH_ENCRYPTION_KEY: "new-encryption-key-value", AUTH_ENCRYPTION_KEY_PREVIOUS: "retired-encryption-key-value" };
    let sentToken;
    const auth = createProviderAuth(env, async (_url, init) => { sentToken = init.body.get("token"); return new Response("", { status: 200 }); });
    assert.deepEqual(await auth.revokeApple(oldCipher), { status: "revoked" });
    assert.equal(sentToken, "refresh");
    const rotated = reencryptProviderToken(oldCipher, env.AUTH_ENCRYPTION_KEY, [env.AUTH_ENCRYPTION_KEY_PREVIOUS]);
    assert.equal(decryptProviderToken(rotated, env.AUTH_ENCRYPTION_KEY), "refresh");
    assert.throws(() => decryptProviderToken(rotated, env.AUTH_ENCRYPTION_KEY_PREVIOUS));
  });

  it("classifies Apple responses for the retry queue", async () => {
    const cipher = encryptProviderToken("refresh", KEY);
    const cases = [
      [Response.json({ error: "invalid_grant" }, { status: 400 }), { status: "already_invalid" }],
      [new Response("", { status: 503 }), "provider_unavailable"],
      [Response.json({ error: "invalid_client" }, { status: 400 }), "provider_rejected"]
    ];
    for (const [response, expected] of cases) {
      const auth = createProviderAuth(appleEnv(), async () => response);
      if (typeof expected === "string") await assert.rejects(auth.revokeApple(cipher), { code: expected });
      else assert.deepEqual(await auth.revokeApple(cipher), expected);
    }
    const wrongKey = createProviderAuth({ ...appleEnv(), AUTH_ENCRYPTION_KEY: "unrelated-key" }, async () => new Response(""));
    await assert.rejects(wrongKey.revokeApple(cipher), { code: "undecryptable_token" });
    const unconfigured = createProviderAuth({ AUTH_ENCRYPTION_KEY: KEY }, async () => new Response(""));
    await assert.rejects(unconfigured.revokeApple(cipher), { code: "not_configured" });
  });
});
