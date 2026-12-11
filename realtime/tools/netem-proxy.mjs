import { createConnection, createServer } from 'node:net';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

export const profiles = {
  'good-wifi': { delayMs: 20, jitterMs: 5 },
  'busy-4g': { delayMs: 60, jitterMs: 30, stallChance: 0.01, stallMs: 240 },
  train: { delayMs: 120, jitterMs: 80, stallChance: 0.03, stallMs: 480, outageEveryMs: 60_000, outageMs: 2_000 },
  handover: { resetAfterMs: 90_000 },
  'far-region': { delayMs: 150, jitterMs: 20 },
  'school-wifi': { refuse: true },
  drain: {},
};

const laneBudget = 1_048_576;
const forbidden = 'HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n';

// A TCP proxy can delay segments, but dropping stream bytes would corrupt the
// protocol. Variable stalls approximate the impact of packet retransmissions.
function shapeStream(source, destination, profile, now, random, epoch, abort) {
  const frames = [];
  let queuedBytes = 0;
  let timer;
  let ended = false;
  let blocked = false;
  let lastDue = 0;

  function flush() {
    timer = undefined;
    while (!blocked && frames.length > 0) {
      const delay = frames[0].due - now();
      if (delay > 0) {
        timer = setTimeout(flush, delay);
        return;
      }
      const { chunk } = frames.shift();
      queuedBytes -= chunk.length;
      if (!destination.write(chunk)) {
        blocked = true;
        source.pause();
      }
    }
    if (!blocked && !frames.length && ended) destination.end();
  }

  source.on('data', (chunk) => {
    const { delayMs = 0, jitterMs = 0, stallChance = 0, stallMs = 0, outageEveryMs, outageMs } = profile;
    const arrival = now();
    let due = arrival + Math.max(0, delayMs + (2 * random() - 1) * jitterMs);
    if (random() < stallChance) due += stallMs;
    if (outageEveryMs) {
      const elapsed = due - epoch;
      const intoCycle = elapsed % outageEveryMs;
      if (elapsed >= outageEveryMs && intoCycle < outageMs) due += outageMs - intoCycle;
    }
    lastDue = Math.max(lastDue, due);
    queuedBytes += chunk.length;
    if (queuedBytes > laneBudget) return abort();
    frames.push({ chunk, due: lastDue });
    if (timer === undefined && !blocked) flush();
  });
  source.on('end', () => {
    ended = true;
    if (timer === undefined && !blocked) flush();
  });
  destination.on('drain', () => {
    blocked = false;
    flush();
    if (!blocked) source.resume();
  });
  return () => {
    clearTimeout(timer);
    frames.length = 0;
  };
}

export function createNetemProxy({ targetHost = '127.0.0.1', targetPort, profile = {}, random = Math.random }) {
  const connections = new Set();
  const epoch = performance.now();
  const server = createServer({ allowHalfOpen: true }, (client) => {
    connections.add(client);
    client.once('close', () => connections.delete(client));
    if (profile.refuse) {
      client.on('error', () => {});
      client.resume();
      client.end(forbidden);
      return;
    }
    const upstream = createConnection({ host: targetHost, port: targetPort, allowHalfOpen: true });
    client.setNoDelay(true);
    upstream.setNoDelay(true);
    const abort = () => { client.destroy(); upstream.destroy(); };
    const cleanupUpload = shapeStream(client, upstream, profile, () => performance.now(), random, epoch, abort);
    const cleanupDownload = shapeStream(upstream, client, profile, () => performance.now(), random, epoch, abort);
    const reset = profile.resetAfterMs && setTimeout(() => {
      if (client.readyState === 'open') client.resetAndDestroy();
      else client.destroy();
      upstream.destroy();
    }, profile.resetAfterMs);
    function cleanup(socket) {
      if (!socket.readableEnded || !socket.writableFinished) abort();
      if (!client.destroyed || !upstream.destroyed) return;
      clearTimeout(reset);
      cleanupUpload();
      cleanupDownload();
    }
    client.once('close', () => cleanup(client));
    upstream.once('close', () => cleanup(upstream));
    client.on('error', abort);
    upstream.on('error', abort);
  });
  return {
    server,
    close() {
      for (const client of connections) client.destroy();
      return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}

async function main() {
  const { values } = parseArgs({ options: {
    profile: { type: 'string', default: 'good-wifi' },
    port: { type: 'string', default: '8091' },
    'target-host': { type: 'string', default: '127.0.0.1' },
    'target-port': { type: 'string', default: '8090' },
  } });
  const profile = Object.hasOwn(profiles, values.profile) && profiles[values.profile];
  const port = Number(values.port);
  const targetPort = Number(values['target-port']);
  if (!profile || ![port, targetPort].every((value) => Number.isInteger(value) && value > 0 && value <= 65_535)) {
    throw new Error('Use a supported profile and valid TCP ports');
  }
  const proxy = createNetemProxy({ targetHost: values['target-host'], targetPort, profile });
  proxy.server.on('error', () => { process.stderr.write('Could not bind the local proxy\n'); process.exitCode = 1; });
  proxy.server.listen(port, '127.0.0.1', () => {
    process.stdout.write(`Proxy listening on local port ${port} (${values.profile})\n`);
  });
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => void proxy.close());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(({ message }) => { process.stderr.write(`${message}\n`); process.exitCode = 1; });
}
