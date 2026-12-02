import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { REGION, RULES, RULES_HASH } from './fixture.mjs';

function apiError(status, code) {
  return Object.assign(new Error(code), { status, code });
}

export function createStubApi({ mode = 'quick', maxMatches = 400, now = Date.now } = {}) {
  const matches = new Map();
  const active = new Map();
  const used = new Set();
  const reports = [];
  const config = { mode, maxMatches, rulesHash: RULES_HASH, season: { id: 'fixture', status: 'active' }, onlineRules: RULES };

  function lookup(matchId) {
    const match = matches.get(matchId);
    if (!match) throw apiError(404, 'not_found');
    return match;
  }

  function validateEpochs(match, { homeEpoch, awayEpoch }) {
    if (homeEpoch !== match.epochs.home || awayEpoch !== match.epochs.away) {
      throw apiError(409, 'relay_epoch_conflict');
    }
  }

  return {
    reports,
    matches,
    config: async () => config,
    async createMatch({ a, b, region = REGION, compat, mode: matchMode, inviteId, hostPid }) {
      if (active.has(a.pid) || active.has(b.pid)) throw apiError(409, 'already_in_match');
      if (used.has(a.jti) || used.has(b.jti)) throw apiError(409, 'ticket_used');
      if (active.size >= maxMatches * 2) throw apiError(503, 'pvp_busy');
      for (const seat of [a, b]) used.add(seat.jti);
      const match = {
        matchId: randomUUID(), seed: 12_345, onlineRules: RULES, rulesHash: RULES_HASH, mode: matchMode,
        homePid: a.pid, awayPid: b.pid, hostPid, hostSeat: hostPid === a.pid ? 'home' : 'away',
        region, compat, status: 'starting',
        inviteId: inviteId ?? null, createdAt: now(), startedAt: null, checkpoint: null,
        epochs: { home: 0, away: 0 }, resumeRequests: {},
      };
      matches.set(match.matchId, match);
      active.set(a.pid, match.matchId);
      active.set(b.pid, match.matchId);
      return { matchId: match.matchId, seed: match.seed, onlineRules: match.onlineRules, rulesHash: match.rulesHash, homePid: match.homePid };
    },
    async started(matchId, { hostSeat, hostPid, ...epochs }) {
      const match = lookup(matchId);
      validateEpochs(match, epochs);
      const resolved = hostPid ?? match[`${hostSeat}Pid`] ?? match.hostPid;
      match.hostSeat = hostSeat ?? (resolved === match.homePid ? 'home' : 'away');
      match.hostPid = resolved;
      match.startedAt = now();
      match.status = 'live';
    },
    async report(matchId, { homeEpoch, awayEpoch, ...body }) {
      const match = lookup(matchId);
      validateEpochs(match, { homeEpoch, awayEpoch });
      match.status = 'finalized';
      active.delete(match.homePid);
      active.delete(match.awayPid);
      reports.push({ matchId, ...body });
    },
    async state(matchId) {
      const { epochs, resumeRequests, ...state } = lookup(matchId);
      return structuredClone({ ...state, homeEpoch: epochs.home, awayEpoch: epochs.away });
    },
    async checkpoint(matchId, { homeEpoch, awayEpoch, ...checkpoint }) {
      const match = lookup(matchId);
      validateEpochs(match, { homeEpoch, awayEpoch });
      match.checkpoint = structuredClone(checkpoint);
    },
    async resume(matchId, { seat, pid, epoch, requestId }) {
      const match = lookup(matchId);
      if (match[`${seat}Pid`] !== pid || !['starting', 'live'].includes(match.status)) throw apiError(409, 'resume_invalid');
      const old = match.resumeRequests[seat];
      if (old?.requestId === requestId) return { epoch: old.epoch };
      if (match.epochs[seat] !== epoch) throw apiError(409, 'resume_stale');
      const next = ++match.epochs[seat];
      match.resumeRequests[seat] = { requestId, epoch: next };
      return { epoch: next };
    },
  };
}

export function createStubApiServer(api, serviceToken) {
  return createServer(async (request, response) => {
    function json(status, body) {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(body));
    }
    if (request.headers.authorization !== `Bearer ${serviceToken}`) return json(401, { error: 'unauthorized' });
    const { pathname } = new URL(request.url, 'http://localhost');
    const prefix = '/internal/elevenward/pvp';
    if (!pathname.startsWith(`${prefix}/`)) return json(404, { error: 'not_found' });
    const [group, matchId, name] = pathname.slice(prefix.length + 1).split('/');
    try {
      let result;
      if (request.method === 'GET') {
        if (group === 'relay-config') result = await api.config();
        else if (group === 'matches' && name === 'relay-state') result = await api.state(matchId);
        else throw apiError(404, 'not_found');
      } else if (request.method === 'POST' && group === 'matches') {
        const chunks = [];
        let bytes = 0;
        for await (const chunk of request) {
          bytes += chunk.length;
          if (bytes > 64 * 1024) throw apiError(413, 'body_too_large');
          chunks.push(chunk);
        }
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
        if (!matchId) result = await api.createMatch(body);
        else if (name === 'started') result = await api.started(matchId, body);
        else if (name === 'relay-report') result = await api.report(matchId, body);
        else if (name === 'checkpoint') result = await api.checkpoint(matchId, body);
        else if (name === 'relay-resume') result = await api.resume(matchId, body);
        else throw apiError(404, 'not_found');
      } else throw apiError(404, 'not_found');
      return json(200, result ?? { ok: true });
    } catch (error) {
      return json(error.status ?? 500, { error: error.code ?? 'stub_error' });
    }
  });
}
