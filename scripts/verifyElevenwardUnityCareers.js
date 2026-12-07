// PostgreSQL integration for Unity careers: UUID career IDs (the Unity re-ID
// path; columns stay uuid), rules 2026.6/2026.7 transport, the simulation-only ranked policy on every publish path and
// board read, save-capability refusals, rules-downgrade refusals and Hall of
// Fame archives. Needs an explicit disposable localhost PostgreSQL URL with all
// migrations applied.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import pg from "pg";
import { createElevenwardDatabase } from "../src/elevenwardDatabase.js";
import { canonicalJson, validateSyncRequest } from "../src/elevenwardValidation.js";
import { validateArchive } from "../src/elevenwardFeaturesValidation.js";
import { parseSaveCapabilities, snapshotSupported } from "../src/elevenwardClientGate.js";

const url = process.env.TASK_TEST_DATABASE_URL;
if (!url || !["127.0.0.1", "localhost"].includes(new URL(url).hostname))
  throw new Error("Use an explicit disposable local TASK_TEST_DATABASE_URL");

// The generator's Unity core still writes "career-<hex>"; the Unity release
// re-identifies those careers with a UUIDv4 (only careerId changes) before upload.
const LEGACY_UNITY_ID = /^career-(?:0|[1-9a-f][0-9a-f]{0,6}|[1-7][0-9a-f]{7})$/;
function uuidFor(legacyId) {
  const hex = createHash("sha256").update(legacyId).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${"89ab"[parseInt(hex[16], 16) % 4]}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
const fixtures = gunzipSync(readFileSync(new URL("../test/fixtures/unity-careers-2026.6-2026.7.jsonl.gz", import.meta.url)))
  .toString("utf8").split("\n").filter(Boolean).map((line) => {
    const row = JSON.parse(line);
    const legacySnapshot = JSON.parse(row.snapshotJson);
    const snapshot = LEGACY_UNITY_ID.test(legacySnapshot.careerId)
      ? { ...structuredClone(legacySnapshot), careerId: uuidFor(legacySnapshot.careerId) } : legacySnapshot;
    return { ...row, careerId: snapshot.careerId, legacySnapshot, snapshot };
  });
const fixture = (prefix) => fixtures.find((row) => row.name.startsWith(prefix));
// Both career ID forms from the real Unity core (b331204): new UUIDv4 careers and career-<hex> careers re-identified by
// CareerSaveStore.ReIdentifyLegacyCareers, with the exact bytes the store wrote (test/elevenwardCareerIdForms.test.js).
const idForms = gunzipSync(readFileSync(new URL("../test/fixtures/unity-career-ids.jsonl.gz", import.meta.url)))
  .toString("utf8").split("\n").filter(Boolean).map((line) => {
    const row = JSON.parse(line);
    return { ...row, snapshot: JSON.parse(row.snapshotJson), legacySnapshot: row.legacySnapshotJson ? JSON.parse(row.legacySnapshotJson) : null };
  });
const legacy = { supports: (snapshot) => snapshotSupported(parseSaveCapabilities(undefined), snapshot) };
const unity = { supports: (snapshot) => snapshotSupported(parseSaveCapabilities("rules=2026.1..2026.7; schema=1-14"), snapshot) };
const seasonRealismUnity = { supports: (snapshot) => snapshotSupported(
  parseSaveCapabilities("rules=2026.1..2026.8; schema=1-14"), snapshot) };
const ATTRIBUTES = ["pace", "technique", "passing", "finishing", "defending", "strength", "stamina", "composure"];

function simulated(careerId, rulesVersion = "2026.5", goals = 5) {
  return {
    id: careerId, schemaVersion: 14, rulesVersion, contentVersion: "2026.4.0", difficulty: "professional",
    seed: 42, revision: 12, updatedAt: new Date().toISOString(), season: 2,
    player: { position: "striker", archetype: "poacher", appearances: 10, goals, assists: 3, reputation: 40,
      attributes: Object.fromEntries(ATTRIBUTES.map((key) => [key, 60])) },
    seasonHistory: [{ averageRating: 7, trophies: ["league"] }],
    roleStats: { playerOfMatchAwards: 1 }, matchJournal: [], decisionJournal: [], storyFlags: {}
  };
}
const request = (slotIndex, snapshot, baseRevision = 0, publishLeaderboard = true) => {
  const value = validateSyncRequest(slotIndex, { baseRevision, idempotencyKey: randomUUID(), snapshot, publishLeaderboard });
  assert.ok(value, `valid sync for ${snapshot.careerId ?? snapshot.id}`);
  return value;
};

const pool = new pg.Pool({ connectionString: url });
const db = createElevenwardDatabase(url);
const accounts = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const results = [];
const pass = (message) => { results.push(message); };
try {
  for (const [index, id] of accounts.entries()) {
    await pool.query("INSERT INTO elevenward.accounts(id,alias,leaderboard_sharing_enabled) VALUES($1,$2,true)",
      [id, `Unity-Integration-${index}-${id.slice(0, 8)}`]);
  }
  const [a, b] = accounts;

  // Column types are unchanged by migration 012: career IDs stay uuid.
  const types = await pool.query(`SELECT table_name, data_type FROM information_schema.columns
    WHERE table_schema='elevenward' AND column_name='career_id' AND table_name IN ('career_slots','leaderboard_submissions','career_archives')`);
  assert.deepEqual(types.rows.map((row) => row.data_type), ["uuid", "uuid", "uuid"]);
  await assert.rejects(pool.query(`INSERT INTO elevenward.career_archives(account_id,career_id,snapshot,checksum,legacy_score)
    VALUES($1,'career-1a2b3c','{}'::jsonb,'x',0)`, [a]), /invalid input syntax for type uuid/);
  assert.equal(validateSyncRequest(1, { baseRevision: 0, idempotencyKey: randomUUID(),
    snapshot: fixture("striker-poacher-professional@46").legacySnapshot }), null, "pre-UUID Unity IDs are refused");
  await assert.rejects(pool.query(`INSERT INTO elevenward.leaderboard_submissions
    (account_id,career_id,alias,position,difficulty,rules_version,seasons,matches,legacy_score,aggregate_metrics,validation_evidence,accepted)
    VALUES($1,$2,'x','striker','balanced','rules-1',1,1,1,'{}','{}',true)`, [a, randomUUID()]), /rules_version_known/);
  pass("career_id columns stay uuid and refuse career-<hex>; leaderboard rules labels are an allowlist");

  // A real 2026.7 Unity producer syncs under its own ID and stays off the board.
  const unityActive = fixture("striker-poacher-professional@46").snapshot;
  const unityActiveId = unityActive.careerId;
  const synced = await db.syncCareer(a, request(1, unityActive), unity);
  assert.equal(synced.status, 200);
  assert.equal(synced.body.leaderboardPublished, false);
  const slots = await db.getCareerSlots(a);
  assert.equal(slots.find((slot) => slot.slotIndex === 1).snapshot.careerId, unityActiveId);
  const stored = await pool.query("SELECT career_id::text career_id, rules_version FROM elevenward.career_slots WHERE account_id=$1 AND slot_index=1", [a]);
  assert.deepEqual(stored.rows[0], { career_id: unityActiveId, rules_version: "2026.7" });
  assert.equal((await pool.query("SELECT count(*)::int n FROM elevenward.leaderboard_submissions WHERE account_id=$1", [a])).rows[0].n, 0);
  pass("a re-identified 2026.7 Unity career syncs under its UUID and never publishes (sync path)");

  const realismCareer = { ...structuredClone(unityActive), careerId: randomUUID(), rulesVersion: "2026.8" };
  const realismSynced = await db.syncCareer(a, request(3, realismCareer), seasonRealismUnity);
  assert.equal(realismSynced.status, 200);
  assert.equal(realismSynced.body.leaderboardPublished, false);
  const realismStored = (await db.getCareerSlots(a)).find((slot) => slot.slotIndex === 3);
  assert.equal(canonicalJson(realismStored.snapshot), canonicalJson(realismCareer));
  const olderRealismCareer = { ...realismCareer, rulesVersion: "2026.7" };
  for (const older of [legacy, unity]) {
    const refused = await db.syncCareer(a, request(3, olderRealismCareer, realismStored.revision), older);
    assert.equal(refused.body.code, "slot_requires_newer_client");
  }
  const realismDowngrade = await db.syncCareer(a, request(3, olderRealismCareer, realismStored.revision), seasonRealismUnity);
  assert.equal(realismDowngrade.body.code, "career_rules_downgrade");
  assert.equal((await pool.query("SELECT count(*)::int n FROM elevenward.leaderboard_submissions WHERE account_id=$1", [a])).rows[0].n, 0);
  pass("2026.8 sync round-trips the snapshot, protects against old clients and downgrades, and never publishes");

  // A simulated 2026.5 career on the same account still ranks. The partition is shared with every other account in
  // the database (earlier runs, other suites, real players), so totals are counted relative to the rows already there
  // and lists are read in full and narrowed to this run's careers.
  const partition = { position: "striker", difficulty: "balanced", rulesVersion: "2026.5", limit: 1_000_000 };
  const ours = (rows) => rows.map((row) => row.career_id).filter((id) => id === flutterId || id === otherId);
  const before = (await db.getLeaderboardContext(a, partition, null)).totalEntries;
  const flutterId = randomUUID();
  assert.equal((await db.syncCareer(a, request(0, simulated(flutterId)), legacy)).body.leaderboardPublished, true);
  const otherId = randomUUID();
  assert.equal((await db.syncCareer(b, request(0, simulated(otherId, "2026.5", 6)), legacy)).body.leaderboardPublished, true);
  assert.equal((await db.getLeaderboardContext(a, partition, flutterId)).totalEntries, before + 2);
  pass("simulated 2026.5 careers still publish and rank");

  // Direct submission path and sharing re-enable path.
  const direct = await db.upsertLeaderboardSubmission(a, { careerId: unityActiveId, position: "striker", difficulty: "balanced", rulesVersion: "2026.7" });
  assert.equal(direct.status, "invalid");
  await db.setLeaderboardSharing(a, false);
  await db.setLeaderboardSharing(a, true);
  const afterSharing = await pool.query("SELECT career_id, rules_version FROM elevenward.leaderboard_submissions WHERE account_id=$1", [a]);
  assert.deepEqual(afterSharing.rows, [{ career_id: flutterId, rules_version: "2026.5" }]);
  pass("direct submission and sharing re-enable never publish a played-match career");

  // Stale publication: a 2026.5 row whose owning career has since become 2026.6
  // (forced in SQL to model a row written before this policy) is excluded from
  // list, total, my rank and nearby ranks.
  await pool.query("UPDATE elevenward.career_slots SET rules_version='2026.6' WHERE account_id=$1 AND career_id=$2", [b, otherId]);
  const context = await db.getLeaderboardContext(b, partition, otherId);
  assert.equal(context.totalEntries, before + 1);
  assert.equal(context.myEntry, null);
  assert.deepEqual(context.nearbyEntries, []);
  assert.deepEqual(ours(context.entries), [flutterId]);
  assert.deepEqual(ours(await db.getLeaderboard(partition)), [flutterId]);
  assert.deepEqual(await db.getLeaderboard({ ...partition, rulesVersion: "2026.6" }), []);
  await pool.query("UPDATE elevenward.career_slots SET rules_version='2026.5' WHERE account_id=$1 AND career_id=$2", [b, otherId]);
  pass("board reads exclude rows whose owning career moved to played-match rules");

  // Conflict resolution path: resolving to a 2026.7 local career never publishes.
  const unityLater = fixture("striker-poacher-professional@140").snapshot;
  const stale = await db.syncCareer(a, request(1, unityLater, 0), unity);
  assert.equal(stale.status, 409);
  const resolved = await db.resolveConflict(a, 1, stale.body.conflict.conflictId, "local", true,
    (snapshot) => validateSyncRequest(1, { baseRevision: 0, idempotencyKey: "00000000-0000-4000-8000-000000000000", snapshot, publishLeaderboard: true }),
    undefined, null, unity);
  assert.equal(resolved.snapshot.revision, unityLater.revision);
  assert.equal((await pool.query("SELECT count(*)::int n FROM elevenward.leaderboard_submissions WHERE account_id=$1 AND career_id=$2", [a, unityActiveId])).rows[0].n, 0);
  pass("conflict resolution to a 2026.7 career never publishes");

  // A legacy client can neither overwrite, delete nor conflict over a 2026.7 slot.
  const currentRevision = Number((await pool.query("SELECT revision FROM elevenward.career_slots WHERE account_id=$1 AND slot_index=1", [a])).rows[0].revision);
  const overwrite = await db.syncCareer(a, request(1, simulated(randomUUID()), currentRevision, false), legacy);
  assert.equal(overwrite.status, 409);
  assert.equal(overwrite.body.code, "slot_requires_newer_client");
  assert.equal(overwrite.body.conflict, undefined);
  const staleLegacy = await db.syncCareer(a, request(1, simulated(randomUUID()), 0, false), legacy);
  assert.equal(staleLegacy.body.code, "slot_requires_newer_client", "no conflict exposes the newer career");
  assert.equal((await pool.query("SELECT count(*)::int n FROM elevenward.sync_conflicts WHERE account_id=$1 AND slot_index=1 AND status='pending'", [a])).rows[0].n, 0);
  const deleted = await db.deleteCareerSlot(a, 1, currentRevision, legacy);
  assert.equal(deleted.status, 409);
  assert.equal(deleted.body.code, "slot_requires_newer_client");
  assert.equal((await db.getCareerSlots(a)).find((slot) => slot.slotIndex === 1).snapshot.rulesVersion, "2026.7");
  pass("legacy clients get slot_requires_newer_client for overwrite, stale overwrite and delete; the 2026.7 slot is intact");

  // A pending conflict holding a 2026.7 local career is refused to a legacy client,
  // and so is its resolution.
  const unityConflict = await db.syncCareer(a, request(0, unityActive, 0, false), unity);
  assert.equal(unityConflict.status, 409);
  const legacyIntoConflict = await db.syncCareer(a, request(0, simulated(flutterId), 1, false), legacy);
  assert.equal(legacyIntoConflict.body.code, "slot_requires_newer_client");
  await assert.rejects(db.resolveConflict(a, 0, unityConflict.body.conflict.conflictId, "remote", false,
    (snapshot) => validateSyncRequest(0, { baseRevision: 0, idempotencyKey: "00000000-0000-4000-8000-000000000000", snapshot }),
    undefined, null, legacy), (error) => error.refusal?.body.code === "slot_requires_newer_client");
  const unityResolves = await db.resolveConflict(a, 0, unityConflict.body.conflict.conflictId, "remote", false,
    (snapshot) => validateSyncRequest(0, { baseRevision: 0, idempotencyKey: "00000000-0000-4000-8000-000000000000", snapshot }),
    undefined, null, unity);
  assert.equal(unityResolves.snapshot.id, flutterId);
  pass("pending conflicts with a 2026.7 side are refused to legacy clients and resolvable by Unity");

  // Rules downgrade: the 2026.6 continuation of a career cannot be replaced by its 2026.5 copy.
  const upgraded = fixture("dart-2026.5-upgraded").snapshot;
  assert.equal((await db.syncCareer(b, request(2, upgraded, 0, false), unity)).status, 200);
  const older = { ...structuredClone(upgraded), rulesVersion: "2026.5", matchJournal: upgraded.matchJournal.filter((entry) => !entry.metrics?.mode) };
  const downgrade = await db.syncCareer(b, request(2, older, 1, false), unity);
  assert.equal(downgrade.status, 409);
  assert.equal(downgrade.body.code, "career_rules_downgrade");
  const staleCopy = await db.syncCareer(b, request(2, older, 0, false), unity);
  assert.equal(staleCopy.status, 409);
  assert.ok(staleCopy.body.conflict, "a stale older copy still gets an ordinary conflict to choose from");
  await assert.rejects(db.resolveConflict(b, 2, staleCopy.body.conflict.conflictId, "local", false,
    (snapshot) => validateSyncRequest(2, { baseRevision: 0, idempotencyKey: "00000000-0000-4000-8000-000000000000", snapshot }),
    undefined, null, unity), (error) => error.refusal?.body.code === "career_rules_downgrade");
  assert.equal((await db.getCareerSlots(b)).find((slot) => slot.slotIndex === 2).snapshot.rulesVersion, "2026.6");
  pass("same-career rules downgrades are refused on sync and on resolve-local");

  // Hall of Fame archive for a retired 2026.7 Unity career.
  const retired = fixture("striker-complete-retired");
  const archived = await db.archiveCareer(a, validateArchive({ snapshot: retired.snapshot }));
  assert.equal(archived.status, 201);
  assert.equal(archived.archive.careerId, retired.careerId);
  assert.equal(archived.archive.legacyScore, retired.expectedLegacyScore);
  assert.equal((await db.archiveCareer(a, validateArchive({ snapshot: retired.snapshot }))).status, 200);
  const restored = await db.getCareerArchives(a);
  assert.equal(restored.length, 1);
  assert.equal(restored[0].snapshot.rulesVersion, "2026.7");
  assert.equal(restored[0].snapshot.legacyScore, retired.expectedLegacyScore);
  assert.equal((await db.getCareerArchives(b)).length, 0, "archives are per account");
  await db.deleteCareerArchive(b, retired.careerId);
  assert.equal((await db.getCareerArchives(a)).length, 1, "another account cannot delete it");
  const legacyDelete = await db.deleteCareerArchive(a, retired.careerId, legacy);
  assert.equal(legacyDelete.body.code, "archive_requires_newer_client");
  assert.equal((await db.getCareerArchives(a)).length, 1, "an older client cannot delete a newer Hall of Fame career");
  assert.equal(await db.deleteCareerArchive(a, retired.careerId, unity), null);
  assert.equal((await db.getCareerArchives(a)).length, 0);
  pass("a retired 2026.7 Unity career backs up, restores, stays per-account, resists legacy deletion and deletes by its UUID");

  // The same career saved into a second slot of one account hits the unique
  // (account_id, career_id) constraint the route maps to career_in_other_slot.
  await assert.rejects(db.syncCareer(b, request(3, simulated(otherId), 0, false), legacy),
    (error) => error.code === "23505" && error.constraint === "career_slots_account_id_career_id_key");
  pass("a career already in another slot raises the constraint the route answers with career_in_other_slot");

  // Friends see a modern 2026.7 score privately (not a ranked board).
  await db.setFriendComparisonSharing(a, true);
  await db.setFriendComparisonSharing(b, true);
  await pool.query(`INSERT INTO elevenward.friendships(requester_id,recipient_id,status) VALUES($1,$2,'accepted')`, [a, b]);
  const friends = await db.getFriends(b);
  const careers = friends.friends[0].careers;
  assert.ok(careers.some((career) => career.rulesVersion === "2026.7"));
  pass("private friend comparisons include the 2026.7 career with its modern score");

  // Both Unity career ID forms, end to end on PostgreSQL.
  const [, , c, d] = accounts;
  const newRows = idForms.filter((row) => row.kind === "new");
  const reidSlots = idForms.filter((row) => row.kind === "reid" && row.name.startsWith("reid-slot-"));
  for (const [account, group] of [[c, newRows], [d, reidSlots]]) {
    for (const [slotIndex, row] of group.entries()) {
      if (row.legacySnapshot) {
        assert.equal(validateSyncRequest(slotIndex, { baseRevision: 0, idempotencyKey: randomUUID(), snapshot: row.legacySnapshot }), null);
      }
      const result = await db.syncCareer(account, request(slotIndex, row.snapshot, 0, false), unity);
      assert.equal(result.status, 200, row.name);
    }
    const storedIds = await pool.query("SELECT slot_index, career_id::text career_id FROM elevenward.career_slots WHERE account_id=$1 ORDER BY slot_index", [account]);
    assert.deepEqual(storedIds.rows.map((r) => r.career_id), group.map((row) => row.careerId));
    const back = await db.getCareerSlots(account, unity);
    for (const [slotIndex, row] of group.entries()) {
      assert.equal(canonicalJson(back.find((slot) => slot.slotIndex === slotIndex).snapshot), canonicalJson(row.snapshot), row.name);
    }
  }
  const reidArchive = idForms.find((row) => row.name === "reid-archive-retired");
  const newRetired = idForms.find((row) => row.name === "new-midfielder-retired");
  assert.equal(validateArchive({ snapshot: reidArchive.legacySnapshot }), null);
  for (const row of [reidArchive, newRetired]) {
    const archivedRow = await db.archiveCareer(d, validateArchive({ snapshot: row.snapshot }));
    assert.equal(archivedRow.status, 201, row.name);
    assert.equal(archivedRow.archive.legacyScore, row.expectedLegacyScore, row.name);
  }
  const hall = await db.getCareerArchives(d, unity);
  assert.deepEqual(hall.map((entry) => entry.careerId).sort(), [reidArchive.careerId, newRetired.careerId].sort());
  for (const row of [reidArchive, newRetired]) {
    assert.equal(canonicalJson(hall.find((entry) => entry.careerId === row.careerId).snapshot), canonicalJson(row.snapshot), row.name);
  }
  assert.equal(await db.deleteCareerArchive(d, reidArchive.careerId, unity), null);
  assert.equal((await db.getCareerArchives(d, unity)).length, 1);
  pass("new UUIDv4 and re-identified career-<hex> Unity careers (real core output) sync, restore byte-equal and archive under their UUIDs");

  console.log(JSON.stringify({ status: "passed", results }, null, 2));
} finally {
  await pool.query("DELETE FROM elevenward.accounts WHERE id=ANY($1::uuid[])", [accounts]).catch(() => {});
  await pool.end();
}
