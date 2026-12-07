import { randomUUID, createHash, generateKeyPairSync } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { SignJWT } from 'jose';
import { WebSocket } from 'ws';

export const REGION = 'us-west';
export const RULES_HASH = 'a'.repeat(64);
export const COMPAT = `1|sim-v1|${RULES_HASH}|2026.8.0|${'b'.repeat(64)}`;
export const DEVICE = { performance: 3, thermal: 0, lowPower: false, battery: 82, charging: false, rttMs: 25 };
export const RULES = { squad: { forward: { overall: 75, finishing: 80 }, defender: { overall: 75, defending: 80 } } };

export function fixtureKeys() {
  return generateKeyPairSync('ed25519');
}

export function opponentHash(pid) {
  return createHash('sha256').update(pid).digest('hex').slice(0, 32);
}

export function queueTicket(privateKey, { region = REGION, ...claims } = {}) {
  return new SignJWT({
    pid: randomUUID(), dn: 'Blue Falcon 482', kit: 'test-club', mmr: 1500, mode: 'quick', compat: COMPAT,
    blk: [], recent: [], generated: 'Blue Falcon 482', generatedOnly: false, flagged: false, ...claims,
  })
    .setProtectedHeader({ alg: 'EdDSA' })
    .setIssuer('elevenward-api')
    .setAudience(`elevenward-rt:${region}`)
    .setJti(randomUUID())
    .setIssuedAt()
    .setExpirationTime('2m')
    .sign(privateKey);
}

export function snapshot({ sequence = 1, simMs = 50, keyframe = false, score = [0, 0], eventSequence = 0,
  ballX = 0, ballZ = 0, ballVx = 0, actorVx = 0, phase = 2, actors = 0, actorParamBytes = 0 } = {}) {
  const mask = (1 << actors) - 1;
  const stride = 15 + actorParamBytes;
  const frame = Buffer.alloc(55 + actors * stride);
  frame[0] = 0x20;
  frame[1] = Number(keyframe);
  frame.writeUInt16LE(sequence & 0xffff, 2);
  frame.writeUInt32LE(simMs, 4);
  frame.writeUInt32LE(simMs, 8);
  frame[14] = phase;
  frame[15] = 1;
  frame.writeUInt32LE(simMs, 16);
  frame[22] = score[0];
  frame[23] = score[1];
  frame[25] = 11;
  frame[26] = 255;
  frame[27] = 255;
  frame.writeUInt16LE(eventSequence & 0xffff, 30);
  frame.writeUInt32LE(mask, 32);
  frame.writeInt16LE(Math.round(ballX * 512), 40);
  frame.writeInt16LE(Math.round(ballZ * 512), 44);
  frame.writeInt16LE(Math.round(ballVx * 100), 46);
  for (let index = 0; index < actors; index++) frame.writeInt8(actorVx, 55 + index * stride + 7);
  return frame;
}

export function input({ sequence = 1, simMs = 50, snapAck = 0 } = {}) {
  const frame = Buffer.alloc(20);
  frame[0] = 0x10;
  frame.writeUInt16LE(sequence & 0xffff, 1);
  frame.writeUInt32LE(simMs, 3);
  frame.writeUInt16LE(snapAck & 0xffff, 7);
  frame.writeInt16LE(32767, 11);
  frame[15] = 127;
  return frame;
}

export function event(kind, { sequence = 1, simMs = 50, body = [] } = {}) {
  const frame = Buffer.alloc(8 + body.length);
  frame[0] = 0x30;
  frame.writeUInt16LE(sequence & 0xffff, 1);
  frame.writeUInt32LE(simMs, 3);
  frame[7] = kind;
  frame.set(body, 8);
  return frame;
}

export function eventHash(frames) {
  return frames.reduce((hash, frame) => createHash('sha256').update(hash).update(frame).digest(), Buffer.alloc(32)).toString('hex');
}

export async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

export async function openPeer(url, { onBinary, recordControls = true } = {}) {
  const socket = new WebSocket(url, { perMessageDeflate: false, handshakeTimeout: 5_000 });
  const events = new EventEmitter();
  const controls = [];
  let closeInfo;
  socket.on('error', () => {});
  socket.on('close', (code, reason) => {
    closeInfo = { code, reason: reason.toString() };
    events.emit('closed', closeInfo);
  });
  socket.on('message', (data, binary) => {
    if (binary) {
      onBinary?.(data);
      events.emit('binary', data);
      return;
    }
    const message = JSON.parse(data.toString());
    if (recordControls) {
      controls.push(message);
      if (controls.length > 64) controls.shift();
    }
    events.emit('control', message);
  });
  await once(socket, 'open');

  function waitFor(eventName, accepts, timeoutMs, label, failOnClose = true) {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => done(new Error(`Timed out waiting for ${label}`)), timeoutMs);
      function done(error, value) {
        clearTimeout(timeout);
        events.off(eventName, next);
        if (failOnClose) events.off('closed', onClose);
        if (error) reject(error);
        else resolve(value);
      }
      function next(value) {
        if (accepts(value)) done(null, value);
      }
      function onClose({ code }) { done(new Error(`Socket closed (${code}) before ${label}`)); }
      if (closeInfo && failOnClose) return onClose(closeInfo);
      events.on(eventName, next);
      if (failOnClose) events.on('closed', onClose);
    });
  }

  return {
    socket, controls,
    send: (body) => socket.send(Buffer.isBuffer(body) ? body : JSON.stringify(body)),
    wait(type, { where = () => true, timeoutMs = 2_000 } = {}) {
      const accepts = (value) => value.type === type && where(value);
      const prior = controls.findIndex(accepts);
      if (prior !== -1) return Promise.resolve(controls.splice(prior, 1)[0]);
      return waitFor('control', accepts, timeoutMs, type).then((message) => {
        const index = controls.indexOf(message);
        if (index !== -1) controls.splice(index, 1);
        return message;
      });
    },
    binary: (where, timeoutMs = 2_000) => waitFor('binary', where, timeoutMs, 'binary frame'),
    closed: (timeoutMs = 2_000) => closeInfo ? Promise.resolve(closeInfo) :
      waitFor('closed', () => true, timeoutMs, 'socket closure', false),
  };
}

export function hello(peer, claims, device = DEVICE) {
  peer.send({ type: 'hello', protocol: 1, ...claims, ...(device ? { device } : {}) });
}

export async function loadPair(left, right) {
  const both = [left, right];
  const assignments = await Promise.all(both.map((peer) => peer.wait('match.assigned', { timeoutMs: 10_000 })));
  for (const peer of both) peer.send({ type: 'loaded' });
  await Promise.all(both.map((peer) => peer.wait('match.start', { timeoutMs: 10_000 })));
  const hostIndex = assignments.findIndex(({ seat, hostSeat }) => seat === hostSeat);
  if (hostIndex === -1) throw new Error('Match did not assign a host');
  return { assignments, host: both[hostIndex], guest: both[1 - hostIndex], hostIndex };
}
