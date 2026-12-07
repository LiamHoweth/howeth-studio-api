import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { createApp } from "../src/app.js";
import { createElevenwardDatabase } from "../src/elevenwardDatabase.js";
import { createApiClient } from "../realtime/src/apiClient.js";
import { createRelayServer } from "../realtime/src/server.js";
import {
  COMPAT, DEVICE, REGION, RULES, RULES_HASH, fixtureKeys, hello, input,
  listen, loadPair, openPeer, snapshot
} from "../realtime/tools/fixture.mjs";
import test from "node:test";

const url = process.env.TASK_TEST_DATABASE_URL;

async function waitForMatch(read) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const result = await read();
    if (result.status === "finalized" || result.status === "void") return result;
    await delay(100);
  }
  throw new Error("Match did not finalize");
}

test("a friend challenge uses real account sessions, tickets, relay traffic and SQL results", {
  skip: !url && "Requires a disposable, migrated PostgreSQL database",
  timeout: 30_000
}, async (t) => {
  const target = new URL(url);
  assert.ok(["localhost", "127.0.0.1"].includes(target.hostname));
  assert.match(target.pathname, /^\/(elevenward_ci|elevenward_pvp_\w+_test)$/);

  const pool = new pg.Pool({ connectionString: url });
  const database = createElevenwardDatabase(url);
  const seasonId = `integration-${randomUUID()}`;
  const seats = [];
  const peers = [];
  let relay;
  let app;
  const http = createServer((req, res) => app ? app(req, res) : res.writeHead(503).end());

  t.after(async () => {
    for (const peer of peers) peer.socket.terminate();
    await relay?.close();
    await new Promise((resolve) => http.close(resolve));
    try {
      await pool.query("DELETE FROM elevenward.pvp_matches WHERE season_id=$1", [seasonId]);
      await pool.query("DELETE FROM elevenward.pvp_seasons WHERE id=$1", [seasonId]);
      await pool.query("DELETE FROM elevenward.accounts WHERE id=ANY($1::uuid[])", [seats.map(({ account }) => account.id)]);
    } finally {
      await Promise.all([database.close(), pool.end()]);
    }
  });

  for (const ageBand of ["under13", "18plus"]) {
    const token = randomBytes(32).toString("hex");
    const account = await database.createAccountSession({
      identity: { provider: "apple", subject: randomUUID(), email: null, refreshTokenCiphertext: null },
      tokenHash: createHash("sha256").update(token).digest("hex"),
      expiresAt: new Date(Date.now() + 600_000)
    });
    seats.push({ token, account, ageBand });
  }
  await pool.query("UPDATE elevenward.accounts SET public_username=$2 WHERE id=$1", [seats[1].account.id, "AdultAlias"]);
  await pool.query(`INSERT INTO elevenward.friendships(requester_id,recipient_id,status) VALUES($1,$2,'accepted')`,
    seats.map(({ account }) => account.id));
  await pool.query(`INSERT INTO elevenward.pvp_seasons (id,starts_at,ends_at,online_rules,rules_hash,status)
    VALUES ($1,now()-interval '1 day',now()+interval '1 day',$2,$3,'active')`, [seasonId, RULES, RULES_HASH]);

  const origin = `http://127.0.0.1:${await listen(http)}`;
  const { privateKey, publicKey } = fixtureKeys();
  const serviceToken = randomBytes(32).toString("hex");
  relay = createRelayServer({
    region: REGION, publicKey, resumeSecret: randomBytes(32).toString("hex"), allowLoopback: true,
    api: createApiClient({ origin, token: serviceToken, allowLoopback: true }),
    timings: { queueTickMs: 25 }
  });
  const relayPort = await listen(relay.http);
  const relayUrl = `wss://localhost:${relayPort}/v1/pvp`;
  const env = {
    ELEVENWARD_PVP_TICKET_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }),
    ELEVENWARD_RELAY_SERVICE_TOKEN: serviceToken,
    ELEVENWARD_PVP_REGIONS: JSON.stringify({ [REGION]: relayUrl }),
    ELEVENWARD_PVP_MODE: "friends",
    ELEVENWARD_PVP_MAX_MATCHES: "10"
  };
  const serve = (mode) => createApp({
    elevenwardDatabase: database,
    env: { ...env, ELEVENWARD_PVP_MODE: mode },
    // Production uses the HTTPS edge. Exercise the relay's actual health server
    // over loopback here without introducing a test CA or a remote dependency.
    elevenwardRelayFetch: (address, options) => {
      assert.equal(address, `https://localhost:${relayPort}/healthz`);
      return fetch(`http://127.0.0.1:${relayPort}/healthz`, options);
    }
  });
  app = serve("friends");

  async function send(index, method, path, body, expected = 200, headers = {}) {
    const response = await fetch(`${origin}/v1/elevenward/pvp${path}`, {
      method,
      headers: { ...headers, authorization: `Bearer ${seats[index].token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const result = response.status === 204 ? null : await response.json();
    assert.equal(response.status, expected, `${method} ${path}: ${result?.error ?? "unexpected status"}`);
    return result;
  }

  for (const [index, seat] of seats.entries()) {
    const profile = await send(index, "PUT", "/profile", { ageBand: seat.ageBand });
    assert.equal(profile.pvpAllowed, true);
  }
  const status = await send(0, "GET", "/status");
  assert.equal(status.mode, "friends");
  assert.equal(status.protocol, 1);
  const { inviteId } = await send(0, "POST", "/invites", { friendProfileId: seats[1].account.public_profile_id }, 201);
  await send(1, "POST", `/invites/${inviteId}/respond`, { accept: true });
  const queueRequest = { mode: "friendly", inviteId, compat: COMPAT, regionRtts: { [REGION]: 15 } };

  for (const index of [0, 1]) {
    const { ticket, relayUrl: endpoint } = await send(index, "POST", "/queue-tickets", queueRequest);
    assert.equal(endpoint, relayUrl);
    const peer = await openPeer(`ws://127.0.0.1:${relayPort}/v1/pvp`);
    peers.push(peer);
    hello(peer, { ticket }, index === 0 ? DEVICE : { ...DEVICE, performance: 0 });
  }

  const { assignments, host, guest, hostIndex } = await loadPair(...peers);
  const { matchId } = assignments[0];
  assert.equal(assignments[1].matchId, matchId);
  assert.notEqual(assignments[0].opponentName, "AdultAlias", "a child sees the generated name");
  assert.equal((await send(0, "GET", `/matches/${matchId}`)).status, "live");
  assert.equal((await send(0, "POST", "/queue-tickets", queueRequest, 409)).matchId, matchId);

  const frame = snapshot({ keyframe: true, actors: 2 });
  const received = guest.binary((payload) => payload[0] === 0x20);
  host.send(frame);
  assert.deepEqual(await received, frame);
  const move = input();
  const applied = host.binary((payload) => payload[0] === 0x10);
  guest.send(move);
  assert.deepEqual(await applied, move);

  const ended = host.wait("match.end");
  guest.send({ type: "leave" });
  const { homeScore, awayScore, eventHash, endReason } = await ended;
  const seat = assignments[hostIndex].seat;
  const report = { seat, homeScore, awayScore, eventHash, endReason };
  const reportHeaders = { "idempotency-key": `${matchId}:${seat}` };
  await send(hostIndex, "POST", `/matches/${matchId}/reports`, report, 202, reportHeaders);
  await send(hostIndex, "POST", `/matches/${matchId}/reports`, report, 202, reportHeaders);
  const result = await waitForMatch(() => send(0, "GET", `/matches/${matchId}`));
  assert.equal(result.status, "finalized");
  const guestSeat = assignments[peers.indexOf(guest)].seat;
  assert.equal(result.endReason, `forfeit_${guestSeat}`);
  assert.equal(result.outcome, guestSeat === "home" ? "away" : "home");
  assert.equal((await pool.query("SELECT 1 FROM elevenward.pvp_active WHERE match_id=$1", [matchId])).rowCount, 0);

  app = serve("off");
  assert.equal((await send(0, "GET", "/status")).mode, "off");
  assert.equal((await send(0, "POST", "/queue-tickets", queueRequest, 503)).error, "pvp_unavailable");
});
