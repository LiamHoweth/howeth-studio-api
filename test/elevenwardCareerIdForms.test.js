// Both Unity career ID forms, end to end. The fixture comes from the real Unity core (generator beside it):
// new careers made exactly as CareerFlow.Create makes them (UUIDv4, seed = UuidSeed(id)), and "career-<hex>" careers
// re-identified by the real CareerSaveStore.ReIdentifyLegacyCareers, with the bytes that store wrote. The cloud accepts
// every new and re-identified career on sync, archive and private scoring, refuses every legacy ID, and names the
// refusal (reason career_id_requires_reid) so a Unity client re-identifies instead of reporting a broken request.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { describe, it, before, after } from "node:test";
import express from "express";
import { createElevenwardRouter } from "../src/elevenwardRoutes.js";
import { canonicalJson, leaderboardSubmissionFromSync, validateSyncRequest } from "../src/elevenwardValidation.js";
import { validateArchive } from "../src/elevenwardFeaturesValidation.js";
import { CAREER_ID_REQUIRES_REID, careerIdentifier, isLegacyUnityCareerId } from "../src/elevenwardRules.js";

const FIXTURE = new URL("./fixtures/unity-career-ids.jsonl.gz", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("./fixtures/unity-career-ids.manifest.json", import.meta.url), "utf8"));
const rows = gunzipSync(readFileSync(FIXTURE)).toString("utf8").split("\n").filter(Boolean).map((line) => {
  const row = JSON.parse(line);
  return { ...row, snapshot: JSON.parse(row.snapshotJson), legacySnapshot: row.legacySnapshotJson ? JSON.parse(row.legacySnapshotJson) : null };
});
const row = (name) => rows.find((r) => r.name === name);
const sync = (snapshot, slot = 0) =>
  validateSyncRequest(slot, { baseRevision: 0, idempotencyKey: "00000000-0000-4000-8000-000000000001", snapshot });
const withoutId = (snapshot) => { const copy = structuredClone(snapshot); delete copy.careerId; delete copy.id; return copy; };

/** Flutter uuidSeed / C# CareerIds.UuidSeed: FNV-1a over UTF-16 code units, each step masked to 31 bits, 0 read as 1. */
function uuidSeed(value) {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Number((BigInt(hash) * 16777619n) & 0x7fffffffn);
  }
  return hash === 0 ? 1 : hash;
}

describe("career ID forms fixture from the Unity core", () => {
  it("is the pinned file", () => {
    assert.equal(createHash("sha256").update(readFileSync(FIXTURE)).digest("hex"), manifest.sha256);
    assert.equal(rows.length, manifest.fixtures);
    assert.deepEqual([...new Set(rows.map((r) => r.kind))].sort(), ["new", "reid"]);
  });

  it("matches the Dart/C# uuidSeed vector", () => {
    assert.equal(uuidSeed("00000000-0000-4000-8000-000000000000"), 1349533493);
  });
});

describe("new Unity careers (CareerFlow.Create with UUIDv4 IDs)", () => {
  for (const r of rows.filter((x) => x.kind === "new")) {
    it(`${r.name}: a lowercase UUIDv4 with the id-derived seed is accepted`, () => {
      assert.match(r.careerId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      // snapshot.seed is the evolving RNG state; the career was created with seed = UuidSeed(careerId).
      assert.equal(r.creationSeed, uuidSeed(r.careerId), "the JS port agrees with C# CareerIds.UuidSeed");
      assert.equal(r.creationSeed, r.uuidSeed);
      const value = sync(r.snapshot);
      assert.ok(value, r.name);
      assert.equal(value.careerId, r.careerId);
      assert.equal(value.seed, r.snapshot.seed, "the evolving seed is preserved");
      assert.equal(leaderboardSubmissionFromSync(value).legacyScore, r.expectedLegacyScore, "private scoring parity");
      if (r.retired) assert.ok(validateArchive({ snapshot: r.snapshot }), "a retired new career archives");
    });
  }
});

describe("re-identified Unity careers (CareerSaveStore.ReIdentifyLegacyCareers)", () => {
  for (const r of rows.filter((x) => x.kind === "reid")) {
    it(`${r.name}: the legacy ID is refused, the re-identified bytes are accepted, and only careerId changed`, () => {
      assert.ok(isLegacyUnityCareerId(r.legacyCareerId), r.legacyCareerId);
      assert.equal(r.legacySnapshot.careerId, r.legacyCareerId);
      assert.equal(careerIdentifier(r.legacyCareerId), null);
      assert.equal(sync(r.legacySnapshot), null, "the cloud never stores a career-<hex> id");
      const value = sync(r.snapshot);
      assert.ok(value, r.name);
      assert.equal(value.careerId, r.careerId);
      // A re-identified career keeps playing from its original creation seed, not one derived from the new id.
      assert.equal(r.legacyCareerId, `career-${r.creationSeed.toString(16)}`);
      assert.notEqual(r.creationSeed, uuidSeed(r.careerId));
      assert.equal(value.seed, r.legacySnapshot.seed);
      assert.equal(canonicalJson(withoutId(r.snapshot)), canonicalJson(withoutId(r.legacySnapshot)));
      assert.equal(leaderboardSubmissionFromSync(value).legacyScore, r.expectedLegacyScore);
      if (r.retired) {
        assert.equal(validateArchive({ snapshot: r.legacySnapshot }), null);
        assert.ok(validateArchive({ snapshot: r.snapshot }));
      }
    });
  }

  it("gives a career in a slot and in the Hall of Fame one new id", () => {
    assert.equal(row("reid-slot-retired").careerId, row("reid-archive-retired").careerId);
    assert.equal(row("reid-slot-retired").legacyCareerId, row("reid-archive-retired").legacyCareerId);
    const reid = rows.filter((x) => x.kind === "reid");
    assert.equal(new Set(reid.map((x) => x.careerId)).size, new Set(reid.map((x) => x.legacyCareerId)).size);
  });
});

describe("legacy ID detection matches the Unity core", () => {
  it("is C# CareerIds.IsLegacyUnityId (\"career-\" + lowercase hex), bounded to a long's 16 digits", () => {
    for (const id of ["career-0", "career-1a2b3c", "career-7fffffff", "career-5eed", "career-ffffffffffffffff"]) {
      assert.equal(isLegacyUnityCareerId(id), true, id);
    }
    for (const id of ["career-", "career-1A2B", "career-xyz", "Career-1a", "career-1a ", "career-11111111111111111",
      "1a2b3c", "33333333-3333-4333-8333-333333333333", null, 42, {}]) {
      assert.equal(isLegacyUnityCareerId(id), false, String(id));
    }
  });
});

describe("routes name the re-identification refusal", () => {
  const token = "r".repeat(43);
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const account = { id: "11111111-1111-4111-8111-111111111111", alias: "Quiet Heron 01234", leaderboard_sharing_enabled: true };
  const writes = [];
  const database = {
    async findAccountBySessionTokenHash(hash) { return hash === tokenHash ? account : null; },
    async syncCareer(_id, request) {
      writes.push(["sync", request.careerId]);
      return { status: 200, body: { slot: { slotIndex: request.slotIndex, snapshot: request.snapshot, revision: 1 }, leaderboardPublished: false } };
    },
    async resolveConflict() { writes.push(["resolve"]); return null; },
    async archiveCareer(_id, value) {
      writes.push(["archive", value.careerId]);
      return { status: 201, archive: { careerId: value.careerId, snapshot: value.snapshot, legacyScore: value.legacyScore, archivedAt: "2026-11-24T00:00:00.000Z" } };
    },
    async deleteCareerArchive(_id, careerId) { writes.push(["delete-archive", careerId]); return null; },
    async upsertLeaderboardSubmission() { writes.push(["leaderboard"]); return { status: "accepted" }; },
    async getLeaderboardContext() { return { totalEntries: 0, entries: [], myEntry: null, nearbyEntries: [] }; },
    async getLeaderboard() { return []; }
  };
  const unityHeaders = {
    "x-elevenward-client": "unity; version=2.0.0; build=1; platform=ios",
    "x-elevenward-save-capabilities": "rules=2026.1..2026.7; schema=1-14"
  };
  let server;
  let origin;
  const request = (path, { method = "GET", body } = {}) => fetch(`${origin}/v1/elevenward${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...unityHeaders },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const live = row("reid-slot-forward@40");
  const retired = row("reid-archive-retired");

  before(async () => {
    const app = express();
    app.use(express.json({ limit: "6mb" }));
    app.use("/v1/elevenward", createElevenwardRouter({ database, env: {}, providerAuth: {} }));
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => { await new Promise((resolve) => server.close(resolve)); });

  const expectReid = async (response, status) => {
    assert.equal(response.status, status);
    const body = await response.json();
    assert.equal(body.reason, CAREER_ID_REQUIRES_REID, JSON.stringify(body));
    return body;
  };

  it("sync, conflict resolution, archive, archive delete, board submission and board query", async () => {
    writes.length = 0;
    await expectReid(await request("/career-slots/0/sync", { method: "PUT",
      body: { baseRevision: 0, idempotencyKey: "00000000-0000-4000-8000-000000000002", snapshot: live.legacySnapshot } }), 400);
    await expectReid(await request("/career-slots/0/conflicts/44444444-4444-4444-8444-444444444444/resolve", { method: "POST",
      body: { choice: "local", expectedRemoteRevision: 1, localSnapshot: live.legacySnapshot } }), 422);
    await expectReid(await request("/career-archives", { method: "POST", body: { snapshot: retired.legacySnapshot } }), 422);
    await expectReid(await request(`/career-archives/${retired.legacyCareerId}`, { method: "DELETE" }), 400);
    await expectReid(await request("/leaderboards/submissions", { method: "POST", body: {
      careerId: live.legacyCareerId, position: "striker", difficulty: "balanced", rulesVersion: "2026.5",
      aggregateMetrics: { seasons: 1, matches: 1, legacyScore: 1 }, validationEvidence: {} } }), 400);
    await expectReid(await request(`/leaderboards?position=striker&difficulty=balanced&rulesVersion=2026.5&careerId=${live.legacyCareerId}`), 400);
    assert.deepEqual(writes, [], "nothing reaches the database");
  });

  it("accepts the re-identified career on the same routes, and keeps other refusals unnamed", async () => {
    writes.length = 0;
    const synced = await request("/career-slots/0/sync", { method: "PUT",
      body: { baseRevision: 0, idempotencyKey: "00000000-0000-4000-8000-000000000003", snapshot: live.snapshot } });
    assert.equal(synced.status, 200);
    const archived = await request("/career-archives", { method: "POST", body: { snapshot: retired.snapshot } });
    assert.equal(archived.status, 201);
    assert.equal((await archived.json()).archive.careerId, retired.careerId);
    assert.equal((await request(`/career-archives/${retired.careerId}`, { method: "DELETE" })).status, 204);
    assert.deepEqual(writes, [["sync", live.careerId], ["archive", retired.careerId], ["delete-archive", retired.careerId]]);

    const broken = structuredClone(live.snapshot);
    broken.careerId = "not-a-career";
    const refused = await request("/career-slots/0/sync", { method: "PUT",
      body: { baseRevision: 0, idempotencyKey: "00000000-0000-4000-8000-000000000004", snapshot: broken } });
    assert.equal(refused.status, 400);
    assert.equal((await refused.json()).reason, undefined, "only a career-<hex> id is named");
    const badArchive = await request("/career-archives/not-a-career", { method: "DELETE" });
    assert.deepEqual(await badArchive.json(), { error: "invalid_career_id" });
  });
});
