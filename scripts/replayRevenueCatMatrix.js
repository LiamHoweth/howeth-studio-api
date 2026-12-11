// Replays the StoreKit sandbox purchase matrix's webhook fixtures (test/fixtures/revenuecat-sandbox-matrix/matrix.json)
// through POST /v1/elevenward/webhooks/revenuecat of this build, on a disposable migrated PostgreSQL, and checks each
// receipt outcome and the GET /entitlements rows per account. It proves the server half of the matrix before the owner's
// sandbox run, and is how a real run's webhooks are triaged afterwards:
//
//   TASK_TEST_DATABASE_URL=postgresql://...@127.0.0.1:.../db node scripts/replayRevenueCatMatrix.js
//   TASK_TEST_DATABASE_URL=... node scripts/replayRevenueCatMatrix.js --events <dir of exported webhook bodies>
//
// --events replays RevenueCat webhook bodies saved from a sandbox run (one JSON file each, replayed in file-name order)
// and prints each outcome; it asserts nothing and never contacts RevenueCat. Remove receipts or tokens from exports
// before saving them anywhere.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const MATRIX_DIR = path.resolve(here, "../test/fixtures/revenuecat-sandbox-matrix");
export const TEMPLATE_DIR = path.resolve(here, "../test/fixtures/revenuecat");

export function loadMatrix() {
  return JSON.parse(readFileSync(path.join(MATRIX_DIR, "matrix.json"), "utf8"));
}

function fill(value, vars) {
  if (typeof value === "string") {
    const offset = value.match(/^\$\{t\+(\d+)\}$/);
    if (offset) return vars.t0 + Number(offset[1]) * 1000;
    return value.replace(/\$\{([A-Za-z0-9]+)\}/g, (_, name) => {
      if (!(name in vars)) throw new Error(`unknown placeholder \${${name}}`);
      return vars[name];
    });
  }
  if (Array.isArray(value)) return value.map((item) => fill(item, vars));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item, vars)]));
  return value;
}

/** One webhook body: the template with the step's fields set and every placeholder filled. */
export function buildEvent(step, vars) {
  const template = JSON.parse(readFileSync(path.join(TEMPLATE_DIR, step.template), "utf8"));
  return { ...template, event: { ...template.event, ...fill(step.set, vars) } };
}

export function scenarioVars(run, t0 = Date.now()) {
  return { run, t0, guest: `$RCAnonymousID:${randomBytes(16).toString("hex")}`, guest2: `$RCAnonymousID:${randomBytes(16).toString("hex")}` };
}

async function main() {
  const url = process.env.TASK_TEST_DATABASE_URL;
  if (!url || !["127.0.0.1", "localhost"].includes(new URL(url).hostname)) {
    throw new Error("Use an explicit disposable local TASK_TEST_DATABASE_URL");
  }
  const { createApp } = await import("../src/app.js");
  const { createElevenwardDatabase } = await import("../src/elevenwardDatabase.js");
  const pg = (await import("pg")).default;
  const db = createElevenwardDatabase(url);
  const pool = new pg.Pool({ connectionString: url });
  const secret = randomBytes(24).toString("base64url"); // a per-run test value, never a real webhook secret
  const app = createApp({
    database: { async ping() { return true; } },
    env: { REVENUECAT_WEBHOOK_SECRET: secret },
    elevenwardDatabase: db,
    elevenwardProviderAuth: { async verifyApple() { throw new Error("unused"); }, async verifyGoogle() { throw new Error("unused"); }, async revokeApple() { return { status: "revoked" }; } },
    elevenwardContentStore: { configured: false },
    elevenwardContentSigner: { sign() { return "unused"; } },
    elevenwardRevenueCat: { configured: false, async deleteCustomer() { return { status: "deleted" }; } },
    elevenwardRevocationWorker: { async runDue() { return { completed: 0, retried: 0, abandoned: 0 }; } }
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${server.address().port}/v1/elevenward`;
  const deliver = async (body) => {
    const response = await fetch(`${origin}/webhooks/revenuecat`, {
      method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" }, body: JSON.stringify(body)
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  const args = process.argv.slice(2);
  const eventsDir = args.includes("--events") ? args[args.indexOf("--events") + 1] : null;
  try {
    if (eventsDir) {
      for (const name of readdirSync(eventsDir).filter((file) => file.endsWith(".json")).sort()) {
        const body = JSON.parse(readFileSync(path.join(eventsDir, name), "utf8"));
        const result = await deliver(body);
        console.log(`${name}\t${body?.event?.type ?? "?"}\t${body?.event?.environment ?? "?"}\t${result.status}\t${result.body?.outcome ?? result.body?.reason ?? ""}${result.body?.duplicate ? "\tduplicate" : ""}`);
      }
      return;
    }
    const matrix = loadMatrix();
    const run = `m${randomBytes(4).toString("hex")}`;
    let passed = 0;
    for (const scenario of matrix.scenarios) {
      const label = `row ${scenario.row}${scenario.variant ? scenario.variant : ""}: ${scenario.case}`;
      const vars = scenarioVars(`${run}-${scenario.row}${scenario.variant ?? ""}`);
      const tokens = {};
      for (const name of scenario.accounts) {
        const raw = randomBytes(32).toString("base64url");
        const account = await db.createAccountSession({
          identity: { provider: "apple", subject: `matrix-${vars.run}-${name}-${randomUUID()}`, email: null, refreshTokenCiphertext: null },
          tokenHash: createHash("sha256").update(raw).digest("hex"),
          expiresAt: new Date(Date.now() + 86_400_000)
        });
        vars[name] = account.id;
        tokens[name] = raw;
      }
      for (const [index, step] of scenario.events.entries()) {
        if (step.action === "deleteAccount") {
          const response = await fetch(`${origin}/account`, { method: "DELETE", headers: { authorization: `Bearer ${tokens[step.account]}` } });
          assert.equal(response.status, 204, `${label}: delete ${step.account}`);
          continue;
        }
        const result = await deliver(buildEvent(step, vars));
        assert.equal(result.status, step.expect.status, `${label}: event ${index + 1} status ${JSON.stringify(result.body)}`);
        if (step.expect.outcome !== undefined) assert.equal(result.body?.outcome, step.expect.outcome, `${label}: event ${index + 1} outcome`);
        assert.equal(Boolean(result.body?.duplicate), Boolean(step.expect.duplicate), `${label}: event ${index + 1} duplicate`);
      }
      for (const [name, expected] of Object.entries(scenario.entitlements)) {
        const response = await fetch(`${origin}/entitlements`, { headers: { authorization: `Bearer ${tokens[name]}` } });
        assert.equal(response.status, 200, `${label}: entitlements for ${name}`);
        const rows = (await response.json()).entitlements.map((row) => ({ id: row.id, state: row.state })).sort((a, b) => a.id.localeCompare(b.id));
        assert.deepEqual(rows, [...expected].sort((a, b) => a.id.localeCompare(b.id)), `${label}: entitlements for ${name}`);
      }
      for (const name of scenario.deletedAccounts ?? []) {
        const left = await pool.query("SELECT count(*)::int n FROM elevenward.entitlements WHERE account_id=$1", [vars[name]]);
        assert.equal(left.rows[0].n, 0, `${label}: no purchase data for deleted ${name}`);
        const pending = await pool.query("SELECT count(*)::int n FROM elevenward.revenuecat_pending_events WHERE $1 = ANY(app_user_ids)", [vars[name]]);
        assert.equal(pending.rows[0].n, 0, `${label}: no pending events for deleted ${name}`);
      }
      passed += 1;
      console.log(`ok - ${label}`);
    }
    const failures = await pool.query("SELECT reason, count(*)::int n FROM elevenward.webhook_failures WHERE event_id LIKE $1 GROUP BY 1", [`${run}-%`]);
    assert.deepEqual(failures.rows, [], "no webhook failures in the run");
    console.log(`${passed} of ${matrix.scenarios.length} sandbox matrix scenarios replayed`);
  } finally {
    server.close();
    await pool.end();
    await db.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await main();
}
