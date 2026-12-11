// The pre-deploy client contract suite (scripts/contractSuite.js,
// docs/ELEVENWARD_PREDEPLOY_CONTRACTS.md): matcher semantics, transcript
// integrity, pinned fixtures and client headers. With TASK_TEST_DATABASE_URL (a
// migrated, disposable, loopback database) it also replays every transcript.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, it } from "node:test";
import { parseClientHeader, parseSaveCapabilities } from "../src/elevenwardClientGate.js";
import {
  REPLAY_ENV, SET_ORDER, contractReplayChallenge, loadClients, loadFixture, loadTranscripts, match, runContractSuite,
  startBuild, substitute
} from "../scripts/contractSuite.js";

// A stand-in for the replay helper the production image bakes in (Dockerfile ENV ELEVENWARD_REPLAY_EXECUTABLE): it
// accepts every replay. The suite must not use it, because its transcripts expect the verifier to be unavailable.
function withAcceptingReplayHelper(run) {
  const dir = mkdtempSync(path.join(tmpdir(), "contract-replay-"));
  const helper = path.join(dir, "challenge-replay");
  writeFileSync(helper, `#!${process.execPath}
let input = "";
process.stdin.on("data", (bytes) => { input += bytes; });
process.stdin.on("end", () => {
  const request = JSON.parse(input);
  process.stdout.write(JSON.stringify({ valid: true, complete: true, score: 1234, matchCount: 8,
    rulesVersion: request.rulesVersion, contentVersion: request.contentVersion }));
});
`);
  chmodSync(helper, 0o755);
  const had = Object.hasOwn(process.env, REPLAY_ENV);
  const saved = process.env[REPLAY_ENV];
  process.env[REPLAY_ENV] = helper;
  const restore = () => {
    if (had) process.env[REPLAY_ENV] = saved;
    else delete process.env[REPLAY_ENV];
    rmSync(dir, { recursive: true, force: true });
  };
  return Promise.resolve().then(() => run(helper)).finally(restore);
}

describe("contract build replay verifier", () => {
  it("is unavailable even when the environment names a working replay helper (as in the production image)", async () => {
    await assert.rejects(contractReplayChallenge({ seed: 1 }), { code: "REPLAY_UNAVAILABLE" });
    await withAcceptingReplayHelper(async (helper) => {
      // No query is sent: the pool connects lazily, and this test only starts and stops the build.
      const build = await startBuild({ appDir: path.resolve(import.meta.dirname, ".."), databaseUrl: "postgresql://contract@127.0.0.1:9/none" });
      try {
        assert.equal(process.env[REPLAY_ENV], undefined, "the build under test must not see the image's replay helper");
      } finally {
        await build.close();
      }
      assert.equal(process.env[REPLAY_ENV], helper, "close() restores the caller's environment");
    });
  });
});

describe("contract matchers", () => {
  it("matches objects as subsets and arrays exactly", () => {
    assert.deepEqual(match({ a: 1 }, { a: 1, b: 2 }), []);
    assert.equal(match({ a: 1 }, { a: 2 }).length, 1);
    assert.equal(match([1, 2], [1, 2, 3]).length, 1);
    assert.equal(match({ a: { b: "x" } }, { a: null }).length, 1);
  });

  it("implements every operator and reports failures", () => {
    const ok = (expected, actual) => assert.deepEqual(match(expected, actual), [], JSON.stringify(expected));
    const bad = (expected, actual) => assert.ok(match(expected, actual).length > 0, JSON.stringify(expected));
    ok({ $type: "integer" }, 3); bad({ $type: "integer" }, 3.5); bad({ $type: "string" }, 3);
    ok({ $match: "^EW-" }, "EW-1"); bad({ $match: "^EW-" }, "X"); bad({ $match: "^EW-" }, 1);
    ok({ $in: [201, 409] }, 409); bad({ $in: [201, 409] }, 500);
    ok({ $absent: true }, undefined); bad({ $absent: true }, null);
    ok({ $length: 2 }, [1, 2]); bad({ $length: 2 }, [1]);
    ok({ $contains: { id: 2 } }, [{ id: 1 }, { id: 2 }]); bad({ $contains: { id: 3 } }, [{ id: 1 }]);
    ok({ $each: { $type: "number" } }, [1, 2]); bad({ $each: { $type: "number" } }, [1, "2"]);
    ok({ $not: 1 }, 2); bad({ $not: 1 }, 1);
    bad({ $unknown: 1 }, 1);
  });

  it("substitutes variables (keeping types) and fixtures", () => {
    const vars = new Map([["rev", 7], ["token", "abc"]]);
    assert.deepEqual(substitute({ a: "${rev}", b: "Bearer ${token}", c: ["${rev}"] }, vars), { a: 7, b: "Bearer abc", c: [7] });
    const first = substitute("${uuid:x}", vars);
    assert.equal(substitute("${uuid:x}", vars), first);
    assert.throws(() => substitute("${missing}", vars), /unknown variable/);
    assert.equal(substitute({ $fixture: "flutter-1.2.0-snapshots.jsonl.gz#flutter-a@3" }, vars).revision, 3);
  });
});

describe("contract transcripts", () => {
  const clients = loadClients();
  const transcripts = loadTranscripts();

  it("cover Flutter 1.2.0, Flutter 1.2.1, Unity 2.0, mixed accounts and both origins", () => {
    const sets = new Set(transcripts.map((transcript) => transcript.set));
    assert.deepEqual([...sets], SET_ORDER);
    assert.ok(transcripts.reduce((sum, transcript) => sum + transcript.steps.length, 0) >= 50);
  });

  it("name a known client, a source, an expected status and only defined variables in every step", () => {
    for (const transcript of transcripts) {
      assert.ok(transcript.title && (transcript.source || transcript.set === "setup"), transcript.file);
      const defined = new Set(["run", "adminKey", "transcript", "subject", "now"]);
      for (const step of transcript.steps) {
        assert.ok(clients[step.as], `${transcript.file}: ${step.name}: client ${step.as}`);
        assert.ok(step.expect && step.expect.status !== undefined, `${transcript.file}: ${step.name}: status`);
        const used = JSON.stringify(step).matchAll(/\$\{([A-Za-z0-9_.:-]+)\}/g);
        for (const [, name] of used) {
          assert.ok(name.startsWith("uuid:") || defined.has(name), `${transcript.file}: ${step.name}: \${${name}} used before capture`);
        }
        for (const name of Object.keys(step.capture ?? {})) defined.add(name);
      }
    }
  });

  // Every request the shipped Flutter 1.x API client can send (ElevenwardApi in lib/src/services/elevenward_api.dart,
  // identical endpoint sets at 1.2.0 caaabc4 and 1.2.1 a2ce3e3), plus the content object the manifest names.
  const FLUTTER_ENDPOINTS = [
    ["POST", /^\/auth\/apple$/], ["POST", /^\/auth\/google$/], ["GET", /^\/account$/], ["PUT", /^\/account\/username$/],
    ["PUT", /^\/account\/leaderboard-sharing$/], ["POST", /^\/leaderboard-reports$/], ["POST", /^\/auth\/sign-out$/],
    ["DELETE", /^\/account$/], ["POST", /^\/account\/deletion-challenge$/], ["GET", /^\/career-slots$/],
    ["PUT", /^\/career-slots\/\d\/sync$/], ["POST", /^\/career-slots\/\d\/conflicts\/[^/]+\/resolve$/],
    ["DELETE", /^\/career-slots\/\d\?baseRevision=/], ["GET", /^\/content\/manifest$/], ["GET", /^\$\{assetPath\}$/],
    ["GET", /^\/entitlements$/], ["PUT", /^\/analytics\/consent$/], ["POST", /^\/analytics\/events$/],
    ["POST", /^\/leaderboards\/submissions$/], ["GET", /^\/leaderboards\?.*careerId=/], ["GET", /^\/leaderboards\?(?!.*careerId=)/],
    ["POST", /^\/feedback$/], ["GET", /^\/career-archives$/], ["POST", /^\/career-archives$/], ["DELETE", /^\/career-archives\/[^/]+$/],
    ["GET", /^\/friends$/], ["PUT", /^\/account\/friend-comparison-sharing$/], ["POST", /^\/friends\/invite-code$/],
    ["POST", /^\/friends\/requests$/], ["POST", /^\/friends\/requests\/[^/]+\/respond$/], ["DELETE", /^\/friends\/[^/]+$/],
    ["POST", /^\/friends\/[^/]+\/block$/], ["DELETE", /^\/friends\/[^/]+\/block$/], ["GET", /^\/challenges\/current$/],
    ["POST", /^\/challenges\/[^/]+\/enroll$/], ["POST", /^\/challenges\/[^/]+\/submit$/]
  ];

  it("exercise every endpoint the shipped Flutter 1.x client calls, for both 1.2.0 and 1.2.1", () => {
    for (const set of ["flutter-1.2.0", "flutter-1.2.1"]) {
      const requests = transcripts.filter((transcript) => transcript.set === set)
        .flatMap((transcript) => transcript.steps.filter((step) => step.as === set).map((step) => [step.method, step.path]));
      const missing = FLUTTER_ENDPOINTS.filter(([method, pattern]) => !requests.some(([m, path]) => m === method && pattern.test(path)))
        .map(([method, pattern]) => `${method} ${pattern}`);
      assert.deepEqual(missing, [], `${set} transcripts skip shipped endpoints`);
    }
  });

  it("covers successful archive and restore of a pinned retired Flutter career for both installed clients", () => {
    const manifest = JSON.parse(readFileSync(new URL("./contracts/fixtures/flutter-1.2.0-retired.manifest.json", import.meta.url), "utf8"));
    const bytes = readFileSync(new URL(`./contracts/fixtures/${manifest.fixture}`, import.meta.url));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), manifest.sha256);
    assert.equal(createHash("sha256").update(gunzipSync(bytes)).digest("hex"), manifest.uncompressedSha256);
    assert.equal(manifest.flutterCommit, "caaabc4");
    const fixture = `${manifest.fixture}#flutter-retired`;
    const snapshot = loadFixture(fixture);
    assert.equal(snapshot.rulesVersion, "2026.5");
    assert.equal(snapshot.phase, "retired");
    assert.equal(snapshot.retired, true);
    assert.equal(snapshot.seasonHistory.length, 16);
    for (const set of ["flutter-1.2.0", "flutter-1.2.1"]) {
      const transcript = transcripts.find((item) => item.file === `${set}/04-retired-career-archive.json`);
      assert.ok(transcript, set);
      const upload = transcript.steps.find((step) => step.method === "POST" && step.path === "/career-archives");
      assert.equal(upload.expect.status, 201, set);
      assert.deepEqual(substitute(upload.body.snapshot, new Map()), snapshot, set);
      const restore = transcript.steps.find((step) => step.method === "GET" && step.path === "/career-archives");
      assert.deepEqual(substitute(restore.expect.body.archives, new Map()), [
        { careerId: snapshot.careerId, snapshot, legacyScore: snapshot.legacyScore },
      ], set);
    }
  });

  it("resolve every fixture reference", () => {
    for (const transcript of transcripts) {
      for (const reference of JSON.stringify(transcript).matchAll(/"\$fixture":"([^"]+)"/g)) {
        assert.ok(loadFixture(reference[1]) !== undefined, `${transcript.file}: ${reference[1]}`);
      }
    }
  });

  it("pins the Flutter 1.2.0 snapshot fixture by SHA-256 (real elevenward_core output at caaabc4)", () => {
    const manifest = JSON.parse(readFileSync(new URL("./contracts/fixtures/flutter-1.2.0-snapshots.manifest.json", import.meta.url), "utf8"));
    const bytes = readFileSync(new URL(`./contracts/fixtures/${manifest.fixture}`, import.meta.url));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), manifest.sha256);
    assert.equal(manifest.flutterCommit, "caaabc4");
    const snapshot = loadFixture("flutter-1.2.0-snapshots.jsonl.gz#flutter-a@0");
    assert.equal(snapshot.schemaVersion, 14);
    assert.equal(snapshot.rulesVersion, "2026.5");
  });

  it("sends each client's real headers", () => {
    const legacy = clients["flutter-1.2.0"].headers;
    assert.equal(legacy["x-elevenward-client"], undefined);
    assert.equal(legacy["x-elevenward-save-capabilities"], undefined);
    const flutter = clients["flutter-1.2.1"].headers;
    assert.deepEqual(parseClientHeader(flutter["x-elevenward-client"]), { product: "flutter", version: [1, 2, 1], build: 10, platform: "ios" });
    const flutterCaps = parseSaveCapabilities(flutter["x-elevenward-save-capabilities"]);
    assert.deepEqual([...flutterCaps.rules].sort(), ["2026.1", "2026.2", "2026.3", "2026.4", "2026.5"]);
    assert.equal(flutterCaps.schemaMax, 14);
    const unity = clients["unity-2.0"].headers;
    assert.equal(parseClientHeader(unity["x-elevenward-client"]).product, "unity");
    const unityCaps = parseSaveCapabilities(unity["x-elevenward-save-capabilities"]);
    assert.ok(unityCaps.rules.has("2026.7") && unityCaps.franchiseRules.has("franchise.2026.4"));
    assert.match(clients["unity-2.0"].source, /PROVISIONAL/);
  });

  it("replays every transcript against this build", { skip: !process.env.TASK_TEST_DATABASE_URL && "needs TASK_TEST_DATABASE_URL (migrated, disposable)" }, async () => {
    const summary = await runContractSuite({ databaseUrl: process.env.TASK_TEST_DATABASE_URL });
    assert.deepEqual(summary.results.filter((result) => !result.ok), []);
    assert.equal(summary.passed, transcripts.length);
  });

  it("replays every transcript with the image's replay variable set (the CI container)", { skip: !process.env.TASK_TEST_DATABASE_URL && "needs TASK_TEST_DATABASE_URL (migrated, disposable)" }, async () => {
    await withAcceptingReplayHelper(async () => {
      const summary = await runContractSuite({ databaseUrl: process.env.TASK_TEST_DATABASE_URL });
      assert.deepEqual(summary.results.filter((result) => !result.ok), []);
      assert.equal(summary.passed, transcripts.length);
    });
  });
});

