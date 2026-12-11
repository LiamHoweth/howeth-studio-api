import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evaluateBuilds, evaluateOrigin, readConfig, runMonitor } from "../scripts/elevenwardMonitorProbe.js";

const LEGACY = "https://api.legacy.example";
const FRESH = "https://api.new.example";
const thresholds = readConfig({ ELEVENWARD_MONITOR_ORIGINS: LEGACY }).thresholds;
const readyBody = (commit = "abcdef1234567") => ({ ok: true, status: "ready", build: { commit }, failing: [] });
const manifestFor = (origin) => ({ status: 200, body: { assets: [{ url: `${origin}/v1/elevenward/content/objects/x.json` }] } });

function fakeFetch(routes, calls = []) {
  return async (url, init = {}) => {
    calls.push({ url, init });
    const route = routes[url];
    if (!route) throw new TypeError("fetch failed");
    const value = typeof route === "function" ? route(calls) : route;
    return { status: value.status, async json() { return value.body; } };
  };
}

describe("Elevenward external monitor", () => {
  it("passes a ready origin whose content asset stays on that origin", () => {
    assert.deepEqual(evaluateOrigin({ origin: LEGACY, health: { status: 200, latencyMs: 100, body: readyBody() }, manifest: manifestFor(LEGACY), thresholds }), []);
  });

  it("reports not-ready dependencies, latency, 5xx, auth failures and server alerts", () => {
    const body = {
      ok: false, status: "not_ready", failing: ["replay", "contentStorage", "bad name!"],
      traffic: { serverErrors: 9, authFailures: 26, syncConflicts: 1 },
      alerts: { byCode: { revenuecat_webhook_failure: 2, unrelated: 4 } }
    };
    assert.deepEqual(evaluateOrigin({ origin: LEGACY, health: { status: 503, latencyMs: 4000, body }, manifest: manifestFor(LEGACY), thresholds }), [
      "health_http_503", "not_ready", "failing_replay", "failing_contentStorage", "latency_above_threshold",
      "server_errors_above_threshold", "auth_failures_above_threshold", "alert_revenuecat_webhook_failure"
    ]);
  });

  it("flags a manifest whose asset is on another origin, which clients reject", () => {
    assert.deepEqual(evaluateOrigin({ origin: FRESH, health: { status: 200, latencyMs: 50, body: readyBody() }, manifest: manifestFor(LEGACY), thresholds }), ["content_origin_mismatch"]);
    assert.deepEqual(evaluateOrigin({ origin: FRESH, health: { error: "timeout" }, manifest: { status: 404 }, thresholds }), ["health_timeout", "content_no_published_release"]);
    assert.deepEqual(evaluateOrigin({ origin: FRESH, health: { status: 200, latencyMs: 50, body: readyBody() }, manifest: null, thresholds, checkContent: false }), []);
  });

  it("requires every origin to serve the same build", () => {
    assert.deepEqual(evaluateBuilds([{ commit: "aaaaaaa" }, { commit: "aaaaaaa" }, { commit: null }]), []);
    assert.deepEqual(evaluateBuilds([{ commit: "aaaaaaa" }, { commit: "bbbbbbb" }]), ["build_mismatch_between_origins"]);
  });

  it("keeps default thresholds when CI passes unset variables as empty strings", () => {
    const config = readConfig({ ELEVENWARD_MONITOR_ORIGINS: LEGACY, ELEVENWARD_MONITOR_MAX_LATENCY_MS: "", ELEVENWARD_MONITOR_CHECK_CONTENT: "" });
    assert.equal(config.thresholds.latencyMs, 2500);
    assert.equal(config.checkContent, true);
    assert.equal(readConfig({ ELEVENWARD_MONITOR_ORIGINS: LEGACY, ELEVENWARD_MONITOR_MAX_LATENCY_MS: "4000" }).thresholds.latencyMs, 4000);
  });

  it("accepts only https origins", () => {
    assert.throws(() => readConfig({ ELEVENWARD_MONITOR_ORIGINS: "http://api.legacy.example" }), /https/);
    assert.deepEqual(readConfig({ ELEVENWARD_MONITOR_ORIGINS: `${LEGACY}/v1, ${LEGACY}` }).origins, [LEGACY]);
  });

  it("retries once, sends the monitor token only to health, and posts one alert line without secrets", async () => {
    const calls = [];
    const token = "k".repeat(40);
    let healthHits = 0;
    const fetchImpl = fakeFetch({
      [`${LEGACY}/v1/elevenward/health`]: { status: 200, body: readyBody("1111111aaaa") },
      [`${LEGACY}/v1/elevenward/content/manifest`]: manifestFor(LEGACY),
      [`${FRESH}/v1/elevenward/health`]: () => { healthHits += 1; return { status: 503, body: { status: "not_ready", failing: ["database"], build: { commit: "2222222bbbb" } } }; },
      [`${FRESH}/v1/elevenward/content/manifest`]: manifestFor(LEGACY),
      "https://hooks.example/alert": { status: 200, body: {} }
    }, calls);
    const logged = [];
    const result = await runMonitor({
      env: { ELEVENWARD_MONITOR_ORIGINS: `${LEGACY},${FRESH}`, ELEVENWARD_MONITOR_TOKEN: token, ELEVENWARD_MONITOR_ALERT_WEBHOOK: "https://hooks.example/alert" },
      fetchImpl, sleep: async () => {}, log: (line) => logged.push(line)
    });
    assert.equal(result.ok, false);
    assert.equal(healthHits, 2);
    assert.match(logged[0], /^PASS https:\/\/api\.legacy\.example \d+ms build=1111111aaaa$/);
    assert.match(logged[1], /^FAIL https:\/\/api\.new\.example \d+ms build=2222222bbbb health_http_503,not_ready,failing_database,content_origin_mismatch$/);
    assert.equal(logged[2], "FAIL all-origins build_mismatch_between_origins");
    for (const call of calls) {
      const sentToken = call.init.headers?.authorization === `Bearer ${token}`;
      assert.equal(sentToken, call.url.endsWith("/v1/elevenward/health"), call.url);
    }
    const alert = calls.find((call) => call.url === "https://hooks.example/alert");
    assert.ok(alert);
    assert.equal(alert.init.body.includes(token), false);
    assert.equal(logged.join("\n").includes(token), false);
  });

  it("is quiet and healthy when every origin passes", async () => {
    const calls = [];
    const fetchImpl = fakeFetch({
      [`${LEGACY}/v1/elevenward/health`]: { status: 200, body: readyBody() },
      [`${LEGACY}/v1/elevenward/content/manifest`]: manifestFor(LEGACY)
    }, calls);
    const result = await runMonitor({ env: { ELEVENWARD_MONITOR_ORIGINS: LEGACY, ELEVENWARD_MONITOR_ALERT_WEBHOOK: "https://hooks.example/alert" }, fetchImpl, sleep: async () => {}, log: () => {} });
    assert.equal(result.ok, true);
    assert.equal(calls.some((call) => call.url.startsWith("https://hooks.example")), false);
  });
});
