import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createConnection, createServer } from 'node:net';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { WebSocket } from 'ws';
import { listen } from '../tools/fixture.mjs';
import { createNetemProxy, profiles } from '../tools/netem-proxy.mjs';

async function echoTarget(t) {
  const sockets = new Set();
  const target = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.pipe(socket);
  });
  const port = await listen(target);
  t.after(() => new Promise((resolve) => {
    for (const socket of sockets) socket.destroy();
    target.close(resolve);
  }));
  return port;
}

test('TCP impairment applies delay and preserves byte order through stalls and half-close', { timeout: 2500 }, async (t) => {
  const targetPort = await echoTarget(t);
  const profile = { delayMs: 18, jitterMs: 10, stallChance: 0.1, stallMs: 70 };
  const randomValues = [0.99, 0, 0, 0.99];
  const proxy = createNetemProxy({ targetPort, profile, random: () => randomValues.shift() ?? 0.99 });
  const port = await listen(proxy.server);
  t.after(() => proxy.close());
  const client = createConnection({ host: '127.0.0.1', port });
  t.after(() => client.destroy());
  await once(client, 'connect');
  const chunks = [];
  client.on('data', (chunk) => chunks.push(chunk));
  const completed = once(client, 'end');
  const start = performance.now();
  client.write('first / ');
  await delay(7);
  client.end('second');
  await completed;
  assert.equal(Buffer.concat(chunks).toString(), 'first / second');
  assert.ok(performance.now() - start >= 75, 'configured stall must affect the stream');
});

test('handover terminates a live connection', { timeout: 2500 }, async (t) => {
  const targetPort = await echoTarget(t);
  const proxy = createNetemProxy({ targetPort, profile: { resetAfterMs: 60 } });
  const port = await listen(proxy.server);
  t.after(() => proxy.close());
  const client = createConnection({ host: '127.0.0.1', port });
  await new Promise((resolve) => {
    client.on('error', () => {});
    client.on('close', resolve);
  });
  assert.equal(client.destroyed, true);
});

test('School Wi-Fi profile rejects a plaintext WebSocket upgrade with 403', { timeout: 2500 }, async (t) => {
  const proxy = createNetemProxy({ profile: profiles['school-wifi'] });
  const port = await listen(proxy.server);
  t.after(() => proxy.close());
  const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/pvp`);
  t.after(() => {
    socket.on('error', () => {});
    socket.terminate();
  });
  const [, response] = await once(socket, 'unexpected-response');
  assert.equal(response.statusCode, 403);
  response.resume();
});
