import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { RETENTION_POLICY, RETENTION_PURGES } from "../src/elevenwardRetention.js";

const migrationsDir = new URL("../migrations/", import.meta.url);
const migrationTables = new Set();
for (const name of readdirSync(migrationsDir).filter((file) => file.endsWith(".sql"))) {
  const sql = readFileSync(new URL(name, migrationsDir), "utf8");
  for (const match of sql.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?(elevenward\.[a-z_]+)/g)) migrationTables.add(match[1]);
}

describe("Elevenward retention schedule", () => {
  it("covers every table the migrations create in the elevenward schema", () => {
    const covered = new Set(RETENTION_POLICY.map((entry) => entry.table));
    const missing = [...migrationTables].filter((table) => !covered.has(table));
    assert.deepEqual(missing, []);
    assert.ok(migrationTables.size >= 25);
  });

  it("gives the shared feedback inbox an explicit period", () => {
    const feedback = RETENTION_POLICY.find((entry) => entry.table === "public.feedback_submissions");
    assert.match(feedback.period, /^12 months/);
    assert.match(feedback.purgedBy, /feedback_submissions WHERE created_at < now\(\) - interval '12 months'/);
    const shared = readFileSync(new URL("../src/database.js", import.meta.url), "utf8");
    assert.ok(shared.includes("DELETE FROM feedback_submissions WHERE created_at < now() - interval '12 months'"));
  });

  it("purges only its own table with a bounded, static DELETE", () => {
    for (const entry of RETENTION_PURGES) {
      assert.ok(entry.purge.startsWith(`DELETE FROM ${entry.table} `), entry.id);
      assert.match(entry.purge, /now\(\)/, entry.id);
      assert.doesNotMatch(entry.purge, /\$\d/, entry.id);
    }
    assert.equal(new Set(RETENTION_POLICY.map((entry) => entry.id)).size, RETENTION_POLICY.length);
  });

  it("purges every previously unbounded class added by this schedule", () => {
    const purged = new Set(RETENTION_PURGES.map((entry) => entry.id));
    for (const id of ["deletion_audits", "webhook_receipts", "sync_conflicts", "friend_invites", "friendships",
      "challenge_attempts", "leaderboard_username_reports", "revenuecat_pending_events", "webhook_failures",
      "provider_revocation_jobs"]) {
      assert.ok(purged.has(id), id);
    }
  });

  it("matches the published retention table in docs/ELEVENWARD_DATA_LIFECYCLE.md", () => {
    const doc = readFileSync(new URL("../docs/ELEVENWARD_DATA_LIFECYCLE.md", import.meta.url), "utf8");
    for (const entry of RETENTION_POLICY) {
      assert.ok(doc.includes(`| \`${entry.table}\` | ${entry.period} |`), entry.table);
    }
  });

  it("is wired into the Elevenward purge job", () => {
    const database = readFileSync(new URL("../src/elevenwardDatabase.js", import.meta.url), "utf8");
    assert.ok(database.includes("for (const entry of RETENTION_PURGES)"));
    assert.ok(database.includes("pg_try_advisory_xact_lock"));
  });
});
