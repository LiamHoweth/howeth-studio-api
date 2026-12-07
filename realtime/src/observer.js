import { createHash } from 'node:crypto';
import { EVENT_KIND, SNAPSHOT_BALL, SNAPSHOT_HEADER } from './protocol.js';

export const GENESIS_EVENT_HASH = '0'.repeat(64);
const MAX_BODY_SAMPLE_RATE_MS = 200;
const GOAL_WINDOW_MS = 500;
const IN_PLAY = 2;
const POSITION_SCALE = 512;
const MAX_EVENT_DIGESTS = 128;

export function hashEvent(prior, frame) {
  return createHash('sha256').update(Buffer.from(prior, 'hex')).update(frame).digest('hex');
}

function readBall(raw) {
  const offset = SNAPSHOT_HEADER;
  return {
    x: raw.readInt16LE(offset) / POSITION_SCALE,
    y: raw.readInt16LE(offset + 2) / POSITION_SCALE,
    z: raw.readInt16LE(offset + 4) / POSITION_SCALE,
    speed: Math.hypot(raw.readInt16LE(offset + 6), raw.readInt16LE(offset + 8), raw.readInt16LE(offset + 10)) / 100,
  };
}

function readActors(raw, { mask, actorSize }) {
  const actors = new Map();
  let offset = SNAPSHOT_HEADER + SNAPSHOT_BALL;
  for (let id = 0; id < 22; id++) {
    if (!(mask & (1 << id))) continue;
    actors.set(id, {
      x: raw.readInt16LE(offset) / POSITION_SCALE,
      z: raw.readInt16LE(offset + 2) / POSITION_SCALE,
      speed: Math.hypot(raw.readInt8(offset + 7), raw.readInt8(offset + 8)) / 10,
    });
    offset += actorSize;
  }
  return actors;
}

function groundDistance(a, b) {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

function inGoalMouth(ball) {
  return Math.abs(ball.z) >= 52.59 && Math.abs(ball.x) <= 3.66 && ball.y >= -0.05 && ball.y <= 2.44;
}

function newerSnapshot(seq, previous) {
  const delta = (seq - previous + 65536) & 65535;
  return delta > 0 && delta < 32768;
}

export class Observer {
  constructor({ onlineRules = {}, checkpoint = null, recovered = false } = {}) {
    this.eventSeq = checkpoint?.eventSeq ?? 0;
    this.eventHash = checkpoint?.eventHash ?? GENESIS_EVENT_HASH;
    this.scores = [checkpoint?.homeScore ?? 0, checkpoint?.awayScore ?? 0];
    this.simTimeMs = checkpoint?.simTimeMs ?? 0;
    this.flags = new Set(checkpoint?.integrityFlags ?? []);
    this.actorMaxSpeed = (Number.isFinite(onlineRules.actorMaxSpeedMps) && onlineRules.actorMaxSpeedMps >= 3
      && onlineRules.actorMaxSpeedMps <= 12 ? onlineRules.actorMaxSpeedMps : 9) * 1.15;
    this.changeEnds = onlineRules.changeEnds !== false;
    this.replay = recovered;
    this.latest = null;
    this.latestBody = null;
    this.clockStart = null;
    this.recentGoals = [];
    this.goalMouthSide = 0;
    this.pendingGoals = [];
    this.pendingScore = null;
    this.recentEvents = new Map();
    this.fullTime = checkpoint?.fullTime === true;
    this.lastEventSimMs = null;
    this.revision = 0;
  }

  flag(code) {
    if (!this.flags.has(code)) {
      this.flags.add(code);
      this.revision++;
    }
  }

  resetSnapshotBaseline() {
    this.latest = null;
    this.latestBody = null;
    this.clockStart = null;
    this.recentGoals = [];
    this.goalMouthSide = 0;
  }

  #goalObserved(goal) {
    const index = this.recentGoals.findIndex((point) => {
      let sign = goal.team === 0 ? 1 : -1;
      if (this.changeEnds && (point.period === 1 || point.period === 3)) sign *= -1;
      return (point.period === 4 || point.sign === sign) && Math.abs(point.simTimeMs - goal.simTimeMs) <= GOAL_WINDOW_MS;
    });
    if (index === -1) return false;
    this.recentGoals.splice(index, 1);
    return true;
  }

  #checkGoals(simTimeMs, final = false) {
    this.pendingGoals = this.pendingGoals.filter((goal) => {
      if (this.#goalObserved(goal)) return false;
      if (final || simTimeMs > goal.simTimeMs + GOAL_WINDOW_MS) {
        this.flag('score_without_goal');
        return false;
      }
      return true;
    });
    if (this.pendingScore) {
      if (this.pendingScore.home <= this.scores[0] && this.pendingScore.away <= this.scores[1]) {
        this.pendingScore = null;
      } else if (final || simTimeMs > this.pendingScore.simTimeMs + GOAL_WINDOW_MS) {
        this.flag('score_without_goal');
        this.pendingScore = null;
      }
    }
  }

  #checkClock(header, atMs) {
    const previous = this.latest;
    if (header.phase !== IN_PLAY || header.simSlow || !previous || previous.phase !== IN_PLAY || previous.simSlow) {
      this.clockStart = null;
      return;
    }
    const elapsed = atMs - previous.atMs;
    if (elapsed > 1000) {
      if (((header.hostSendMs - previous.hostSendMs) >>> 0) > 1000) this.flag('snapshot_rate');
      this.clockStart = null;
      return;
    }
    this.clockStart ??= previous;
    const wallMs = atMs - this.clockStart.atMs;
    if (wallMs < 10_000) return;
    const hostMs = (header.hostSendMs - this.clockStart.hostSendMs) >>> 0;
    const simMs = header.simTimeMs - this.clockStart.simTimeMs;
    const wallRate = simMs / wallMs;
    const hostRate = simMs / hostMs;
    // TCP can deliver a burst of old frames after a stall. Require a coherent
    // host timestamp window before using its narrower tolerance.
    if (wallRate < 0.75 || wallRate > 1.10
        || (Math.abs(hostMs - wallMs) <= wallMs * 0.12 && (hostRate < 0.80 || hostRate > 1.05))) {
      this.flag('clock_rate');
    }
    this.clockStart = { ...header, atMs };
  }

  #checkBody(raw, header, ball, atMs) {
    const previous = this.latestBody;
    if (previous && atMs - previous.atMs < MAX_BODY_SAMPLE_RATE_MS) return;
    const actors = readActors(raw, header);
    if (ball.speed > 45) this.flag('ball_speed');
    if ([...actors.values()].some((actor) => actor.speed > this.actorMaxSpeed)) this.flag('actor_speed');
    const dt = previous ? (header.simTimeMs - previous.simTimeMs) / 1000 : 0;
    if (previous && dt > 0 && dt <= 0.5 && header.phase === IN_PLAY && previous.phase === IN_PLAY) {
      if (groundDistance(previous.ball, ball) > Math.max(3, 45 * dt + 1)) this.flag('ball_teleport');
      for (const [id, actor] of actors) {
        const last = previous.actors.get(id);
        if (last && groundDistance(last, actor) > Math.max(3, this.actorMaxSpeed * dt + 0.5)) this.flag('actor_teleport');
      }
    }
    this.latestBody = { atMs, simTimeMs: header.simTimeMs, phase: header.phase, ball, actors };
  }

  snapshot(raw, header, atMs) {
    if (this.latest && !newerSnapshot(header.seq, this.latest.seq)) return false;
    if (header.simTimeMs + 40 < this.simTimeMs) this.flag('clock_regression');
    this.simTimeMs = Math.max(this.simTimeMs, header.simTimeMs);
    const ball = readBall(raw);
    const previous = this.latest;
    if (Math.abs(ball.z) <= 52.39) this.goalMouthSide = 0;
    const sign = Math.sign(ball.z);
    if (sign !== this.goalMouthSide && inGoalMouth(ball)) {
      this.recentGoals.push({ simTimeMs: header.simTimeMs, sign, period: header.period });
      this.goalMouthSide = sign;
    }
    this.recentGoals = this.recentGoals.filter((item) => item.simTimeMs >= header.simTimeMs - GOAL_WINDOW_MS).slice(-80);
    if (previous && (header.homeScore < previous.homeScore || header.awayScore < previous.awayScore)) {
      this.flag('score_regression');
    }
    if (header.homeScore > this.scores[0] || header.awayScore > this.scores[1]) {
      this.pendingScore ??= { home: header.homeScore, away: header.awayScore, simTimeMs: header.simTimeMs };
    }
    this.#checkGoals(header.simTimeMs);
    this.#checkClock(header, atMs);
    this.#checkBody(raw, header, ball, atMs);
    this.latest = { ...header, atMs };
    if (header.keyframe) this.replay = false;
    return true;
  }

  event(raw, event) {
    if (event.seq <= this.eventSeq) {
      const digest = this.recentEvents.get(event.seq);
      if (digest && digest !== createHash('sha256').update(raw).digest('hex')) {
        this.flag('event_conflict');
        return 'conflict';
      }
      return 'duplicate';
    }
    if (event.seq !== this.eventSeq + 1) {
      this.flag('event_gap');
      return 'gap';
    }
    if (this.fullTime) {
      this.flag('fulltime_mismatch');
      return 'conflict';
    }
    if (this.lastEventSimMs !== null && event.simTimeMs < this.lastEventSimMs) this.flag('clock_regression');
    this.lastEventSimMs = event.simTimeMs;
    if (this.replay && [EVENT_KIND.GOAL, EVENT_KIND.KICK, EVENT_KIND.FULL_TIME].includes(event.kind)) {
      this.flag('observation_lost');
    }
    this.eventSeq = event.seq;
    this.eventHash = hashEvent(this.eventHash, raw);
    this.recentEvents.set(event.seq, createHash('sha256').update(raw).digest('hex'));
    if (this.recentEvents.size > MAX_EVENT_DIGESTS) this.recentEvents.delete(event.seq - MAX_EVENT_DIGESTS);
    this.simTimeMs = Math.max(this.simTimeMs, event.simTimeMs);
    this.revision++;

    switch (event.kind) {
      case EVENT_KIND.GOAL:
        this.scores[raw[8]] = Math.min(40, this.scores[raw[8]] + 1);
        if (!this.replay) {
          if (this.pendingGoals.length >= 80) this.flag('score_without_goal');
          else this.pendingGoals.push({ team: raw[8], simTimeMs: event.simTimeMs });
        }
        break;
      case EVENT_KIND.KICK: {
        const body = this.latestBody;
        const actor = body?.actors.get(raw[8]);
        if (!this.replay && actor && Math.abs(event.simTimeMs - body.simTimeMs) <= 100
            && groundDistance(actor, body.ball) > 2.5 + body.ball.speed * Math.abs(event.simTimeMs - body.simTimeMs) / 1000) {
          this.flag('kick_distance');
        }
        break;
      }
      case EVENT_KIND.FULL_TIME:
        if (raw[8] !== this.scores[0] || raw[9] !== this.scores[1]) this.flag('fulltime_mismatch');
        this.fullTime = true;
        break;
      default:
        break;
    }
    this.#checkGoals(event.simTimeMs);
    return 'accepted';
  }

  checkpoint() {
    return {
      eventSeq: this.eventSeq,
      eventHash: this.eventHash,
      homeScore: this.scores[0],
      awayScore: this.scores[1],
      simTimeMs: this.simTimeMs,
      integrityFlags: [...this.flags].sort(),
      fullTime: this.fullTime,
    };
  }

  lastResult() {
    this.#checkGoals(this.simTimeMs, true);
    const { homeScore, awayScore, eventHash, integrityFlags } = this.checkpoint();
    return { homeScore, awayScore, eventHash, integrityFlags };
  }
}
