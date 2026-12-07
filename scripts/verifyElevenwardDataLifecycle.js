// Real-PostgreSQL verification for RevenueCat webhooks, account deletion with a
// provider outage, and the retention purge. Requires a migrated, disposable,
// loopback TASK_TEST_DATABASE_URL. Never point this at a shared database: the
// retention purge it runs is global.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { createApp } from "../src/app.js";
import { createDatabase } from "../src/database.js";
import { createProviderRevocationWorker } from "../src/elevenwardDeletionWorker.js";
import { createElevenwardDatabase } from "../src/elevenwardDatabase.js";
import { RETENTION_POLICY } from "../src/elevenwardRetention.js";
import { classifyRevenueCatEvent, createRevenueCatClient } from "../src/elevenwardRevenueCat.js";
import { canonicalJson, sha256 } from "../src/elevenwardValidation.js";
import { createProviderAuth, encryptProviderToken } from "../src/providerAuth.js";

const url = process.env.TASK_TEST_DATABASE_URL;
if (!url || !["127.0.0.1", "localhost"].includes(new URL(url).hostname)) {
  throw new Error("Use an explicit disposable local TASK_TEST_DATABASE_URL");
}
const pool = new pg.Pool({ connectionString: url });
const db = createElevenwardDatabase(url);
const shared = createDatabase(url);
const KEY = "lifecycle-verification-encryption-key";
const results = [];
const check = (name) => results.push(name);
const hash = (value) => createHash("sha256").update(value).digest("hex");

function fixture(name, overrides = {}) {
  const body = JSON.parse(readFileSync(new URL(`../test/fixtures/revenuecat/${name}`, import.meta.url), "utf8"));
  Object.assign(body.event, { id: `${body.event.id}-${randomUUID()}` }, overrides);
  return body;
}

async function webhook(body) {
  const event = classifyRevenueCatEvent(body);
  assert.notEqual(event.kind, "invalid", JSON.stringify(event));
  return db.processRevenueCatEvent(event, sha256(canonicalJson(body)));
}

async function account(label) {
  const id = randomUUID();
  await pool.query("INSERT INTO elevenward.accounts(id, alias) VALUES ($1, $2)", [id, `${label}-${id}`]);
  return id;
}

async function entitlements(accountId) {
  const rows = await pool.query(
    "SELECT entitlement_id, state FROM elevenward.entitlements WHERE account_id=$1 ORDER BY entitlement_id", [accountId]
  );
  return Object.fromEntries(rows.rows.map((row) => [row.entitlement_id, row.state]));
}

try {
  // --- Catalog -------------------------------------------------------------------
  const tables = await pool.query(
    "SELECT 'elevenward.' || table_name AS name FROM information_schema.tables WHERE table_schema='elevenward' AND table_type='BASE TABLE'"
  );
  const covered = new Set(RETENTION_POLICY.map((entry) => entry.table));
  assert.deepEqual(tables.rows.map((row) => row.name).filter((name) => !covered.has(name)), []);
  check(`retention policy covers all ${tables.rowCount} live elevenward tables`);
  const fks = await pool.query(
    `SELECT conrelid::regclass::text AS source, conname AS name, confdeltype FROM pg_constraint
     WHERE contype='f' AND confrelid='elevenward.accounts'::regclass`
  );
  assert.ok(fks.rowCount >= 18);
  const sharedMatchKeys = fks.rows.filter((row) => row.source === "elevenward.pvp_matches");
  assert.deepEqual(sharedMatchKeys.map((row) => row.name).sort(), [
    "pvp_matches_away_account_id_fkey", "pvp_matches_home_account_id_fkey"
  ]);
  assert.ok(sharedMatchKeys.every((row) => row.confdeltype === "n"));
  const accountOwnedKeys = fks.rows.filter((row) => row.source !== "elevenward.pvp_matches");
  assert.deepEqual(accountOwnedKeys.filter((row) => row.confdeltype !== "c"), []);
  check(`${accountOwnedKeys.length} account-owned foreign keys cascade and both shared match seats clear on deletion`);

  // --- Webhooks ------------------------------------------------------------------
  const a = await account("webhook-a");
  const b = await account("webhook-b");
  const guest = `$RCAnonymousID:${randomBytes(16).toString("hex")}`;
  const later = `$RCAnonymousID:${randomBytes(16).toString("hex")}`;
  const tx = (prefix) => `${prefix}${Date.now()}${randomBytes(3).toString("hex")}`;
  const vipTx = tx("1");

  const pending = await webhook(fixture("guest_non_renewing_purchase.json", {
    app_user_id: guest, original_app_user_id: guest, aliases: [guest], transaction_id: vipTx, original_transaction_id: vipTx
  }));
  assert.equal(pending.outcome, "pending_unlinked");
  assert.deepEqual(await entitlements(a), {});
  check("anonymous guest purchase is stored as a pending event, not rejected");

  const refund = await webhook(fixture("aliased_refund_cancellation.json", {
    app_user_id: guest, original_app_user_id: guest, aliases: [guest, a], transaction_id: vipTx, original_transaction_id: vipTx
  }));
  assert.equal(refund.outcome, "applied");
  assert.deepEqual(await entitlements(a), { vip_starter_pack: "refunded" });
  assert.equal((await pool.query("SELECT count(*)::int n FROM elevenward.revenuecat_pending_events WHERE $1 = ANY(app_user_ids)", [guest])).rows[0].n, 0);
  check("refund for an aliased guest applies the pending purchase then the refund to the account");

  const delayed = fixture("guest_non_renewing_purchase.json", {
    app_user_id: a, original_app_user_id: a, aliases: [a], transaction_id: vipTx, original_transaction_id: vipTx,
    event_timestamp_ms: 1795050000000
  });
  assert.equal((await webhook(delayed)).outcome, "stale");
  assert.deepEqual(await entitlements(a), { vip_starter_pack: "refunded" });
  assert.equal((await webhook(delayed)).duplicate, true);
  check("a delayed older purchase cannot re-activate a refund; duplicates are idempotent");

  const moneyTx = tx("2");
  await webhook(fixture("account_initial_purchase_null_entitlements.json", {
    app_user_id: a, original_app_user_id: a, aliases: [a], transaction_id: moneyTx, original_transaction_id: moneyTx,
    event_timestamp_ms: 1795250000000
  }));
  const transfer = await webhook(fixture("transfer_account_to_account.json", { transferred_from: [a], transferred_to: [b] }));
  assert.equal(transfer.outcome, "transferred");
  assert.deepEqual(await entitlements(a), {});
  assert.deepEqual(await entitlements(b), { double_money: "active", vip_starter_pack: "refunded" });
  check("TRANSFER moves entitlements between accounts");

  const toGuest = await webhook(fixture("transfer_account_to_guest.json", { transferred_from: [b], transferred_to: [later] }));
  assert.equal(toGuest.outcome, "transferred_unlinked");
  assert.deepEqual(await entitlements(b), {});
  const linkedTx = tx("3");
  const linked = await webhook(fixture("multi_entitlement_all_access.json", {
    app_user_id: a, original_app_user_id: later, aliases: [later, a], transaction_id: linkedTx, original_transaction_id: linkedTx,
    event_timestamp_ms: 1795500000000
  }));
  assert.equal(linked.outcome, "applied");
  assert.deepEqual(await entitlements(a), { all_access: "active", double_money: "active", vip_starter_pack: "refunded" });
  check("TRANSFER to a guest waits, then follows the guest when it links to an account");

  const ignored = await webhook(fixture("test_event.json"));
  assert.equal(ignored.outcome, "ignored:informational_type");
  await db.recordWebhookFailure({ eventId: "lifecycle-failure", eventType: "INITIAL_PURCHASE", reason: "missing_app_user_id" });
  const summary = await db.getOperationalSummary();
  assert.ok(summary.webhookFailures24h >= 1);
  check("ignored events leave receipts; failures appear in the operations summary");

  // --- Deletion with provider outage -----------------------------------------------
  const c = await account("delete-c");
  const token = randomBytes(32).toString("base64url");
  const cipher = encryptProviderToken("apple-refresh-token", KEY);
  const challenge = `lifecycle-${randomUUID()}`;
  const careerId = randomUUID();
  await pool.query("INSERT INTO elevenward.sessions(account_id, token_hash, expires_at) VALUES ($1,$2, now() + interval '1 day')", [c, hash(token)]);
  await pool.query(
    "INSERT INTO elevenward.auth_identities(account_id, provider, provider_subject, verified_email, apple_refresh_token_ciphertext) VALUES ($1,'apple',$2,'deleted@example.test',$3)",
    [c, `subject-${c}`, cipher]
  );
  await pool.query(
    "INSERT INTO elevenward.auth_identities(account_id, provider, provider_subject) VALUES ($1,'google',$2)", [c, `google-${c}`]
  );
  await pool.query(
    `INSERT INTO elevenward.career_slots(account_id, slot_index, career_id, schema_version, rules_version, content_version, position, difficulty, seed, checksum, snapshot, client_updated_at)
     VALUES ($1,0,$2,14,'2026.5','2026.4.0','striker','balanced',1,$3,'{}'::jsonb, now())`, [c, careerId, "a".repeat(64)]
  );
  await pool.query("INSERT INTO elevenward.sync_conflicts(account_id, slot_index, base_revision, remote_revision, local_snapshot, remote_snapshot) VALUES ($1,0,1,2,'{}','{}')", [c]);
  await pool.query("INSERT INTO elevenward.idempotency_keys(account_id, idempotency_key, request_hash, response_status, response_body) VALUES ($1,$2,'h',200,'{}')", [c, randomUUID()]);
  await pool.query(
    `INSERT INTO elevenward.leaderboard_submissions(account_id, career_id, alias, position, difficulty, rules_version, seasons, matches, legacy_score, aggregate_metrics, validation_evidence, accepted)
     VALUES ($1,$2,'alias','striker','balanced','2026.5',1,1,1,'{}','{}',true)`, [c, careerId]
  );
  await pool.query("INSERT INTO elevenward.entitlements(account_id, entitlement_id, product_id, source_store, transaction_id, state) VALUES ($1,'vip_starter_pack','com.howethstudio.elevenward.vip','app_store',$2,'active')", [c, tx("4")]);
  await pool.query("INSERT INTO elevenward.analytics_consents(account_id, state, policy_version) VALUES ($1,'granted','2026-09')", [c]);
  await pool.query("INSERT INTO elevenward.analytics_events(account_id, event_id, event_name, occurred_at) VALUES ($1,$2,'career_created', now())", [c, randomUUID()]);
  await pool.query("INSERT INTO elevenward.deletion_challenges(account_id, code_hash, expires_at) VALUES ($1,$2, now() + interval '10 minutes')", [c, hash(challenge)]);
  await pool.query("INSERT INTO elevenward.career_archives(account_id, career_id, snapshot, checksum, legacy_score) VALUES ($1,$2,'{}','c',1)", [c, randomUUID()]);
  // Franchise saves (migration 014): slot, pending conflict and write receipt.
  await pool.query(
    `INSERT INTO elevenward.franchise_slots(account_id, slot_index, franchise_id, schema_version, rules_version, snapshot_revision, season, week, season_complete, club_id, snapshot_source, snapshot_sha256, revision, client_updated_at)
     VALUES ($1,0,$2,1,'franchise.2026.1',0,1,1,false,'club-a','{}',$3,1,now())`, [c, `franchise-${c}`, hash("{}")]
  );
  await pool.query(
    `INSERT INTO elevenward.franchise_conflicts(account_id, slot_index, base_revision, remote_revision, local_source, local_sha256, local_meta, local_client_updated_at, remote_source, remote_sha256, remote_meta)
     VALUES ($1,0,0,1,'{}',$2,$3::jsonb,now(),'{}',$2,$3::jsonb)`, [c, hash("{}"), JSON.stringify({ franchiseId: `franchise-${c}` })]
  );
  await pool.query("INSERT INTO elevenward.franchise_idempotency_keys(account_id, idempotency_key, request_hash, response_status, response_body) VALUES ($1,$2,'h',200,'{}')", [c, randomUUID()]);
  await pool.query("INSERT INTO elevenward.friend_invites(account_id, code_hash, expires_at) VALUES ($1,$2, now() + interval '1 day')", [c, hash(randomUUID())]);
  await pool.query("INSERT INTO elevenward.friendships(requester_id, recipient_id, status) VALUES ($1,$2,'accepted')", [c, a]);
  await pool.query("INSERT INTO elevenward.friend_blocks(account_id, blocked_account_id) VALUES ($1,$2)", [b, c]);
  const weekId = `lifecycle-${randomUUID()}`;
  await pool.query(
    "INSERT INTO elevenward.weekly_challenges(id, title, starts_at, ends_at, rules_version, content_version, configuration, seed) VALUES ($1,'t', now() - interval '50 days', now() - interval '43 days','2026.5','2026.4.0','{}',1)",
    [weekId]
  );
  await pool.query("INSERT INTO elevenward.challenge_attempts(challenge_id, account_id, status, score, submitted_at) VALUES ($1,$2,'submitted',10, now())", [weekId, c]);
  await pool.query("INSERT INTO elevenward.leaderboard_username_reports(reporter_account_id, reported_account_id, reason) VALUES ($1,$2,'other')", [c, a]);
  await pool.query(
    "INSERT INTO elevenward.revenuecat_pending_events(event_id, app_user_ids, entitlement_id, product_id, source_store, transaction_id, state, event_at) VALUES ($1,$2,'double_money','com.howethstudio.elevenward.double_money','app_store',$3,'active', now())",
    [`lifecycle-${randomUUID()}`, [guest, c], tx("5")]
  );

  let providersUp = false;
  const fetchImpl = async (target) => {
    if (!providersUp) throw new TypeError("fetch failed");
    return String(target).includes("revenuecat") ? Response.json({ deleted: true }) : new Response("", { status: 200 });
  };
  const { generateKeyPairSync } = await import("node:crypto");
  const env = {
    ELEVENWARD_APPLE_CLIENT_ID: "com.example.elevenward",
    APPLE_TEAM_ID: "TEAMID1234",
    APPLE_KEY_ID: "KEYID12345",
    APPLE_PRIVATE_KEY: generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }),
    AUTH_ENCRYPTION_KEY: KEY,
    REVENUECAT_SECRET_API_KEY: "sk_test_lifecycle"
  };
  const providerAuth = createProviderAuth({ ...env, APPLE_CLIENT_ID: env.ELEVENWARD_APPLE_CLIENT_ID }, fetchImpl);
  const revenueCat = createRevenueCatClient(env, fetchImpl);
  const app = createApp({
    database: {}, env, elevenwardDatabase: db, elevenwardProviderAuth: providerAuth, elevenwardRevenueCat: revenueCat,
    elevenwardAlerts: { remoteConfigured: false, sent: [], async notify() {} }
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    const deleted = await fetch(`${origin}/v1/elevenward/account`, { method: "DELETE", headers: { authorization: `Bearer ${token}` } });
    assert.equal(deleted.status, 204);
    check("DELETE /account returns 204 while Apple and RevenueCat are unreachable");

    const columns = await pool.query(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema='elevenward' AND data_type IN ('uuid','text','ARRAY','jsonb')`
    );
    const leftoversFor = async (id) => {
      const leftovers = [];
      for (const { table_name: table, column_name: column } of columns.rows) {
        const found = await pool.query(
          `SELECT count(*)::int n FROM elevenward.${pg.escapeIdentifier(table)} WHERE ${pg.escapeIdentifier(column)}::text ILIKE $1`,
          [`%${id}%`]
        );
        if (found.rows[0].n) leftovers.push(`${table}.${column}=${found.rows[0].n}`);
      }
      return leftovers;
    };
    assert.deepEqual(await leftoversFor(c), ["provider_revocation_jobs.payload=1"]);
    assert.equal((await pool.query("SELECT count(*)::int n FROM elevenward.deletion_audits WHERE account_id_hash=$1", [hash(c)])).rows[0].n, 1);
    check(`no elevenward table (${columns.rowCount} columns scanned) retains the deleted account except the pending RevenueCat deletion job`);

    const jobs = await pool.query(
      "SELECT kind, status, last_error FROM elevenward.provider_revocation_jobs WHERE deletion_audit_id = (SELECT id FROM elevenward.deletion_audits WHERE account_id_hash=$1) ORDER BY kind",
      [hash(c)]
    );
    assert.deepEqual(jobs.rows, [
      { kind: "apple_refresh_token", status: "pending", last_error: "provider_unavailable" },
      { kind: "revenuecat_customer", status: "pending", last_error: "provider_unavailable" }
    ]);
    check("Apple and RevenueCat revocations wait in the durable retry queue with backoff");

    providersUp = true;
    await pool.query("UPDATE elevenward.provider_revocation_jobs SET next_attempt_at = now() WHERE status='pending'");
    const worker = createProviderRevocationWorker({ database: db, providerAuth, revenueCat });
    const counts = await worker.runDue({ limit: 100 });
    assert.ok(counts.completed >= 2);
    const after = await pool.query(
      "SELECT count(*)::int n FROM elevenward.provider_revocation_jobs WHERE deletion_audit_id = (SELECT id FROM elevenward.deletion_audits WHERE account_id_hash=$1) AND status='completed' AND payload IS NULL",
      [hash(c)]
    );
    assert.equal(after.rows[0].n, 2);
    assert.equal((await pool.query("SELECT count(*)::int n FROM elevenward.provider_revocation_jobs WHERE payload LIKE $1", [`%${c}%`])).rows[0].n, 0);
    check("after recovery both jobs complete and their payloads are erased");

    const d = await account("delete-d");
    const code = "123456";
    await pool.query("INSERT INTO elevenward.deletion_challenges(account_id, code_hash, expires_at) VALUES ($1,$2, now() + interval '10 minutes')", [d, hash(code)]);
    providersUp = false;
    const confirmed = await fetch(`${origin}/v1/elevenward/account/deletion-confirm`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ accountId: d, deletionCode: code })
    });
    assert.equal(confirmed.status, 204);
    assert.equal((await pool.query("SELECT count(*)::int n FROM elevenward.accounts WHERE id=$1", [d])).rows[0].n, 0);
    assert.equal((await pool.query("SELECT method FROM elevenward.deletion_audits WHERE account_id_hash=$1", [hash(d)])).rows[0].method, "web");
    check("web deletion confirmation also completes during an outage");

    const lateRefund = await webhook(fixture("developer_revocation.json", { app_user_id: c, original_app_user_id: c, aliases: [c] }));
    assert.equal(lateRefund.outcome, "ignored:deleted_account");
    assert.equal((await pool.query("SELECT count(*)::int n FROM elevenward.revenuecat_pending_events WHERE $1 = ANY(app_user_ids)", [c])).rows[0].n, 0);
    check("late RevenueCat events for a deleted account are acknowledged and not stored");

    // A live account (plus a guest it absorbed) transferring purchases to a deleted
    // account's ID must drop them (RevenueCat no longer assigns them to the sources)
    // rather than store the deleted ID as a pending owner.
    const e = await account("transfer-to-deleted");
    const eTx = tx("4");
    await webhook(fixture("account_initial_purchase_null_entitlements.json", {
      app_user_id: e, original_app_user_id: e, aliases: [e], transaction_id: eTx, original_transaction_id: eTx,
      event_timestamp_ms: 1795600000000
    }));
    const absorbed = `$RCAnonymousID:${randomBytes(16).toString("hex")}`;
    const absorbedTx = tx("5");
    assert.equal((await webhook(fixture("guest_non_renewing_purchase.json", {
      app_user_id: absorbed, original_app_user_id: absorbed, aliases: [absorbed], transaction_id: absorbedTx, original_transaction_id: absorbedTx
    }))).outcome, "pending_unlinked");
    const toDeleted = await webhook(fixture("transfer_account_to_account.json", {
      transferred_from: [e, absorbed], transferred_to: [c.toUpperCase()]
    }));
    assert.equal(toDeleted.outcome, "ignored:deleted_account");
    assert.deepEqual(await entitlements(e), {});
    assert.deepEqual(await leftoversFor(c), []);
    assert.equal((await pool.query(
      "SELECT count(*)::int n FROM elevenward.revenuecat_pending_events WHERE $1 = ANY(app_user_ids)", [absorbed]
    )).rows[0].n, 0);
    check("TRANSFER to a deleted account's ID stores nothing naming it and drops the moved purchases");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // --- Retention -----------------------------------------------------------------
  const e = await account("retention-e");
  const f = await account("retention-f");
  const g = await account("retention-g");
  const keepToken = hash(randomUUID());
  await pool.query("INSERT INTO elevenward.sessions(account_id, token_hash, expires_at) VALUES ($1,$2, now() - interval '1 day'), ($1,$3, now() + interval '1 day')", [e, hash(randomUUID()), keepToken]);
  await pool.query("INSERT INTO elevenward.sync_conflicts(account_id, slot_index, base_revision, remote_revision, local_snapshot, remote_snapshot, status, resolution, resolved_at) VALUES ($1,1,1,2,'{}','{}','resolved','local', now() - interval '31 days'), ($1,2,1,2,'{}','{}','resolved','remote', now() - interval '1 day')", [e]);
  await pool.query("INSERT INTO elevenward.friendships(requester_id, recipient_id, status, updated_at) VALUES ($1,$2,'rejected', now() - interval '31 days')", [e, f]);
  await pool.query("INSERT INTO elevenward.friendships(requester_id, recipient_id, status, created_at) VALUES ($1,$2,'pending', now() - interval '91 days')", [e, g]);
  await pool.query("INSERT INTO elevenward.friendships(requester_id, recipient_id, status, created_at) VALUES ($1,$2,'accepted', now() - interval '400 days')", [f, g]);
  await pool.query("INSERT INTO elevenward.friend_invites(account_id, code_hash, expires_at) VALUES ($1,$2, now() - interval '1 hour')", [e, hash(randomUUID())]);
  await pool.query("INSERT INTO elevenward.challenge_attempts(challenge_id, account_id, status) VALUES ($1,$2,'enrolled'), ($1,$3,'submitted')", [weekId, e, f]);
  await pool.query("INSERT INTO elevenward.leaderboard_username_reports(reporter_account_id, reported_account_id, reason, created_at) VALUES ($1,$2,'other', now() - interval '13 months'), ($2,$1,'other', now())", [e, f]);
  const newAudit = `new-audit-${randomUUID()}`;
  await pool.query("INSERT INTO elevenward.deletion_audits(account_id_hash, method, completed_at) VALUES ('old-audit','app', now() - interval '25 months'), ($1,'app', now())", [newAudit]);
  await pool.query("INSERT INTO elevenward.webhook_receipts(event_id, event_type, payload_checksum, received_at) VALUES ($1,'TEST','x', now() - interval '14 months')", [`old-${randomUUID()}`]);
  await pool.query("INSERT INTO elevenward.webhook_failures(reason, created_at) VALUES ('old_failure', now() - interval '91 days')");
  await pool.query(
    "INSERT INTO elevenward.revenuecat_pending_events(event_id, app_user_ids, entitlement_id, product_id, source_store, transaction_id, state, event_at, received_at) VALUES ($1,ARRAY['$RCAnonymousID:old'],'double_money','p','app_store',$2,'active', now(), now() - interval '14 months')",
    [`old-${randomUUID()}`, tx("6")]
  );
  await pool.query("INSERT INTO elevenward.provider_revocation_jobs(kind, status, finished_at, created_at) VALUES ('revenuecat_customer','completed', now() - interval '91 days', now() - interval '92 days')");
  await pool.query("INSERT INTO elevenward.analytics_events(account_id, event_id, event_name, occurred_at) VALUES ($1,$2,'old', now() - interval '14 months')", [e, randomUUID()]);
  await pool.query("INSERT INTO elevenward.staff_actions(actor_hash, action, resource_type, resource_id, created_at) VALUES ($1,'content_release_created','content_release','x', now() - interval '25 months')", ["b".repeat(64)]);
  const oldFeedback = randomUUID();
  const newFeedback = randomUUID();
  await pool.query(
    "INSERT INTO feedback_submissions(id, category, message, contact_email, source, platform, app_version, product, created_at) VALUES ($1,'bug','old','old@example.test','settings','ios','1.0','elevenward', now() - interval '13 months'), ($2,'bug','new',NULL,'settings','ios','1.0','elevenward', now())",
    [oldFeedback, newFeedback]
  );

  const counts = await db.purgeExpiredData();
  for (const id of ["sessions", "sync_conflicts", "friendships", "friend_invites", "challenge_attempts", "leaderboard_username_reports",
    "deletion_audits", "webhook_receipts", "webhook_failures", "revenuecat_pending_events", "provider_revocation_jobs",
    "analytics_events", "staff_actions", "feedback_expired"]) {
    assert.ok(counts[id] >= 1, `${id} purged`);
  }
  const survivors = await pool.query(
    `SELECT
       (SELECT count(*)::int FROM elevenward.sessions WHERE token_hash=$1) AS session,
       (SELECT count(*)::int FROM elevenward.sync_conflicts WHERE account_id=$2) AS conflicts,
       (SELECT count(*)::int FROM elevenward.friendships WHERE requester_id=$3 AND recipient_id=$4) AS accepted,
       (SELECT count(*)::int FROM elevenward.challenge_attempts WHERE account_id=$3 AND challenge_id=$5) AS submitted,
       (SELECT count(*)::int FROM elevenward.leaderboard_username_reports WHERE reporter_account_id=$3) AS report,
       (SELECT count(*)::int FROM elevenward.deletion_audits WHERE account_id_hash=$6) AS audit`,
    [keepToken, e, f, g, weekId, newAudit]
  );
  assert.deepEqual(survivors.rows[0], { session: 1, conflicts: 1, accepted: 1, submitted: 1, report: 1, audit: 1 });
  const submitted = await pool.query("SELECT count(*)::int n FROM elevenward.challenge_attempts WHERE account_id=$1 AND challenge_id=$2", [f, weekId]);
  assert.equal(submitted.rows[0].n, 1);
  const run = await pool.query("SELECT last_ok, last_counts, last_finished_at FROM elevenward.maintenance_runs WHERE job='retention_purge'");
  assert.equal(run.rows[0].last_ok, true);
  assert.ok(run.rows[0].last_finished_at);
  assert.equal((await db.getOperationalSummary()).lastRetentionPurgeOk, true);
  check("scheduled purge removes every expired class, keeps current data and records the run");

  const concurrent = await Promise.all([db.purgeExpiredData(), db.purgeExpiredData()]);
  assert.ok(concurrent.every((value) => value.skipped === "already_running" || typeof value.sessions === "number"));
  check("concurrent purges are serialized by an advisory lock");

  await shared.purgeExpiredData();
  const feedback = await pool.query("SELECT id FROM feedback_submissions WHERE id = ANY($1::uuid[])", [[oldFeedback, newFeedback]]);
  assert.deepEqual(feedback.rows.map((row) => row.id), [newFeedback]);
  check("Elevenward feedback older than 12 months is purged by the Elevenward job (elevenward.feedback_expired) and the shared inbox job keeps newer rows");

  console.info(JSON.stringify({ ok: true, checks: results.length, results }, null, 2));
} finally {
  await db.close();
  await shared.close?.();
  await pool.end();
}
