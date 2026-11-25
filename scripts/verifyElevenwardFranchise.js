// Real-PostgreSQL verification for Franchise cloud saves (migrations 014 and 020, docs/ELEVENWARD_FRANCHISE_SYNC.md):
// exact-byte storage of the Unity core's snapshots, cloud revision CAS, conflicts and resolution, same-save
// continuity refusals, content-pin provenance, the Franchise capability, account isolation, mode separation from
// Career saves, deletion and retention. Over HTTP through the real app and SQL. Requires a migrated, disposable,
// loopback TASK_TEST_DATABASE_URL; it runs the global retention purge, so never point it at a shared database.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import pg from "pg";
import { createApp } from "../src/app.js";
import { createElevenwardDatabase } from "../src/elevenwardDatabase.js";

const url = process.env.TASK_TEST_DATABASE_URL;
if (!url || !["127.0.0.1", "localhost"].includes(new URL(url).hostname)) {
  throw new Error("Use an explicit disposable local TASK_TEST_DATABASE_URL");
}
const fixtures = gunzipSync(readFileSync(new URL("../test/fixtures/unity-franchise-2026.1-2026.4.jsonl.gz", import.meta.url)))
  .toString("utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const fx = (name) => fixtures.find((row) => row.name === name) ?? assert.fail(name);
const fiveFixtures = gunzipSync(readFileSync(new URL("../test/fixtures/unity-franchise-2026.5.jsonl.gz", import.meta.url)))
  .toString("utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const fx5 = (name) => fiveFixtures.find((row) => row.name === name) ?? assert.fail(name);
const UNITY_FIVE = "rules=2026.1..2026.7; schema=1-14; franchise=franchise.2026.1..franchise.2026.5";
const pool = new pg.Pool({ connectionString: url });
const db = createElevenwardDatabase(url);
const results = [];
const check = (name) => { results.push(name); console.log(`ok - ${name}`); };
const hash = (value) => createHash("sha256").update(value).digest("hex");
const token = () => `${randomUUID()}${randomUUID()}`.replaceAll("-", "").slice(0, 43);
const UNITY = "rules=2026.1..2026.7; schema=1-14; franchise=franchise.2026.1..franchise.2026.4";
const PIN = { policyVersion: 1, contentVersion: "2026.5.0", sourceSha256: "b".repeat(64) };

async function signIn(subject) {
  const raw = token();
  const account = await db.createAccountSession({
    identity: { provider: "apple", subject, email: null, refreshTokenCiphertext: null },
    tokenHash: hash(raw), expiresAt: new Date(Date.now() + 86_400_000)
  });
  return { raw, id: account.id };
}

let server;
try {
  const app = createApp({
    database: { async ping() { return true; } },
    env: {},
    elevenwardDatabase: db,
    elevenwardProviderAuth: {
      async verifyApple() { throw new Error("unused"); }, async verifyGoogle() { throw new Error("unused"); }, async revokeApple() {}
    },
    elevenwardContentStore: { configured: false },
    elevenwardContentSigner: { sign() { return "unused"; } },
    elevenwardRevocationWorker: { async runDue() { return { completed: 0, retried: 0, abandoned: 0 }; } }
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${server.address().port}/v1/elevenward`;
  const call = async (user, path, { capabilities = UNITY, body, ...init } = {}) => {
    const response = await fetch(`${origin}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${user.raw}`, "content-type": "application/json",
        ...(capabilities ? { "x-elevenward-save-capabilities": capabilities } : {})
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const sync = (user, slot, row, baseRevision, extra = {}, options = {}) => call(user, `/franchise-slots/${slot}/sync`, {
    method: "PUT", ...options,
    body: { baseRevision, idempotencyKey: randomUUID(), snapshot: row.source, sha256: row.sha256, updatedAt: new Date().toISOString(), ...extra }
  });
  const stored = async (accountId, slot) => (await pool.query(
    "SELECT * FROM elevenward.franchise_slots WHERE account_id=$1 AND slot_index=$2", [accountId, slot])).rows[0] ?? null;

  const a = await signIn(`franchise-a-${randomUUID()}`);
  const b = await signIn(`franchise-b-${randomUUID()}`);

  // --- Schema -----------------------------------------------------------------------------------
  const columns = await pool.query(`SELECT column_name, data_type FROM information_schema.columns
    WHERE table_schema='elevenward' AND table_name='franchise_slots' AND column_name IN ('snapshot_source','content_pin')`);
  assert.deepEqual(Object.fromEntries(columns.rows.map((row) => [row.column_name, row.data_type])),
    { snapshot_source: "text", content_pin: "jsonb" });
  await assert.rejects(pool.query(`INSERT INTO elevenward.franchise_slots(account_id, slot_index, franchise_id, schema_version,
    rules_version, snapshot_revision, season, week, season_complete, club_id, snapshot_source, snapshot_sha256, revision, client_updated_at)
    VALUES ($1,0,'x',1,'franchise.2026.9',0,1,1,false,'c','{}',$2,1,now())`, [a.id, hash("{}")]), /check constraint/);
  await assert.rejects(pool.query(`INSERT INTO elevenward.franchise_slots(account_id, slot_index, franchise_id, schema_version,
    rules_version, snapshot_revision, season, week, season_complete, club_id, snapshot_source, snapshot_sha256, revision, client_updated_at)
    VALUES ($1,0,'x',1,'franchise.2026.1',0,1,1,false,'c',repeat('x', 2097153),$2,1,now())`, [a.id, hash("{}")]), /check constraint/);
  const careerColumns = await pool.query(`SELECT count(*)::int n FROM information_schema.columns
    WHERE table_schema='elevenward' AND table_name='career_slots' AND column_name LIKE 'franchise%'`);
  assert.equal(careerColumns.rows[0].n, 0);
  check("snapshots are stored as text (exact bytes), rules are an allowlist, size is bounded, Career tables untouched");

  // --- Create, read back exact bytes ---------------------------------------------------------------
  const created = await sync(a, 0, fx("rules1-created"), 0);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.slot.revision, 1);
  assert.equal(created.body.slot.snapshotRevision, 0);
  assert.equal("snapshot" in created.body.slot, false);
  const read = await call(a, "/franchise-slots/0");
  assert.equal(read.status, 200);
  assert.equal(read.body.slot.snapshot, fx("rules1-created").source);
  assert.equal(read.body.slot.sha256, fx("rules1-created").sha256);
  assert.equal((await stored(a.id, 0)).snapshot_source, fx("rules1-created").source);
  check("a new Franchise save stores and returns the Unity core's exact bytes and envelope checksum");

  // --- Idempotency ---------------------------------------------------------------------------------
  const key = randomUUID();
  const body = { baseRevision: 1, idempotencyKey: key, snapshot: fx("rules1-week5").source, sha256: fx("rules1-week5").sha256,
    updatedAt: new Date().toISOString() };
  const first = await call(a, "/franchise-slots/0/sync", { method: "PUT", body });
  const again = await call(a, "/franchise-slots/0/sync", { method: "PUT", body });
  assert.equal(first.status, 200);
  assert.deepEqual(again, first);
  assert.equal(first.body.slot.revision, 2);
  assert.equal((await stored(a.id, 0)).revision, "2");
  const reused = await call(a, "/franchise-slots/1/sync", { method: "PUT", body });
  assert.equal(reused.status, 422);
  assert.equal(reused.body.code, "idempotency_mismatch");
  const receipt = await pool.query("SELECT response_body::text body FROM elevenward.franchise_idempotency_keys WHERE account_id=$1 AND idempotency_key=$2", [a.id, key]);
  assert.ok(!receipt.rows[0].body.includes('"world"'), "receipts hold summaries, never snapshot text");
  check("a retried write replays its receipt without a second revision; a reused key for another request is refused");

  // --- Exact re-upload is a no-op ------------------------------------------------------------------
  const same = await sync(a, 0, fx("rules1-week5"), 2);
  assert.equal(same.status, 200);
  assert.equal(same.body.unchanged, true);
  assert.equal(same.body.slot.revision, 2);
  check("re-uploading identical bytes at the current base changes nothing");

  // --- Stale base -> conflict; partitioned per slot; resolution by whole snapshot -------------------
  const stale = await sync(a, 0, fx("rules1-created"), 1);
  assert.equal(stale.status, 409);
  const conflict = stale.body.conflict;
  assert.equal(conflict.baseRevision, 1);
  assert.equal(conflict.remoteRevision, 2);
  assert.equal(conflict.local.sha256, fx("rules1-created").sha256);
  assert.equal(conflict.remote.sha256, fx("rules1-week5").sha256);
  assert.equal("snapshot" in conflict.local, false);
  const blocked = await sync(a, 0, fx("rules1-week5"), 2);
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.conflict.conflictId, conflict.conflictId);
  const listed = await call(a, "/franchise-slots/0/conflicts");
  assert.equal(listed.body.conflicts.length, 1);
  assert.equal(listed.body.conflicts[0].local.snapshot, fx("rules1-created").source);
  assert.equal(listed.body.conflicts[0].remote.snapshot, fx("rules1-week5").source);
  const otherSlot = await sync(a, 1, fx("rules2-week4"), 0);
  assert.equal(otherSlot.status, 200, "a conflict blocks only its own slot");
  const wrongRemote = await call(a, `/franchise-slots/0/conflicts/${conflict.conflictId}/resolve`, {
    method: "POST", body: { choice: "local", expectedRemoteRevision: 1 } });
  assert.equal(wrongRemote.status, 409);
  assert.equal(wrongRemote.body.code, "conflict_remote_changed");
  const otherSave = await call(a, `/franchise-slots/0/conflicts/${conflict.conflictId}/resolve`, {
    method: "POST", body: { choice: "local", expectedRemoteRevision: 2, latestLocal: {
      snapshot: fx("rules2-week4").source, sha256: fx("rules2-week4").sha256, updatedAt: new Date().toISOString() } } });
  assert.equal(otherSave.status, 422);
  assert.equal(otherSave.body.code, "conflict_local_snapshot_mismatch");
  const byB = await call(b, `/franchise-slots/0/conflicts/${conflict.conflictId}/resolve`, {
    method: "POST", body: { choice: "local", expectedRemoteRevision: 2 } });
  assert.equal(byB.status, 404);
  const resolved = await call(a, `/franchise-slots/0/conflicts/${conflict.conflictId}/resolve`, {
    method: "POST", body: { choice: "local", expectedRemoteRevision: 2 } });
  assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
  assert.equal(resolved.body.slot.revision, 3);
  assert.equal(resolved.body.slot.snapshotRevision, 0);
  assert.equal((await stored(a.id, 0)).snapshot_source, fx("rules1-created").source);
  check("a stale base opens one pending conflict for that slot only; resolving needs the current remote revision, " +
    "stays in the account, and installs exactly the chosen whole snapshot");

  // Remote choice keeps the cloud copy untouched.
  const stale2 = await sync(a, 0, fx("rules1-week5"), 1);
  assert.equal(stale2.status, 409);
  const keepRemote = await call(a, `/franchise-slots/0/conflicts/${stale2.body.conflict.conflictId}/resolve`, {
    method: "POST", body: { choice: "remote", expectedRemoteRevision: 3 } });
  assert.equal(keepRemote.status, 200);
  assert.equal(keepRemote.body.slot.revision, 3);
  assert.equal((await stored(a.id, 0)).snapshot_source, fx("rules1-created").source);
  // A newer descendant of the conflict's local copy may replace it at resolution time.
  const stale3 = await sync(a, 0, fx("rules1-created"), 2);
  const latest = await call(a, `/franchise-slots/0/conflicts/${stale3.body.conflict.conflictId}/resolve`, {
    method: "POST", body: { choice: "local", expectedRemoteRevision: 3, latestLocal: {
      snapshot: fx("rules1-week5").source, sha256: fx("rules1-week5").sha256, updatedAt: new Date().toISOString() } } });
  assert.equal(latest.status, 200, JSON.stringify(latest.body));
  assert.equal(latest.body.slot.snapshotRevision, 5);
  assert.equal(latest.body.slot.revision, 4);
  check("choosing remote leaves the cloud copy; a newer local descendant of the same save can replace the conflict copy");

  // --- Continuity refusals --------------------------------------------------------------------------
  const otherFranchise = await sync(a, 0, fx("rules1-season-complete"), 4);
  assert.equal(otherFranchise.status, 409);
  assert.equal(otherFranchise.body.code, "franchise_slot_holds_other_save");
  assert.equal((await stored(a.id, 0)).franchise_id, "franchise-one");
  const duplicate = await sync(a, 4, fx("rules1-week5"), 0);
  assert.equal(duplicate.status, 422);
  assert.equal(duplicate.body.code, "franchise_in_other_slot");
  assert.equal(await stored(a.id, 4), null);

  assert.equal((await sync(a, 2, fx("rules3-activated"), 0)).status, 200);
  assert.equal((await sync(a, 2, fx("rules3-week2"), 1)).status, 200);
  const older = await sync(a, 2, fx("rules3-activated"), 2);
  assert.equal(older.status, 409);
  assert.equal(older.body.code, "franchise_snapshot_not_newer");
  const upgraded = await sync(a, 2, fx("rules4-unpinned"), 2);
  assert.equal(upgraded.status, 200);
  assert.equal(upgraded.body.slot.rulesVersion, "franchise.2026.4");
  const downgrade = await sync(a, 2, fx("rules3-week2"), 3);
  assert.equal(downgrade.status, 409);
  assert.equal(downgrade.body.code, "franchise_rules_downgrade");
  assert.equal((await stored(a.id, 2)).rules_version, "franchise.2026.4");
  check("the cloud never replaces a different Franchise at a matching base, duplicates a save across slots, " +
    "moves a save backwards, or continues it under older rules");

  // --- Provenance ------------------------------------------------------------------------------------
  const pinned = await sync(a, 3, fx("rules4-activated"), 0);
  assert.equal(pinned.status, 200);
  assert.deepEqual(pinned.body.slot.provenance, { policy: "elevenward-franchise-provenance/1",
    contentPin: fx("rules4-activated").contentPin, pinSource: "snapshot", attested: false });
  const mismatch = await sync(a, 3, fx("rules4-week2-stored"), 1, { contentPin: PIN });
  assert.equal(mismatch.status, 422);
  assert.equal(mismatch.body.code, "franchise_pin_mismatch");
  assert.equal((await sync(a, 3, fx("rules4-week2-stored"), 1)).status, 200);
  // Slot 1 holds .2 "franchise-two" without a pin; a device-origin claim may be added once, never changed or dropped.
  const claimed = await sync(a, 1, fx("rules2-week4"), 1, { contentPin: PIN });
  assert.equal(claimed.status, 409, "same bytes with a new claim are not a newer save");
  assert.equal(claimed.body.code, "franchise_snapshot_not_newer");
  await pool.query("DELETE FROM elevenward.franchise_slots WHERE account_id=$1 AND slot_index=1", [a.id]);
  const withPin = await sync(a, 1, fx("rules2-week4"), 0, { contentPin: PIN });
  assert.equal(withPin.status, 200);
  assert.equal(withPin.body.slot.provenance.pinSource, "device_origin");
  const dropped = await sync(a, 1, fx("rules2-week4"), 1);
  assert.equal(dropped.status, 409);
  assert.equal(dropped.body.code, "franchise_pin_changed");
  const changed = await sync(a, 1, fx("rules2-week4"), 1, { contentPin: { ...PIN, contentVersion: "2026.6.0" } });
  assert.equal(changed.status, 409);
  assert.equal(changed.body.code, "franchise_pin_changed");
  assert.deepEqual((await stored(a.id, 1)).content_pin, PIN);
  check("content pins are recorded as unattested claims (snapshot or device origin), must agree with a .4 snapshot, " +
    "and can never be dropped or changed for the same save");

  // --- Capability gate ---------------------------------------------------------------------------------
  const none = await call(a, "/franchise-slots", { capabilities: null });
  assert.deepEqual(none.body.slots, []);
  assert.deepEqual(none.body.withheldSlots, [0, 1, 2, 3]);
  const undeclared = await sync(a, 4, fx("rules1-season-complete"), 0, {}, { capabilities: null });
  assert.equal(undeclared.status, 422);
  assert.equal(undeclared.body.code, "franchise_capability_required");
  const older13 = "rules=2026.1..2026.7; schema=1-14; franchise=franchise.2026.1..franchise.2026.3";
  const partial = await call(a, "/franchise-slots", { capabilities: older13 });
  assert.deepEqual(partial.body.slots.map((slot) => slot.slotIndex), [0, 1]);
  assert.deepEqual(partial.body.withheldSlots, [2, 3]);
  const download = await call(a, "/franchise-slots/3", { capabilities: older13 });
  assert.equal(download.status, 409);
  assert.equal(download.body.code, "franchise_requires_newer_client");
  const overwrite = await sync(a, 3, fx("rules3-week2"), 2, {}, { capabilities: older13 });
  assert.equal(overwrite.status, 409);
  assert.equal(overwrite.body.code, "franchise_requires_newer_client");
  const remove = await call(a, "/franchise-slots/3?baseRevision=2", { method: "DELETE", capabilities: older13 });
  assert.equal(remove.status, 409);
  assert.equal(remove.body.code, "franchise_requires_newer_client");
  assert.equal((await stored(a.id, 3)).rules_version, "franchise.2026.4");
  check("clients only see, download, overwrite or delete Franchise saves whose rules they declare");

  // --- Account isolation and mode separation ---------------------------------------------------------------
  assert.deepEqual((await call(b, "/franchise-slots")).body, { slots: [], withheldSlots: [] });
  assert.equal((await call(b, "/franchise-slots/0")).status, 404);
  const bSame = await sync(b, 0, fx("rules1-week5"), 0);
  assert.equal(bSame.status, 200, "the same Franchise ID may exist in another account");
  const careerKey = randomUUID();
  const careerId = randomUUID();
  const career = await call(b, "/career-slots/0/sync", { method: "PUT", body: {
    baseRevision: 0, idempotencyKey: careerKey, publishLeaderboard: false,
    snapshot: { id: careerId, schemaVersion: 14, rulesVersion: "2026.5", contentVersion: "2026.4.0", difficulty: "balanced",
      seed: 9, revision: 1, updatedAt: new Date().toISOString(), season: 1,
      player: { position: "striker", archetype: "poacher", appearances: 0, goals: 0, assists: 0, reputation: 10,
        attributes: Object.fromEntries(["pace", "technique", "passing", "finishing", "defending", "strength", "stamina", "composure"].map((k) => [k, 50])) },
      seasonHistory: [], roleStats: {}, matchJournal: [], decisionJournal: [], storyFlags: {} } } });
  assert.equal(career.status, 200, JSON.stringify(career.body));
  const franchiseSameKey = await call(b, "/franchise-slots/0/sync", { method: "PUT", body: {
    baseRevision: 1, idempotencyKey: careerKey, snapshot: fx("rules1-week5").source, sha256: fx("rules1-week5").sha256,
    updatedAt: new Date().toISOString() } });
  assert.equal(franchiseSameKey.status, 200, "Career and Franchise receipts never collide");
  assert.equal(franchiseSameKey.body.unchanged, true);
  const careerSlots = await call(b, "/career-slots");
  assert.equal(careerSlots.body.slots.length, 1);
  assert.equal(careerSlots.body.slots[0].snapshot.id, careerId);
  check("accounts are isolated, and Career and Franchise slot 0 and request IDs coexist without colliding");

  // --- Deletion ---------------------------------------------------------------------------------------------
  const staleDelete = await call(a, "/franchise-slots/2?baseRevision=1", { method: "DELETE" });
  assert.equal(staleDelete.status, 409);
  assert.equal(staleDelete.body.conflict.local, null);
  const deleteConflict = staleDelete.body.conflict.conflictId;
  const applyDelete = await call(a, `/franchise-slots/2/conflicts/${deleteConflict}/resolve`, {
    method: "POST", body: { choice: "local", expectedRemoteRevision: 3 } });
  assert.equal(applyDelete.status, 200);
  assert.equal(applyDelete.body.slot, null);
  assert.equal(await stored(a.id, 2), null);
  assert.equal((await call(a, "/franchise-slots/0?baseRevision=4", { method: "DELETE" })).status, 204);
  assert.equal((await call(a, "/franchise-slots/0?baseRevision=4", { method: "DELETE" })).status, 204);
  assert.equal(await stored(a.id, 0), null);
  check("deleting needs the current revision (else a conflict whose local side is the deletion); deleting empty is idempotent");

  // --- franchise.2026.5 (migration 020) --------------------------------------------------------------------------
  {
    const c = await signIn(`franchise-c-${randomUUID()}`);
    const opts = { capabilities: UNITY_FIVE };
    const base = await sync(c, 0, fx5("rules4-before-opt-in"), 0, {}, opts);
    assert.equal(base.status, 200, JSON.stringify(base.body));
    const opted = await sync(c, 0, fx5("rules5-activated"), base.body.slot.revision, {}, opts);
    assert.equal(opted.status, 200, JSON.stringify(opted.body));
    const row = await stored(c.id, 0);
    assert.equal(row.rules_version, "franchise.2026.5");
    assert.equal(row.snapshot_source, fx5("rules5-activated").source);
    assert.equal(row.snapshot_sha256, fx5("rules5-activated").sha256);
    const four = await call(c, "/franchise-slots");
    assert.deepEqual(four.body.withheldSlots, [0], "a .1-.4 client never sees the .5 save");
    assert.equal((await call(c, "/franchise-slots/0")).status, 409);
    assert.equal((await sync(c, 0, fx5("rules4-before-opt-in"), opted.body.slot.revision)).status, 409, "nor overwrites it");
    assert.equal((await call(c, "/franchise-slots/0", opts)).body.slot.snapshot, fx5("rules5-activated").source);
    // A season with a loan out, the completed season and the rollover (lastLedger) all store byte-exact.
    let revision = 0;
    for (const name of ["rules5-loan-out-week3", "rules5-season-complete", "rules5-season2"]) {
      const written = await sync(c, 1, fx5(name), revision, {}, opts);
      assert.equal(written.status, 200, `${name} ${JSON.stringify(written.body)}`);
      revision = written.body.slot.revision;
      assert.equal((await stored(c.id, 1)).snapshot_source, fx5(name).source, name);
    }
    // The same save played on: mid-season with a loan in and a pending event.
    const pending = await sync(c, 0, fx5("rules5-loan-in-pending-event"), opted.body.slot.revision, {}, opts);
    assert.equal(pending.status, 200, JSON.stringify(pending.body));
    assert.equal((await stored(c.id, 0)).snapshot_source, fx5("rules5-loan-in-pending-event").source);
    // The widened check still refuses unknown rules.
    await assert.rejects(pool.query(`INSERT INTO elevenward.franchise_slots
      (account_id, slot_index, franchise_id, schema_version, rules_version, snapshot_revision, season, week, season_complete,
       club_id, snapshot_source, snapshot_sha256, revision, client_updated_at)
      VALUES ($1,4,'x',1,'franchise.2026.6',0,1,1,false,'c','{}',$2,1,now())`, [c.id, hash("{}")]), /check constraint/);
    check("franchise.2026.5 saves (opt-in, loans both ways, a pending event, a rollover) store byte-exact for .5 clients only");
  }

  // --- Retention ----------------------------------------------------------------------------------------------
  await pool.query("UPDATE elevenward.franchise_conflicts SET resolved_at = now() - interval '31 days' WHERE id=$1", [deleteConflict]);
  await pool.query("UPDATE elevenward.franchise_idempotency_keys SET expires_at = now() - interval '1 second' WHERE account_id=$1 AND idempotency_key=$2", [a.id, key]);
  await db.purgeExpiredData();
  assert.equal((await pool.query("SELECT count(*)::int n FROM elevenward.franchise_conflicts WHERE id=$1", [deleteConflict])).rows[0].n, 0);
  assert.equal((await pool.query("SELECT count(*)::int n FROM elevenward.franchise_idempotency_keys WHERE account_id=$1 AND idempotency_key=$2", [a.id, key])).rows[0].n, 0);
  assert.ok((await pool.query("SELECT count(*)::int n FROM elevenward.franchise_conflicts WHERE account_id=$1", [a.id])).rows[0].n >= 1,
    "recently resolved conflicts are kept");
  check("the retention purge removes conflicts resolved over 30 days ago and expired Franchise receipts");

  // --- Account deletion ------------------------------------------------------------------------------------------
  const pendingForDeletion = await sync(a, 1, fx("rules2-week4"), 0, { contentPin: PIN });
  assert.equal(pendingForDeletion.status, 409);
  const deleted = await call(a, "/account", { method: "DELETE" });
  assert.equal(deleted.status, 204);
  for (const table of ["franchise_slots", "franchise_conflicts", "franchise_idempotency_keys"]) {
    const left = await pool.query(`SELECT count(*)::int n FROM elevenward.${table} WHERE account_id=$1`, [a.id]);
    assert.equal(left.rows[0].n, 0, table);
  }
  assert.equal((await call(a, "/franchise-slots")).status, 401);
  assert.ok((await pool.query("SELECT count(*)::int n FROM elevenward.franchise_slots WHERE account_id=$1", [b.id])).rows[0].n >= 1);
  check("account deletion removes every Franchise slot, conflict and receipt, and leaves other accounts intact");

  console.log(`${results.length} Franchise checks passed`);
} finally {
  server?.close();
  await pool.end();
  await db.close();
}
