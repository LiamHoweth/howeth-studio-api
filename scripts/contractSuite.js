// Pre-deploy client contract suite (docs/ELEVENWARD_PREDEPLOY_CONTRACTS.md).
//
// Replays recorded client request/response transcripts (test/contracts/<set>/*.json)
// for Flutter 1.2.0 (no client headers), Flutter 1.2.1 (version and capability
// headers) and Unity 2.0 (both headers plus the Franchise key), and mixed-client
// accounts, against ONE build of this API on a disposable, migrated PostgreSQL.
//
//   TASK_TEST_DATABASE_URL=postgresql://...@127.0.0.1:.../db node scripts/contractSuite.js [--app <checkout>] [--only <set,...>] [--report <file>]
//
// --app runs another checkout's src/app.js (for example the deployed commit) with
// these transcripts; that checkout's migrations must already be applied.
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

const here = path.dirname(fileURLToPath(import.meta.url));
export const CONTRACTS_DIR = path.resolve(here, "../test/contracts");
export const SET_ORDER = ["setup", "flutter-1.2.0", "flutter-1.2.1", "unity-2.0", "mixed", "origins"];
export const LEGACY_HOST = "api.howethstudio.com";
export const CURRENT_HOST = "api.beopity.com";

// --- Transcripts ----------------------------------------------------------------------

export function loadClients(dir = CONTRACTS_DIR) {
  return JSON.parse(readFileSync(path.join(dir, "clients.json"), "utf8")).clients;
}

export function loadTranscripts(dir = CONTRACTS_DIR, only = null) {
  const transcripts = [];
  for (const set of SET_ORDER) {
    if (only && set !== "setup" && !only.includes(set)) continue;
    let files = [];
    try {
      files = readdirSync(path.join(dir, set)).filter((name) => name.endsWith(".json")).sort();
    } catch {
      continue;
    }
    for (const file of files) {
      transcripts.push({ set, file: `${set}/${file}`, ...JSON.parse(readFileSync(path.join(dir, set, file), "utf8")) });
    }
  }
  return transcripts;
}

const fixtureCache = new Map();
export function loadFixture(reference, dir = CONTRACTS_DIR) {
  // "file", "file#name" (the row's snapshot) or "file#name!field" (one raw field of the row).
  const [file, selector] = reference.split("#");
  const [name, field] = selector ? selector.split("!") : [];
  const full = path.resolve(dir, "fixtures", file);
  if (!fixtureCache.has(full)) {
    const bytes = readFileSync(full);
    const text = full.endsWith(".gz") ? gunzipSync(bytes).toString("utf8") : bytes.toString("utf8");
    fixtureCache.set(full, full.includes(".jsonl") ? text.split("\n").filter(Boolean).map((line) => JSON.parse(line)) : JSON.parse(text));
  }
  const value = fixtureCache.get(full);
  if (!name) return structuredClone(value);
  const row = value.find((item) => item.name === name);
  if (!row) throw new Error(`fixture ${reference} not found`);
  if (field) return structuredClone(row[field]);
  return structuredClone(row.snapshot ?? JSON.parse(row.snapshotJson));
}

// `${name}` is replaced from the run's variables; a string that is exactly `${name}` keeps the value's type.
// `{"$fixture": "file#name"}` is replaced by the fixture's snapshot.
export function substitute(value, vars, dir = CONTRACTS_DIR) {
  if (typeof value === "string") {
    const whole = value.match(/^\$\{([A-Za-z0-9_.:-]+)\}$/);
    if (whole) return resolveVar(whole[1], vars);
    return value.replace(/\$\{([A-Za-z0-9_.:-]+)\}/g, (_, name) => String(resolveVar(name, vars)));
  }
  if (Array.isArray(value)) return value.map((item) => substitute(item, vars, dir));
  if (value && typeof value === "object") {
    if (typeof value.$fixture === "string" && Object.keys(value).length === 1) return loadFixture(value.$fixture, dir);
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substitute(item, vars, dir)]));
  }
  return value;
}

function resolveVar(name, vars) {
  if (name.startsWith("uuid:")) {
    if (!vars.has(name)) vars.set(name, randomUUID());
    return vars.get(name);
  }
  if (!vars.has(name)) throw new Error(`unknown variable \${${name}}`);
  return vars.get(name);
}

export function pick(value, dotted) {
  let current = value;
  for (const part of dotted.split(".")) {
    if (current == null) return undefined;
    current = current[/^\d+$/.test(part) ? Number(part) : part];
  }
  return current;
}

// --- Matchers ---------------------------------------------------------------------------

const TYPES = {
  string: (v) => typeof v === "string",
  number: (v) => typeof v === "number" && Number.isFinite(v),
  integer: (v) => Number.isInteger(v),
  boolean: (v) => typeof v === "boolean",
  array: (v) => Array.isArray(v),
  object: (v) => v !== null && typeof v === "object" && !Array.isArray(v),
  null: (v) => v === null
};

/** Returns a list of mismatch descriptions (empty when `actual` satisfies `expected`). */
export function match(expected, actual, where = "$") {
  if (expected && typeof expected === "object" && !Array.isArray(expected) && Object.keys(expected).some((key) => key.startsWith("$"))) {
    const problems = [];
    for (const [key, rule] of Object.entries(expected)) {
      switch (key) {
        case "$absent":
          if (rule && actual !== undefined) problems.push(`${where}: expected absent, got ${JSON.stringify(actual)?.slice(0, 80)}`);
          break;
        case "$type":
          if (!TYPES[rule]?.(actual)) problems.push(`${where}: expected ${rule}, got ${JSON.stringify(actual)?.slice(0, 80)}`);
          break;
        case "$match":
          if (typeof actual !== "string" || !new RegExp(rule).test(actual)) problems.push(`${where}: ${JSON.stringify(actual)?.slice(0, 120)} does not match /${rule}/`);
          break;
        case "$in":
          if (!rule.some((option) => match(option, actual, where).length === 0)) problems.push(`${where}: ${JSON.stringify(actual)?.slice(0, 80)} not in ${JSON.stringify(rule)}`);
          break;
        case "$length":
          if (!Array.isArray(actual) || actual.length !== rule) problems.push(`${where}: expected length ${rule}, got ${Array.isArray(actual) ? actual.length : typeof actual}`);
          break;
        case "$contains":
          if (!Array.isArray(actual) || !actual.some((item) => match(rule, item, where).length === 0)) problems.push(`${where}: no element matches ${JSON.stringify(rule)}`);
          break;
        case "$each":
          if (!Array.isArray(actual)) problems.push(`${where}: expected array`);
          else actual.forEach((item, index) => problems.push(...match(rule, item, `${where}[${index}]`)));
          break;
        case "$not":
          if (match(rule, actual, where).length === 0) problems.push(`${where}: must not match ${JSON.stringify(rule)}`);
          break;
        case "$fields":
          problems.push(...match(rule, actual, where));
          break;
        default:
          problems.push(`${where}: unknown matcher ${key}`);
      }
    }
    return problems;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return [`${where}: expected array, got ${typeof actual}`];
    if (expected.length !== actual.length) return [`${where}: expected ${expected.length} items, got ${actual.length}`];
    return expected.flatMap((item, index) => match(item, actual[index], `${where}[${index}]`));
  }
  if (expected && typeof expected === "object") {
    if (!actual || typeof actual !== "object" || Array.isArray(actual)) return [`${where}: expected object, got ${JSON.stringify(actual)?.slice(0, 80)}`];
    return Object.entries(expected).flatMap(([key, item]) => match(item, actual[key], `${where}.${key}`));
  }
  return Object.is(expected, actual) ? [] : [`${where}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)?.slice(0, 120)}`];
}

// --- Running --------------------------------------------------------------------------------

function send(port, { method, path: requestPath, headers, body }) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const request = http.request({
      host: "127.0.0.1", port, method, path: requestPath,
      headers: { ...headers, ...(payload ? { "content-type": "application/json", "content-length": payload.length } : {}) }
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json;
        try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
        resolve({ status: response.statusCode, headers: response.headers, text, json });
      });
    });
    request.on("error", reject);
    if (payload) request.write(payload);
    request.end();
  });
}

// In-memory object store for the build under test (nothing is written to disk). The release route stores
// the object before it inserts the release row, so a rerun against a database that already holds the release
// (create answers 409) still puts the same content-addressed object and can serve it.
function fakeContentStore() {
  const objects = new Map();
  return {
    async put(key, bytes) {
      objects.set(key, Buffer.from(bytes));
      return `https://${LEGACY_HOST}/v1/elevenward/content/objects/${key}`;
    },
    async get(key) {
      if (!objects.has(key)) throw Object.assign(new Error("object not found"), { code: "NoSuchKey" });
      return objects.get(key).toString("utf8");
    }
  };
}

// Sign-in verifies the provider token; the suite's provider accepts any well-formed token and uses
// its last segment as the subject, so two clients sharing a subject share an account.
const fakeProviderAuth = {
  async verifyApple({ identityToken }) {
    return { provider: "apple", subject: identityToken.split(".").at(-1), email: null, refreshTokenCiphertext: null };
  },
  async verifyGoogle({ idToken }) {
    return { provider: "google", subject: idToken.split(".").at(-1), email: null };
  }
};

// The suite runs no Dart replay engine (the transcripts expect challenge_verifier_unavailable). The production
// image sets ELEVENWARD_REPLAY_EXECUTABLE, so the build under test must not pick it up from the environment.
export const REPLAY_ENV = "ELEVENWARD_REPLAY_EXECUTABLE";
export async function contractReplayChallenge() {
  const error = new Error("Challenge verifier unavailable");
  error.code = "REPLAY_UNAVAILABLE";
  throw error;
}

export async function startBuild({ appDir, databaseUrl }) {
  const root = path.resolve(appDir);
  // Builds that predate the replay seam (for example the deployed commit via --app) read the variable on every
  // submission, so it stays unset until close().
  const hadReplayEnv = Object.hasOwn(process.env, REPLAY_ENV);
  const savedReplayEnv = process.env[REPLAY_ENV];
  delete process.env[REPLAY_ENV];
  const restoreReplayEnv = () => {
    if (hadReplayEnv) process.env[REPLAY_ENV] = savedReplayEnv;
  };
  try {
    return await startBuildWithoutReplay({ root, databaseUrl, restoreReplayEnv });
  } catch (error) {
    restoreReplayEnv();
    throw error;
  }
}

async function startBuildWithoutReplay({ root, databaseUrl, restoreReplayEnv }) {
  const { createApp } = await import(pathToFileURL(path.join(root, "src/app.js")).href);
  const { createElevenwardDatabase } = await import(pathToFileURL(path.join(root, "src/elevenwardDatabase.js")).href);
  const elevenwardDatabase = createElevenwardDatabase(databaseUrl);
  const adminKey = randomBytes(24).toString("base64url");
  const app = createApp({
    database: { async ping() { return true; } },
    env: {
      ADMIN_API_KEY: adminKey,
      ELEVENWARD_STAFF_BREAK_GLASS: "1",
      ELEVENWARD_API_ORIGINS: `https://${LEGACY_HOST},https://${CURRENT_HOST}`,
      ELEVENWARD_ANALYTICS_POLICY_VERSIONS: "2026-09"
    },
    providerAuth: {},
    elevenwardDatabase,
    elevenwardProviderAuth: fakeProviderAuth,
    elevenwardContentStore: fakeContentStore(),
    elevenwardContentSigner: { sign() { return "contract-suite-signature"; } },
    elevenwardHealth: { accessImpl: async () => undefined, cacheMs: 0 },
    elevenwardRevocationWorker: { async runDue() { return { processed: 0 }; } },
    elevenwardReplayChallenge: contractReplayChallenge
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  return {
    port: server.address().port,
    adminKey,
    async close() {
      try {
        await new Promise((resolve) => server.close(resolve));
        await elevenwardDatabase.close?.();
      } finally {
        restoreReplayEnv();
      }
    }
  };
}

/** Runs the transcripts against one build; returns { passed, failed, results }. */
export async function runContractSuite({ appDir = path.resolve(here, ".."), databaseUrl, only = null, log = () => {} }) {
  const clients = loadClients();
  const transcripts = loadTranscripts(CONTRACTS_DIR, only);
  const build = await startBuild({ appDir, databaseUrl });
  const run = randomBytes(6).toString("hex");
  const results = [];
  try {
    for (const transcript of transcripts) {
      // Each transcript gets fresh accounts (subjects carry the run and transcript names).
      const transcriptKey = transcript.file.replace(/[^a-z0-9]/gi, "");
      // `subject` is the provider subject: every client in one transcript signs in to the same account.
      // `now` is the transcript's start time (ISO 8601), for fields a client stamps with its clock.
      const vars = new Map([["run", run], ["adminKey", build.adminKey], ["transcript", transcriptKey], ["subject", `${run}-${transcriptKey}`], ["now", new Date().toISOString()]]);
      const failures = [];
      let stepIndex = 0;
      for (const rawStep of transcript.steps) {
        stepIndex += 1;
        const step = substitute(rawStep, vars);
        const client = clients[step.as];
        if (!client) {
          failures.push(`step ${stepIndex} (${step.name}): unknown client ${step.as}`);
          break;
        }
        const headers = { ...client.headers, host: step.host ?? LEGACY_HOST, ...(step.auth ? { authorization: `Bearer ${step.auth}` } : {}), ...step.headers };
        let response;
        try {
          response = await send(build.port, { method: step.method, path: `/v1/elevenward${step.path}`, headers, body: step.body });
        } catch (error) {
          failures.push(`step ${stepIndex} (${step.name}): request failed: ${error.message}`);
          break;
        }
        const problems = [
          ...match(step.expect.status, response.status, "status"),
          ...(step.expect.body !== undefined ? match(step.expect.body, response.json, "body") : []),
          ...Object.entries(step.expect.headers ?? {}).flatMap(([name, rule]) => match(rule, response.headers[name.toLowerCase()], `header ${name}`))
        ];
        if (problems.length) {
          failures.push(`step ${stepIndex} (${step.name}): ${problems.slice(0, 4).join("; ")}${response.status >= 400 ? ` [response ${response.text.slice(0, 160)}]` : ""}`);
          break; // Later steps depend on this one.
        }
        for (const [name, spec] of Object.entries(step.capture ?? {})) {
          const [source, dotted] = spec.includes(":") ? spec.split(/:(.*)/s) : ["body", spec];
          let value = pick(response.json, dotted);
          if (source === "urlPath") value = new URL(value).pathname.replace(/^\/v1\/elevenward/, "");
          if (source === "header") value = response.headers[dotted];
          vars.set(name, value);
        }
      }
      const result = { transcript: transcript.file, client: transcript.client, steps: transcript.steps.length, ok: failures.length === 0, failures };
      results.push(result);
      log(`${result.ok ? "ok" : "not ok"} - ${transcript.file} (${transcript.client}, ${transcript.steps.length} steps)${result.ok ? "" : `\n    ${failures.join("\n    ")}`}`);
    }
  } finally {
    await build.close();
  }
  const failed = results.filter((result) => !result.ok).length;
  return { passed: results.length - failed, failed, results };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  const option = (name) => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : null;
  };
  const databaseUrl = process.env.TASK_TEST_DATABASE_URL;
  if (!databaseUrl || !["127.0.0.1", "localhost"].includes(new URL(databaseUrl).hostname)) {
    throw new Error("Use an explicit disposable local TASK_TEST_DATABASE_URL (migrated for the build under test)");
  }
  const appDir = option("--app") ?? path.resolve(here, "..");
  const only = option("--only")?.split(",") ?? null;
  console.log(`contract suite: build ${appDir}`);
  const summary = await runContractSuite({ appDir, databaseUrl, only, log: (line) => console.log(line) });
  console.log(`${summary.failed ? "FAILED" : "passed"}: ${summary.passed} of ${summary.passed + summary.failed} transcripts`);
  const report = option("--report");
  if (report) writeFileSync(report, `${JSON.stringify({ appDir, ...summary }, null, 2)}\n`);
  process.exitCode = summary.failed ? 1 : 0;
}
