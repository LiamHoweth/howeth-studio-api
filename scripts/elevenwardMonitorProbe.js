// External Elevenward monitor. Runs anywhere Node 22 runs (the scheduled GitHub
// Actions workflow, or any uptime host), independent of the API's own machine.
// Exits 1 when any origin fails so the scheduler's failure notification fires,
// and optionally posts a one-line summary to a Slack-compatible webhook.
//
// Output is safe for public CI logs: origins, latency, short build ID and
// reason codes only. Never prints tokens, response bodies or counts of players.
import { pathToFileURL } from "node:url";

const ALERT_CODES = [
  "revenuecat_webhook_failure",
  "provider_revocation_abandoned",
  "provider_revocation_failing",
  "provider_revocation_worker_error",
  "retention_purge_failed"
];

function number(value, fallback) {
  // Unset CI variables arrive as empty strings, which Number() turns into 0.
  if (typeof value !== "string" || !value.trim()) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function readConfig(env = process.env) {
  const origins = String(env.ELEVENWARD_MONITOR_ORIGINS ?? "")
    .split(",").map((value) => value.trim()).filter(Boolean)
    .map((value) => {
      const url = new URL(value);
      if (url.protocol !== "https:") throw new Error("Monitor origins must use https");
      return url.origin;
    });
  return {
    origins: [...new Set(origins)],
    token: typeof env.ELEVENWARD_MONITOR_TOKEN === "string" && env.ELEVENWARD_MONITOR_TOKEN.length >= 32 ? env.ELEVENWARD_MONITOR_TOKEN : null,
    webhook: typeof env.ELEVENWARD_MONITOR_ALERT_WEBHOOK === "string" && env.ELEVENWARD_MONITOR_ALERT_WEBHOOK.startsWith("https://")
      ? env.ELEVENWARD_MONITOR_ALERT_WEBHOOK : null,
    checkContent: env.ELEVENWARD_MONITOR_CHECK_CONTENT !== "false",
    retryDelayMs: number(env.ELEVENWARD_MONITOR_RETRY_DELAY_MS, 20_000),
    timeoutMs: number(env.ELEVENWARD_MONITOR_TIMEOUT_MS, 10_000),
    thresholds: {
      latencyMs: number(env.ELEVENWARD_MONITOR_MAX_LATENCY_MS, 2_500),
      serverErrors: number(env.ELEVENWARD_MONITOR_MAX_5XX, 5),
      authFailures: number(env.ELEVENWARD_MONITOR_MAX_AUTH_FAILURES, 25),
      syncConflicts: number(env.ELEVENWARD_MONITOR_MAX_CONFLICTS, 50),
      alerts: number(env.ELEVENWARD_MONITOR_MAX_ALERTS, 0)
    }
  };
}

/** Pure: reason codes for one origin's observations. Empty means healthy. */
export function evaluateOrigin({ origin, health, manifest, thresholds, checkContent = true }) {
  const reasons = [];
  if (!health || health.error) reasons.push(`health_${health?.error ?? "unreachable"}`);
  else {
    if (health.status !== 200) reasons.push(`health_http_${health.status}`);
    const body = health.body ?? {};
    const ready = typeof body.status === "string" ? body.status === "ready" : body.ok === true;
    if (!ready) {
      reasons.push("not_ready");
      for (const name of Array.isArray(body.failing) ? body.failing : []) {
        if (/^[a-zA-Z]{1,32}$/.test(name)) reasons.push(`failing_${name}`);
      }
    }
    if (health.latencyMs > thresholds.latencyMs) reasons.push("latency_above_threshold");
    const traffic = body.traffic;
    if (traffic) {
      if (traffic.serverErrors > thresholds.serverErrors) reasons.push("server_errors_above_threshold");
      if (traffic.authFailures > thresholds.authFailures) reasons.push("auth_failures_above_threshold");
      if (traffic.syncConflicts > thresholds.syncConflicts) reasons.push("sync_conflicts_above_threshold");
    }
    const byCode = body.alerts?.byCode;
    if (byCode && typeof byCode === "object") {
      for (const code of ALERT_CODES) if ((byCode[code] ?? 0) > thresholds.alerts) reasons.push(`alert_${code}`);
    }
  }
  if (checkContent) {
    if (!manifest || manifest.error) reasons.push(`content_${manifest?.error ?? "unreachable"}`);
    else if (manifest.status === 404) reasons.push("content_no_published_release");
    else if (manifest.status !== 200) reasons.push(`content_http_${manifest.status}`);
    else {
      // Clients reject an asset that is not on the API origin they were built with.
      const asset = manifest.body?.assets?.[0]?.url;
      let assetOrigin = null;
      try { assetOrigin = new URL(asset).origin; } catch { /* reported below */ }
      if (assetOrigin !== origin) reasons.push("content_origin_mismatch");
    }
  }
  return reasons;
}

/** Pure: every origin must serve the same build once commits are reported. */
export function evaluateBuilds(results) {
  const commits = new Set(results.map((result) => result.commit).filter(Boolean));
  return commits.size > 1 ? ["build_mismatch_between_origins"] : [];
}

async function timedJson(fetchImpl, url, headers, timeoutMs) {
  const started = performance.now();
  try {
    const response = await fetchImpl(url, { headers, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    const latencyMs = Math.round(performance.now() - started);
    let body = null;
    try { body = await response.json(); } catch { body = null; }
    return { status: response.status, latencyMs, body };
  } catch (error) {
    return { error: error?.name === "TimeoutError" ? "timeout" : "unreachable", latencyMs: Math.round(performance.now() - started) };
  }
}

async function observe(origin, config, fetchImpl) {
  const healthHeaders = config.token ? { authorization: `Bearer ${config.token}` } : {};
  const health = await timedJson(fetchImpl, `${origin}/v1/elevenward/health`, healthHeaders, config.timeoutMs);
  const manifest = config.checkContent
    ? await timedJson(fetchImpl, `${origin}/v1/elevenward/content/manifest`, {}, config.timeoutMs)
    : null;
  const reasons = evaluateOrigin({ origin, health, manifest, thresholds: config.thresholds, checkContent: config.checkContent });
  const raw = health.body?.build?.commit;
  const commit = typeof raw === "string" && /^[0-9a-f]{7,40}$/.test(raw) ? raw : null;
  return { origin, reasons, latencyMs: health.latencyMs, commit };
}

export async function runMonitor({
  env = process.env,
  fetchImpl = fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = console.log
} = {}) {
  const config = readConfig(env);
  if (!config.origins.length) throw new Error("ELEVENWARD_MONITOR_ORIGINS is not configured");
  const results = [];
  for (const origin of config.origins) {
    let result = await observe(origin, config, fetchImpl);
    // One delayed retry so a single slow request or deploy restart does not page.
    if (result.reasons.length) {
      await sleep(config.retryDelayMs);
      result = await observe(origin, config, fetchImpl);
    }
    results.push(result);
  }
  const shared = evaluateBuilds(results);
  const lines = results.map((result) => {
    const reasons = [...result.reasons];
    const build = result.commit ? result.commit.slice(0, 12) : "unknown";
    return `${reasons.length ? "FAIL" : "PASS"} ${result.origin} ${result.latencyMs}ms build=${build}${reasons.length ? ` ${reasons.join(",")}` : ""}`;
  });
  if (shared.length) lines.push(`FAIL all-origins ${shared.join(",")}`);
  const ok = results.every((result) => result.reasons.length === 0) && shared.length === 0;
  for (const line of lines) log(line);
  if (!ok && config.webhook) {
    try {
      await fetchImpl(config.webhook, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: `[elevenward-monitor] ${lines.filter((line) => line.startsWith("FAIL")).join(" | ")}` }),
        signal: AbortSignal.timeout(config.timeoutMs)
      });
    } catch {
      log("WARN alert webhook delivery failed");
    }
  }
  return { ok, lines };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runMonitor().then((result) => { process.exitCode = result.ok ? 0 : 1; }, (error) => {
    console.log(`FAIL monitor ${error.message}`);
    process.exitCode = 1;
  });
}
