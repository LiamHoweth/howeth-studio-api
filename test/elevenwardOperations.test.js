// Readiness probe, monitor detail, multi-origin content manifests, analytics
// consent policy versions and bounded alert history.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import { createApp } from "../src/app.js";
import { ALERT_HISTORY_LIMIT, createAlertSink } from "../src/elevenwardAlerts.js";
import { buildIdentity, createHealthProbe, createTrafficCounter } from "../src/elevenwardHealth.js";
import { apiOrigins, localizeAssetUrl } from "../src/elevenwardOrigins.js";
import { validateAnalytics } from "../src/elevenwardValidation.js";
import { validateEvents } from "../src/validation.js";

const MIGRATIONS = readdirSync(new URL("../migrations/", import.meta.url)).filter((name) => name.endsWith(".sql")).sort();
const TOKEN = "t".repeat(43);
const MONITOR_TOKEN = "m".repeat(40);
const ACCOUNT = {
  id: "11111111-1111-4111-8111-111111111111", alias: "Swift Falcon 01234", provider: "apple",
  verified_email: null, expires_at: new Date("2027-12-01T00:00:00Z")
};
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const SECRETS = {
  ELEVENWARD_APPLE_CLIENT_ID: "com.example.elevenward",
  APPLE_TEAM_ID: "TEAMSECRET1",
  APPLE_KEY_ID: "KEYSECRET22",
  APPLE_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\\napple-private-secret\\n-----END PRIVATE KEY-----",
  AUTH_ENCRYPTION_KEY: "auth-encryption-secret-value-0123456789",
  ELEVENWARD_GOOGLE_OAUTH_CLIENT_IDS: "google-client-secret.apps.googleusercontent.com",
  REVENUECAT_WEBHOOK_SECRET: "revenuecat-webhook-secret-value",
  ELEVENWARD_CONTENT_SIGNING_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\\ncontent-signing-secret\\n-----END PRIVATE KEY-----",
  ADMIN_API_KEY: "admin-api-key-secret-value"
};
const PUBLISHED = {
  release_version: "2026.4.0",
  min_client_version: "1.0.0",
  max_client_version: null,
  checksum: "a".repeat(64),
  signature: "sig",
  locales: ["en"],
  object_key: `elevenward/content/2026.4.0/${"a".repeat(64)}.json`,
  public_url: `https://api.legacy.example/v1/elevenward/content/objects/elevenward/content/2026.4.0/${"a".repeat(64)}.json`,
  status: "published",
  published_at: new Date("2026-11-01T00:00:00Z")
};

function fakeDatabase(overrides = {}) {
  const calls = { ping: 0, consent: [], events: [] };
  const db = {
    calls,
    configured: true,
    async ping() { calls.ping += 1; return true; },
    async appliedMigrations() { return [...MIGRATIONS]; },
    async getContentManifest(version = null) {
      return !version || version === PUBLISHED.release_version ? PUBLISHED : null;
    },
    async findAccountBySessionTokenHash(hash) {
      return hash ? ACCOUNT : null;
    },
    async setAnalyticsConsent(accountId, consent) {
      calls.consent.push(consent);
      return { state: consent.state, policy_version: consent.policyVersion, updated_at: new Date() };
    },
    async insertAnalyticsEvents(accountId, events, options) {
      calls.events.push({ events, options });
      return { consent: true, accepted: events.length };
    },
    async getOperationalSummary() { throw new Error("boom"); },
    ...overrides
  };
  return db;
}

function contentStore(overrides = {}) {
  const probes = [];
  return {
    probes,
    configured: true,
    async probe(key) { probes.push(key); return true; },
    async put() { throw new Error("unused"); },
    async get() { throw new Error("unused"); },
    ...overrides
  };
}

async function start({ env = {}, database = fakeDatabase(), store = contentStore(), health = {} } = {}) {
  const app = createApp({
    database: { async ping() { return true; } },
    env,
    providerAuth: {},
    elevenwardDatabase: database,
    elevenwardProviderAuth: {},
    elevenwardContentStore: store,
    elevenwardContentSigner: { sign() { return "sig"; } },
    elevenwardHealth: { accessImpl: async () => undefined, cacheMs: 0, ...health }
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  return { server, port: server.address().port, database, store };
}

function stop(server) {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

// node:http rather than fetch: the Host header must be settable.
function request(port, path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      host: "127.0.0.1", port, path, method,
      headers: { ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}), ...headers }
    }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text, body: text ? JSON.parse(text) : null }));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const PRODUCTION = { NODE_ENV: "production", ELEVENWARD_REPLAY_EXECUTABLE: "/app/bin/challenge-replay", RAILWAY_GIT_COMMIT_SHA: COMMIT, ...SECRETS };

describe("Elevenward readiness probe", () => {
  it("fails readiness in production when the replay helper is missing", async () => {
    const missing = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    const { server, port } = await start({ env: PRODUCTION, health: { accessImpl: async () => { throw missing; } } });
    try {
      const response = await request(port, "/v1/elevenward/health");
      assert.equal(response.status, 503);
      assert.equal(response.body.ok, false);
      assert.equal(response.body.status, "not_ready");
      assert.equal(response.body.checks.replay, "missing");
      assert.deepEqual(response.body.failing, ["replay"]);
      assert.equal(response.headers["cache-control"], "no-store");
    } finally {
      await stop(server);
    }
  });

  it("is ready in production with every dependency and reports build and migration level", async () => {
    const { server, port, store } = await start({ env: PRODUCTION });
    try {
      const response = await request(port, "/v1/elevenward/health");
      assert.equal(response.status, 200, response.text);
      assert.equal(response.body.status, "ready");
      assert.equal(response.body.service, "elevenward-api");
      assert.equal(response.body.schema, "elevenward");
      assert.deepEqual(response.body.build, { commit: COMMIT });
      assert.deepEqual(response.body.migrations, {
        expected: MIGRATIONS.length, applied: MIGRATIONS.length, latest: MIGRATIONS.at(-1), current: true
      });
      assert.deepEqual(response.body.checks, {
        database: "ok", migrations: "ok", replay: "ok", contentStorage: "ok", providers: "ok"
      });
      assert.deepEqual(store.probes, [PUBLISHED.object_key]);
    } finally {
      await stop(server);
    }
  });

  it("fails readiness when migrations are behind, even outside production", async () => {
    const database = fakeDatabase({ async appliedMigrations() { return MIGRATIONS.slice(0, -1); } });
    const { server, port } = await start({ database });
    try {
      const response = await request(port, "/v1/elevenward/health");
      assert.equal(response.status, 503);
      assert.equal(response.body.checks.migrations, "behind");
      assert.equal(response.body.migrations.applied, MIGRATIONS.length - 1);
      assert.equal(response.body.migrations.current, false);
    } finally {
      await stop(server);
    }
  });

  it("fails readiness when configured content storage is unreachable", async () => {
    const store = contentStore({ async probe() { throw new Error("getaddrinfo ENOTFOUND bucket.internal.example"); } });
    const { server, port } = await start({ store });
    try {
      const response = await request(port, "/v1/elevenward/health");
      assert.equal(response.status, 503);
      assert.equal(response.body.checks.contentStorage, "unreachable");
      assert.equal(response.text.includes("bucket.internal.example"), false);
    } finally {
      await stop(server);
    }
  });

  it("reports an unavailable database as not ready without the driver error", async () => {
    const database = fakeDatabase({ async ping() { throw new Error("password authentication failed for user secret_user"); } });
    const { server, port } = await start({ database });
    try {
      const response = await request(port, "/v1/elevenward/health");
      assert.equal(response.status, 503);
      assert.equal(response.body.checks.database, "unavailable");
      assert.equal(response.body.checks.migrations, "unknown");
      assert.equal(response.text.includes("secret_user"), false);
    } finally {
      await stop(server);
    }
  });

  it("adds provider presence, traffic and alert counts only for the monitor token or staff", async () => {
    const env = { ...PRODUCTION, ELEVENWARD_MONITOR_TOKEN: MONITOR_TOKEN };
    const { server, port } = await start({ env });
    try {
      // A 500 from a route and a refused provider sign-in are counted.
      const failed = await request(port, "/v1/elevenward/admin/operations", { headers: { authorization: `Bearer ${SECRETS.ADMIN_API_KEY}` } });
      assert.equal(failed.status, 500);
      const publicBody = (await request(port, "/v1/elevenward/health")).body;
      assert.equal("providers" in publicBody, false);
      assert.equal("traffic" in publicBody, false);
      assert.equal("alerts" in publicBody, false);
      const wrong = (await request(port, "/v1/elevenward/health", { headers: { authorization: `Bearer ${"x".repeat(40)}` } })).body;
      assert.equal("providers" in wrong, false);
      for (const authorization of [`Bearer ${MONITOR_TOKEN}`, `Bearer ${SECRETS.ADMIN_API_KEY}`]) {
        const detailed = await request(port, "/v1/elevenward/health", { headers: { authorization } });
        assert.equal(detailed.status, 200);
        assert.deepEqual(detailed.body.providers, {
          appleSignIn: true, googleSignIn: true, revenueCatWebhook: true, contentSigning: true,
          revenueCatDeletion: false, alertWebhook: false
        });
        assert.equal(detailed.body.traffic.windowMinutes, 15);
        assert.ok(detailed.body.traffic.serverErrors >= 1);
        assert.equal(typeof detailed.body.alerts.byCode, "object");
        assert.equal(typeof detailed.body.uptimeSec, "number");
      }
    } finally {
      await stop(server);
    }
  });

  it("never returns a configuration value or secret in any health body", async () => {
    const env = { ...PRODUCTION, ELEVENWARD_MONITOR_TOKEN: MONITOR_TOKEN, DATABASE_URL: "postgresql://user:dbsecret@db.internal:5432/x" };
    const { server, port } = await start({ env });
    try {
      for (const headers of [{}, { authorization: `Bearer ${MONITOR_TOKEN}` }]) {
        const { text } = await request(port, "/v1/elevenward/health", { headers });
        for (const value of [...Object.values(SECRETS), MONITOR_TOKEN, "dbsecret", "db.internal", "/app/bin/challenge-replay"]) {
          assert.equal(text.includes(value), false, `health body leaked ${value.slice(0, 12)}`);
        }
      }
    } finally {
      await stop(server);
    }
  });

  it("accepts only commit-shaped build identities", () => {
    assert.deepEqual(buildIdentity({ ELEVENWARD_BUILD_SHA: "ABCDEF1234" }), { commit: "abcdef1234" });
    assert.deepEqual(buildIdentity({ RAILWAY_GIT_COMMIT_SHA: COMMIT }), { commit: COMMIT });
    assert.deepEqual(buildIdentity({ RAILWAY_GIT_COMMIT_SHA: "main; rm -rf /" }), { commit: null });
    assert.deepEqual(buildIdentity({}), { commit: null });
  });

  it("caches a result briefly so the public probe cannot amplify dependency calls", async () => {
    let clock = 1_000_000;
    const database = fakeDatabase();
    const probe = createHealthProbe({ database, env: {}, now: () => clock, cacheMs: 15_000, readdirImpl: async () => MIGRATIONS });
    await Promise.all([probe.run(), probe.run(), probe.run()]);
    assert.equal(database.calls.ping, 1);
    clock += 16_000;
    await probe.run();
    assert.equal(database.calls.ping, 2);
  });

  it("reports a hung dependency as a timeout instead of hanging the probe", async () => {
    const database = fakeDatabase({ ping: () => new Promise(() => {}) });
    const probe = createHealthProbe({ database, env: {}, cacheMs: 0, timeoutMs: 20, readdirImpl: async () => MIGRATIONS });
    const result = await probe.run();
    assert.equal(result.httpStatus, 503);
    assert.equal(result.body.checks.database, "timeout");
  });
});

describe("Elevenward traffic counters", () => {
  it("counts 5xx, provider sign-in failures, sync conflicts and refusals over a rolling window", () => {
    let clock = 0;
    const traffic = createTrafficCounter({ now: () => clock });
    traffic.record("/health", "GET", 503);
    traffic.record("/career-slots/0", "PUT", 409);
    traffic.record("/conflicts/abc/resolve", "POST", 409);
    traffic.record("/auth/apple", "POST", 401);
    traffic.record("/account", "GET", 401);
    traffic.record("/career-slots", "GET", 412);
    traffic.record("/webhooks/revenuecat", "POST", 500);
    assert.deepEqual(traffic.snapshot(), {
      windowMinutes: 15, requests: 6, serverErrors: 1, authFailures: 1, syncConflicts: 2, clientRefusals: 1
    });
    clock += 16 * 60_000;
    assert.equal(traffic.snapshot().requests, 0);
  });
});

describe("Elevenward alert history", () => {
  it("keeps a bounded history and counts recent alerts by code", async () => {
    let clock = Date.parse("2026-11-23T00:00:00Z");
    const sink = createAlertSink({ env: {}, logger: { error() {} }, now: () => clock });
    for (let index = 0; index < ALERT_HISTORY_LIMIT + 300; index += 1) await sink.notify("revenuecat_webhook_failure", { reason: "x" });
    assert.equal(sink.sent.length, ALERT_HISTORY_LIMIT);
    clock += 60_000;
    await sink.notify("retention_purge_failed");
    assert.deepEqual(sink.recent(15 * 60_000), { revenuecat_webhook_failure: ALERT_HISTORY_LIMIT - 1, retention_purge_failed: 1 });
    assert.deepEqual(sink.recent(30_000), { retention_purge_failed: 1 });
  });
});

describe("Elevenward API origins for content manifests", () => {
  const ORIGINS = "https://api.legacy.example, https://api.new.example";

  it("names the asset on the origin the client asked through", async () => {
    const { server, port } = await start({ env: { ELEVENWARD_API_ORIGINS: ORIGINS } });
    try {
      const fresh = await request(port, "/v1/elevenward/content/manifest", { headers: { host: "api.new.example" } });
      assert.equal(fresh.status, 200);
      assert.equal(new URL(fresh.body.assets[0].url).origin, "https://api.new.example");
      assert.equal(new URL(fresh.body.assets[0].url).pathname, new URL(PUBLISHED.public_url).pathname);
      assert.match(fresh.headers.vary, /host/i);
      const pinned = await request(port, "/v1/elevenward/content/manifests/2026.4.0", { headers: { host: "API.NEW.EXAMPLE:443" } });
      assert.equal(new URL(pinned.body.assets[0].url).origin, "https://api.new.example");
      const legacy = await request(port, "/v1/elevenward/content/manifest", { headers: { host: "api.legacy.example" } });
      assert.equal(legacy.body.assets[0].url, PUBLISHED.public_url);
      const forged = await request(port, "/v1/elevenward/content/manifest", { headers: { host: "attacker.example" } });
      assert.equal(forged.body.assets[0].url, PUBLISHED.public_url);
    } finally {
      await stop(server);
    }
  });

  it("changes nothing when no origins are configured", async () => {
    const { server, port } = await start({ env: {} });
    try {
      const response = await request(port, "/v1/elevenward/content/manifest", { headers: { host: "api.new.example" } });
      assert.equal(response.body.assets[0].url, PUBLISHED.public_url);
    } finally {
      await stop(server);
    }
  });

  it("accepts only bare https origins and never rewrites an unlisted asset origin", () => {
    assert.deepEqual(apiOrigins({ ELEVENWARD_API_ORIGINS: "http://api.a.example,https://api.b.example/path,https://u:p@api.c.example,https://api.d.example,https://api.d.example/" }),
      ["https://api.d.example"]);
    const origins = ["https://api.legacy.example", "https://api.new.example"];
    assert.equal(localizeAssetUrl("https://cdn.other.example/x.json", "api.new.example", origins), "https://cdn.other.example/x.json");
    assert.equal(localizeAssetUrl("not a url", "api.new.example", origins), "not a url");
    assert.equal(localizeAssetUrl("https://api.legacy.example/a/b.json?v=1", "api.new.example", origins), "https://api.new.example/a/b.json?v=1");
  });
});

describe("Elevenward analytics consent policy versions", () => {
  const auth = { authorization: `Bearer ${TOKEN}` };

  it("refuses a grant under an unlisted policy version but always records a denial", async () => {
    const { server, port, database } = await start({ env: {} });
    try {
      const grant = await request(port, "/v1/elevenward/analytics/consent", { method: "PUT", headers: auth, body: { state: "granted", policyVersion: "2099-01" } });
      assert.equal(grant.status, 422);
      assert.deepEqual(grant.body, { error: "unsupported_policy_version", supportedPolicyVersions: ["2026-09"] });
      assert.deepEqual(database.calls.consent, []);
      const denial = await request(port, "/v1/elevenward/analytics/consent", { method: "PUT", headers: auth, body: { state: "denied", policyVersion: "2099-01" } });
      assert.equal(denial.status, 200);
      assert.equal(denial.body.state, "denied");
      const current = await request(port, "/v1/elevenward/analytics/consent", { method: "PUT", headers: auth, body: { state: "granted", policyVersion: "2026-09" } });
      assert.equal(current.status, 200);
      assert.deepEqual(database.calls.consent.map((row) => row.state), ["denied", "granted"]);
    } finally {
      await stop(server);
    }
  });

  it("hands the listed versions to event acceptance, honoring an override", async () => {
    const { server, port, database } = await start({ env: { ELEVENWARD_ANALYTICS_POLICY_VERSIONS: "2026-09, 2027-01" } });
    try {
      const grant = await request(port, "/v1/elevenward/analytics/consent", { method: "PUT", headers: auth, body: { state: "granted", policyVersion: "2027-01" } });
      assert.equal(grant.status, 200);
      const events = await request(port, "/v1/elevenward/analytics/events", {
        method: "POST", headers: auth,
        body: { events: [{ eventId: "22222222-2222-4222-8222-222222222222", eventName: "app_started", occurredAt: new Date().toISOString(), properties: {} }] }
      });
      assert.equal(events.status, 202, events.text);
      assert.deepEqual(database.calls.events.at(-1).options, { policyVersions: ["2026-09", "2027-01"] });
    } finally {
      await stop(server);
    }
  });
});

describe("Elevenward funnel analytics capability", () => {
  const policy = "2026-10";
  const configured = {
    ELEVENWARD_ANALYTICS_POLICY_VERSIONS: "2026-09,2026-10",
    ELEVENWARD_ANALYTICS_FUNNEL_POLICY_VERSION: policy
  };
  const auth = { authorization: `Bearer ${TOKEN}` };
  const unity = { ...auth, "x-elevenward-client": "unity; version=2.0.0; build=100; platform=ios" };
  const path = "/v1/elevenward/analytics";
  const event = (eventName, properties) => ({
    eventId: randomUUID(), eventName, occurredAt: new Date().toISOString(), properties
  });
  const app = () => event("app_started", {});
  const goal = () => event("first_goal_scored", { mode: "whole" });
  const newEvents = () => [
    goal(),
    event("first_match_completed", { mode: "moments" }),
    event("first_week_completed", {}),
    event("session_observed", { cohort: "new_player", days_since_cohort: 0 }),
    event("session_observed", { cohort: "existing_player", days_since_cohort: 30 }),
    ...[1, 7, 30].map((day) => event("retention_observed", { cohort: "imported_player", day }))
  ];
  const submit = (port, events, headers = unity) =>
    request(port, path + "/events", { method: "POST", headers, body: { events } });

  it("accepts exactly the approved new shapes when enabled alongside the existing contract", () => {
    const events = [app(), ...newEvents()];
    assert.deepEqual(validateAnalytics({ events }, { includeFunnel: true }), events);
    assert.equal(validateAnalytics({ events }), null);
    assert.deepEqual(validateAnalytics({ events: [events[0]] }), [events[0]]);
    assert.equal(validateEvents({ events: [goal()] }), null);
  });

  it("refuses missing and extra fields, invalid enums, legacy cohorts, and invalid days", () => {
    const parse = (events) => validateAnalytics({ events }, { includeFunnel: true });
    const invalid = [
      { ...goal(), eventName: " first_goal_scored" },
      { ...goal(), accountId: "unused" },
      { ...goal(), properties: undefined },
      event("first_goal_scored", { mode: "Whole" }),
      event("first_goal_scored", { mode: "whole", playerName: "unused" }),
      event("first_match_completed", { mode: "introduction" }),
      event("first_week_completed", []),
      event("first_week_completed", { week: 1 }),
      ...["new_career", "existing_career", "arbitrary"].map((cohort) =>
        event("session_observed", { cohort, days_since_cohort: 1 })),
      ...[-1, 1.5, 31, "1"].map((days_since_cohort) =>
        event("session_observed", { cohort: "new_player", days_since_cohort })),
      ...[0, 2, 31, "7"].map((day) => event("retention_observed", { cohort: "imported_player", day })),
      event("retention_observed", { day: 7 })
    ];
    for (const invalidEvent of invalid) assert.equal(parse([app(), invalidEvent]), null, invalidEvent.eventName);
    assert.equal(validateAnalytics({ events: [goal()], accountId: "unused" }, { includeFunnel: true }), null);
  });

  it("keeps new events off unless a distinct, well-formed funnel policy is explicitly allowlisted", async () => {
    for (const env of [
      {},
      { ELEVENWARD_ANALYTICS_FUNNEL_POLICY_VERSION: policy },
      { ELEVENWARD_ANALYTICS_FUNNEL_POLICY_VERSION: "2026-09" },
      { ELEVENWARD_ANALYTICS_POLICY_VERSIONS: "2026-08,2026-09", ELEVENWARD_ANALYTICS_FUNNEL_POLICY_VERSION: "2026-08" },
      { ELEVENWARD_ANALYTICS_POLICY_VERSIONS: configured.ELEVENWARD_ANALYTICS_POLICY_VERSIONS },
      { ELEVENWARD_ANALYTICS_POLICY_VERSIONS: "2026-09,true", ELEVENWARD_ANALYTICS_FUNNEL_POLICY_VERSION: "true" }
    ]) {
      const { server, port, database } = await start({ env });
      try {
        assert.equal((await submit(port, [goal()])).status, 400);
        assert.equal(database.calls.events.length, 0);
        assert.equal((await submit(port, [app()], auth)).status, 202);
      } finally {
        await stop(server);
      }
    }
  });

  it("requires an authenticated Unity 2.x or later client and consent under the exact reviewed policy", async () => {
    const database = fakeDatabase({
      async insertAnalyticsEvents(accountId, events, options) {
        assert.equal(accountId, ACCOUNT.id);
        this.calls.events.push({ events, options });
        const chosen = this.calls.consent.at(-1);
        const consent = chosen?.state === "granted" && options.policyVersions.includes(chosen.policyVersion);
        return { consent, accepted: consent ? events.length : 0 };
      }
    });
    const { server, port } = await start({ env: configured, database });
    const choose = (state, policyVersion) => request(port, path + "/consent", {
      method: "PUT", headers: unity, body: { state, policyVersion }
    });
    try {
      assert.equal((await submit(port, [goal()], { "x-elevenward-client": unity["x-elevenward-client"] })).status, 401);
      assert.equal((await submit(port, [goal()])).status, 403);
      assert.equal((await choose("granted", "2026-09")).status, 200);
      assert.equal((await submit(port, [app()], auth)).status, 202);
      assert.deepEqual(database.calls.events.at(-1).options.policyVersions, ["2026-09", policy]);
      assert.equal((await submit(port, [app(), goal()])).status, 403);
      assert.equal((await choose("granted", policy)).status, 200);
      const before = database.calls.events.length;
      for (const headers of [auth,
        { ...auth, "x-elevenward-client": "flutter; version=2.0.0" },
        { ...auth, "x-elevenward-client": "unity; version=1.2.1" },
        { ...auth, "x-elevenward-client": "unity; version=unknown" }]) {
        assert.equal((await submit(port, [goal()], headers)).status, 400);
      }
      assert.equal(database.calls.events.length, before);
      const events = [app(), ...newEvents()];
      const accepted = await submit(port, events);
      assert.equal(accepted.status, 202, accepted.text);
      assert.deepEqual(accepted.body, { accepted: events.length });
      assert.deepEqual(database.calls.events.at(-1), { events, options: { policyVersions: [policy] } });
      assert.equal((await choose("denied", "legacy-version")).status, 200);
      assert.equal((await submit(port, [goal()])).status, 403);
    } finally {
      await stop(server);
    }
  });
});
