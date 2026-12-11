import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createRelayServer } from '../src/server.js';
import { COMPAT, DEVICE, event, eventHash, fixtureKeys, hello, input, listen, loadPair, openPeer, opponentHash,
  queueTicket, REGION, snapshot } from '../tools/fixture.mjs';
import { createStubApi, createStubApiServer } from '../tools/stub-api.mjs';

const keys = fixtureKeys();
const sourcePath = fileURLToPath(new URL('../src/server.js', import.meta.url));
const originFor = (port) => `http://127.0.0.1:${port}`;
const wsOn = (port) => `ws://127.0.0.1:${port}/v1/pvp`;
const syntheticResumeSecret = () => randomBytes(32).toString('hex');
const guestDevice = { ...DEVICE, performance: 0, thermal: 3 };

async function eventually(predicate, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(10);
  }
  throw new Error('Timed out waiting for relay state');
}

async function setup(t, { now = Date.now, mode = 'quick', timings = {} } = {}) {
  const api = createStubApi({ mode, now });
  const relay = createRelayServer({ api, now, publicKey: keys.publicKey, resumeSecret: syntheticResumeSecret(),
    region: REGION, allowLoopback: true, timings: { queueTickMs: 10, ...timings } });
  const port = await listen(relay.http);
  const peers = new Set();
  t.after(async () => {
    for (const peer of peers) peer.socket.terminate();
    await relay.close();
  });
  async function connect(claims, { device = DEVICE, ticket, onBinary } = {}) {
    const peer = await openPeer(wsOn(port), { onBinary });
    peers.add(peer);
    hello(peer, { ticket: ticket ?? await queueTicket(keys.privateKey, claims) }, device);
    return peer;
  }
  async function connectionForResume(token, ack = {}) {
    const peer = await openPeer(wsOn(port));
    peers.add(peer);
    hello(peer, { resumeToken: token, ...ack }, null);
    return peer;
  }
  return { api, relay, port, connect, connectionForResume };
}

async function start(fixture) {
  const host = await fixture.connect();
  const guest = await fixture.connect({}, { device: guestDevice });
  const pair = await loadPair(host, guest);
  assert.equal(pair.host, host);
  await host.wait('snapshot.request');
  return pair;
}

function reportFor(api, matchId) {
  return eventually(() => api.reports.find((report) => report.matchId === matchId));
}

function waitFrame(peer, marker) {
  return peer.binary((frame) => frame[0] === marker);
}

function expectNoControl(peer, type) {
  assert.equal(peer.controls.some((message) => message.type === type), false);
}

async function verifyPong(peer, id) {
  const pong = peer.wait('pong', { where: (message) => message.id === id });
  peer.send({ type: 'ping', id });
  await pong;
}

test('R-1 quick pairing elects a host, loads both peers, and forwards snapshots, inputs and events', async (t) => {
  const fixture = await setup(t);
  const { host, guest, assignments, hostIndex } = await start(fixture);
  const assigned = assignments[hostIndex];
  assert.equal(assigned.matchId, assignments[1 - hostIndex].matchId);
  assert.notEqual(assigned.seat, assignments[1 - hostIndex].seat);
  assert.equal(assigned.hostSeat, assigned.seat);
  assert.equal(typeof assigned.resumeToken, 'string');
  assert.equal(assigned.opponentName, 'Blue Falcon 482');
  assert.equal(assigned.opponentKit, 'test-club');
  assert.equal(fixture.api.matches.get(assigned.matchId).status, 'live');
  const guestFrame = waitFrame(guest, 0x20);
  const keyframe = snapshot({ keyframe: true, actors: 1 });
  host.send(keyframe);
  assert.deepEqual(await guestFrame, keyframe);
  const hostFrame = waitFrame(host, 0x10);
  const stick = input();
  guest.send(stick);
  assert.deepEqual(await hostFrame, stick);
  const guestEvent = waitFrame(guest, 0x30);
  const end = guest.wait('match.end');
  const fullTime = event(10, { simMs: 55, body: [0, 0, 2, 0] });
  host.send(fullTime);
  assert.deepEqual(await guestEvent, fullTime);
  await end;
  const report = await reportFor(fixture.api, assigned.matchId);
  assert.equal(report.eventHash, eventHash([fullTime]));
  assert.equal(report.endReason, 'fulltime');
  assert.equal(report.homeScore, 0);
  assert.equal(report.awayScore, 0);
});

test('R-1 friend pairing uses the same invite and displays generated names when either player is under 13', async (t) => {
  const fixture = await setup(t, { mode: 'friends' });
  const firstInvite = randomUUID();
  const secondInvite = randomUUID();
  const first = await fixture.connect({ mode: 'friendly', inv: firstInvite, generatedOnly: true });
  const otherInvite = await fixture.connect({ mode: 'friendly', inv: secondInvite });
  await Promise.all([first.wait('queue.joined'), otherInvite.wait('queue.joined')]);
  expectNoControl(first, 'match.assigned');
  const invited = await fixture.connect({ mode: 'friendly', inv: firstInvite, dn: 'OptionalAlias' });
  const { assignments } = await loadPair(first, invited);
  assert.equal(fixture.api.matches.get(assignments[0].matchId).inviteId, firstInvite);
  assert.equal(assignments[0].opponentName, 'Blue Falcon 482');
  assert.equal(assignments[1].opponentName, 'Blue Falcon 482');
  expectNoControl(otherInvite, 'match.assigned');
});

test('R-2 rating range widens in five-second steps and the CPU and friend offers fire while waiting', async (t) => {
  let now = Date.now();
  const fixture = await setup(t, { now: () => now });
  const low = await fixture.connect({ mmr: 1300 });
  const high = await fixture.connect({ mmr: 1450 });
  await Promise.all([low.wait('queue.joined'), high.wait('queue.joined')]);
  now += 4999;
  await delay(30);
  assert.equal(fixture.api.matches.size, 0);
  now += 1;
  await loadPair(low, high);

  const waiting = await fixture.connect({ mmr: 2000 });
  await waiting.wait('queue.joined');
  now += 29_999;
  await delay(25);
  expectNoControl(waiting, 'queue.cpu_offer');
  now += 1;
  await waiting.wait('queue.cpu_offer');
  now += 60_000;
  await waiting.wait('queue.challenge_offer');
});

test('R-3 blocks in either direction and recent quick opponents are excluded', async (t) => {
  const fixture = await setup(t);
  const pid = randomUUID();
  const blockedPid = randomUUID();
  const recentPid = randomUUID();
  const left = await fixture.connect({ pid });
  const blocked = await fixture.connect({ pid: blockedPid, blk: [opponentHash(pid)] });
  const recent = await fixture.connect({ pid: recentPid, recent: [opponentHash(pid), opponentHash(blockedPid)] });
  await Promise.all([left.wait('queue.joined'), blocked.wait('queue.joined'), recent.wait('queue.joined')]);
  await delay(35);
  assert.equal(fixture.api.matches.size, 0);
  const eligible = await fixture.connect({ blk: [opponentHash(blockedPid), opponentHash(recentPid)] });
  await loadPair(left, eligible);
  expectNoControl(blocked, 'match.assigned');
  expectNoControl(recent, 'match.assigned');
});

test('R-4 ticket replay and R-4b an unknown signature are rejected', async (t) => {
  const fixture = await setup(t);
  const ticket = await queueTicket(keys.privateKey);
  const first = await fixture.connect({}, { ticket });
  await first.wait('queue.joined');
  const replay = await fixture.connect({}, { ticket });
  const badSignature = await fixture.connect({}, { ticket: await queueTicket(fixtureKeys().privateKey) });
  for (const peer of [replay, badSignature]) {
    const error = await peer.wait('error');
    assert.ok(error.code);
    assert.notEqual((await peer.closed()).code, 1000);
    expectNoControl(peer, 'queue.joined');
  }
});

test('R-5 pairs only peers in the same compatibility bucket', async (t) => {
  const fixture = await setup(t);
  const first = await fixture.connect();
  const incompatible = await fixture.connect({ compat: COMPAT.replace('sim-v1', 'sim-v2') });
  await Promise.all([first.wait('queue.joined'), incompatible.wait('queue.joined')]);
  await delay(35);
  assert.equal(fixture.api.matches.size, 0);
  const matching = await fixture.connect();
  await loadPair(first, matching);
  expectNoControl(incompatible, 'match.assigned');
});

async function runProcess(t, apiPort, serviceToken, resumeSecret) {
  const reservation = createServer();
  const port = await listen(reservation);
  await new Promise((resolve) => reservation.close(resolve));
  const child = spawn(process.execPath, [sourcePath], {
    env: {
      NODE_ENV: 'test', PORT: String(port), RELAY_REGION: REGION, RELAY_ALLOW_LOOPBACK: '1',
      RELAY_DRAIN_MS: '350', RELAY_RESUME_SECRET: resumeSecret, ELEVENWARD_RELAY_SERVICE_TOKEN: serviceToken,
      ELEVENWARD_PVP_TICKET_PUBLIC_KEY: keys.publicKey.export({ type: 'spki', format: 'pem' }),
      ELEVENWARD_API_ORIGIN: originFor(apiPort),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let listening = false;
  const stdout = createInterface({ input: child.stdout });
  stdout.on('line', (line) => { if (line === '{"event":"relay.listening"}') listening = true; });
  let diagnostics = '';
  child.stderr.on('data', (chunk) => { diagnostics = `${diagnostics}${chunk}`.slice(-512); });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
  });
  await eventually(async () => {
    if (child.exitCode !== null) throw new Error(`Relay process exited with code ${child.exitCode}: ${diagnostics.trim()}`);
    if (!listening) return false;
    try {
      return (await fetch(`${originFor(port)}/healthz`, { signal: AbortSignal.timeout(200) })).ok;
    } catch { return false; }
  }, 15_000);
  return { child, port };
}

for (const [name, signal] of [['R-6 SIGTERM drains', 'SIGTERM'], ['R-6b hard kill', 'SIGKILL']]) {
  test(`${name} and a second relay resumes both seats from the API checkpoint`, { timeout: 45_000 }, async (t) => {
    const api = createStubApi();
    const resumeSecret = syntheticResumeSecret();
    const serviceToken = randomBytes(32).toString('hex');
    const apiServer = createStubApiServer(api, serviceToken);
    const apiPort = await listen(apiServer);
    t.after(() => new Promise((resolve) => apiServer.close(resolve)));
    const relayA = await runProcess(t, apiPort, serviceToken, resumeSecret);
    const relayB = await runProcess(t, apiPort, serviceToken, resumeSecret);
    const clients = new Set();
    t.after(() => { for (const client of clients) client.socket.terminate(); });
    async function connect(port, auth, device) {
      const peer = await openPeer(wsOn(port));
      clients.add(peer);
      hello(peer, auth, device);
      return peer;
    }
    const left = await connect(relayA.port, { ticket: await queueTicket(keys.privateKey) }, DEVICE);
    const right = await connect(relayA.port, { ticket: await queueTicket(keys.privateKey) }, guestDevice);
    const { assignments } = await loadPair(left, right);
    const checkpointEvent = event(1, { body: [0, 9, 255] });
    const firstKeyframe = waitFrame(right, 0x20);
    left.send(snapshot({ keyframe: true, ballZ: -53, score: [1, 0] }));
    await firstKeyframe;
    const received = waitFrame(right, 0x30);
    left.send(checkpointEvent);
    await received;
    await eventually(() => api.matches.get(assignments[0].matchId).checkpoint?.eventSeq === 1, 7_000);

    const queued = signal === 'SIGTERM' ? await connect(relayA.port, { ticket: await queueTicket(keys.privateKey) }, DEVICE) : null;
    if (queued) await queued.wait('queue.joined');
    const lateGoal = event(1, { sequence: 2, simMs: 100, body: [0, 9, 255] });
    if (signal === 'SIGKILL') {
      const received = waitFrame(right, 0x30);
      left.send(lateGoal);
      assert.deepEqual(await received, lateGoal);
    }
    const exited = once(relayA.child, 'exit');
    const migration = signal === 'SIGTERM' && left.wait('relay.migrate');
    relayA.child.kill(signal);
    if (migration) {
      const draining = await eventually(async () => {
        try {
          const response = await fetch(`${originFor(relayA.port)}/healthz`, { signal: AbortSignal.timeout(150) });
          return (await response.json()).draining;
        }
        catch { return false; }
      }, 300);
      assert.equal(draining, true);
      await queued.wait('server.draining');
      const inFlight = waitFrame(left, 0x10);
      const stick = input();
      right.send(stick);
      assert.deepEqual(await inFlight, stick);
      await migration;
    }
    await exited;
    assert.equal((await left.closed()).code, signal === 'SIGTERM' ? 1012 : 1006);
    await right.closed();

    const second = await Promise.all(assignments.map((assignment) => connect(relayB.port,
      { resumeToken: assignment.resumeToken, ackEventSeq: signal === 'SIGKILL' ? 2 : 1 }, null)));
    const resumed = await Promise.all(second.map((client) => client.wait('match.resumed')));
    for (const [index, result] of resumed.entries()) {
      assert.notEqual(result.resumeToken, assignments[index].resumeToken);
    }
    const host = second[0];
    const guest = second[1];
    const request = await host.wait('snapshot.request');
    assert.equal(request.observerEventSeq, 1);
    assert.equal(request.afterEventSeq, 1);
    const score = signal === 'SIGKILL' ? 2 : 1;
    if (score === 2) {
      const replayed = waitFrame(guest, 0x30);
      host.send(lateGoal);
      assert.deepEqual(await replayed, lateGoal);
    }
    const keyframe = snapshot({ keyframe: true, sequence: 2, simMs: 300, eventSequence: score, score: [score, 0] });
    const mirrored = waitFrame(guest, 0x20);
    host.send(keyframe);
    assert.deepEqual(await mirrored, keyframe);
    const fullTime = event(10, { sequence: score + 1, simMs: 350, body: [score, 0, 0, 0] });
    const end = guest.wait('match.end');
    host.send(fullTime);
    await end;
    const report = await reportFor(api, assignments[0].matchId);
    assert.equal(report.endReason, 'fulltime');
    assert.equal(report.homeScore, score);
    if (signal === 'SIGKILL') {
      assert.ok(report.integrityFlags.includes('observation_lost'));
      assert.ok(!report.integrityFlags.includes('score_without_goal'));
      assert.ok(!report.integrityFlags.includes('event_gap'));
    }
    assert.equal(report.eventHash, eventHash(score === 2 ? [checkpointEvent, lateGoal, fullTime] : [checkpointEvent, fullTime]));
  });
}

test('R-6c a forced guest socket close rotates the resume token and asks for a keyframe', async (t) => {
  const fixture = await setup(t);
  const { host, guest, assignments, hostIndex } = await start(fixture);
  const old = assignments[1 - hostIndex].resumeToken;
  guest.socket.terminate();
  await guest.closed();
  const replacement = await fixture.connectionForResume(old, { ackEventSeq: 0, ackSnapSeq: 0 });
  const { resumeToken } = await replacement.wait('match.resumed');
  assert.notEqual(resumeToken, old);
  await host.wait('snapshot.request');
  const stale = await fixture.connectionForResume(old);
  assert.ok((await stale.wait('error')).code);
  const wanted = waitFrame(replacement, 0x20);
  const recovery = snapshot({ keyframe: true, sequence: 7 });
  host.send(recovery);
  assert.deepEqual(await wanted, recovery);
});

test('R-7 a peer missing the load deadline produces a no-start report', async (t) => {
  const fixture = await setup(t, { timings: { loadMs: 180 } });
  const left = await fixture.connect();
  const right = await fixture.connect();
  const [assigned, idle] = await Promise.all([left.wait('match.assigned'), right.wait('match.assigned')]);
  left.send({ type: 'loaded' });
  const report = await reportFor(fixture.api, assigned.matchId);
  assert.equal(report.endReason, 'no_start');
  assert.equal(report.unloadedSeat, idle.seat);
  assert.equal((await left.wait('queue.rejoin')).reason, 'no_start');
  expectNoControl(left, 'match.start');
});

test('R-8 backpressure drops deltas, requests a keyframe and preserves reliable events', async (t) => {
  const fixture = await setup(t);
  const left = await fixture.connect();
  const observed = [];
  const right = await fixture.connect({}, { device: guestDevice, onBinary: (frame) => observed.push(frame) });
  await loadPair(left, right);
  await left.wait('snapshot.request');
  const [, guestSocket] = [...fixture.relay.sockets.clients];
  const seed = waitFrame(right, 0x20);
  left.send(snapshot({ keyframe: true }));
  await seed;
  // Pause the guest and cork the relay's socket so bufferedAmount crosses the
  // real write watermark without relying on OS loopback send-buffer sizes.
  await delay(500);
  right.socket.pause();
  guestSocket._socket.cork();
  const reliable = waitFrame(right, 0x30);
  const halfTime = event(9, { simMs: 100 });
  try {
    for (let sequence = 2; sequence < 9; sequence++) {
      left.send(snapshot({ sequence, simMs: 50 + sequence, keyframe: true, actors: 22, actorParamBytes: 241 }));
    }
    await eventually(() => guestSocket.bufferedAmount > 32 * 1024);
    const repaired = left.wait('snapshot.request');
    left.send(snapshot({ sequence: 9, simMs: 90 }));
    await repaired;
    left.send(snapshot({ sequence: 10, simMs: 95 }));
    left.send(halfTime);
    await verifyPong(left, 8);
  } finally {
    guestSocket._socket.uncork();
    right.socket.resume();
  }
  assert.deepEqual(await reliable, halfTime);
  assert.deepEqual(observed.filter((frame) => frame[0] === 0x20).map((frame) => frame.readUInt16LE(2)),
    [1, 2, 3, 4, 5, 6, 7, 8]);
  const restored = waitFrame(right, 0x20);
  const keyframe = snapshot({ keyframe: true, sequence: 11, simMs: 120, eventSequence: 1 });
  left.send(keyframe);
  assert.deepEqual(await restored, keyframe);
  assert.equal(fixture.relay.stats().droppedSnapshots, 2);
});

test('R-9 emote presets, mute and input rate limit are enforced', async (t) => {
  let now = Date.now();
  const fixture = await setup(t, { now: () => now });
  const { host, guest } = await start(fixture);
  const firstEmote = guest.wait('emote');
  host.send({ type: 'emote', emote: 2 });
  assert.equal((await firstEmote).emote, 2);
  const malformed = host.wait('error', { where: (message) => message.code === 'invalid_control' });
  host.send({ type: 'emote', emote: 2, text: 'synthetic extra field' });
  await malformed;
  expectNoControl(guest, 'emote');
  host.send({ type: 'emote', emote: 3 });
  await verifyPong(host, 1);
  expectNoControl(guest, 'emote');
  now += 3_001;
  guest.send({ type: 'emote.mute', muted: true });
  await verifyPong(guest, 2);
  host.send({ type: 'emote', emote: 4 });
  await verifyPong(host, 3);
  expectNoControl(guest, 'emote');
  guest.send({ type: 'emote.mute', muted: false });
  await verifyPong(guest, 5);
  for (let count = 3; count <= 10; count++) {
    now += 3_001;
    const delivered = guest.wait('emote');
    host.send({ type: 'emote', emote: count % 6 });
    await delivered;
  }
  now += 3_001;
  host.send({ type: 'emote', emote: 0 });
  await verifyPong(host, 6);
  expectNoControl(guest, 'emote');

  let forwardedInputs = 0;
  host.socket.on('message', (data, binary) => { if (binary && data[0] === 0x10) forwardedInputs++; });
  for (let sequence = 1; sequence <= 91; sequence++) guest.send(input({ sequence }));
  await verifyPong(guest, 4);
  await delay(25);
  assert.equal(forwardedInputs, 90);
});

for (const { name, frames, expected } of [
  { name: 'clean synthetic stream', frames: [{ wall: 200, sim: 200, ballX: 0.5 }, { wall: 400, sim: 400, ballX: 1 }], expected: [] },
  { name: 'unrealistic speed', frames: [{ wall: 200, sim: 200, ballVx: 0, actors: 1, actorVx: 127 }], expected: ['actor_speed'] },
  { name: 'teleport', frames: [{ wall: 200, sim: 200, ballX: 20 }], expected: ['ball_teleport'] },
  { name: 'phantom goal', frames: [{ wall: 200, sim: 200, score: [1, 0] }, { wall: 850, sim: 850, score: [1, 0] }], expected: ['score_without_goal'] },
  { name: 'accelerated clock', frames: Array.from({ length: 51 }, (_, index) => ({ wall: (index + 1) * 200, sim: (index + 1) * 260 })), expected: ['clock_rate'] },
]) {
  test(`R-10 observer handles ${name}`, async (t) => {
    const epoch = Date.now();
    let now = epoch;
    const fixture = await setup(t, { now: () => now });
    const { host, guest, assignments } = await start(fixture);
    const startFrame = waitFrame(guest, 0x20);
    host.send(snapshot({ keyframe: true, sequence: 1, simMs: 0, actors: 1 }));
    await startFrame;
    let sequence = 2;
    for (const { wall, sim, ...fields } of frames) {
      now = epoch + wall;
      const rendered = waitFrame(guest, 0x20);
      host.send(snapshot({ sequence: sequence++, simMs: sim, ...fields }));
      await rendered;
    }
    const last = frames.at(-1);
    const finished = guest.wait('match.end');
    const forwarded = waitFrame(guest, 0x30);
    host.send(event(10, { simMs: last.sim + 1, body: [...(last.score ?? [0, 0]), last.score ? 0 : 2, 0] }));
    await forwarded;
    now += 501;
    await finished;
    const report = await reportFor(fixture.api, assignments[0].matchId);
    if (expected.length === 0) assert.deepEqual(report.integrityFlags, []);
    else for (const flag of expected) assert.ok(report.integrityFlags.includes(flag), `${flag} missing: ${report.integrityFlags}`);
  });
}

test('R-10 a witnessed goal is retained in the canonical result without an integrity flag', async (t) => {
  const epoch = Date.now();
  let now = epoch;
  const fixture = await setup(t, { now: () => now });
  const { host, guest, assignments } = await start(fixture);
  const keyframe = waitFrame(guest, 0x20);
  host.send(snapshot({ keyframe: true, simMs: 100, ballZ: -53, score: [1, 0] }));
  await keyframe;
  const goal = event(1, { simMs: 100, body: [0, 9, 255] });
  const goalFrame = waitFrame(guest, 0x30);
  host.send(goal);
  assert.deepEqual(await goalFrame, goal);
  now += 50;
  const ending = guest.wait('match.end');
  const fullTime = event(10, { sequence: 2, simMs: 150, body: [1, 0, 0, 0] });
  const finalFrame = waitFrame(guest, 0x30);
  host.send(fullTime);
  await finalFrame;
  now += 501;
  await ending;
  const report = await reportFor(fixture.api, assignments[0].matchId);
  assert.equal(report.homeScore, 1);
  assert.equal(report.awayScore, 0);
  assert.deepEqual(report.integrityFlags, []);
  assert.equal(report.eventHash, eventHash([goal, fullTime]));
});

test('R-10 an in-goal sample cannot witness two separate goals', async (t) => {
  let now = Date.now();
  const fixture = await setup(t, { now: () => now });
  const { host, guest, assignments } = await start(fixture);
  const keyframe = waitFrame(guest, 0x20);
  host.send(snapshot({ keyframe: true, simMs: 100, ballZ: -53, score: [1, 0] }));
  await keyframe;
  const frames = [event(1, { simMs: 100, body: [0, 9, 255] }),
    event(1, { sequence: 2, simMs: 160, body: [0, 10, 255] }),
    event(10, { sequence: 3, simMs: 200, body: [2, 0, 0, 0] })];
  const ending = guest.wait('match.end');
  for (const frame of frames) {
    const delivered = waitFrame(guest, 0x30);
    host.send(frame);
    await delivered;
  }
  now += 501;
  await ending;
  const report = await reportFor(fixture.api, assignments[0].matchId);
  assert.ok(report.integrityFlags.includes('score_without_goal'));
});
