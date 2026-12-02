import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { importSPKI, jwtVerify } from "jose";
import { createPvpTicketSigner } from "../src/pvpTickets.js";
import {
  validateClientReport, validatePairing, validateProfile, validateQueueTicket, validateRelayReport
} from "../src/elevenwardPvpValidation.js";

const accountIds = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
const profileIds = ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"];
const matchId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const inviteId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const requestId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const sanctionId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const rulesHash = "a".repeat(64);
const eventHash = "b".repeat(64);
const compat = `1|match-1|${rulesHash}|2026.8.0|${"c".repeat(64)}`;
const body = { mode: "friendly", compat, regionRtts: { sfo: 44 }, inviteId };
const season = { id: "season-test", startsAt: "2026-12-01T00:00:00.000Z", endsAt: "2027-02-01T00:00:00.000Z", rulesHash };
const clientReport = { seat: "home", homeScore: 2, awayScore: 1, eventHash, endReason: "fulltime" };
const relayReport = {
  homeScore: 2, awayScore: 1, eventHash, endReason: "fulltime",
  connectionLog: { home: [{ kind: "loaded", atMs: 500 }], away: [{ kind: "loaded", atMs: 600 }] },
  integrityFlags: []
};
const pair = {
  a: { pid: profileIds[0], jti: "33333333-3333-4333-8333-333333333333" },
  b: { pid: profileIds[1], jti: "44444444-4444-4444-8444-444444444444" },
  mode: "friendly", region: "sfo", compat, inviteId, hostPid: profileIds[0], requestId
};

function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    signingKey: privateKey.export({ format: "pem", type: "pkcs8" }),
    verifyingKey: publicKey.export({ format: "pem", type: "spki" })
  };
}

async function fixture(t, options = {}) {
  const { createApp } = await import("../src/app.js");
  const { signingKey, verifyingKey } = keyPair();
  const relayToken = randomBytes(32).toString("base64url");
  const adminToken = randomBytes(32).toString("base64url");
  const accountTokens = accountIds.map(() => randomBytes(32).toString("base64url"));
  const tokenHashes = accountTokens.map((token) => createHash("sha256").update(token).digest("hex"));
  const ageBands = new Map();
  const calls = [];
  const db = {
    async status(accountId) {
      const ageBand = ageBands.get(accountId) ?? "unknown";
      return { status: 200, season, ageBand, pvpAllowed: ageBand !== "unknown", tier: null };
    },
    async setProfile(accountId, ageBand) {
      ageBands.set(accountId, ageBand);
      return { status: 200, pvpAllowed: ageBand !== "unknown" };
    },
    async queueContext(input) {
      calls.push(["queue", input]);
      if (!input.compat.includes(rulesHash)) return { status: 426, error: "update_required" };
      return {
        status: 200,
        pid: profileIds[accountIds.indexOf(input.accountId)],
        dn: "Amber Falcon 04812",
        ageBand: ageBands.get(input.accountId) ?? "18plus",
        mmr: 1500,
        blk: [],
        recent: [],
        flagged: false
      };
    },
    async relayConfig() { return { status: 200, season, rulesHash, activeMatches: 0 }; },
    async createMatch(input) {
      calls.push(["pair", input]);
      return { status: 201, matchId, seed: 42, onlineRules: { squad: { outfield: 75 } }, rulesHash, homePid: input.a.pid };
    },
    async recoverMatch(id) {
      calls.push(["recover", id]);
      return {
        status: 200, matchId: id, matchStatus: "live", homePid: profileIds[0], awayPid: profileIds[1],
        hostPid: profileIds[0], homeEpoch: 1, awayEpoch: 2, checkpoint: null
      };
    },
    async startMatch(...args) {
      calls.push(["start", ...args]);
      return { status: 200, matchStatus: "live" };
    },
    async resumeMatch(id, resume) {
      calls.push(["resume", id, resume]);
      return { status: 200, epoch: resume.epoch + 1 };
    },
    async checkpointMatch(...args) {
      calls.push(["checkpoint", ...args]);
      return { status: 204 };
    },
    async submitRelayReport(...args) {
      calls.push(["relayReport", ...args]);
      return { status: 202 };
    },
    async submitClientReport(input) {
      calls.push(["clientReport", input]);
      return { status: 202 };
    },
    async staffOverview() { return { status: 200, activeMatches: 0 }; },
    async staffReports() { return { status: 200, reports: [] }; },
    async createSanction(sanction) {
      calls.push(["sanction", sanction]);
      return { status: 201, sanctionId };
    },
    ...options.db
  };

  const app = createApp({
    env: {
      ELEVENWARD_PVP_MODE: "friends",
      ELEVENWARD_PVP_REGIONS: '{"sfo":"wss://test-relay.example/v1/pvp"}',
      ELEVENWARD_PVP_TICKET_PRIVATE_KEY: signingKey,
      ELEVENWARD_RELAY_SERVICE_TOKEN: relayToken,
      ADMIN_API_KEY: adminToken,
      ...options.env
    },
    database: { async ping() { return true; } },
    elevenwardDatabase: {
      async ping() { return true; },
      async findAccountBySessionTokenHash(hash) {
        const index = tokenHashes.indexOf(hash);
        return index === -1 ? null : { id: accountIds[index], public_profile_id: profileIds[index] };
      },
      async recordStaffAction(audit) { calls.push(["audit", audit]); }
    },
    elevenwardPvpDatabase: db,
    elevenwardRelayFetch: options.fetchRelay ?? (async () =>
      Response.json({ ok: true, protocol: 1, draining: false, matches: 0 }))
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const origin = `http://127.0.0.1:${server.address().port}`;

  function request(path, { method = "GET", data, token = accountTokens[0], headers } = {}) {
    return fetch(origin + path, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(data !== undefined ? { "Content-Type": "application/json" } : {}),
        ...headers
      },
      ...(data !== undefined ? { body: JSON.stringify(data) } : {})
    });
  }

  return {
    request,
    calls,
    verifyingKey: await importSPKI(verifyingKey, "EdDSA"),
    accountTokens,
    relayToken,
    adminToken
  };
}

const publicPath = "/v1/elevenward/pvp";
const relayPath = "/internal/elevenward/pvp";
const ticketsPath = publicPath + "/queue-tickets";

test("A-1 rejects unknown fields and identifying telemetry across PvP payloads", () => {
  assert.equal(validateProfile({ ageBand: "under13" }), "under13");
  assert.equal(validateProfile({ ageBand: "under13", birthDate: "2000-01-01" }), null);
  assert.equal(validateQueueTicket({ ...body, regionRtts: { sfo: -1 } }), null);
  assert.equal(validateQueueTicket({ ...body, inviteId: "not-a-uuid" }), null);
  assert.equal(validatePairing({ ...pair, hostPid: sanctionId }), null);
  assert.equal(validatePairing({ ...pair, b: { ...pair.b, jti: pair.a.jti } }), null);
  assert.equal(validatePairing({ ...pair, b: { ...pair.b, accountId: accountIds[1] } }), null);
  assert.equal(validateClientReport({
    ...clientReport, deviceSummary: { build: 12, performance: 2, model: "Private iPhone" }
  }), null);
  assert.equal(validateClientReport({
    ...clientReport, connectionLog: [{ kind: "connected", atMs: 0, ip: "192.0.2.1" }]
  }), null);
  assert.equal(validateClientReport({
    ...clientReport, connectionLog: Array.from({ length: 1000 }, () => ({ kind: "connected", atMs: 0 }))
  }), null);
  assert.equal(validateRelayReport({ ...relayReport, integrityFlags: ["arbitrary message"] }), null);
  assert.equal(validateRelayReport({ ...relayReport, leaveKind: "left" }), null);
  assert.deepEqual(validateRelayReport(relayReport), relayReport);
});

test("A-8 Ed25519 ticket signature, audience, lifetime, and unrelated key rejection", async () => {
  const { signingKey, verifyingKey } = keyPair();
  const signer = createPvpTicketSigner(signingKey.replaceAll("\n", "\\n"));
  const key = await importSPKI(verifyingKey, "EdDSA");
  const now = Date.parse("2026-12-01T12:00:00Z");
  const ticket = await signer("sfo", { pid: profileIds[0] }, now);
  const options = { audience: "elevenward-rt:sfo", issuer: "elevenward-api", algorithms: ["EdDSA"] };
  const { payload } = await jwtVerify(ticket, key, { ...options, currentDate: new Date(now + 119_999) });
  assert.equal(payload.exp - payload.iat, 120);
  assert.match(payload.jti, /^[0-9a-f-]{36}$/);
  await assert.rejects(jwtVerify(ticket, key, { ...options, currentDate: new Date(now + 120_000) }), { code: "ERR_JWT_EXPIRED" });
  await assert.rejects(jwtVerify(ticket, key, {
    ...options, audience: "elevenward-rt:iad", currentDate: new Date(now)
  }), { code: "ERR_JWT_CLAIM_VALIDATION_FAILED" });
  const unrelatedKey = await importSPKI(keyPair().verifyingKey, "EdDSA");
  await assert.rejects(jwtVerify(ticket, unrelatedKey, { ...options, currentDate: new Date(now) }), {
    code: "ERR_JWS_SIGNATURE_VERIFICATION_FAILED"
  });
  assert.equal(createPvpTicketSigner(verifyingKey), null);
});

test("A-1 account auth, JSON limits, idempotency headers and typed errors", async (t) => {
  const { request, calls } = await fixture(t);
  assert.equal((await request(publicPath + "/status", { token: null })).status, 401);
  const payload = await request(publicPath + "/profile", { method: "PUT", data: { ageBand: "under13", note: "x".repeat(20_000) } });
  assert.equal(payload.status, 413);
  assert.deepEqual(await payload.json(), { error: "pvp_payload_too_large" });
  assert.equal(payload.headers.get("cache-control"), "no-store");

  const reportPath = publicPath + `/matches/${matchId}/reports`;
  assert.equal((await request(reportPath, { method: "POST", data: clientReport })).status, 400);
  const accepted = await request(reportPath, {
    method: "POST", data: clientReport, headers: { "Idempotency-Key": matchId + ":home" }
  });
  assert.equal(accepted.status, 202);
  assert.deepEqual(calls, [["clientReport", { accountId: accountIds[0], matchId, report: clientReport }]]);
});

test("A-7 valid build and compatibility issue under-13 generated-name tickets without personal data", async (t) => {
  const { request, verifyingKey } = await fixture(t, { env: { ELEVENWARD_PVP_MIN_BUILD: "12" } });
  const releaseHeaders = (build) => ({ "X-Elevenward-Client": `unity; version=1.0.0; build=${build}; platform=ios` });
  const old = await request(publicPath + "/status", { headers: releaseHeaders(11) });
  assert.equal(old.status, 426);
  assert.deepEqual(await old.json(), { error: "update_required", minBuild: 12 });

  const build = releaseHeaders(12);
  const status = await request(publicPath + "/status", { headers: build });
  assert.equal(status.status, 200);
  assert.equal((await status.json()).mode, "friends");

  const profile = await request(publicPath + "/profile", { method: "PUT", data: { ageBand: "under13" } });
  assert.deepEqual(await profile.json(), { pvpAllowed: true });
  const mismatch = await request(ticketsPath, {
    method: "POST", data: { ...body, compat: compat.replace(rulesHash, "d".repeat(64)) }, headers: build
  });
  assert.equal(mismatch.status, 426);

  const response = await request(ticketsPath, { method: "POST", data: body, headers: build });
  assert.equal(response.status, 200);
  const ticket = await response.json();
  assert.equal(ticket.relayUrl, "wss://test-relay.example/v1/pvp");
  assert.equal(ticket.expiresInMs, 120_000);
  const { payload } = await jwtVerify(ticket.ticket, verifyingKey, {
    issuer: "elevenward-api", audience: "elevenward-rt:sfo", algorithms: ["EdDSA"]
  });
  assert.equal(payload.generatedOnly, true);
  assert.equal(payload.pid, profileIds[0]);
  assert.equal(payload.inv, inviteId);
  assert.equal(payload.generated, "Amber Falcon 04812");
  assert.equal(payload.dn, payload.generated);
  assert(!JSON.stringify(payload).includes(accountIds[0]));
  assert.equal(payload.ageBand, undefined);
});

test("A-11 account ticket limits remain distinct on the same IP after the legacy IP limit", async (t) => {
  const { request, accountTokens } = await fixture(t);
  const legacyPath = "/v1/elevenward/health";
  for (let index = 0; index < 301; index++) {
    const response = await request(legacyPath);
    assert.equal(response.status, index === 300 ? 429 : 200);
    await response.arrayBuffer();
  }
  const firstAccount = await Promise.all(Array.from({ length: 30 }, () =>
    request(ticketsPath, { method: "POST", data: body })));
  assert(firstAccount.every((response) => response.status === 200));
  const limited = await request(ticketsPath, { method: "POST", data: body });
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).error, "rate_limited");
  assert.equal((await request(ticketsPath, { method: "POST", data: body, token: accountTokens[1] })).status, 200);
});

test("kill switches fail closed while the relay can report an existing match", async (t) => {
  const { request, relayToken, calls } = await fixture(t, { env: { ELEVENWARD_PVP_MODE: "ranked" } });
  assert.equal((await request(ticketsPath, { method: "POST", data: body })).status, 503);
  assert.equal((await request(relayPath + "/relay-config?region=sfo")).status, 401);
  const config = await request(relayPath + "/relay-config?region=sfo", { token: relayToken });
  assert.equal((await config.json()).mode, "off");
  assert.equal((await request(relayPath + "/matches", { method: "POST", data: pair, token: relayToken })).status, 503);
  const accepted = await request(relayPath + `/matches/${matchId}/relay-report`, {
    method: "POST", data: { ...relayReport, homeEpoch: 0, awayEpoch: 0 }, token: relayToken
  });
  assert.equal(accepted.status, 202);
  assert.equal(calls.at(-1)[0], "relayReport");
});

test("relay verifies health and match capacity on ticket issuance", async (t) => {
  const { request } = await fixture(t, {
    env: { ELEVENWARD_PVP_MAX_MATCHES: "1" },
    fetchRelay: async (url) => {
      assert.equal(url, "https://test-relay.example/healthz");
      return Response.json({ ok: true, protocol: 1, draining: false, matches: 1 });
    }
  });
  const busy = await request(ticketsPath, { method: "POST", data: body });
  assert.equal(busy.status, 503);
  assert.deepEqual(await busy.json(), { error: "pvp_busy" });
});

test("relay endpoints pass canonical pair, checkpoint, and recovery data", async (t) => {
  const { request, relayToken, calls } = await fixture(t);
  const token = relayToken;
  const matchUrl = relayPath + `/matches/${matchId}`;
  const placed = await request(relayPath + "/matches", { method: "POST", data: pair, token });
  assert.equal(placed.status, 201);
  assert.equal((await placed.json()).matchId, matchId);
  assert.deepEqual(calls.at(-1), ["pair", { ...pair, maximumMatches: 100 }]);

  const state = await request(matchUrl + "/relay-state", { token });
  const stateBody = await state.json();
  assert.equal(stateBody.status, "live");
  assert.equal(stateBody.matchStatus, undefined);
  assert.equal(stateBody.awayEpoch, 2);

  const start = await request(matchUrl + "/started", {
    method: "POST", data: { hostSeat: "home", homeEpoch: 1, awayEpoch: 2 }, token
  });
  assert.equal(start.status, 204);
  assert.deepEqual(calls.at(-1), ["start", matchId, "home", { homeEpoch: 1, awayEpoch: 2 }]);

  const checkpoint = { eventSeq: 1, eventHash, homeScore: 2, awayScore: 1, simTimeMs: 4000, integrityFlags: [] };
  const checkpointSaved = await request(matchUrl + "/checkpoint", {
    method: "POST", data: { ...checkpoint, homeEpoch: 1, awayEpoch: 2 }, token
  });
  assert.equal(checkpointSaved.status, 204);
  assert.deepEqual(calls.at(-1), ["checkpoint", matchId, checkpoint, { homeEpoch: 1, awayEpoch: 2 }]);

  const resume = { requestId, seat: "away", pid: profileIds[1], epoch: 2 };
  const resumed = await request(matchUrl + "/relay-resume", { method: "POST", data: resume, token });
  assert.deepEqual(await resumed.json(), { epoch: 3 });
  assert.deepEqual(calls.at(-1), ["resume", matchId, resume]);
});

test("PvP staff requests reuse hashed actor audit and require staff auth", async (t) => {
  const { request, adminToken, calls } = await fixture(t);
  const base = "/v1/elevenward/admin/pvp";
  assert.equal((await request(base + "/overview")).status, 401);
  assert.equal((await request(base + "/overview", { token: adminToken })).status, 200);
  assert.equal((await request(base + "/reports?status=open", { token: adminToken })).status, 200);
  const sanction = await request(base + "/sanctions", {
    method: "POST", token: adminToken,
    data: { reportedProfileId: profileIds[0], kind: "online_ban", reason: "unsporting" }
  });
  assert.equal(sanction.status, 201);
  const audits = calls.filter(([type]) => type === "audit").map(([, audit]) => audit);
  assert.deepEqual(audits.map((audit) => audit.action), [
    "pvp_overview_read", "pvp_reports_read", "pvp_sanction_requested", "pvp_sanction_created"
  ]);
  assert(audits.every((audit) => audit.resourceType === "pvp" && /^[a-f0-9]{64}$/.test(audit.actorHash)));
});
