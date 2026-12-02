import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { createApiClient } from './apiClient.js';
import { RelayMatch } from './match.js';
import { integer, isRecord, MAX_PAYLOAD, PROTOCOL_VERSION, ProtocolError, readControl, readFrame } from './protocol.js';
import { electHost, MatchQueue, modeEnabled } from './queue.js';
import { PacketBudget, send } from './relay.js';
import { HASH, queuePublicKey, REGION, resumeCredentialSecret, UUID, verifyQueueTicket, verifyResumeToken } from './tickets.js';

const MAX_CLIENTS = 4096;
const MAX_TICKETS = 32_768;
const MAX_IP_BUCKETS = 8192;
const MAX_MATCH_REQUESTS = 12;
const MAX_REPORT_REQUESTS = 16;
const MAX_MATCHES = 2048;
const MAX_REPORTS = 2 * MAX_MATCHES;
const REPORT_TTL_MS = 10 * 60_000;
const UPGRADE_PATH = '/v1/pvp';
const REGION_STATES = ['off', 'friends', 'quick', 'ranked'];
const DEFAULT_TIMINGS = Object.freeze({
  queueTickMs: 100,
  configCacheMs: 30_000,
  heartbeatMs: 10_000,
  helloMs: 5000,
  loadMs: 30_000,
  guestGraceMs: 60_000,
  hostGraceMs: 20_000,
  hostTotalGraceMs: 45_000,
  bothGoneMs: 60_000,
  drainMs: 895_000,
  checkpointMs: 5000,
});

function writeJson(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  response.end(JSON.stringify(value));
}

function validConfig(value) {
  return isRecord(value) && REGION_STATES.includes(value.mode) && integer(value.maxMatches, 0, MAX_MATCHES)
    && (value.mode === 'off' || (typeof value.rulesHash === 'string' && HASH.test(value.rulesHash)));
}

function isLoopback(address) {
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address);
}

function clientIpAddress(request, trustEdge) {
  const edgeAddress = request.headers['x-real-ip'];
  return trustEdge && typeof edgeAddress === 'string' && isIP(edgeAddress) > 0
    ? edgeAddress
    : request.socket.remoteAddress ?? '';
}

export function createRelayServer({
  api, publicKey, resumeSecret, region = 'us-west', now = Date.now, log = () => {},
  timings: timeOptions = {}, allowLoopback = false, trustEdge = false,
} = {}) {
  if (!api || !REGION.test(region)) throw new TypeError('invalid_relay_config');
  const key = queuePublicKey(publicKey);
  const secret = resumeCredentialSecret(resumeSecret);
  const timings = { ...DEFAULT_TIMINGS, ...timeOptions };
  const queue = new MatchQueue();
  const clientsByPid = new Map();
  const matches = new Map();
  const recovering = new Map();
  const usedTickets = new Map();
  const reportBuffer = new Map();
  const ipBuckets = new Map();
  const ipSalt = randomBytes(16);
  const metrics = { forwardedFrames: 0, droppedSnapshots: 0 };
  let pendingMatches = 0;
  let pendingReports = 0;
  let config;
  let configPromise;
  let refreshAfter = -Infinity;
  let draining = false;
  let stopping = false;
  let drainStarted;
  let drainTimer;
  let resolveDrain;

  const http = createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/healthz') {
      return writeJson(response, 200, { ok: true, protocol: PROTOCOL_VERSION, draining, matches: matches.size });
    }
    return writeJson(response, 404, { ok: false });
  });
  http.requestTimeout = 10_000;
  http.headersTimeout = 5000;
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD, perMessageDeflate: false });

  function ipBudget(request) {
    const address = clientIpAddress(request, trustEdge);
    if (allowLoopback && isLoopback(address)) return true;
    const key = createHash('sha256').update(ipSalt).update(address).digest('base64url');
    const current = now();
    let counter = ipBuckets.get(key);
    if (!counter || current >= counter.until) {
      if (!counter && ipBuckets.size >= MAX_IP_BUCKETS) return false;
      counter = { used: 0, until: current + 60_000 };
      ipBuckets.set(key, counter);
    }
    if (counter.used >= 30) return false;
    counter.used++;
    return true;
  }

  function rejectUpgrade(socket, status, reason) {
    socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }

  http.on('upgrade', (request, socket, head) => {
    if (request.url !== UPGRADE_PATH) return rejectUpgrade(socket, 404, 'Not Found');
    if (stopping || sockets.clients.size >= MAX_CLIENTS) return rejectUpgrade(socket, 503, 'Unavailable');
    if (trustEdge && request.headers['x-forwarded-proto'] !== 'https') {
      return rejectUpgrade(socket, 403, 'Forbidden');
    }
    if (!ipBudget(request)) return rejectUpgrade(socket, 429, 'Too Many Requests');
    sockets.handleUpgrade(request, socket, head, (ws) => sockets.emit('connection', ws));
  });

  function error(client, code, closeCode, detail) {
    send(client.socket, { type: 'error', code, ...detail });
    if (closeCode) client.socket.close(closeCode, code);
  }

  async function refreshConfig() {
    if (configPromise) return configPromise;
    if (now() < refreshAfter) return config;
    configPromise = (async () => {
      try {
        const value = await api.config(region);
        if (!validConfig(value)) throw new Error('invalid_relay_config');
        config = value;
        refreshAfter = now() + timings.configCacheMs;
      } catch {
        config = undefined;
        refreshAfter = now() + Math.min(5000, timings.configCacheMs);
      } finally {
        configPromise = null;
      }
      return config;
    })();
    return configPromise;
  }

  function endMatch(match, report) {
    if (matches.get(match.id) === match) matches.delete(match.id);
    if (!report) return;
    log('match.ended', match.id);
    if (reportBuffer.size < MAX_REPORTS) {
      const at = now();
      reportBuffer.set(match.id, { report, deadline: at + REPORT_TTL_MS, nextAt: at, attempts: 0 });
      void transmitReport(match.id);
    } else {
      log('report.buffer_full', match.id);
    }
  }

  async function transmitReport(id) {
    const entry = reportBuffer.get(id);
    if (!entry || entry.sending || now() < entry.nextAt) return;
    if (now() >= entry.deadline) {
      log('report.expired', id);
      reportBuffer.delete(id);
      return;
    }
    if (pendingReports >= MAX_REPORT_REQUESTS) return;
    entry.sending = true;
    pendingReports++;
    try {
      await api.report(id, entry.report);
      reportBuffer.delete(id);
    } catch (cause) {
      if (cause?.status >= 400 && cause?.status < 500 && ![401, 403, 429].includes(cause.status)) {
        log('report.rejected', id);
        reportBuffer.delete(id);
      } else {
        entry.attempts++;
        entry.nextAt = now() + Math.min(15_000, 250 * 2 ** Math.min(entry.attempts, 6));
      }
    } finally {
      entry.sending = false;
      pendingReports--;
    }
  }

  async function queueClient(client, message) {
    if (draining) return error(client, 'server_draining', 1012);
    const claims = await verifyQueueTicket(message.ticket, key, region, now());
    if (message.compat !== undefined && claims.compat !== message.compat) throw new ProtocolError('incompatible_build');
    const current = await refreshConfig();
    if (client.socket.readyState !== client.socket.OPEN) return;
    if (draining) return error(client, 'server_draining', 1012);
    if (!modeEnabled(current, claims.mode)) return error(client, 'pvp_unavailable', 4000);
    if (claims.compat.split('|')[2] !== current.rulesHash) return error(client, 'incompatible_build', 4000);
    if (matches.size + pendingMatches >= current.maxMatches) return error(client, 'pvp_busy', 4000);
    if (usedTickets.has(claims.jti) || claims.exp * 1000 <= now()) throw new ProtocolError('ticket_replayed');
    if (usedTickets.size >= MAX_TICKETS) return error(client, 'pvp_busy', 4000);
    usedTickets.set(claims.jti, claims.exp * 1000);
    const previous = clientsByPid.get(claims.pid);
    if (previous?.match || previous?.pairing) return error(client, 'already_in_match', 4000);
    if (previous) {
      queue.remove(previous);
      error(previous, 'superseded', 4004);
    }
    client.pid = claims.pid;
    const entry = queue.add(client, claims, message.device, now());
    if (!entry) return error(client, 'incompatible_friend', 4000);
    clientsByPid.set(client.pid, client);
    send(client.socket, { type: 'queue.joined', mode: claims.mode, region });
  }

  function newMatch(info, entries = []) {
    const match = new RelayMatch({ info, entries, api, now, timings, secret, onEnd: endMatch, metrics });
    matches.set(match.id, match);
    return match;
  }

  async function readRecoverableMatch(id) {
    if (draining) throw new ProtocolError('server_draining');
    if (!recovering.has(id)) {
      const promise = (async () => {
        try {
          const info = await Promise.resolve().then(() => api.state(id));
          if (draining || !info || info.matchId !== id || info.region !== region
              || !['live', 'starting'].includes(info.status)
              || !UUID.test(info.homePid) || !UUID.test(info.awayPid)
              || ![info.homePid, info.awayPid].includes(info.hostPid)) {
            throw new ProtocolError('match_unavailable');
          }
          return info;
        } finally {
          recovering.delete(id);
        }
      })();
      recovering.set(id, promise);
    }
    return recovering.get(id);
  }

  async function resumeClient(client, message) {
    const claims = verifyResumeToken(message.resumeToken, secret, now());
    const existing = matches.get(claims.matchId);
    const info = existing ? null : await readRecoverableMatch(claims.matchId);
    const seatPid = claims.seat === 'home' ? info?.homePid : info?.awayPid;
    if (existing ? !existing.acceptsResume(claims.seat, claims.pid) : seatPid !== claims.pid) {
      throw new ProtocolError('match_unavailable');
    }
    const result = await api.resume(claims.matchId, {
      seat: claims.seat, pid: claims.pid, epoch: claims.epoch, requestId: message.resumeRequestId ?? randomUUID(),
    });
    if (!integer(result?.epoch, claims.epoch + 1, claims.epoch + 1)) throw new ProtocolError('resume_rejected');
    if (client.socket.readyState !== client.socket.OPEN) return;
    const match = matches.get(claims.matchId) ?? existing ?? newMatch(info);
    const previous = clientsByPid.get(claims.pid);
    if (previous && previous.match !== match) {
      queue.remove(previous);
      error(previous, 'superseded', 4004);
    }
    client.pid = claims.pid;
    if (match.resume(client, claims.seat, result.epoch, message.ackEventSeq)) {
      clientsByPid.set(client.pid, client);
    } else {
      throw new ProtocolError('match_unavailable');
    }
  }

  async function pair(entries) {
    pendingMatches++;
    const [a, b] = entries;
    for (const { client } of entries) client.pairing = true;
    const requestId = randomUUID();
    const hostPid = electHost(a, b, requestId);
    const payload = {
      requestId, hostPid, a: { pid: a.claims.pid, jti: a.claims.jti },
      b: { pid: b.claims.pid, jti: b.claims.jti },
      mode: a.claims.mode, region, compat: a.claims.compat,
      ...(a.claims.inv ? { inviteId: a.claims.inv } : {}),
    };
    try {
      const result = await api.createMatch(payload);
      if (!result || !UUID.test(result.matchId) || ![a.claims.pid, b.claims.pid].includes(result.homePid)
          || !HASH.test(result.rulesHash) || result.rulesHash !== a.claims.compat.split('|')[2]) {
        throw new ProtocolError('pvp_unavailable');
      }
      const awayPid = result.homePid === a.claims.pid ? b.claims.pid : a.claims.pid;
      const match = newMatch({ ...result, mode: payload.mode, region, compat: payload.compat, hostPid, awayPid }, entries);
      log('match.assigned', match.id);
      match.assign();
      if (stopping) match.finish('no_start');
    } catch (cause) {
      if (payload.mode !== 'friendly' && ['blocked_pair', 'recent_opponent'].includes(cause?.code)) {
        const set = cause.code === 'blocked_pair' ? 'blocked' : 'recent';
        a[set].add(b.pidHash);
        b[set].add(a.pidHash);
        for (const entry of entries) restoreQueue(entry);
      } else {
        const allowedCodes = ['already_in_match', 'pvp_busy', 'not_eligible', 'cooldown', 'update_required',
          'incompatible_build', 'invite_unavailable', 'ticket_replayed'];
        const code = allowedCodes.includes(cause?.code) ? cause.code
          : cause?.code === 'blocked_pair' ? 'invite_unavailable' : 'pvp_unavailable';
        for (const entry of entries) {
          if (UUID.test(cause?.pid) && cause.pid !== entry.claims.pid && payload.mode !== 'friendly') {
            restoreQueue(entry);
          } else {
            const detail = code === 'already_in_match' && cause.pid === entry.claims.pid && UUID.test(cause.matchId)
              ? { matchId: cause.matchId } : undefined;
            error(entry.client, code, 4000, detail);
          }
        }
      }
    } finally {
      for (const { client } of entries) client.pairing = false;
      pendingMatches--;
    }
  }

  function restoreQueue(entry) {
    const { client, claims } = entry;
    if (client.socket.readyState !== client.socket.OPEN || clientsByPid.get(claims.pid) !== client) return;
    if (draining) return error(client, 'server_draining', 1012);
    queue.restore(entry);
  }

  sockets.on('connection', (socket) => {
    const client = { socket, alive: true, authenticated: false, authenticating: false, budget: new PacketBudget(now()) };
    const helloTimer = setTimeout(() => {
      if (!client.authenticated) error(client, 'hello_timeout', 4000);
    }, timings.helloMs);
    socket.on('error', () => socket.terminate());
    socket.on('pong', () => { client.alive = true; });
    socket.relayClient = client;

    socket.on('message', async (raw, binary) => {
      try {
        const budgetResult = client.budget.allow(raw.length, now(), binary ? raw[0] : null,
          client.match?.hostSeat !== undefined && client.match.hostSeat === client.seat);
        if (budgetResult) {
          const current = now();
          if (!client.rateViolations || current >= client.rateViolations.until) {
            client.rateViolations = { count: 0, until: current + 1000 };
          }
          client.rateViolations.count++;
          if (budgetResult === 'bandwidth_exceeded' || client.rateViolations.count >= 24) {
            return error(client, budgetResult, 4000);
          }
          if (client.rateViolations.count === 1) error(client, budgetResult);
          return;
        }

        if (!client.authenticated) {
          if (binary || client.authenticating) return error(client, 'hello_required', 4000);
          const message = readControl(raw);
          if (message.type !== 'hello') return error(client, 'hello_required', 4000);
          client.authenticating = true;
          try {
            if (message.ticket !== undefined) await queueClient(client, message);
            else await resumeClient(client, message);
            client.authenticated = true;
            clearTimeout(helloTimer);
          } finally {
            client.authenticating = false;
          }
          return;
        }

        if (binary) {
          if (!client.match) return error(client, 'invalid_state');
          return client.match.handleFrame(client, raw, readFrame(raw));
        }
        const message = readControl(raw);
        if (message.type === 'ping') return send(socket, { type: 'pong', id: message.id, serverMs: now() });
        if (client.match) return client.match.handleControl(client, message);
        if (message.type === 'queue.leave') {
          queue.remove(client);
          return socket.close(1000, 'queue left');
        }
        return error(client, 'invalid_state');
      } catch (cause) {
        if (cause instanceof ProtocolError) return error(client, cause.code, client.authenticated ? undefined : 4000);
        if (!client.authenticated && cause?.status === 409) return error(client, 'resume_rejected', 4000);
        if (!client.authenticated && cause?.status === 404) return error(client, 'match_unavailable', 4000);
        log('relay.request_failed', client.match?.id);
        return error(client, 'pvp_unavailable', client.authenticated ? undefined : 4000);
      }
    });

    socket.on('close', () => {
      clearTimeout(helloTimer);
      queue.remove(client);
      if (client.pid && clientsByPid.get(client.pid) === client) clientsByPid.delete(client.pid);
      client.match?.disconnect(client);
    });
  });

  function tick() {
    const current = now();
    if (!draining) void refreshConfig();
    for (const [id, expiry] of usedTickets) if (current >= expiry) usedTickets.delete(id);
    for (const [id, ip] of ipBuckets) if (current >= ip.until) ipBuckets.delete(id);
    for (const entry of queue.entries()) {
      const { client, claims } = entry;
      if (claims.exp * 1000 <= current || !modeEnabled(config, claims.mode)) {
        queue.remove(client);
        error(client, claims.exp * 1000 <= current ? 'ticket_expired' : 'pvp_unavailable', 4000);
        continue;
      }
      if (claims.mode === 'friendly') continue;
      const waitMs = current - entry.queuedAt;
      if (!entry.offeredCpu && waitMs >= 30_000) {
        entry.offeredCpu = true;
        send(client.socket, { type: 'queue.cpu_offer' });
      }
      if (!entry.offeredChallenge && waitMs >= 90_000) {
        entry.offeredChallenge = true;
        send(client.socket, { type: 'queue.challenge_offer' });
      }
    }

    if (!draining && config?.mode !== 'off') {
      const capacity = Math.min(MAX_MATCH_REQUESTS - pendingMatches,
        (config?.maxMatches ?? 0) - matches.size - pendingMatches);
      for (let index = 0; index < capacity; index++) {
        const entries = queue.pair(current);
        if (!entries) break;
        void pair(entries);
      }
    }
    for (const match of matches.values()) match.tick(current);
    for (const id of reportBuffer.keys()) void transmitReport(id);
    if (draining && !stopping && matches.size === 0 && pendingMatches === 0 && reportBuffer.size === 0) {
      void stop();
    }
  }

  const tickTimer = setInterval(tick, timings.queueTickMs);
  const heartbeat = setInterval(() => {
    for (const ws of sockets.clients) {
      if (!ws.relayClient.alive || ws.bufferedAmount > 256 * 1024) {
        ws.terminate();
        continue;
      }
      if (ws.readyState !== ws.OPEN) continue;
      ws.relayClient.alive = false;
      ws.ping();
    }
  }, timings.heartbeatMs);

  async function stop() {
    if (stopping) return drainStarted;
    stopping = true;
    clearInterval(tickTimer);
    clearInterval(heartbeat);
    clearTimeout(drainTimer);
    await Promise.all([...matches.values()].map(async (match) => {
      await match.checkpoint(true);
      match.migrate();
    }));
    for (const ws of sockets.clients) ws.close(1012, 'relay restart');
    const closeDeadline = setTimeout(() => {
      for (const ws of sockets.clients) ws.terminate();
    }, 500);
    await Promise.all([
      new Promise((resolve) => sockets.close(resolve)),
      new Promise((resolve) => http.close(resolve)),
    ]);
    clearTimeout(closeDeadline);
    resolveDrain?.();
  }

  function drain(ms = timings.drainMs) {
    if (drainStarted) return drainStarted;
    draining = true;
    drainStarted = new Promise((resolve) => { resolveDrain = resolve; });
    log('relay.draining');
    for (const { client } of queue.entries()) {
      send(client.socket, { type: 'server.draining', retryAfterMs: 500 });
      client.socket.close(1012, 'relay restart');
      queue.remove(client);
    }
    drainTimer = setTimeout(() => { void stop(); }, ms);
    tick();
    return drainStarted;
  }

  function close() {
    const done = drain(0);
    void stop();
    return done;
  }

  function stats() {
    return { queue: queue.size, matches: matches.size, sockets: sockets.clients.size, draining, ...metrics };
  }

  return { http, sockets, drain, close, stats };
}

function start(env = process.env) {
  const allowLoopback = env.RELAY_ALLOW_LOOPBACK === '1' && env.NODE_ENV !== 'production';
  const trustEdge = env.RELAY_TRUST_EDGE === '1';
  if (env.NODE_ENV === 'production' && (!trustEdge || !env.RELAY_REGION)) throw new Error('production_relay_requires_trusted_tls_edge');
  const port = Number(env.PORT ?? 8080);
  if (!integer(port, 1, 65535)) throw new Error('invalid_relay_port');
  const railwayDrainSeconds = Number(env.RAILWAY_DEPLOYMENT_DRAINING_SECONDS ?? 900);
  const drainMs = allowLoopback && env.RELAY_DRAIN_MS !== undefined ? Number(env.RELAY_DRAIN_MS)
    : Math.max(0, (railwayDrainSeconds - 5) * 1000);
  if (!integer(drainMs, 0, 3_600_000)) throw new Error('invalid_relay_drain');
  const api = createApiClient({ origin: env.ELEVENWARD_API_ORIGIN, token: env.ELEVENWARD_RELAY_SERVICE_TOKEN, allowLoopback });
  const log = (event, matchId) => console.info(JSON.stringify(matchId ? { event, matchId } : { event }));
  const relay = createRelayServer({
    api, publicKey: env.ELEVENWARD_PVP_TICKET_PUBLIC_KEY, resumeSecret: env.RELAY_RESUME_SECRET,
    region: env.RELAY_REGION, allowLoopback, trustEdge, timings: { drainMs }, log,
  });
  relay.http.listen(port, '::', () => log('relay.listening'));
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.once(signal, () => { void relay.drain(); });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    start();
  } catch {
    console.error(JSON.stringify({ event: 'relay.invalid_configuration' }));
    process.exitCode = 1;
  }
}
