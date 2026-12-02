import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { once } from "node:events";
import test from "node:test";
import pg from "pg";
import { createElevenwardPvpDatabase } from "../src/elevenwardPvpDatabase.js";

const testUrl = process.env.TASK_TEST_DATABASE_URL;
const minute = 60_000;
const day = 24 * 60 * minute;
const zeroEpochs = { homeEpoch: 0, awayEpoch: 0 };
const hash = (value) => createHash("sha256").update(value).digest("hex");
const rules = { protocol: 1, squad: { outfield: 75, finishing: 80, defending: 80, goalkeeper: 75 } };
const rulesHash = hash(JSON.stringify(rules));
const otherRulesHash = hash("alternate test rules");
const compat = ["1", "test", rulesHash, "test", hash("animator test")].join("|");

test("Elevenward PvP on disposable PostgreSQL", { skip: !testUrl }, async (t) => {
  const connection = new URL(testUrl);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(connection.hostname));
  assert.match(connection.pathname, /^\/elevenward_(?:ci|pvp_[a-z0-9_]+_test)$/);
  assert.equal(connection.search, "");
  assert.equal(connection.hash, "");
  const pool = new pg.Pool({ connectionString: testUrl, connectionTimeoutMillis: 2_000, max: 20 });
  await pool.query("SELECT 1 FROM elevenward.pvp_matches LIMIT 0");

  const start = Date.UTC(2040, 0, 1);
  const end = start + 10 * day;
  let clock = start;
  let activePool = pool;
  const database = createElevenwardPvpDatabase(() => activePool, { now: () => clock });
  const seasonIds = ["pvp-test-" + randomUUID(), "pvp-test-" + randomUUID()];
  const [seasonId, nextSeasonId] = seasonIds;
  const accountIds = [];
  const createdReports = [];
  t.after(async () => {
    try {
      await pool.query("DELETE FROM elevenward.pvp_reports WHERE id=ANY($1::uuid[])", [createdReports]);
      await pool.query("DELETE FROM elevenward.pvp_matches WHERE season_id=ANY($1::text[])", [seasonIds]);
      await pool.query("DELETE FROM elevenward.pvp_ratings WHERE season_id=ANY($1::text[])", [seasonIds]);
      await pool.query("DELETE FROM elevenward.pvp_seasons WHERE id=ANY($1::text[])", [seasonIds]);
      await pool.query("DELETE FROM elevenward.accounts WHERE id=ANY($1::uuid[])", [accountIds]);
    } finally {
      await pool.end();
    }
  });
  await pool.query(`
    INSERT INTO elevenward.pvp_seasons(id,starts_at,ends_at,online_rules,rules_hash,status)
    VALUES($1,$2,$3,$4,$5,'active'),($6,$3,$7,$4,$8,'active')`,
  [seasonId, new Date(start), new Date(end), JSON.stringify(rules), rulesHash, nextSeasonId, new Date(end + day), otherRulesHash]);

  async function account(ageBand = "18plus") {
    const { rows: [user] } = await pool.query(
      `INSERT INTO elevenward.accounts(alias,public_username)
       VALUES($1,'Existing Free Text') RETURNING id,public_profile_id AS pid`,
      ["Synthetic PvP " + randomUUID()],
    );
    accountIds.push(user.id);
    assert.deepEqual(await database.setProfile(user.id, ageBand), { status: 200, pvpAllowed: ageBand !== "unknown" });
    return user;
  }

  function pair(a, b, options = {}) {
    return {
      a: { pid: a.pid, jti: randomUUID() },
      b: { pid: b.pid, jti: randomUUID() },
      hostPid: a.pid,
      mode: "quick",
      region: "us-west",
      compat,
      requestId: randomUUID(),
      maximumMatches: 1000,
      ...options,
    };
  }

  function relayReport(overrides = {}) {
    return {
      homeScore: 2,
      awayScore: 1,
      eventHash: hash("observed events"),
      endReason: "fulltime",
      connectionLog: { home: [], away: [] },
      integrityFlags: [],
      ...overrides,
    };
  }

  function clientReport(seat, report = relayReport()) {
    const { homeScore, awayScore, eventHash, endReason } = report;
    return { seat, homeScore, awayScore, eventHash, endReason, connectionLog: [] };
  }

  async function play(a, b, options) {
    const match = await database.createMatch(pair(a, b, options));
    assert.equal(match.status, 201, JSON.stringify(match));
    assert.deepEqual(await database.startMatch(match.matchId, match.hostSeat, zeroEpochs), { status: 200, matchStatus: "live" });
    return match;
  }

  function queue(accountId, mode = "quick", options = {}) {
    return database.queueContext({ accountId, mode, region: "us-west", compat, maximumMatches: 1000, ...options });
  }

  await t.test("A-2 and A-3: simultaneous pairing and 20 finalizers award each account once", async () => {
    const [a, b, c] = await Promise.all([account("under13"), account(), account()]);
    const context = await queue(a.id);
    assert.equal(context.status, 200);
    assert.equal(context.ageBand, "under13");
    assert.match(context.dn, /^[A-Z][a-z]+ [A-Z][a-z]+ [0-9]{3}$/);
    assert.equal((await database.status(a.id)).tier, null);

    const attempts = [pair(a, b), pair(a, c)];
    const pairings = await Promise.all(attempts.map((attempt) => database.createMatch(attempt)));
    assert.deepEqual(pairings.map((result) => result.status).sort(), [201, 409]);
    const winnerIndex = pairings.findIndex((result) => result.status === 201);
    const match = pairings[winnerIndex];
    const opponent = winnerIndex === 0 ? b : c;
    assert.deepEqual(await queue(a.id), { status: 409, error: "already_in_match", matchId: match.matchId });
    const retry = await database.createMatch(attempts[winnerIndex]);
    assert.equal(retry.status, 200);
    assert.equal(retry.matchId, match.matchId);

    await database.startMatch(match.matchId, match.hostSeat, zeroEpochs);
    await database.submitClientReport({ accountId: a.id, matchId: match.matchId, report: clientReport(match.hostSeat) });
    const finalizations = await Promise.all(Array.from({ length: 20 }, () =>
      database.submitRelayReport(match.matchId, relayReport(), zeroEpochs)));
    assert.ok(finalizations.every((value) => value.status === 202));
    const ratings = await pool.query(
      `SELECT r.account_id,r.games,r.wins,r.losses
       FROM elevenward.pvp_rating_changes c JOIN elevenward.pvp_ratings r USING (account_id,pool)
       WHERE c.match_id=$1 AND r.season_id=$2`,
      [match.matchId, seasonId],
    );
    assert.deepEqual(new Set(ratings.rows.map((row) => row.account_id)), new Set([a.id, opponent.id]));
    assert.ok(ratings.rows.every((row) => row.games === 1));
    assert.equal(ratings.rows.reduce((n, row) => n + row.wins, 0), 1);
    assert.equal(ratings.rows.reduce((n, row) => n + row.losses, 0), 1);
    assert.equal((await database.getMatch(a.id, match.matchId)).match.status, "finalized");
    assert.equal((await database.getMatch((winnerIndex === 0 ? c : b).id, match.matchId)).status, 404);
    assert.equal((await database.history(a.id, 20)).matches[0].ratingChange, null);
    assert.equal((await queue(a.id)).recent[0], hash(opponent.pid).slice(0, 32));
    const replay = await database.createMatch({ ...attempts[winnerIndex], requestId: randomUUID() });
    assert.deepEqual(replay, { status: 409, error: "ticket_replayed" });
  });

  await t.test("A-4: report retries, durable checkpoint, resume fencing and mismatch void", async () => {
    const [a, b] = await Promise.all([account(), account()]);
    const match = await play(a, b, { mode: "ranked" });
    const { matchId, hostSeat } = match;
    const missing = { ...relayReport(), eventHash: hash("different event chain") };
    const startCheckpoint = {
      eventSeq: 10, eventHash: relayReport().eventHash, homeScore: 2, awayScore: 1, simTimeMs: 70_000, integrityFlags: [],
    };
    assert.equal((await database.checkpointMatch(matchId, startCheckpoint, zeroEpochs)).status, 204);
    assert.equal((await database.checkpointMatch(matchId, { ...startCheckpoint, eventHash: missing.eventHash }, zeroEpochs)).status, 409);
    assert.deepEqual((await database.recoverMatch(matchId)).checkpoint, startCheckpoint);
    assert.equal((await database.checkpointMatch(matchId, { ...startCheckpoint, fullTime: true }, zeroEpochs)).status, 204);
    assert.equal((await database.checkpointMatch(matchId, { ...startCheckpoint, simTimeMs: 70_001 }, zeroEpochs)).status, 204);
    assert.equal((await database.recoverMatch(matchId)).checkpoint.fullTime, true);
    const resume = { pid: a.pid, seat: hostSeat, epoch: 0, requestId: randomUUID() };
    const simultaneous = await Promise.all([
      database.resumeMatch(matchId, resume), database.resumeMatch(matchId, { ...resume, requestId: randomUUID() }),
    ]);
    assert.deepEqual(simultaneous.map((result) => result.status).sort(), [200, 409]);
    const state = await database.recoverMatch(matchId);
    const epochs = { homeEpoch: state.homeEpoch, awayEpoch: state.awayEpoch };
    assert.equal(epochs[hostSeat + "Epoch"], 1);
    assert.equal((await database.resumeMatch(matchId, { ...resume, pid: b.pid })).status, 403);
    assert.equal((await database.submitRelayReport(matchId, relayReport(), zeroEpochs)).error, "relay_epoch_conflict");
    assert.equal((await database.checkpointMatch(matchId, startCheckpoint, zeroEpochs)).error, "relay_epoch_conflict");

    const first = clientReport(hostSeat, missing);
    assert.equal((await database.submitClientReport({ accountId: a.id, matchId, report: first })).status, 202);
    assert.equal((await database.submitClientReport({
      accountId: a.id, matchId,
      report: { endReason: first.endReason, eventHash: first.eventHash, connectionLog: [], awayScore: 1, homeScore: 2, seat: hostSeat },
    })).status, 202);
    assert.equal((await database.submitClientReport({ accountId: a.id, matchId, report: clientReport(hostSeat) })).status, 409);
    assert.equal((await database.submitRelayReport(matchId, relayReport(), epochs)).status, 202);
    assert.equal((await database.getMatch(a.id, matchId)).match.status, "void");
    const { rows: [matchRow] } = await pool.query("SELECT integrity_flags FROM elevenward.pvp_matches WHERE id=$1", [matchId]);
    assert.deepEqual(matchRow.integrity_flags, ["host_report_mismatch"]);
  });

  await t.test("a relay report seals recovery and finalizes after the client-report grace", async () => {
    const [a, b] = await Promise.all([account(), account()]);
    const { matchId, hostSeat } = await play(a, b);
    const report = relayReport();
    assert.equal((await database.submitRelayReport(matchId, report, zeroEpochs)).status, 202);
    assert.equal((await database.getMatch(a.id, matchId)).match.status, "live");
    assert.equal((await database.recoverMatch(matchId)).error, "match_closed");
    assert.equal((await database.resumeMatch(
      matchId, { pid: a.pid, seat: hostSeat, epoch: 0, requestId: randomUUID() },
    )).error, "match_closed");
    clock += 5_001;
    assert.equal((await database.getMatch(a.id, matchId)).match.status, "finalized");
    assert.equal((await database.submitRelayReport(matchId, report, zeroEpochs)).status, 202);
    assert.equal((await database.submitRelayReport(matchId, { ...report, awayScore: 2 }, zeroEpochs)).status, 409);
  });

  await t.test("A-5: forfeits and rolling 24-hour cooldowns", async () => {
    const player = await account();
    for (const threshold of [2, 5, 15]) {
      const opponent = await account();
      const match = await play(player, opponent);
      const report = relayReport({ endReason: "forfeit_" + match.hostSeat, homeScore: 0, awayScore: 0, leaveKind: "left" });
      await database.submitClientReport({ accountId: player.id, matchId: match.matchId, report: clientReport(match.hostSeat, report) });
      await database.submitRelayReport(match.matchId, report, zeroEpochs);
      const verdict = (await database.getMatch(player.id, match.matchId)).match;
      assert.equal(verdict.status, "finalized");
      assert.equal(verdict.seat === "home" ? verdict.awayScore : verdict.homeScore, 3);
      assert.deepEqual(await queue(player.id), { status: 429, error: "cooldown", retryInMs: threshold * minute });
      clock += threshold * minute;
      assert.equal((await queue(player.id)).status, 200);
    }
    clock += day;
    const opponent = await account();
    const match = await play(player, opponent);
    const report = relayReport({ endReason: "forfeit_" + match.hostSeat, leaveKind: "timeout" });
    await database.submitClientReport({ accountId: player.id, matchId: match.matchId, report: clientReport(match.hostSeat, report) });
    await database.submitRelayReport(match.matchId, report, zeroEpochs);
    assert.equal((await queue(player.id)).retryInMs, 2 * minute);
  });

  await t.test("three load timeouts in 24 hours trigger a cooldown without awarding ratings", async () => {
    const [a, b] = await Promise.all([account(), account()]);
    for (let tryIndex = 0; tryIndex < 3; tryIndex += 1) {
      const match = await database.createMatch(pair(a, b));
      assert.equal(match.status, 201);
      const report = relayReport({ endReason: "no_start", unloadedSeat: match.hostSeat, homeScore: 0, awayScore: 0 });
      assert.equal((await database.submitRelayReport(match.matchId, report, zeroEpochs)).status, 202);
      const { match: verdict } = await database.getMatch(a.id, match.matchId);
      assert.equal(verdict.status, "void");
      assert.equal(verdict.ratingChange, null);
      assert.equal((await queue(a.id)).status, tryIndex < 2 ? 200 : 429);
    }
    const { rows } = await pool.query("SELECT kind FROM elevenward.pvp_leaves WHERE account_id=$1", [a.id]);
    assert.deepEqual(rows, [{ kind: "timeout" }]);
    assert.equal((await queue(b.id)).status, 200);
  });

  await t.test("A-6: friend invites, participant-only reports, blocks and no identity in history", async () => {
    const [a, b, c] = await Promise.all([account("under13"), account(), account()]);
    assert.equal((await database.createInvite(a.id, b.pid)).status, 404);
    await pool.query("INSERT INTO elevenward.friendships(requester_id,recipient_id,status) VALUES($1,$2,'accepted')", [a.id, b.id]);
    const invite = await database.createInvite(a.id, b.pid);
    assert.equal(invite.status, 201);
    assert.equal((await database.listInvites(b.id)).invites[0].direction, "incoming");
    assert.equal((await database.respondInvite(c.id, invite.inviteId, true)).status, 404);
    assert.equal((await database.respondInvite(b.id, invite.inviteId, true)).inviteStatus, "accepted");
    assert.equal((await queue(a.id, "friendly", { inviteId: invite.inviteId })).status, 200);

    const match = await play(a, b, { mode: "friendly", inviteId: invite.inviteId });
    assert.equal((await database.listInvites(b.id)).invites.length, 0);
    assert.equal((await database.reportOpponent(c.id, match.matchId, "other")).status, 404);
    const report = await database.reportOpponent(a.id, match.matchId, "unsporting");
    assert.equal(report.status, 201);
    createdReports.push(report.reportId);
    assert.equal((await database.reportOpponent(a.id, match.matchId, "other")).status, 409);
    const staff = await database.staffReports({ limit: 100, status: "open" });
    assert.equal(staff.reports.find((entry) => entry.reportId === report.reportId).reportedProfileId, b.pid);
    assert.equal((await database.blockOpponent(a.id, match.matchId)).status, 204);
    const relay = relayReport();
    await database.submitClientReport({ accountId: a.id, matchId: match.matchId, report: clientReport(match.hostSeat, relay) });
    await database.submitRelayReport(match.matchId, relay, zeroEpochs);
    assert.deepEqual((await queue(b.id)).blk, [hash(a.pid).slice(0, 32)]);
    const denied = await database.createMatch(pair(a, b));
    assert.deepEqual(denied, { status: 409, error: "blocked_pair" });
    assert.equal((await database.createInvite(b.id, a.pid)).status, 404);
    assert.equal((await database.createSanction({
      reportedProfileId: b.pid, kind: "online_ban", reason: "unsporting", actorHash: hash("synthetic test staff"),
    })).status, 201);
    assert.deepEqual(await queue(b.id), { status: 403, error: "not_eligible", reason: "sanction" });

    const before = (await database.getMatch(a.id, match.matchId)).match;
    assert.match(before.opponentName, /^[A-Z][a-z]+ [A-Z][a-z]+ [0-9]{3}$/);
    assert.ok(!JSON.stringify(before).includes(b.pid));
    await pool.query("DELETE FROM elevenward.accounts WHERE id=$1", [b.id]);
    assert.equal((await database.getMatch(a.id, match.matchId)).match.opponentName, "Deleted player");
    const remaining = await pool.query("SELECT 1 FROM elevenward.pvp_reports WHERE id=$1", [report.reportId]);
    assert.equal(remaining.rowCount, 0);
  });

  await t.test("A-7 and capacity: pin compatibility and guard the cross-instance cap", async () => {
    const [a, b, c, d] = await Promise.all([account(), account(), account(), account()]);
    const incompatible = compat.replace(rulesHash, otherRulesHash);
    assert.equal((await queue(a.id, "quick", { compat: incompatible })).status, 426);
    assert.equal((await database.createMatch(pair(a, b, { compat: incompatible }))).status, 426);
    const baseline = (await database.relayConfig()).activeMatches;
    const results = await Promise.all([
      database.createMatch(pair(a, b, { maximumMatches: baseline + 1 })),
      database.createMatch(pair(c, d, { maximumMatches: baseline + 1 })),
    ]);
    assert.deepEqual(results.map((result) => result.status).sort(), [201, 503]);
    const winner = results.find((value) => value.status === 201);
    assert.equal((await database.submitRelayReport(
      winner.matchId, relayReport({ endReason: "no_start", unloadedSeat: "away" }), zeroEpochs,
    )).status, 202);
  });

  await t.test("A-9: restart-safe reconciliation, casual reports, and ranked void", async () => {
    const [a, b, c, d, e, f] = await Promise.all(Array.from({ length: 6 }, () => account()));
    const stuck = await database.createMatch(pair(a, b));
    const casual = await play(c, d);
    const ranked = await play(e, f, { mode: "ranked" });
    for (const [one, two, match] of [[c, d, casual], [e, f, ranked]]) {
      await database.submitClientReport({ accountId: one.id, matchId: match.matchId, report: clientReport(match.hostSeat) });
      const guest = match.hostSeat === "home" ? "away" : "home";
      await database.submitClientReport({ accountId: two.id, matchId: match.matchId, report: clientReport(guest) });
    }
    clock += 31 * minute;
    const offline = createServer((socket) => socket.destroy());
    offline.listen(0, "127.0.0.1");
    await once(offline, "listening");
    const refusedPool = new pg.Pool({ host: "127.0.0.1", port: offline.address().port, connectionTimeoutMillis: 500 });
    try {
      activePool = refusedPool;
      await assert.rejects(database.reconcileStaleMatches(), /terminated|reset|timeout/i);
    } finally {
      activePool = pool;
      await refusedPool.end();
      await new Promise((resolve) => offline.close(resolve));
    }
    assert.equal(await database.reconcileStaleMatches(), 3);
    assert.equal(await database.reconcileStaleMatches(), 0);
    assert.equal((await database.getMatch(a.id, stuck.matchId)).match.endReason, "no_start");
    assert.equal((await database.getMatch(c.id, casual.matchId)).match.status, "finalized");
    assert.equal((await database.getMatch(e.id, ranked.matchId)).match.status, "void");
    assert.equal((await database.status(a.id)).activeMatchId, null);
  });

  await t.test("A-10: UTC season boundaries and the soft reset", async () => {
    const player = await account();
    await pool.query(
      "INSERT INTO elevenward.pvp_ratings(account_id,season_id,pool,rating,rd) VALUES($1,$2,'quick',1800,130)",
      [player.id, seasonId],
    );
    clock = start - 1;
    assert.equal((await database.status(player.id)).season, null);
    clock = start;
    assert.equal((await database.status(player.id)).season.id, seasonId);
    assert.equal((await queue(player.id)).mmr, 1800);
    clock = end - 1;
    assert.equal((await database.status(player.id)).season.id, seasonId);
    clock = end;
    assert.equal((await database.status(player.id)).season.id, nextSeasonId);
    assert.equal((await queue(player.id)).status, 426);
    assert.equal((await queue(player.id, "quick", { compat: compat.replace(rulesHash, otherRulesHash) })).mmr, 1650);
    clock = end + day;
    assert.equal((await database.status(player.id)).season, null);
  });

  await t.test("retention purges report details after their lifetime and preserves results", async () => {
    clock = end + 400 * day;
    await database.purgeExpiredData();
    const { rows: [retained] } = await pool.query(
      `SELECT count(*)::int as matches,
        (SELECT count(*)::int FROM elevenward.pvp_match_reports r JOIN elevenward.pvp_matches m ON m.id=r.match_id
         WHERE m.season_id=ANY($1::text[])) AS reports,
        (SELECT count(*)::int FROM elevenward.pvp_leaves WHERE account_id=ANY($2::uuid[])) AS leaves
        FROM elevenward.pvp_matches WHERE season_id=ANY($1::text[])`,
      [seasonIds, accountIds],
    );
    assert.ok(retained.matches > 0);
    assert.equal(retained.reports, 0);
    assert.equal(retained.leaves, 0);
  });
});
