import { createHash, createHmac, createPublicKey, timingSafeEqual } from 'node:crypto';
import { jwtVerify } from 'jose';
import { integer, ProtocolError } from './protocol.js';

export const MATCH_MODES = new Set(['friendly', 'quick', 'ranked']);
export const REGION = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const HASH = /^[0-9a-f]{64}$/;
const SHORT_HASH = /^[0-9a-f]{32}$/;
const COMPAT = /^1\|[a-zA-Z0-9._-]{1,64}\|[0-9a-f]{64}\|[a-zA-Z0-9._-]{1,64}\|[0-9a-f]{64}$/;
const SAFE_NAME = /^[^\p{Cc}\p{Cf}]{1,48}$/u;
const CLUB = /^[a-zA-Z0-9._-]{1,48}$/;
const MATCH_RESUME_TTL_MS = 32 * 60_000;

function validHashes(value, max) {
  return Array.isArray(value) && value.length <= max
    && value.every((hash) => typeof hash === 'string' && SHORT_HASH.test(hash));
}

export function publicIdHash(pid) {
  return createHash('sha256').update(pid).digest('hex').slice(0, 32);
}

export function queuePublicKey(value) {
  const key = typeof value === 'string'
    ? createPublicKey(value.replaceAll('\\n', '\n'))
    : value;
  if (!(key?.type === 'public' && key.asymmetricKeyType === 'ed25519')
      && !(key?.type === 'public' && key.algorithm?.name === 'Ed25519')) {
    throw new TypeError('invalid_pvp_public_key');
  }
  return key;
}

export async function verifyQueueTicket(ticket, key, region, nowMs) {
  try {
    const { payload, protectedHeader } = await jwtVerify(ticket, key, {
      issuer: 'elevenward-api',
      audience: `elevenward-rt:${region}`,
      algorithms: ['EdDSA'],
      requiredClaims: ['iat', 'exp', 'jti'],
      currentDate: new Date(nowMs),
    });
    const now = Math.floor(nowMs / 1000);
    if (!['JWT', undefined].includes(protectedHeader.typ)
        || payload.aud !== `elevenward-rt:${region}`
        || !integer(payload.iat, now - 120, now + 2)
        || !integer(payload.exp, now + 1, payload.iat + 120)
        || typeof payload.jti !== 'string' || !UUID.test(payload.jti)
        || typeof payload.pid !== 'string' || !UUID.test(payload.pid)
        || typeof payload.dn !== 'string' || !SAFE_NAME.test(payload.dn)
        || typeof payload.generated !== 'string' || !SAFE_NAME.test(payload.generated)
        || typeof payload.generatedOnly !== 'boolean'
        || typeof payload.kit !== 'string' || !CLUB.test(payload.kit)
        || !integer(payload.mmr, 0, 10_000) || !MATCH_MODES.has(payload.mode)
        || typeof payload.compat !== 'string' || !COMPAT.test(payload.compat)
        || !validHashes(payload.blk, 200) || !validHashes(payload.recent, 3)
        || typeof payload.flagged !== 'boolean'
        || (payload.mode === 'friendly' ? typeof payload.inv !== 'string' || !UUID.test(payload.inv) : payload.inv !== undefined)) {
      throw new Error('invalid_claims');
    }
    return payload;
  } catch {
    throw new ProtocolError('invalid_ticket');
  }
}

export function resumeCredentialSecret(value) {
  const key = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
  if (!Buffer.isBuffer(key) || key.length < 32) throw new TypeError('invalid_resume_secret');
  return key;
}

export function createResumeToken({ matchId, seat, pid, epoch, createdAt }, key) {
  // Store only the public profile id. Every authenticated return consumes the preceding epoch.
  const exp = Math.ceil((createdAt + MATCH_RESUME_TTL_MS) / 1000);
  const data = `${matchId}|${seat}|${pid}|${epoch}|${exp}`;
  const encoded = Buffer.from(data).toString('base64url');
  const mac = createHmac('sha256', key).update(data).digest('base64url');
  return `${encoded}.${mac}`;
}

export function verifyResumeToken(token, key, nowMs) {
  const fields = token.split('.');
  if (fields.length !== 2 || !fields.every((value) => /^[a-zA-Z0-9_-]+$/.test(value))) {
    throw new ProtocolError('invalid_resume');
  }
  const plain = Buffer.from(fields[0], 'base64url');
  const claim = plain.toString('utf8');
  const signature = Buffer.from(fields[1], 'base64url');
  const mac = createHmac('sha256', key).update(claim).digest();
  if (signature.length !== mac.length || !timingSafeEqual(signature, mac)) {
    throw new ProtocolError('invalid_resume');
  }
  const [matchId, seat, pid, rawEpoch, rawExp, extra] = claim.split('|');
  const epoch = Number(rawEpoch);
  const exp = Number(rawExp);
  if (extra !== undefined || !matchId || !UUID.test(matchId) || !pid || !UUID.test(pid)
      || !['home', 'away'].includes(seat) || !integer(epoch, 0, 1_000_000)
      || !integer(exp, Math.floor(nowMs / 1000) + 1, Number.MAX_SAFE_INTEGER)
      || rawEpoch !== String(epoch) || rawExp !== String(exp)) {
    throw new ProtocolError('invalid_resume');
  }
  return { matchId, seat, pid, epoch, exp };
}
