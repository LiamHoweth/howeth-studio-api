import { createHash } from 'node:crypto';
import { publicIdHash } from './tickets.js';

export function modeEnabled(config, mode) {
  switch (config?.mode) {
    case 'ranked': return true;
    case 'quick': return mode !== 'ranked';
    case 'friends': return mode === 'friendly';
    default: return false;
  }
}

function ratingBand(waitMs) {
  return Math.min(400, 100 + 50 * Math.floor(Math.max(0, waitMs) / 5000));
}

function mayPair(a, b, now) {
  const left = a.claims;
  const right = b.claims;
  if (left.pid === right.pid || a.blocked.has(b.pidHash) || b.blocked.has(a.pidHash)) return false;
  if (left.mode === 'friendly') return left.inv === right.inv;
  const waitMs = now - Math.min(a.queuedAt, b.queuedAt);
  return left.flagged === right.flagged && !a.recent.has(b.pidHash) && !b.recent.has(a.pidHash)
    && Math.abs(left.mmr - right.mmr) <= ratingBand(waitMs);
}

function deviceScore({ performance = 1, thermal = 0, lowPower = false, battery = 100, charging = false, rttMs = 250 }) {
  return performance * 100 - thermal * 150 - (lowPower ? 140 : 0)
    - (!charging && battery <= 20 ? 180 : 0) - Math.min(rttMs, 1000) / 5;
}

export function electHost(a, b, tieSeed) {
  const left = deviceScore(a.device);
  const right = deviceScore(b.device);
  if (left !== right) return (left > right ? a : b).claims.pid;
  // Backend match UUID does not exist until after the persisted host election.
  // Creation's independent request UUID provides the same unbiased tie break.
  const ordered = [a.claims.pid, b.claims.pid].sort();
  return ordered[createHash('sha256').update(tieSeed).digest()[0] % 2];
}

export class MatchQueue {
  #entries = new Map();
  #buckets = new Map();
  #invites = new Map();

  get size() { return this.#entries.size; }

  add(client, claims, device, now) {
    const bucketKey = `${claims.mode}|${claims.compat}`;
    const entry = {
      client, claims, device, queuedAt: now, bucketKey, pidHash: publicIdHash(claims.pid),
      blocked: new Set(claims.blk), recent: new Set(claims.recent),
      offeredCpu: false, offeredChallenge: false,
    };
    return this.restore(entry);
  }

  restore(entry) {
    const { client, claims, bucketKey } = entry;
    if (claims.inv) {
      const previous = this.#invites.get(claims.inv);
      if (previous && previous.claims.compat !== claims.compat) return null;
      this.#invites.set(claims.inv, entry);
    }
    this.#entries.set(client, entry);
    if (!this.#buckets.has(bucketKey)) this.#buckets.set(bucketKey, new Set());
    this.#buckets.get(bucketKey).add(entry);
    return entry;
  }

  remove(client) {
    const entry = this.#entries.get(client);
    if (!entry) return;
    const bucket = this.#buckets.get(entry.bucketKey);
    bucket.delete(entry);
    if (bucket.size === 0) this.#buckets.delete(entry.bucketKey);
    if (entry.claims.inv && this.#invites.get(entry.claims.inv) === entry) {
      this.#invites.delete(entry.claims.inv);
    }
    this.#entries.delete(client);
  }

  *entries() { yield* this.#entries.values(); }

  pair(now) {
    for (const bucket of this.#buckets.values()) {
      for (const left of bucket) {
        for (const right of bucket) {
          if (left === right || !mayPair(left, right, now)) continue;
          this.remove(left.client);
          this.remove(right.client);
          return [left, right];
        }
      }
    }
    return null;
  }
}
