const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const PROTOCOL_VERSION = 1;
export const MAX_PAYLOAD = 16_384;
export const INPUT = 0x10;
export const SNAPSHOT = 0x20;
export const EVENT = 0x30;
export const SNAPSHOT_HEADER = 40;
export const SNAPSHOT_BALL = 15;
export const ACTOR_BASE = 15;
export const EVENT_KIND = Object.freeze({
  GOAL: 1, DECISION: 2, PHASE: 3, RESTART: 4, SENT_OFF: 5, SUB: 6,
  KICK: 7, SHOOTOUT_KICK: 8, HALF_TIME: 9, FULL_TIME: 10, REPLAY_WINDOW: 11,
});

export class ProtocolError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export function integer(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max;
}

export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOnly(value, keys) {
  return Object.keys(value).every((key) => keys.includes(key));
}

function optional(value, validate) {
  return value === undefined || validate(value);
}

function readDevice(value) {
  if (value === undefined) return {};
  if (!isRecord(value)
      || !hasOnly(value, ['performance', 'thermal', 'lowPower', 'battery', 'charging', 'rttMs'])
      || !optional(value.performance, (n) => integer(n, 0, 3))
      || !optional(value.thermal, (n) => integer(n, 0, 3))
      || !optional(value.lowPower, (b) => typeof b === 'boolean')
      || !optional(value.battery, (n) => integer(n, 0, 100))
      || !optional(value.charging, (b) => typeof b === 'boolean')
      || !optional(value.rttMs, (n) => integer(n, 0, 5000))) {
    throw new ProtocolError('invalid_hello');
  }
  return value;
}

export function readControl(raw) {
  let body;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new ProtocolError('invalid_control');
  }
  if (!isRecord(body)) throw new ProtocolError('invalid_control');
  switch (body.type) {
    case 'hello': {
      if (body.protocol !== PROTOCOL_VERSION) throw new ProtocolError('update_required');
      if (typeof body.ticket === 'string' && body.ticket.length <= MAX_PAYLOAD - 512
          && hasOnly(body, ['type', 'protocol', 'ticket', 'device', 'compat'])
          && optional(body.compat, (value) => typeof value === 'string' && value.length <= 300)) {
        return { ...body, device: readDevice(body.device) };
      }
      if (typeof body.resumeToken === 'string' && body.resumeToken.length <= 512
          && hasOnly(body, ['type', 'protocol', 'resumeToken', 'resumeRequestId', 'ackSnapSeq', 'ackEventSeq'])
          && optional(body.resumeRequestId, (value) => typeof value === 'string' && REQUEST_ID.test(value))
          && optional(body.ackSnapSeq, (value) => integer(value, 0, 65535))
          && optional(body.ackEventSeq, (value) => integer(value, 0, 65535))) {
        return body;
      }
      throw new ProtocolError('invalid_hello');
    }
    case 'ping':
      if (hasOnly(body, ['type', 'id']) && integer(body.id, 0, 0xffffffff)) return body;
      break;
    case 'loaded':
    case 'leave':
    case 'bye.background':
    case 'queue.leave':
      if (hasOnly(body, ['type'])) return body;
      break;
    case 'emote':
      if (hasOnly(body, ['type', 'emote']) && integer(body.emote, 0, 5)) return body;
      break;
    case 'emote.mute':
      if (hasOnly(body, ['type', 'muted']) && typeof body.muted === 'boolean') return body;
      break;
    default:
      break;
  }
  throw new ProtocolError('invalid_control');
}

function readInput(raw) {
  if (raw.length < 20) throw new ProtocolError('invalid_frame');
  const count = raw[19];
  if (count > 4 || raw.length !== 20 + 17 * count || (raw[16] & ~7)) {
    throw new ProtocolError('invalid_frame');
  }
  for (let offset = 20; offset < raw.length; offset += 17) {
    const kind = raw[offset + 2];
    const actor = raw[offset + 10];
    if (!integer(kind, 1, 7) || (actor > 21 && actor !== 255)) {
      throw new ProtocolError('invalid_frame');
    }
  }
  return { type: INPUT, ackEventSeq: raw.readUInt16LE(9) };
}

function countBits(value) {
  let count = 0;
  while (value !== 0) {
    value &= value - 1;
    count++;
  }
  return count;
}

function readSnapshot(raw) {
  const bodyOffset = SNAPSHOT_HEADER + SNAPSHOT_BALL;
  if (raw.length < bodyOffset) throw new ProtocolError('invalid_frame');
  const mask = raw.readUInt32LE(32);
  const actorCount = countBits(mask);
  const bodySize = raw.length - bodyOffset;
  const actorSize = actorCount === 0 ? 0 : bodySize / actorCount;
  if ((raw[1] & ~3) || raw[14] > 10 || raw[15] > 4 || raw[22] > 40 || raw[23] > 40
      || (mask & ~0x3fffff) || raw.readUInt32LE(36) !== 0
      || (actorCount === 0 ? bodySize !== 0 : !integer(actorSize, ACTOR_BASE, 256))) {
    throw new ProtocolError('invalid_frame');
  }
  return {
    type: SNAPSHOT,
    keyframe: Boolean(raw[1] & 1),
    simSlow: Boolean(raw[1] & 2),
    seq: raw.readUInt16LE(2),
    simTimeMs: raw.readUInt32LE(4),
    hostSendMs: raw.readUInt32LE(8),
    phase: raw[14],
    period: raw[15],
    homeScore: raw[22],
    awayScore: raw[23],
    eventSeq: raw.readUInt16LE(30),
    mask,
    actorSize,
  };
}

const EVENT_BODY_LENGTH = new Map([
  [EVENT_KIND.GOAL, 3],
  [EVENT_KIND.DECISION, 12],
  [EVENT_KIND.PHASE, 2],
  [EVENT_KIND.RESTART, 9],
  [EVENT_KIND.SENT_OFF, 1],
  [EVENT_KIND.SUB, 2],
  [EVENT_KIND.KICK, 2],
  [EVENT_KIND.SHOOTOUT_KICK, 3],
  [EVENT_KIND.HALF_TIME, 0],
  [EVENT_KIND.FULL_TIME, 4],
  [EVENT_KIND.REPLAY_WINDOW, 9],
]);

function readEvent(raw) {
  if (raw.length < 8 || raw.length > 256) throw new ProtocolError('invalid_frame');
  const kind = raw[7];
  const bodyLength = raw.length - 8;
  const seq = raw.readUInt16LE(1);
  if (seq === 0 || EVENT_BODY_LENGTH.get(kind) !== bodyLength) {
    throw new ProtocolError('invalid_frame');
  }
  if ((kind === EVENT_KIND.GOAL && raw[8] > 1)
      || (kind === EVENT_KIND.DECISION && (raw[8] > 6 || raw[18] > 3 || raw[19] > 3))
      || (kind === EVENT_KIND.PHASE && (raw[8] > 10 || raw[9] > 10))
      || (kind === EVENT_KIND.RESTART && raw[8] > 10)
      || (kind === EVENT_KIND.KICK && (raw[8] > 21 || raw[9] > 4))
      || (kind === EVENT_KIND.SHOOTOUT_KICK && (raw[8] > 1 || raw[10] > 1))
      || (kind === EVENT_KIND.FULL_TIME && (raw[8] > 40 || raw[9] > 40 || raw[10] > 2))) {
    throw new ProtocolError('invalid_frame');
  }
  return { type: EVENT, kind, seq, simTimeMs: raw.readUInt32LE(3) };
}

export function readFrame(raw) {
  switch (raw[0]) {
    case INPUT: return readInput(raw);
    case SNAPSHOT: return readSnapshot(raw);
    case EVENT: return readEvent(raw);
    default: throw new ProtocolError('invalid_frame');
  }
}
