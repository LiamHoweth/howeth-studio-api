import { createHash, randomInt } from "node:crypto";
import { INITIAL_PVP_RATING, pvpRankedTier, resetPvpRating, updatePvpRating } from "./pvpRating.js";

const minute = 60_000;
const twentyFourHours = 24 * 60 * minute;
const inviteLifetime = 5 * minute;
const reportGrace = 5_000;
const relayGrace = 10 * minute;
const staleMatchAge = 30 * minute;
const reportLifetime = 90 * twentyFourHours;
const cooldowns = [2 * minute, 5 * minute, 15 * minute];
const terminal = new Set(["finalized", "void"]);
const colors = ["Blue", "Gold", "Green", "Jade", "Orange", "Red", "Silver", "Violet"];
const animals = ["Badger", "Crane", "Falcon", "Fox", "Lynx", "Otter", "Panda", "Stag", "Wolf"];

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const hashPid = (pid) => sha256(pid).slice(0, 32);
const json = (value) => JSON.stringify(value);
const error = (status, code, details) => ({ status, error: code, ...details });
const notFound = () => error(404, "not_found");
const unavailable = () => error(503, "pvp_unavailable");
const timestamp = (value) => value == null ? null : new Date(value).toISOString();

function generatedName() {
  return colors[randomInt(colors.length)] + " " + animals[randomInt(animals.length)] + " " + randomInt(100, 1000);
}

function canonicalJson(value) {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().map((key) => json(key) + ":" + canonicalJson(value[key])).join(",") + "}";
  }
  return json(value);
}

function seasonView(row) {
  return row ? { id: row.id, startsAt: timestamp(row.starts_at), endsAt: timestamp(row.ends_at), rulesHash: row.rules_hash } : null;
}

async function activeSeason(client, time) {
  const { rows } = await client.query(
    `SELECT * FROM elevenward.pvp_seasons
       WHERE status='active' AND starts_at<=$1 AND ends_at>$1
       ORDER BY starts_at DESC,id LIMIT 1`,
    [time],
  );
  return rows[0];
}

async function activeCount(client) {
  const { rows } = await client.query(
    "SELECT count(*)::int AS matches FROM elevenward.pvp_matches WHERE status IN ('starting','live')",
  );
  return rows[0].matches;
}

async function lockAccounts(client, accountIds) {
  const { rows } = await client.query(
    "SELECT id,public_profile_id FROM elevenward.accounts WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE",
    [accountIds],
  );
  return rows;
}

async function accountByPid(client, pid) {
  const { rows } = await client.query("SELECT id FROM elevenward.accounts WHERE public_profile_id=$1", [pid]);
  return rows[0]?.id;
}

async function profile(client, accountId, time) {
  const { rows } = await client.query(
    `SELECT a.public_profile_id,p.age_band,p.pvp_allowed,p.cooldown_until,p.generated_name,
       EXISTS (SELECT 1 FROM elevenward.pvp_sanctions s
         WHERE s.account_id=a.id AND s.starts_at<=$2 AND (s.ends_at IS NULL OR s.ends_at>$2)
         AND s.kind='online_ban') AS banned,
       EXISTS (SELECT 1 FROM elevenward.pvp_sanctions s
         WHERE s.account_id=a.id AND s.starts_at<=$2 AND (s.ends_at IS NULL OR s.ends_at>$2)
         AND s.kind='ranked_ban') AS ranked_banned,
       (SELECT match_id FROM elevenward.pvp_active WHERE account_id=a.id) AS active_match_id
     FROM elevenward.accounts a LEFT JOIN elevenward.pvp_profiles p ON p.account_id=a.id
     WHERE a.id=$1`,
    [accountId, time],
  );
  return rows[0];
}

function ineligible(row, mode, time) {
  if (!row) return notFound();
  if (row.banned || (mode === "ranked" && row.ranked_banned)) return error(403, "not_eligible", { reason: "sanction" });
  if (!row.pvp_allowed || row.age_band === "unknown") return error(403, "not_eligible", { reason: "age_band" });
  if (row.active_match_id) return error(409, "already_in_match", { matchId: row.active_match_id });
  if (mode !== "friendly" && row.cooldown_until > time) {
    return error(429, "cooldown", { retryInMs: row.cooldown_until - time });
  }
  return null;
}

async function areBlocked(client, a, b) {
  const result = await client.query(
    `SELECT 1 FROM elevenward.friend_blocks
     WHERE (account_id=$1 AND blocked_account_id=$2) OR (account_id=$2 AND blocked_account_id=$1)`,
    [a, b],
  );
  return result.rowCount > 0;
}

async function areFriends(client, a, b) {
  if (await areBlocked(client, a, b)) return false;
  const result = await client.query(
    `SELECT 1 FROM elevenward.friendships WHERE status='accepted'
       AND ((requester_id=$1 AND recipient_id=$2) OR (requester_id=$2 AND recipient_id=$1))`,
    [a, b],
  );
  return result.rowCount > 0;
}

async function lookupUsableInvite(client, id, accountId, time) {
  if (!id) return null;
  const { rows } = await client.query(
    `SELECT i.* FROM elevenward.pvp_invites i
     WHERE i.id=$1 AND i.expires_at>$3 AND i.status='accepted'
       AND (i.from_account_id=$2 OR i.to_account_id=$2)
       AND NOT EXISTS (SELECT 1 FROM elevenward.pvp_matches WHERE invite_id=i.id)`,
    [id, accountId, time],
  );
  const invite = rows[0];
  if (invite && await areFriends(client, invite.from_account_id, invite.to_account_id)) return invite;
  return null;
}

async function getRating(client, accountId, season, pool) {
  const { rows } = await client.query(
    `SELECT r.rating,r.rd,r.volatility,r.season_id
       FROM elevenward.pvp_ratings r JOIN elevenward.pvp_seasons s ON s.id=r.season_id
       WHERE r.account_id=$1 AND r.pool=$2 AND (s.starts_at<$3 OR s.id=$4)
       ORDER BY (r.season_id=$4) DESC,s.starts_at DESC,s.id LIMIT 1`,
    [accountId, pool, season.starts_at, season.id],
  );
  const previous = rows[0];
  if (!previous) return INITIAL_PVP_RATING;
  const { rating, rd, volatility } = previous;
  return previous.season_id === season.id ? { rating, rd, volatility } : resetPvpRating(previous);
}

async function recentQuickOpponents(client, accountId) {
  const { rows } = await client.query(
    `SELECT CASE WHEN home_account_id=$1 THEN away_account_id ELSE home_account_id END AS account_id
       FROM elevenward.pvp_matches
       WHERE mode='quick' AND status='finalized' AND (home_account_id=$1 OR away_account_id=$1)
       ORDER BY created_at DESC,id DESC LIMIT 3`,
    [accountId],
  );
  return rows.map((row) => row.account_id).filter(Boolean);
}

const selectRelayMatch = `
  SELECT m.*,h.public_profile_id AS home_pid,a.public_profile_id AS away_pid,
         he.resume_epoch AS home_epoch,ae.resume_epoch AS away_epoch,
         EXISTS (SELECT 1 FROM elevenward.pvp_match_reports r WHERE r.match_id=m.id AND r.reporter='relay') AS reported
  FROM elevenward.pvp_matches m
  LEFT JOIN elevenward.accounts h ON h.id=m.home_account_id
  LEFT JOIN elevenward.accounts a ON a.id=m.away_account_id
  LEFT JOIN elevenward.pvp_active he ON he.match_id=m.id AND he.account_id=m.home_account_id
  LEFT JOIN elevenward.pvp_active ae ON ae.match_id=m.id AND ae.account_id=m.away_account_id`;

function relayMatch(row) {
  return {
    matchId: row.id,
    mode: row.mode,
    region: row.region,
    compat: row.compat_key,
    seed: Number(row.seed),
    onlineRules: row.online_rules,
    rulesHash: row.rules_hash,
    homePid: row.home_pid,
    awayPid: row.away_pid,
    homeEpoch: row.home_epoch ?? 0,
    awayEpoch: row.away_epoch ?? 0,
    hostSeat: row.host_seat,
    hostPid: { home: row.home_pid, away: row.away_pid }[row.host_seat] ?? null,
    matchStatus: row.status,
    createdAt: timestamp(row.created_at),
    startedAt: timestamp(row.started_at),
    inviteId: row.invite_id,
    checkpoint: row.observer_checkpoint,
  };
}

async function lockedMatch(client, matchId) {
  const found = await client.query(
    "SELECT home_account_id,away_account_id FROM elevenward.pvp_matches WHERE id=$1",
    [matchId],
  );
  if (!found.rowCount) return null;
  // Follow the account->match order used when deleting an account (SET NULL)
  // to avoid holding a match row while waiting for its account's FK lock.
  const ids = Object.values(found.rows[0]).filter(Boolean);
  if (ids.length) await lockAccounts(client, ids);
  const { rows } = await client.query("SELECT * FROM elevenward.pvp_matches WHERE id=$1 FOR UPDATE", [matchId]);
  return rows[0];
}

async function currentEpochs(client, matchId, epochs) {
  // The caller holds the match row until commit. Resume uses the same row
  // lock, so it cannot race between this comparison and the observer write.
  if (!epochs) return false;
  const { rows: [match] } = await client.query(
    `SELECT he.resume_epoch AS home_epoch,ae.resume_epoch AS away_epoch
       FROM elevenward.pvp_matches m
       JOIN elevenward.pvp_active he ON he.match_id=m.id AND he.account_id=m.home_account_id
       JOIN elevenward.pvp_active ae ON ae.match_id=m.id AND ae.account_id=m.away_account_id
      WHERE m.id=$1`,
    [matchId],
  );
  return match?.home_epoch === epochs.homeEpoch && match?.away_epoch === epochs.awayEpoch;
}

async function hasRelayReport(client, matchId) {
  const result = await client.query(
    "SELECT 1 FROM elevenward.pvp_match_reports WHERE match_id=$1 AND reporter='relay'",
    [matchId],
  );
  return result.rowCount > 0;
}

function seatFor(match, accountId) {
  if (match?.home_account_id === accountId) return "home";
  if (match?.away_account_id === accountId) return "away";
  return null;
}

function opponentFor(match, seat) {
  return seat === "home" ? match.away_account_id : match.home_account_id;
}

async function viewMatches(client, accountId, matchId, limit) {
  const { rows } = await client.query(
    `SELECT m.*,p.generated_name,r.before,r.after,r.pool
       FROM elevenward.pvp_matches m
       LEFT JOIN elevenward.pvp_profiles p ON p.account_id=(
         CASE WHEN m.home_account_id=$1 THEN m.away_account_id ELSE m.home_account_id END)
       LEFT JOIN elevenward.pvp_rating_changes r ON r.match_id=m.id AND r.account_id=$1
       WHERE (m.home_account_id=$1 OR m.away_account_id=$1) AND ($2::uuid IS NULL OR m.id=$2)
       ORDER BY m.created_at DESC,m.id DESC LIMIT $3`,
    [accountId, matchId, limit],
  );
  const { rows: [ownerProfile] } = await client.query(
    "SELECT age_band FROM elevenward.pvp_profiles WHERE account_id=$1",
    [accountId],
  );
  return rows.map((row) => {
    const seat = seatFor(row, accountId);
    const ranked = row.pool === "ranked" && ownerProfile?.age_band !== "under13";
    return {
      matchId: row.id,
      mode: row.mode,
      status: row.status,
      seat,
      opponentName: row.generated_name ?? "Deleted player",
      homeScore: row.home_score,
      awayScore: row.away_score,
      outcome: row.outcome,
      endReason: row.end_reason,
      ratingChange: ranked ? { before: pvpRankedTier(row.before.rating), after: pvpRankedTier(row.after.rating) } : null,
      createdAt: timestamp(row.created_at),
      endedAt: timestamp(row.ended_at),
    };
  });
}

async function recordReport(client, match, reporter, reporterId, report, time) {
  const hash = sha256(canonicalJson(report));
  const { rowCount } = await client.query(
    `INSERT INTO elevenward.pvp_match_reports(match_id,reporter,reporter_account_id,report,report_hash,received_at)
       VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(match_id,reporter) DO NOTHING`,
    [match.id, reporter, reporterId, json(report), hash, time],
  );
  if (rowCount) return true;
  const { rows } = await client.query(
    "SELECT report_hash FROM elevenward.pvp_match_reports WHERE match_id=$1 AND reporter=$2",
    [match.id, reporter],
  );
  return rows[0]?.report_hash === hash;
}

function reportsAgree(a, b) {
  return a?.eventHash === b?.eventHash && a?.homeScore === b?.homeScore && a?.awayScore === b?.awayScore;
}

function decideResult(match, rows, time) {
  const reports = Object.fromEntries(rows.map((row) => [row.reporter, row]));
  const relay = reports.relay?.report;
  const home = reports.home?.report;
  const away = reports.away?.report;
  const host = reports[match.host_seat]?.report;
  const guest = { home: away, away: home }[match.host_seat];
  const flags = new Set(relay?.integrityFlags ?? []);
  const forced = time - match.created_at >= staleMatchAge;
  const endWithoutScore = (endReason) => ({ outcome: "void", endReason, flags: [...flags] });
  let evidence = relay;

  if (!relay) {
    const firstReportedAt = Math.min(...rows.map((row) => row.received_at.valueOf()));
    if (match.status === "live" && home?.endReason === "fulltime" && away?.endReason === "fulltime" &&
        reportsAgree(home, away) && time - firstReportedAt >= relayGrace) {
      flags.add("no_relay_report");
      if (match.mode === "ranked") return endWithoutScore("relay_lost");
      evidence = home;
    } else if (forced) {
      return endWithoutScore(match.status === "starting" ? "no_start" : "relay_lost");
    } else {
      return null;
    }
  } else {
    const checkpoint = match.observer_checkpoint;
    if (checkpoint) {
      for (const flag of checkpoint.integrityFlags) flags.add(flag);
      if (checkpoint.homeScore > relay.homeScore || checkpoint.awayScore > relay.awayScore ||
          (checkpoint.eventHash === relay.eventHash && !reportsAgree(checkpoint, relay))) {
        flags.add("checkpoint_mismatch");
      }
    }
    if (guest && !reportsAgree(guest, relay)) flags.add("guest_report_mismatch");
    if (["abandoned", "relay_lost", "no_start"].includes(relay.endReason)) {
      return { ...endWithoutScore(relay.endReason), unloadedSeat: relay.unloadedSeat };
    }
    if (host && host.eventHash !== relay.eventHash) {
      flags.add("host_report_mismatch");
      return endWithoutScore("abandoned");
    }
    if (flags.has("checkpoint_mismatch") ||
        (match.mode === "ranked" && [...flags].some((flag) => flag !== "guest_report_mismatch"))) {
      return endWithoutScore("abandoned");
    }
    if (!host && time - reports.relay.received_at < reportGrace) return null;
  }

  let { homeScore, awayScore, endReason } = evidence;
  let outcome = homeScore > awayScore ? "home" : homeScore < awayScore ? "away" : "draw";
  if (endReason === "forfeit_home") {
    outcome = "away";
    if (awayScore - homeScore < 3) [homeScore, awayScore] = [0, 3];
  } else if (endReason === "forfeit_away") {
    outcome = "home";
    if (homeScore - awayScore < 3) [homeScore, awayScore] = [3, 0];
  }
  return { outcome, homeScore, awayScore, endReason, eventHash: evidence.eventHash, leaveKind: evidence.leaveKind, flags: [...flags] };
}

async function applyRating(client, match, outcome, time) {
  if (outcome === "void" || match.mode === "friendly" || !match.home_account_id || !match.away_account_id) return;
  const { rows: [season] } = await client.query("SELECT * FROM elevenward.pvp_seasons WHERE id=$1", [match.season_id]);
  const accounts = [match.home_account_id, match.away_account_id].sort();
  for (const id of accounts) {
    const starting = await getRating(client, id, season, match.mode);
    await client.query(
      `INSERT INTO elevenward.pvp_ratings(account_id,season_id,pool,rating,rd,volatility)
       VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
      [id, season.id, match.mode, starting.rating, starting.rd, starting.volatility],
    );
  }
  const { rows } = await client.query(
    `SELECT account_id,rating,rd,volatility FROM elevenward.pvp_ratings
      WHERE account_id=ANY($1::uuid[]) AND season_id=$2 AND pool=$3 ORDER BY account_id FOR UPDATE`,
    [accounts, season.id, match.mode],
  );
  for (const [index, row] of rows.entries()) {
    const { account_id: id, ...before } = row;
    const opponent = rows[1 - index];
    const myWin = outcome === seatFor(match, id);
    const tie = outcome === "draw";
    const after = updatePvpRating(before, [{ opponent, score: tie ? 0.5 : Number(myWin) }]);
    await client.query(
      "INSERT INTO elevenward.pvp_rating_changes(match_id,account_id,pool,before,after) VALUES($1,$2,$3,$4,$5)",
      [match.id, id, match.mode, json(before), json(after)],
    );
    await client.query(
      `UPDATE elevenward.pvp_ratings
       SET rating=$4,rd=$5,volatility=$6,games=games+1,wins=wins+$7,draws=draws+$8,losses=losses+$9,last_played_at=$10
       WHERE account_id=$1 AND season_id=$2 AND pool=$3`,
      [id, season.id, match.mode, after.rating, after.rd, after.volatility, Number(myWin), Number(tie), Number(!myWin && !tie), time],
    );
  }
}

async function applyLeave(client, match, verdict, time) {
  const byForfeit = { forfeit_home: "home", forfeit_away: "away" }[verdict.endReason];
  const seat = byForfeit ?? verdict.unloadedSeat;
  if (!seat) return;
  const id = seat === "home" ? match.home_account_id : match.away_account_id;
  if (!id) return;
  const since = new Date(time - twentyFourHours);
  if (!byForfeit) {
    const { rows: [misses] } = await client.query(
      `SELECT count(*)::int AS total
       FROM elevenward.pvp_match_reports r JOIN elevenward.pvp_matches m ON m.id=r.match_id
       WHERE r.reporter='relay' AND r.report->>'endReason'='no_start' AND r.received_at>$2
         AND ((r.report->>'unloadedSeat'='home' AND m.home_account_id=$1) OR
              (r.report->>'unloadedSeat'='away' AND m.away_account_id=$1))`,
      [id, since],
    );
    if (misses.total < 3) return;
  }
  await client.query(
    "INSERT INTO elevenward.pvp_leaves(account_id,match_id,kind,created_at) VALUES($1,$2,$3,$4)",
    [id, match.id, verdict.leaveKind ?? "timeout", time],
  );
  if (match.mode === "friendly") return;
  const { rows: [leaves] } = await client.query(
    `SELECT count(*)::int AS total
       FROM elevenward.pvp_leaves l JOIN elevenward.pvp_matches m ON m.id=l.match_id
       WHERE l.account_id=$1 AND l.created_at>$2 AND m.mode<>'friendly'`,
    [id, since],
  );
  const duration = cooldowns[Math.min(leaves.total, cooldowns.length) - 1];
  await client.query(
    "UPDATE elevenward.pvp_profiles SET cooldown_until=$2,updated_at=$3 WHERE account_id=$1",
    [id, new Date(time.valueOf() + duration), time],
  );
}

async function finalizeLocked(client, match, time) {
  if (terminal.has(match.status)) return false;
  const { rows } = await client.query(
    "SELECT reporter,report,received_at FROM elevenward.pvp_match_reports WHERE match_id=$1",
    [match.id],
  );
  const verdict = decideResult(match, rows, time);
  if (!verdict) return false;
  const status = verdict.outcome === "void" ? "void" : "finalized";
  await applyRating(client, match, verdict.outcome, time);
  await applyLeave(client, match, verdict, time);
  await client.query(
    `UPDATE elevenward.pvp_matches
       SET status=$2,home_score=$3,away_score=$4,outcome=$5,end_reason=$6,event_hash=$7,
         integrity_flags=$8,ended_at=$9,finalized_at=$9,observer_checkpoint=NULL
       WHERE id=$1`,
    [match.id, status, verdict.homeScore, verdict.awayScore, verdict.outcome, verdict.endReason, verdict.eventHash, verdict.flags, time],
  );
  await client.query("DELETE FROM elevenward.pvp_active WHERE match_id=$1", [match.id]);
  return true;
}

async function flagLateDispute(client, match, reporter, report) {
  if (match.status !== "finalized" || !match.event_hash) return;
  const isHost = reporter === match.host_seat;
  if (isHost && report.eventHash === match.event_hash) return;
  if (!isHost) {
    const { rows: [relay] } = await client.query(
      "SELECT report FROM elevenward.pvp_match_reports WHERE match_id=$1 AND reporter='relay'",
      [match.id],
    );
    const observed = relay?.report ?? { eventHash: match.event_hash, homeScore: match.home_score, awayScore: match.away_score };
    if (reportsAgree(report, observed)) return;
  }
  const flag = isHost ? "host_report_mismatch" : "guest_report_mismatch";
  await client.query(
    `UPDATE elevenward.pvp_matches SET integrity_flags=array_append(integrity_flags,$2)
     WHERE id=$1 AND NOT ($2=ANY(integrity_flags))`,
    [match.id, flag],
  );
}

function inviteView(row, time) {
  return {
    inviteId: row.id,
    status: row.status,
    direction: row.direction,
    friendProfileId: row.friend_profile_id,
    friendName: row.friend_name,
    expiresInMs: Math.max(0, row.expires_at - time),
  };
}

export function createElevenwardPvpDatabase(pool, { now = Date.now } = {}) {
  const requirePool = typeof pool === "function" ? pool : () => pool;
  const currentTime = () => new Date(now());
  async function transaction(work) {
    const client = await requirePool().connect();
    try {
      await client.query("BEGIN");
      const value = await work(client);
      await client.query("COMMIT");
      return value;
    } catch (failure) {
      await client.query("ROLLBACK").catch(() => {});
      throw failure;
    } finally {
      client.release();
    }
  }

  return {
    async status(accountId) {
      const client = requirePool();
      const time = currentTime();
      const [account, season] = await Promise.all([profile(client, accountId, time), activeSeason(client, time)]);
      if (!account) return notFound();
      const tier = season && account.pvp_allowed && !account.banned && !account.ranked_banned && account.age_band !== "under13"
        ? pvpRankedTier((await getRating(client, accountId, season, "ranked")).rating)
        : null;
      return {
        status: 200,
        ageBand: account.age_band ?? "unknown",
        pvpAllowed: Boolean(account.pvp_allowed && !account.banned),
        cooldownUntil: timestamp(account.cooldown_until),
        season: seasonView(season),
        tier,
        activeMatchId: account.active_match_id,
      };
    },

    async setProfile(accountId, ageBand) {
      return transaction(async (client) => {
        if (!(await lockAccounts(client, [accountId])).length) return notFound();
        const time = currentTime();
        await client.query(
          `INSERT INTO elevenward.pvp_profiles(account_id,age_band,pvp_allowed,generated_name,updated_at)
             VALUES($1,$2,$2<>'unknown',$3,$4)
             ON CONFLICT(account_id) DO UPDATE SET age_band=EXCLUDED.age_band,pvp_allowed=EXCLUDED.pvp_allowed,
               display_kind='generated',updated_at=EXCLUDED.updated_at`,
          [accountId, ageBand, generatedName(), time],
        );
        const result = await profile(client, accountId, time);
        return { status: 200, pvpAllowed: result.pvp_allowed && !result.banned };
      });
    },

    async queueContext({ accountId, mode, compat, inviteId, maximumMatches }) {
      return transaction(async (client) => {
        if (!(await lockAccounts(client, [accountId])).length) return notFound();
        const time = currentTime();
        const account = await profile(client, accountId, time);
        const rejection = ineligible(account, mode, time);
        if (rejection) return rejection;
        const season = await activeSeason(client, time);
        if (!season) return unavailable();
        if (compat.split("|")[2] !== season.rules_hash) return error(426, "update_required");
        if (await activeCount(client) >= maximumMatches) return error(503, "pvp_busy");
        if (mode === "friendly" && !await lookupUsableInvite(client, inviteId, accountId, time)) return notFound();

        const blocks = await client.query(
          `SELECT a.public_profile_id FROM elevenward.accounts a
          JOIN (SELECT blocked_account_id AS id FROM elevenward.friend_blocks WHERE account_id=$1
                UNION SELECT account_id AS id FROM elevenward.friend_blocks WHERE blocked_account_id=$1) b ON b.id=a.id
          ORDER BY a.public_profile_id LIMIT 200`,
          [accountId],
        );
        const recent = mode === "quick" ? await recentQuickOpponents(client, accountId) : [];
        const recentPids = recent.length
          ? (await client.query("SELECT public_profile_id FROM elevenward.accounts WHERE id=ANY($1::uuid[])", [recent])).rows
          : [];
        const { rows: [integrity] } = await client.query(
          `SELECT count(*)::int AS total
          FROM elevenward.pvp_matches
          WHERE ((host_seat='home' AND home_account_id=$1) OR (host_seat='away' AND away_account_id=$1))
            AND cardinality(array_remove(array_remove(integrity_flags,'guest_report_mismatch'),'no_relay_report'))>0
            AND created_at>$2`,
          [accountId, new Date(time - 30 * twentyFourHours)],
        );
        const rating = mode === "friendly" ? INITIAL_PVP_RATING : await getRating(client, accountId, season, mode);
        return {
          status: 200,
          pid: account.public_profile_id,
          dn: account.generated_name,
          ageBand: account.age_band,
          mmr: Math.round(rating.rating),
          blk: blocks.rows.map((row) => hashPid(row.public_profile_id)),
          recent: recentPids.map((row) => hashPid(row.public_profile_id)),
          flagged: integrity.total >= 3,
        };
      });
    },

    async createInvite(accountId, friendProfileId) {
      return transaction(async (client) => {
        const other = await accountByPid(client, friendProfileId);
        if (!other || other === accountId) return notFound();
        if ((await lockAccounts(client, [accountId, other])).length !== 2) return notFound();
        if (!await areFriends(client, accountId, other)) return notFound();
        const time = currentTime();
        const eligibility = await profile(client, accountId, time);
        if (!eligibility?.pvp_allowed || eligibility.banned) return error(403, "not_eligible");
        await client.query(
          `UPDATE elevenward.pvp_invites SET status='expired' WHERE status='pending' AND expires_at<=$3
           AND LEAST(from_account_id,to_account_id)=LEAST($1::uuid,$2::uuid)
           AND GREATEST(from_account_id,to_account_id)=GREATEST($1::uuid,$2::uuid)`,
          [accountId, other, time],
        );
        const { rows } = await client.query(
          `INSERT INTO elevenward.pvp_invites(from_account_id,to_account_id,created_at,expires_at)
           VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id`,
          [accountId, other, time, new Date(time.valueOf() + inviteLifetime)],
        );
        return rows[0] ? { status: 201, inviteId: rows[0].id, expiresInMs: inviteLifetime } : error(409, "pending_exists");
      });
    },

    async listInvites(accountId) {
      const time = currentTime();
      const { rows } = await requirePool().query(
        `SELECT i.*, CASE WHEN i.from_account_id=$1 THEN 'outgoing' ELSE 'incoming' END AS direction,
            a.public_profile_id AS friend_profile_id,p.generated_name AS friend_name
          FROM elevenward.pvp_invites i
          JOIN elevenward.accounts a ON a.id=CASE WHEN i.from_account_id=$1 THEN i.to_account_id ELSE i.from_account_id END
          LEFT JOIN elevenward.pvp_profiles p ON p.account_id=a.id
          WHERE (i.from_account_id=$1 OR i.to_account_id=$1) AND i.expires_at>$2
            AND i.status IN ('pending','accepted')
            AND EXISTS (SELECT 1 FROM elevenward.friendships f WHERE f.status='accepted'
                 AND ((f.requester_id=$1 AND f.recipient_id=a.id) OR (f.requester_id=a.id AND f.recipient_id=$1)))
            AND NOT EXISTS (SELECT 1 FROM elevenward.friend_blocks b
              WHERE (b.account_id=$1 AND b.blocked_account_id=a.id) OR (b.account_id=a.id AND b.blocked_account_id=$1))
            AND NOT EXISTS (SELECT 1 FROM elevenward.pvp_matches WHERE invite_id=i.id)
          ORDER BY i.created_at DESC,i.id DESC LIMIT 100`,
        [accountId, time],
      );
      return { status: 200, invites: rows.map((row) => inviteView(row, time)) };
    },

    async respondInvite(accountId, id, accept) {
      return transaction(async (client) => {
        const time = currentTime();
        const { rows: [invite] } = await client.query(
          "SELECT * FROM elevenward.pvp_invites WHERE id=$1 AND to_account_id=$2 AND expires_at>$3",
          [id, accountId, time],
        );
        if (!invite) return notFound();
        if ((await lockAccounts(client, [accountId, invite.from_account_id])).length !== 2 ||
            !await areFriends(client, invite.from_account_id, accountId)) return notFound();
        const next = accept ? "accepted" : "declined";
        const { rowCount } = await client.query(
          `UPDATE elevenward.pvp_invites SET status=$2
             WHERE id=$1 AND status IN ('pending',$2) AND expires_at>$3`,
          [id, next, time],
        );
        return rowCount ? { status: 200, inviteStatus: next } : error(409, "invite_unavailable");
      });
    },

    async cancelInvite(accountId, id) {
      return transaction(async (client) => {
        const { rows: [invite] } = await client.query(
          "SELECT to_account_id FROM elevenward.pvp_invites WHERE id=$1 AND from_account_id=$2",
          [id, accountId],
        );
        if (!invite || (await lockAccounts(client, [accountId, invite.to_account_id])).length !== 2) return notFound();
        const { rowCount } = await client.query(
          `UPDATE elevenward.pvp_invites SET status='cancelled'
             WHERE id=$1 AND from_account_id=$2 AND status IN ('pending','accepted','cancelled') AND expires_at>$3
               AND NOT EXISTS (SELECT 1 FROM elevenward.pvp_matches WHERE invite_id=$1)`,
          [id, accountId, currentTime()],
        );
        return rowCount ? { status: 204 } : notFound();
      });
    },

    async relayConfig() {
      const client = requirePool();
      const [season, activeMatches] = await Promise.all([activeSeason(client, currentTime()), activeCount(client)]);
      return { status: 200, season: seasonView(season), rulesHash: season?.rules_hash ?? null, activeMatches };
    },

    async createMatch({ a, b, hostPid, mode, region, compat, inviteId = null, requestId, maximumMatches }) {
      return transaction(async (client) => {
        // Cross-instance capacity is serialized here. Per-account locks also
        // serialize concurrent blocks, sanction changes, and seat creation.
        await client.query("SELECT pg_advisory_xact_lock(112230743,2)");
        const time = currentTime();
        const { rows: [existing] } = await client.query(
          selectRelayMatch + " WHERE m.creation_request_id=$1",
          [requestId],
        );
        if (existing) {
          const { rows: tickets } = await client.query(
            "SELECT jti FROM elevenward.pvp_used_tickets WHERE match_id=$1",
            [existing.id],
          );
          const sameTickets = tickets.length === 2 && tickets.every(({ jti }) => jti === a.jti || jti === b.jti);
          const persisted = relayMatch(existing);
          if (sameTickets && a.pid !== b.pid &&
              [a.pid, b.pid].includes(existing.home_pid) && [a.pid, b.pid].includes(existing.away_pid) &&
              persisted.hostPid === hostPid && existing.mode === mode && existing.region === region &&
              existing.compat_key === compat && existing.invite_id === inviteId &&
              !terminal.has(existing.status) && !existing.reported) {
            return { status: 200, ...persisted };
          }
          return error(409, "create_request_conflict");
        }
        if (a.pid === b.pid || a.jti === b.jti || ![a.pid, b.pid].includes(hostPid)) return error(400, "invalid_pair");
        const replay = await client.query("SELECT 1 FROM elevenward.pvp_used_tickets WHERE jti=ANY($1::uuid[])", [[a.jti, b.jti]]);
        if (replay.rowCount) return error(409, "ticket_replayed");
        const ids = await client.query(
          "SELECT id FROM elevenward.accounts WHERE public_profile_id=ANY($1::uuid[])",
          [[a.pid, b.pid]],
        );
        if (ids.rowCount !== 2) return notFound();
        const accounts = await lockAccounts(client, ids.rows.map(({ id }) => id));
        if (accounts.length !== 2) return notFound();
        const [first, second] = accounts;
        for (const account of accounts) {
          const rejection = ineligible(await profile(client, account.id, time), mode, time);
          if (rejection) return { ...rejection, pid: account.public_profile_id };
        }
        if (await activeCount(client) >= maximumMatches) return error(503, "pvp_busy");
        if (await areBlocked(client, first.id, second.id)) return error(409, "blocked_pair");
        if (mode === "friendly") {
          // Cancel/update of an invite must serialize with creating its match.
          await client.query("SELECT id FROM elevenward.pvp_invites WHERE id=$1 FOR UPDATE", [inviteId]);
          const invite = await lookupUsableInvite(client, inviteId, first.id, time);
          if (!invite || ![invite.from_account_id, invite.to_account_id].includes(second.id)) {
            return error(409, "invite_unavailable");
          }
        }
        if (mode === "quick") {
          if ((await recentQuickOpponents(client, first.id)).includes(second.id) ||
              (await recentQuickOpponents(client, second.id)).includes(first.id)) {
            return error(409, "recent_opponent");
          }
        }
        const season = await activeSeason(client, time);
        if (!season) return unavailable();
        if (compat.split("|")[2] !== season.rules_hash) return error(426, "update_required");
        const [home, away] = randomInt(2) === 0 ? accounts : accounts.slice().reverse();
        const hostSeat = home.public_profile_id === hostPid ? "home" : "away";
        const { rows: [match] } = await client.query(
          `INSERT INTO elevenward.pvp_matches(
              creation_request_id,mode,season_id,region,compat_key,seed,rules_hash,online_rules,
              home_account_id,away_account_id,host_seat,invite_id,created_at)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
          [requestId, mode, season.id, region, compat, randomInt(1, 2 ** 31), season.rules_hash, json(season.online_rules),
            home.id, away.id, hostSeat, inviteId, time],
        );
        await client.query(
          "INSERT INTO elevenward.pvp_active(account_id,match_id) VALUES($1,$3),($2,$3)",
          [first.id, second.id, match.id],
        );
        await client.query(
          "INSERT INTO elevenward.pvp_used_tickets(jti,match_id,consumed_at) VALUES($1,$3,$4),($2,$3,$4)",
          [a.jti, b.jti, match.id, time],
        );
        return { status: 201, ...relayMatch({ ...match, home_pid: home.public_profile_id, away_pid: away.public_profile_id }) };
      });
    },

    async startMatch(id, hostSeat, epochs) {
      return transaction(async (client) => {
        const match = await lockedMatch(client, id);
        if (!match) return notFound();
        if (hostSeat && hostSeat !== match.host_seat) return error(409, "wrong_host");
        if (!await currentEpochs(client, id, epochs)) return error(409, "relay_epoch_conflict");
        if (match.status === "live") return { status: 200, matchStatus: "live" };
        if (match.status !== "starting" || !match.home_account_id || !match.away_account_id) {
          return error(409, "match_closed");
        }
        await client.query(
          "UPDATE elevenward.pvp_matches SET status='live',started_at=$2 WHERE id=$1",
          [id, currentTime()],
        );
        return { status: 200, matchStatus: "live" };
      });
    },

    async recoverMatch(id) {
      const { rows: [match] } = await requirePool().query(selectRelayMatch + " WHERE m.id=$1", [id]);
      if (!match) return notFound();
      if (terminal.has(match.status) || match.reported || !match.home_pid || !match.away_pid) return error(409, "match_closed");
      return { status: 200, ...relayMatch(match) };
    },

    async checkpointMatch(id, checkpoint, epochs) {
      return transaction(async (client) => {
        const { rows: [match] } = await client.query(
          "SELECT status,observer_checkpoint FROM elevenward.pvp_matches WHERE id=$1 FOR UPDATE",
          [id],
        );
        if (!match) return notFound();
        if (match.status !== "live" || await hasRelayReport(client, id)) return error(409, "match_closed");
        if (!await currentEpochs(client, id, epochs)) return error(409, "relay_epoch_conflict");
        const previous = match.observer_checkpoint;
        if (previous) {
          if (checkpoint.eventSeq < previous.eventSeq || checkpoint.simTimeMs < previous.simTimeMs) {
            return { status: 204 };
          }
          if (checkpoint.eventSeq === previous.eventSeq && !reportsAgree(previous, checkpoint)) {
            return error(409, "checkpoint_conflict");
          }
          if (checkpoint.homeScore < previous.homeScore || checkpoint.awayScore < previous.awayScore) {
            return error(409, "checkpoint_conflict");
          }
          checkpoint = {
            ...checkpoint,
            ...(previous.fullTime ? { fullTime: true } : {}),
            integrityFlags: [...new Set([...previous.integrityFlags, ...checkpoint.integrityFlags])],
          };
        }
        await client.query("UPDATE elevenward.pvp_matches SET observer_checkpoint=$2 WHERE id=$1", [id, json(checkpoint)]);
        return { status: 204 };
      });
    },

    async resumeMatch(id, { seat, pid, epoch, requestId }) {
      return transaction(async (client) => {
        const match = await lockedMatch(client, id);
        if (!match) return notFound();
        if (terminal.has(match.status) || !match.home_account_id || !match.away_account_id || await hasRelayReport(client, id)) {
          return error(409, "match_closed");
        }
        const accountId = await accountByPid(client, pid);
        if (!accountId || seatFor(match, accountId) !== seat) return error(403, "wrong_seat");
        const { rows: [active] } = await client.query(
          "SELECT resume_epoch,resume_request_id FROM elevenward.pvp_active WHERE match_id=$1 AND account_id=$2 FOR UPDATE",
          [id, accountId],
        );
        if (!active) return error(409, "match_closed");
        if (active.resume_request_id === requestId && active.resume_epoch === epoch + 1) {
          return { status: 200, epoch: active.resume_epoch };
        }
        if (epoch !== active.resume_epoch) return error(409, "resume_replayed");
        const next = epoch + 1;
        await client.query(
          "UPDATE elevenward.pvp_active SET resume_epoch=$3,resume_request_id=$4 WHERE match_id=$1 AND account_id=$2",
          [id, accountId, next, requestId],
        );
        return { status: 200, epoch: next };
      });
    },

    async submitClientReport({ accountId, matchId, report }) {
      return transaction(async (client) => {
        const match = await lockedMatch(client, matchId);
        const seat = seatFor(match, accountId);
        if (!seat) return notFound();
        if (seat !== report.seat) return error(403, "wrong_seat");
        const time = currentTime();
        if (match.finalized_at && time - match.finalized_at > reportLifetime) return error(409, "match_closed");
        if (!await recordReport(client, match, seat, accountId, report, time)) return error(409, "idempotency_conflict");
        if (terminal.has(match.status)) await flagLateDispute(client, match, seat, report);
        else await finalizeLocked(client, match, time);
        return { status: 202 };
      });
    },

    async submitRelayReport(matchId, report, epochs) {
      return transaction(async (client) => {
        const match = await lockedMatch(client, matchId);
        if (!match) return notFound();
        if (terminal.has(match.status)) {
          const { rows: [recorded] } = await client.query(
            "SELECT report_hash FROM elevenward.pvp_match_reports WHERE match_id=$1 AND reporter='relay'",
            [matchId],
          );
          if (!recorded) return error(409, "match_closed");
          return recorded.report_hash === sha256(canonicalJson(report)) ? { status: 202 } : error(409, "idempotency_conflict");
        }
        if (!await currentEpochs(client, matchId, epochs)) return error(409, "relay_epoch_conflict");
        if (match.status === "starting" && !["no_start", "relay_lost", "abandoned"].includes(report.endReason)) {
          return error(409, "match_not_live");
        }
        if (match.status === "live" && report.endReason === "no_start") return error(409, "match_already_started");
        const time = currentTime();
        if (!await recordReport(client, match, "relay", null, report, time)) return error(409, "idempotency_conflict");
        await finalizeLocked(client, match, time);
        return { status: 202 };
      });
    },

    async getMatch(accountId, matchId) {
      const client = requirePool();
      let [match] = await viewMatches(client, accountId, matchId, 1);
      if (!match) return notFound();
      if (!terminal.has(match.status)) {
        const finalized = await transaction(async (connection) => {
          const row = await lockedMatch(connection, matchId);
          if (!seatFor(row, accountId)) return false;
          if (terminal.has(row.status)) return true;
          return finalizeLocked(connection, row, currentTime());
        });
        if (finalized) [match] = await viewMatches(client, accountId, matchId, 1);
      }
      return match ? { status: 200, match } : notFound();
    },

    async history(accountId, limit) {
      return { status: 200, matches: await viewMatches(requirePool(), accountId, null, limit) };
    },

    async reportOpponent(accountId, matchId, reason) {
      return transaction(async (client) => {
        const match = await lockedMatch(client, matchId);
        const seat = seatFor(match, accountId);
        if (!seat) return notFound();
        const opponent = opponentFor(match, seat);
        if (!opponent) return notFound();
        const { rows: [report] } = await client.query(
          `INSERT INTO elevenward.pvp_reports(reporter_id,reported_id,match_id,reason,created_at)
             VALUES($1,$2,$3,$4,$5) ON CONFLICT(reporter_id,match_id) DO NOTHING RETURNING id`,
          [accountId, opponent, matchId, reason, currentTime()],
        );
        if (report) return { status: 201, reportId: report.id };
        return error(409, "report_exists");
      });
    },

    async blockOpponent(accountId, matchId) {
      return transaction(async (client) => {
        const match = await lockedMatch(client, matchId);
        const seat = seatFor(match, accountId);
        if (!seat) return notFound();
        const opponent = opponentFor(match, seat);
        if (!opponent) return notFound();
        await client.query(
          "INSERT INTO elevenward.friend_blocks(account_id,blocked_account_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
          [accountId, opponent],
        );
        await client.query(
          `DELETE FROM elevenward.friendships
             WHERE (requester_id=$1 AND recipient_id=$2) OR (requester_id=$2 AND recipient_id=$1)`,
          [accountId, opponent],
        );
        await client.query(
          `UPDATE elevenward.pvp_invites SET status='cancelled'
             WHERE status IN ('pending','accepted') AND
               ((from_account_id=$1 AND to_account_id=$2) OR (from_account_id=$2 AND to_account_id=$1))`,
          [accountId, opponent],
        );
        return { status: 204 };
      });
    },

    async staffOverview() {
      const { rows: [summary] } = await requirePool().query(
        `SELECT (SELECT count(*)::int FROM elevenward.pvp_matches WHERE status IN ('starting','live')) AS "activeMatches",
                 (SELECT count(*)::int FROM elevenward.pvp_reports WHERE status='open') AS "openReports",
                 (SELECT count(*)::int FROM elevenward.pvp_matches
                    WHERE cardinality(integrity_flags)>0 AND created_at>$1) AS "flaggedMatches"`,
        [new Date(currentTime() - 30 * twentyFourHours)],
      );
      return { status: 200, ...summary };
    },

    async staffReports({ limit, status }) {
      const { rows } = await requirePool().query(
        `SELECT r.id AS "reportId",r.match_id AS "matchId",r.reason,r.status,r.created_at AS "createdAt",
                 a.public_profile_id AS "reportedProfileId"
           FROM elevenward.pvp_reports r JOIN elevenward.accounts a ON a.id=r.reported_id
          WHERE ($1::text IS NULL OR r.status=$1)
          ORDER BY r.created_at DESC,r.id DESC LIMIT $2`,
        [status ?? null, limit],
      );
      return { status: 200, reports: rows };
    },

    async createSanction({ reportedProfileId, kind, reason, expiresInMs, actorHash }) {
      return transaction(async (client) => {
        const accountId = await accountByPid(client, reportedProfileId);
        if (!accountId || !(await lockAccounts(client, [accountId])).length) return notFound();
        const time = currentTime();
        const end = expiresInMs == null ? null : new Date(time.valueOf() + expiresInMs);
        const { rows: [sanction] } = await client.query(
          `INSERT INTO elevenward.pvp_sanctions(account_id,kind,reason,staff_actor_hash,starts_at,ends_at)
           VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,
          [accountId, kind, reason, actorHash, time, end],
        );
        if (kind === "name_reset") {
          await client.query(
            "UPDATE elevenward.pvp_profiles SET generated_name=$2,display_kind='generated',updated_at=$3 WHERE account_id=$1",
            [accountId, generatedName(), time],
          );
        }
        return { status: 201, sanctionId: sanction.id };
      });
    },

    async reconcileStaleMatches() {
      const time = currentTime();
      const { rows } = await requirePool().query(
        `SELECT m.id FROM elevenward.pvp_matches m WHERE m.status IN ('starting','live')
           AND (m.created_at<=$1 OR EXISTS (SELECT 1 FROM elevenward.pvp_match_reports r
                  WHERE r.match_id=m.id AND r.reporter='relay' AND r.received_at<=$2) OR
                (m.status='live' AND 2=(SELECT count(*) FROM elevenward.pvp_match_reports r
                  WHERE r.match_id=m.id AND r.reporter<>'relay' AND r.received_at<=$3)))
           ORDER BY m.created_at,m.id LIMIT 200`,
        [new Date(time - staleMatchAge), new Date(time - reportGrace), new Date(time - relayGrace)],
      );
      let finalized = 0;
      for (const { id } of rows) {
        const changed = await transaction(async (client) => {
          const match = await lockedMatch(client, id);
          return match && await finalizeLocked(client, match, time);
        });
        if (changed) finalized += 1;
      }
      return finalized;
    },

    async purgeExpiredData() {
      const now = currentTime();
      await transaction(async (client) => {
        await client.query("DELETE FROM elevenward.pvp_match_reports WHERE received_at<$1::timestamptz-interval '90 days'", [now]);
        await client.query("DELETE FROM elevenward.pvp_leaves WHERE created_at<$1::timestamptz-interval '30 days'", [now]);
        await client.query("DELETE FROM elevenward.pvp_invites WHERE expires_at<=$1", [now]);
        await client.query("DELETE FROM elevenward.pvp_reports WHERE status<>'open' AND created_at<$1::timestamptz-interval '12 months'", [now]);
        await client.query("DELETE FROM elevenward.pvp_used_tickets WHERE consumed_at<$1::timestamptz-interval '90 days'", [now]);
      });
    },
  };
}
