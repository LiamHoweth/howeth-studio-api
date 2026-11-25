// Elevenward readiness probe. The public body says which dependency failed and
// which build is serving, never why in detail: no hostnames, error messages,
// configuration values or secrets. Provider presence, traffic counters and
// recent alert counts are added only for an authenticated monitor or staff.
import { constants as fsConstants } from "node:fs";
import { access, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../migrations");
const COMMIT = /^[0-9a-f]{7,40}$/i;
const WINDOW_MS = 15 * 60_000;

// Checks that may report "not_configured" (providers also "incomplete") without
// failing readiness outside production. In production (NODE_ENV=production, set
// by the Dockerfile) an unconfigured replay helper, content store, migration
// record or required provider is a failure. A configured dependency that is
// broken (missing helper, unreachable store, migrations behind) always fails.
const OPTIONAL_OUTSIDE_PRODUCTION = new Set(["migrations", "replay", "contentStorage", "providers"]);

export function buildIdentity(env = process.env) {
  // ELEVENWARD_BUILD_SHA wins; Railway injects RAILWAY_GIT_COMMIT_SHA for Git deploys.
  const raw = [env.ELEVENWARD_BUILD_SHA, env.RAILWAY_GIT_COMMIT_SHA, env.SOURCE_COMMIT]
    .find((value) => typeof value === "string" && value.trim());
  const commit = raw && COMMIT.test(raw.trim()) ? raw.trim().toLowerCase() : null;
  return { commit };
}

const present = (value) => typeof value === "string" && value.trim().length > 0;

export function providerPresence(env = process.env) {
  return {
    appleSignIn: [env.ELEVENWARD_APPLE_CLIENT_ID, env.APPLE_TEAM_ID, env.APPLE_KEY_ID, env.APPLE_PRIVATE_KEY, env.AUTH_ENCRYPTION_KEY].every(present),
    googleSignIn: present(env.ELEVENWARD_GOOGLE_OAUTH_CLIENT_IDS),
    revenueCatWebhook: present(env.REVENUECAT_WEBHOOK_SECRET),
    contentSigning: present(env.ELEVENWARD_CONTENT_SIGNING_PRIVATE_KEY),
    // Optional: deletion still completes and queues RevenueCat work without it.
    revenueCatDeletion: present(env.REVENUECAT_SECRET_API_KEY),
    // Optional: alerts are always written to the log.
    alertWebhook: typeof env.ELEVENWARD_ALERT_WEBHOOK_URL === "string" && env.ELEVENWARD_ALERT_WEBHOOK_URL.startsWith("https://")
  };
}

const REQUIRED_PROVIDERS = ["appleSignIn", "googleSignIn", "revenueCatWebhook", "contentSigning"];

function providersStatus(presence) {
  const configured = REQUIRED_PROVIDERS.filter((name) => presence[name]).length;
  if (configured === REQUIRED_PROVIDERS.length) return "ok";
  return configured === 0 ? "not_configured" : "incomplete";
}

async function withTimeout(promise, ms) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve) => { timer = setTimeout(() => resolve("timeout"), ms); })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Per-process, per-minute counters over a rolling window. Counts only response
 * classes the monitor alerts on; never paths with identifiers, accounts or bodies.
 */
export function createTrafficCounter({ now = () => Date.now(), windowMs = WINDOW_MS, bucketMs = 60_000 } = {}) {
  const buckets = new Map();
  const keys = ["requests", "serverErrors", "authFailures", "syncConflicts", "clientRefusals"];
  function bump(field) {
    const slot = Math.floor(now() / bucketMs);
    let bucket = buckets.get(slot);
    if (!bucket) {
      bucket = Object.fromEntries(keys.map((key) => [key, 0]));
      buckets.set(slot, bucket);
      const oldest = slot - Math.ceil(windowMs / bucketMs);
      for (const existing of buckets.keys()) if (existing <= oldest) buckets.delete(existing);
    }
    bucket[field] += 1;
  }
  function record(routePath, method, status) {
    if (routePath === "/health") return;
    bump("requests");
    if (status >= 500) bump("serverErrors");
    if (status === 401 && method === "POST" && /^\/auth\/(apple|google)$/.test(routePath)) bump("authFailures");
    if (status === 409 && /^\/(career-slots|conflicts)(\/|$)/.test(routePath)) bump("syncConflicts");
    if (status === 412 || status === 426) bump("clientRefusals");
  }
  return {
    record,
    middleware() {
      return (req, res, next) => {
        const routePath = req.path;
        const method = req.method;
        res.on("finish", () => record(routePath, method, res.statusCode));
        next();
      };
    },
    snapshot() {
      const oldest = Math.floor((now() - windowMs) / bucketMs);
      const total = Object.fromEntries(keys.map((key) => [key, 0]));
      for (const [slot, bucket] of buckets) {
        if (slot <= oldest) continue;
        for (const key of keys) total[key] += bucket[key];
      }
      return { windowMinutes: Math.round(windowMs / 60_000), ...total };
    }
  };
}

export function createHealthProbe({
  database,
  env = process.env,
  contentStore = null,
  alerts = null,
  traffic = null,
  migrationsDir = DEFAULT_MIGRATIONS_DIR,
  replayExecutable = env.ELEVENWARD_REPLAY_EXECUTABLE,
  accessImpl = access,
  readdirImpl = readdir,
  production = env.NODE_ENV === "production",
  now = () => Date.now(),
  cacheMs = 15_000,
  timeoutMs = 3_000
} = {}) {
  const identity = buildIdentity(env);
  const startedAt = now();
  let expected = null;
  let cached = null;
  let inflight = null;

  async function expectedMigrations() {
    if (!expected) {
      expected = readdirImpl(migrationsDir)
        .then((names) => names.filter((name) => name.endsWith(".sql")).sort())
        .catch(() => { expected = null; return null; });
    }
    return expected;
  }

  async function checkDatabase() {
    try {
      return (await database.ping()) ? "ok" : "not_configured";
    } catch {
      return "unavailable";
    }
  }

  async function checkMigrations(databaseStatus) {
    const files = await expectedMigrations();
    if (typeof database.appliedMigrations !== "function") return { status: "not_configured", files };
    if (databaseStatus !== "ok") return { status: "unknown", files };
    if (!files) return { status: "unknown", files };
    try {
      const applied = await database.appliedMigrations();
      if (!Array.isArray(applied)) return { status: "unknown", files };
      const set = new Set(applied);
      const missing = files.filter((name) => !set.has(name)).length;
      return { status: missing === 0 ? "ok" : "behind", files, applied };
    } catch {
      return { status: "unknown", files };
    }
  }

  async function checkReplay() {
    if (!present(replayExecutable)) return "not_configured";
    try {
      await accessImpl(replayExecutable, fsConstants.X_OK);
      return "ok";
    } catch {
      return "missing";
    }
  }

  async function checkContent(databaseStatus) {
    if (!contentStore || contentStore.configured !== true) return "not_configured";
    if (typeof contentStore.probe !== "function") return "unknown";
    try {
      let key = null;
      if (databaseStatus === "ok" && typeof database.getContentManifest === "function") {
        key = (await database.getContentManifest())?.object_key ?? null;
      }
      await contentStore.probe(key);
      return "ok";
    } catch {
      return "unreachable";
    }
  }

  async function compute() {
    const database_ = await withTimeout(checkDatabase(), timeoutMs);
    const [migrations, replay, contentStorage] = await Promise.all([
      withTimeout(checkMigrations(database_), timeoutMs),
      withTimeout(checkReplay(), timeoutMs),
      withTimeout(checkContent(database_), timeoutMs)
    ]);
    const migrationResult = migrations === "timeout" ? { status: "timeout", files: null } : migrations;
    const presence = providerPresence(env);
    const checks = {
      database: database_,
      migrations: migrationResult.status,
      replay,
      contentStorage,
      providers: providersStatus(presence)
    };
    const failing = Object.entries(checks)
      .filter(([name, value]) => value !== "ok" && !(!production && OPTIONAL_OUTSIDE_PRODUCTION.has(name) &&
        (value === "not_configured" || (name === "providers" && value === "incomplete"))))
      .map(([name]) => name);
    const files = migrationResult.files ?? [];
    const applied = migrationResult.applied ?? null;
    return {
      ready: failing.length === 0,
      presence,
      body: {
        ok: failing.length === 0,
        status: failing.length === 0 ? "ready" : "not_ready",
        service: "elevenward-api",
        schema: "elevenward",
        build: { commit: identity.commit },
        migrations: {
          expected: files.length,
          applied: applied ? applied.filter((name) => files.includes(name)).length : null,
          latest: files.at(-1) ?? null,
          current: checks.migrations === "ok"
        },
        checks,
        failing,
        checkedAt: new Date(now()).toISOString()
      }
    };
  }

  async function evaluate() {
    if (cached && now() - cached.at < cacheMs) return cached.result;
    if (!inflight) {
      inflight = compute().then((result) => {
        cached = { at: now(), result };
        return result;
      }).finally(() => { inflight = null; });
    }
    return inflight;
  }

  return {
    identity,
    async run({ detailed = false } = {}) {
      const result = await evaluate();
      const body = { ...result.body };
      if (detailed) {
        body.providers = result.presence;
        body.uptimeSec = Math.round((now() - startedAt) / 1000);
        if (traffic) body.traffic = traffic.snapshot();
        if (alerts?.recent) body.alerts = { windowMinutes: Math.round(WINDOW_MS / 60_000), byCode: alerts.recent(WINDOW_MS) };
      }
      return { httpStatus: result.ready ? 200 : 503, body };
    }
  };
}
