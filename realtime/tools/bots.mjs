import { setTimeout as wait } from 'node:timers/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { createRelayServer } from '../src/server.js';
import { createNetemProxy, profiles } from './netem-proxy.mjs';
import { createStubApi } from './stub-api.mjs';
import { COMPAT, DEVICE, event, fixtureKeys, hello, input, listen, loadPair, openPeer, queueTicket, snapshot } from './fixture.mjs';

const latencyLimitMs = 2500;
const millisecondsPerBucket = 0.1;
const histogramSize = Math.round(latencyLimitMs / millisecondsPerBucket) + 1;

function recordLatency(buckets, durationMs) {
  const roundedUp = Math.ceil(durationMs / millisecondsPerBucket);
  buckets[Math.min(buckets.length - 1, roundedUp)]++;
}

function percentile(buckets, count, p) {
  if (!count) return null;
  let seen = 0;
  for (let i = 0; i < buckets.length; i++) {
    seen += buckets[i];
    if (seen >= count * p) return Number((i * millisecondsPerBucket).toFixed(1));
  }
  return null;
}

async function run(matchCount, durationSeconds, profileName) {
  const { publicKey, privateKey } = fixtureKeys();
  const api = createStubApi({ maxMatches: matchCount, mode: 'friends' });
  const relay = createRelayServer({ api, publicKey, resumeSecret: randomBytes(32), allowLoopback: true,
    timings: { queueTickMs: 10 } });
  const loopbackLatency = new Uint32Array(histogramSize);
  const forwardingLatency = new Uint32Array(histogramSize);
  const arrivedAt = new WeakMap();
  let measuringSince = Infinity;
  let forwardedByRelay = 0;
  // Instrument only this synthetic service. Compare receipt by the relay's WS
  // callback to the return of the same frame's WS enqueue, excluding socket I/O.
  relay.sockets.on('connection', (socket) => {
    socket.prependListener('message', (frame, binary) => {
      if (!binary || frame[0] !== 0x20) return;
      const received = performance.now();
      if (received >= measuringSince) arrivedAt.set(frame, received);
    });
    const send = socket.send;
    socket.send = function (data, ...args) {
      const forwarded = send.call(this, data, ...args);
      const received = Buffer.isBuffer(data) ? arrivedAt.get(data) : undefined;
      if (received !== undefined) {
        recordLatency(forwardingLatency, performance.now() - received);
        forwardedByRelay++;
      }
      return forwarded;
    };
  });
  const port = await listen(relay.http);
  let proxy;
  const peers = new Set();
  const pairs = [];
  let sent = 0;
  let forwarded = 0;
  let unexpectedClosures = 0;
  let stopping = false;
  const loopDelay = monitorEventLoopDelay({ resolution: 10 });
  loopDelay.enable();
  try {
    let clientPort = port;
    if (profileName) {
      proxy = createNetemProxy({ targetPort: port, profile: profiles[profileName] });
      clientPort = await listen(proxy.server);
    }
    const url = `ws://127.0.0.1:${clientPort}/v1/pvp`;
    async function addPair() {
      const pending = new Float64Array(1_024);
      const invite = randomUUID();
      async function open(traffic) {
        const peer = await openPeer(url, { onBinary: traffic });
        peers.add(peer);
        peer.socket.once('close', () => { if (!stopping) unexpectedClosures++; });
        return peer;
      }
      const [left, right, leftTicket, rightTicket] = await Promise.all([
        open(), open((frame) => {
          if (frame[0] !== 0x20) return;
          const started = pending[frame.readUInt16LE(2) % pending.length];
          if (started < measuringSince) return;
          forwarded++;
          recordLatency(loopbackLatency, performance.now() - started);
        }),
        queueTicket(privateKey, { mode: 'friendly', inv: invite, compat: COMPAT }),
        queueTicket(privateKey, { mode: 'friendly', inv: invite, compat: COMPAT }),
      ]);
      hello(left, { ticket: leftTicket });
      hello(right, { ticket: rightTicket }, { ...DEVICE, performance: 0, thermal: 3 });
      const pair = await loadPair(left, right);
      if (pair.host !== left) throw new Error('Synthetic high-performance peer was not elected host');
      return { ...pair, pending, joinedAt: performance.now(), nextSnapshot: 0, nextInput: 0, inputSeq: 1, snapSeq: 1 };
    }

    function tick() {
      const now = performance.now();
      for (const pair of pairs) {
        if (now >= pair.nextSnapshot && pair.host.socket.readyState === 1) {
          const seq = pair.snapSeq++;
          pair.nextSnapshot += 50;
          if (pair.nextSnapshot < now) pair.nextSnapshot = now + 50;
          const frame = snapshot({ sequence: seq, simMs: Math.trunc(now - pair.joinedAt), keyframe: seq % 20 === 1,
            actors: seq % 20 === 1 ? 22 : 12, actorParamBytes: 12 });
          const sentAt = performance.now();
          pair.pending[seq % pair.pending.length] = sentAt;
          pair.host.send(frame);
          if (sentAt >= measuringSince) sent++;
        }
        if (now >= pair.nextInput && pair.guest.socket.readyState === 1) {
          pair.nextInput += 1000 / 30;
          if (pair.nextInput < now) pair.nextInput = now + 1000 / 30;
          pair.guest.send(input({ sequence: pair.inputSeq++, simMs: Math.trunc(now - pair.joinedAt), snapAck: pair.snapSeq - 1 }));
        }
      }
    }

    const timer = setInterval(tick, 4);
    try {
      for (let i = 0; i < matchCount; i += 12) {
        const batch = await Promise.all(Array.from({ length: Math.min(12, matchCount - i) }, () => addPair()));
        batch.forEach((pair, index) => {
          pair.nextSnapshot = performance.now() + (i + index) % 50;
          pair.nextInput = performance.now() + (i + index) % 33;
          pairs.push(pair);
        });
      }
      process.stdout.write(`Loaded ${pairs.length} matches\n`);
      const warmup = Math.min(30, Math.ceil(durationSeconds / 10));
      await wait(warmup * 1_000);
      global.gc?.();
      const memory = [process.memoryUsage()];
      loopDelay.reset();
      measuringSince = performance.now();
      for (let remaining = durationSeconds; remaining > 0;) {
        const seconds = Math.min(60, remaining);
        await wait(seconds * 1_000);
        global.gc?.();
        memory.push(process.memoryUsage());
        remaining -= seconds;
        process.stdout.write(`Matched ${pairs.length} pairs for ${Math.round((performance.now() - measuringSince) / 1000)} s\n`);
      }
      process.stdout.write(`${JSON.stringify({ concurrentMatches: pairs.length, durationSeconds, sentSnapshots: sent,
        forwardedSnapshots: forwarded, loopbackP99Ms: percentile(loopbackLatency, forwarded, 0.99),
        relayForwardedSnapshotSamples: forwardedByRelay, relayForwardP99Ms: percentile(forwardingLatency, forwardedByRelay, 0.99),
        latencyP99CappedAtMs: latencyLimitMs, eventLoopP99Ms: loopDelay.percentile(99) / 1e6, unexpectedClosures,
        rssBytes: memory.map((value) => value.rss), heapUsedBytes: memory.map((value) => value.heapUsed),
        gcBeforeSamples: typeof global.gc === 'function', relayStats: relay.stats() })}\n`);
    } finally {
      clearInterval(timer);
    }

    stopping = true;
    const endings = pairs.map(({ host, guest, joinedAt }) => {
      const finished = guest.wait('match.end', { timeoutMs: 10_000 });
      host.send(event(10, { simMs: Math.trunc(performance.now() - joinedAt), body: [0, 0, 2, 0] }));
      return finished;
    });
    const ended = await Promise.all(endings);
    const reportDeadline = Date.now() + 10_000;
    while (api.reports.length < matchCount && Date.now() < reportDeadline) await wait(10);
    process.stdout.write(`${JSON.stringify({ ended: ended.length, relayReports: api.reports.length })}\n`);
    if (unexpectedClosures || !forwarded || !forwardedByRelay || api.reports.length !== matchCount) process.exitCode = 1;
  } finally {
    stopping = true;
    loopDelay.disable();
    for (const peer of peers) peer.socket.terminate();
    await proxy?.close();
    await relay.close();
  }
}

const { values } = parseArgs({ options: {
  matches: { type: 'string', default: '1' },
  'duration-seconds': { type: 'string', default: '3' },
  profile: { type: 'string' },
} });
const matches = Number(values.matches);
const duration = Number(values['duration-seconds']);
if (!Number.isInteger(matches) || matches < 1 || matches > 400 || !Number.isInteger(duration) || duration < 1 || duration > 1_200 ||
    (values.profile && !Object.hasOwn(profiles, values.profile))) {
  process.stderr.write('Use 1–400 matches, 1–1200 seconds, and an optional supported network profile\n');
  process.exitCode = 1;
} else {
  try {
    await run(matches, duration, values.profile);
  } catch (error) {
    process.stderr.write(`Synthetic relay run failed: ${error.message}\n`);
    process.exitCode = 1;
  }
}
