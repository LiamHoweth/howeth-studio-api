import { EVENT, INPUT, SNAPSHOT } from './protocol.js';
import { Observer } from './observer.js';
import { send, SNAPSHOT_WATERMARK } from './relay.js';
import { createResumeToken } from './tickets.js';

const SEATS = ['home', 'away'];
const LOG_LIMIT = 32;
const LOG_DURATION_LIMIT = 7_200_000;
const MATCH_LIMIT_MS = 30 * 60_000;

function other(seat) { return seat === 'home' ? 'away' : 'home'; }

function timeOf(value, fallback) {
  const parsed = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export class RelayMatch {
  constructor({ info, entries = [], api, now, timings, secret, onEnd, metrics }) {
    this.id = info.matchId;
    this.hostSeat = info.hostSeat ?? (info.hostPid === info.homePid ? 'home' : 'away');
    this.mode = info.mode;
    this.compat = info.compat;
    this.region = info.region;
    this.seed = info.seed;
    this.onlineRules = info.onlineRules;
    this.rulesHash = info.rulesHash;
    this.createdAt = timeOf(info.createdAt, now());
    this.status = info.status ?? 'starting';
    this.observer = new Observer({
      onlineRules: this.onlineRules, checkpoint: info.checkpoint, recovered: entries.length === 0,
    });
    this.entries = new Map(entries.map((entry) => [entry.claims.pid, entry]));
    this.namesAreGenerated = entries.some((entry) => entry.claims.generatedOnly);
    this.api = api;
    this.now = now;
    this.timings = timings;
    this.secret = secret;
    this.onEnd = onEnd;
    this.metrics = metrics;
    this.loadDeadline = now() + timings.loadMs;
    this.isRecovery = entries.length === 0;
    this.recoveryDeadline = this.isRecovery ? now() + timings.bothGoneMs : null;
    this.seats = new Map(SEATS.map((seat) => {
      const pid = info[seat === 'home' ? 'homePid' : 'awayPid'];
      return [seat, {
        pid, epoch: info[seat === 'home' ? 'homeEpoch' : 'awayEpoch'] ?? 0,
        client: null, loaded: this.status === 'live', life: 'connecting', from: now(), awayMs: 0,
        log: [], muted: false, emoteAt: -Infinity, emotes: 0,
      }];
    }));
    this.lastCheckpointAt = now();
    this.checkpointRevision = -1;
    this.guestAckEvent = 0;
    this.replayNext = null;
    this.keyframeNeeded = true;
    this.keyframeRequested = false;
    this.fullTimeAt = info.checkpoint?.fullTime ? now() + 500 : null;
    this.migrating = false;
    this.ending = false;
  }

  #record(state, kind) {
    if (state.log.length === LOG_LIMIT) state.log.shift();
    state.log.push({ kind, atMs: Math.min(LOG_DURATION_LIMIT, Math.max(0, this.now() - this.createdAt)) });
  }

  #token(seat, state) {
    return createResumeToken({ matchId: this.id, seat, pid: state.pid, epoch: state.epoch, createdAt: this.createdAt }, this.secret);
  }

  #send(seat, body, binary = false) {
    return send(this.seats.get(seat).client?.socket, body, binary);
  }

  #broadcast(body) {
    for (const seat of SEATS) this.#send(seat, body);
  }

  #matchDetails(seat, state) {
    return {
      matchId: this.id, seat, hostSeat: this.hostSeat, seed: this.seed, onlineRules: this.onlineRules,
      rulesHash: this.rulesHash, resumeToken: this.#token(seat, state),
    };
  }

  #bind(seat, client, epoch) {
    const state = this.seats.get(seat);
    const previous = state.client;
    if (previous && previous !== client) {
      send(previous.socket, { type: 'error', code: 'superseded' });
      previous.socket.close(4004, 'superseded');
    }
    if (state.life === 'away' && previous === null) state.awayMs += Math.max(0, this.now() - state.from);
    state.client = client;
    state.life = 'connected';
    state.epoch = epoch;
    client.match = this;
    client.seat = seat;
    client.pid = state.pid;
    return state;
  }

  assign() {
    for (const [seat, state] of this.seats) {
      const entry = this.entries.get(state.pid);
      if (!entry || entry.client.socket.readyState !== entry.client.socket.OPEN) continue;
      this.#bind(seat, entry.client, state.epoch);
      this.#record(state, 'connected');
      const opponent = this.entries.get(this.seats.get(other(seat)).pid)?.claims;
      this.#send(seat, {
        type: 'match.assigned', ...this.#matchDetails(seat, state),
        opponentName: this.namesAreGenerated ? opponent?.generated : opponent?.dn,
        opponentKit: opponent?.kit,
        latencyDelayMs: this.mode === 'friendly' ? 0 : this.#latencyDelay(),
      });
    }
    // JWT-derived names, block hashes and signatures are no longer needed.
    this.entries.clear();
  }

  #latencyDelay() {
    const guest = this.seats.get(other(this.hostSeat));
    const device = this.entries.get(guest.pid)?.device;
    return Math.min(50, Math.max(0, Math.round((device?.rttMs ?? 0) / 2 - 10)));
  }

  acceptsResume(seat, pid) {
    return !this.migrating && !this.ending && this.seats.get(seat)?.pid === pid;
  }

  resume(client, seat, epoch, ackEventSeq = 0) {
    if (!this.acceptsResume(seat, client.pid)) return false;
    const state = this.#bind(seat, client, epoch);
    this.#record(state, 'resumed');
    if (seat !== this.hostSeat) this.guestAckEvent = Math.min(ackEventSeq, this.observer.eventSeq);
    this.#send(seat, { type: 'match.resumed', ...this.#matchDetails(seat, state), status: this.status });
    this.#send(other(seat), { type: 'peer.resumed', seat });
    if (SEATS.every((name) => this.seats.get(name).client)) {
      this.recoveryDeadline = null;
      if (this.status === 'live') {
        this.#broadcast({ type: 'match.ready', matchId: this.id });
        this.requestKeyframe(true);
      }
    }
    return true;
  }

  requestKeyframe(replay = false) {
    if (replay) {
      this.observer.resetSnapshotBaseline();
      this.replayNext = this.guestAckEvent + 1;
      this.keyframeRequested = false;
    }
    this.keyframeNeeded = true;
    if (this.keyframeRequested) return;
    this.keyframeRequested = this.#send(this.hostSeat, {
      type: 'snapshot.request', afterEventSeq: this.guestAckEvent, observerEventSeq: this.observer.eventSeq,
    });
  }

  disconnect(client) {
    const state = this.seats.get(client.seat);
    if (this.migrating || this.ending || state?.client !== client) return;
    state.client = null;
    state.life = 'away';
    state.from = this.now();
    if (this.status === 'starting') state.loaded = false;
    this.#record(state, 'away');
    this.keyframeNeeded = true;
    this.keyframeRequested = false;
    if (this.status !== 'live') return;
    this.#send(other(client.seat), {
      type: 'peer.away', seat: client.seat, graceMs: this.#remainingGrace(client.seat, state),
    });
  }

  #remainingGrace(seat, state) {
    if (seat === this.hostSeat) {
      return Math.max(0, Math.min(this.timings.hostGraceMs, this.timings.hostTotalGraceMs - state.awayMs));
    }
    return Math.max(0, this.timings.guestGraceMs - state.awayMs);
  }

  handleControl(client, message) {
    const seat = client.seat;
    const state = this.seats.get(seat);
    if (state?.client !== client || this.migrating || this.ending) return;
    switch (message.type) {
      case 'loaded':
        if (this.status !== 'starting' || state.loaded) return;
        state.loaded = true;
        this.#record(state, 'loaded');
        return;
      case 'leave':
        this.#record(state, 'left');
        this.finish(this.status === 'live' ? `forfeit_${seat}` : 'no_start',
          this.status === 'live' ? { leaveKind: 'left' } : { unloadedSeat: seat });
        return;
      case 'bye.background':
        client.socket.close(4005, 'background');
        this.disconnect(client);
        return;
      case 'emote': {
        if (this.status !== 'live' || state.emotes >= 10 || this.now() - state.emoteAt < 3000) return;
        state.emoteAt = this.now();
        state.emotes++;
        const peer = other(seat);
        if (!this.seats.get(peer).muted) this.#send(peer, { type: 'emote', seat, emote: message.emote });
        return;
      }
      case 'emote.mute':
        state.muted = message.muted;
        return;
      default:
        send(client.socket, { type: 'error', code: 'invalid_state' });
    }
  }

  handleFrame(client, raw, frame) {
    const seat = client.seat;
    const state = this.seats.get(seat);
    if (state?.client !== client || this.status !== 'live' || this.migrating || this.ending) return;
    const host = seat === this.hostSeat;
    if ((frame.type === INPUT) === host) return send(client.socket, { type: 'error', code: 'invalid_direction' });
    const target = other(seat);
    if (frame.type === INPUT) {
      this.guestAckEvent = Math.max(this.guestAckEvent, Math.min(frame.ackEventSeq, this.observer.eventSeq));
    }
    if (frame.type === EVENT) {
      const result = this.observer.event(raw, frame);
      if (result === 'gap') {
        this.requestKeyframe(true);
        return;
      }
      if (result === 'conflict') return;
      if (result === 'duplicate' && frame.seq !== this.replayNext) return;
      if (this.replayNext !== null && frame.seq >= this.replayNext) this.replayNext = frame.seq + 1;
      if (this.observer.fullTime) this.fullTimeAt ??= this.now() + 500;
    }
    if (frame.type === SNAPSHOT) {
      if (!this.observer.snapshot(raw, frame, this.now())) return;
      const peer = this.seats.get(target).client?.socket;
      if (!peer) return;
      if (!frame.keyframe && (this.keyframeNeeded || peer.bufferedAmount > SNAPSHOT_WATERMARK)) {
        this.metrics.droppedSnapshots++;
        this.requestKeyframe();
        return;
      }
      if (frame.keyframe) {
        this.keyframeNeeded = false;
        this.keyframeRequested = false;
      }
    }
    if (this.#send(target, raw, true)) this.metrics.forwardedFrames++;
  }

  #epochs() {
    return { homeEpoch: this.seats.get('home').epoch, awayEpoch: this.seats.get('away').epoch };
  }

  #epochConflict(error) {
    if (!['relay_epoch_conflict', 'match_closed'].includes(error?.code) || this.migrating || this.ending) return;
    this.onEnd(this, null);
    this.migrate();
  }

  async #start() {
    if (this.starting || this.ending || this.migrating) return;
    this.starting = true;
    try {
      await this.api.started(this.id, { hostSeat: this.hostSeat, ...this.#epochs() });
      if (this.ending || this.migrating) return;
      this.status = 'live';
      this.#broadcast({ type: 'match.start', matchId: this.id, hostSeat: this.hostSeat });
      this.requestKeyframe();
    } catch (error) {
      this.#epochConflict(error);
    } finally {
      this.starting = false;
    }
  }

  async checkpoint(force = false) {
    if (this.status !== 'live' || this.ending || this.migrating || this.recoveryDeadline !== null) return;
    if (this.checkpointPromise) {
      if (!force) return;
      await this.checkpointPromise;
      if (this.ending || this.migrating) return;
    }
    if (this.checkpointRevision === this.observer.revision
        || (!force && this.now() - this.lastCheckpointAt < this.timings.checkpointMs)) return;
    this.lastCheckpointAt = this.now();
    const revision = this.observer.revision;
    this.checkpointPromise = this.api.checkpoint(this.id, { ...this.observer.checkpoint(), ...this.#epochs() }).then(() => {
      this.checkpointRevision = revision;
    }).catch((error) => {
      this.#epochConflict(error);
    }).finally(() => {
      this.checkpointPromise = null;
    });
    await this.checkpointPromise;
  }

  async #timeout(seat) {
    if (this.timeoutCheck) return;
    this.timeoutCheck = true;
    try {
      const info = await this.api.state(this.id);
      if (this.ending || this.migrating || this.seats.get(seat).client) return;
      const epochField = seat === 'home' ? 'homeEpoch' : 'awayEpoch';
      if (info[epochField] > this.seats.get(seat).epoch) {
        this.onEnd(this, null);
        this.migrate();
        return;
      }
      this.#record(this.seats.get(seat), 'timeout');
      this.finish(`forfeit_${seat}`, { leaveKind: 'timeout' });
    } catch (error) {
      this.#epochConflict(error);
    } finally {
      this.timeoutCheck = false;
    }
  }

  tick(now) {
    if (this.ending || this.migrating) return;
    if (this.fullTimeAt !== null && now >= this.fullTimeAt && this.recoveryDeadline === null) return this.finish('fulltime');
    if (this.status === 'starting') {
      if (now >= this.loadDeadline) {
        const unloaded = SEATS.filter((seat) => !this.seats.get(seat).loaded);
        if (unloaded.length === 1) {
          this.#send(other(unloaded[0]), { type: 'queue.rejoin', reason: 'no_start' });
        }
        return this.finish('no_start', unloaded.length === 1 ? { unloadedSeat: unloaded[0] } : {});
      }
      if (SEATS.every((seat) => this.seats.get(seat).loaded)) void this.#start();
      return;
    }
    void this.checkpoint();
    if (now - this.createdAt > MATCH_LIMIT_MS) return this.finish('abandoned');
    const missing = SEATS.filter((seat) => !this.seats.get(seat).client);
    if (this.recoveryDeadline !== null) {
      if (now >= this.recoveryDeadline) this.finish('relay_lost');
      return;
    }
    if (missing.length === 2) {
      const lastGone = Math.max(...missing.map((seat) => this.seats.get(seat).from));
      if (now - lastGone >= this.timings.bothGoneMs) this.finish('relay_lost');
      return;
    }
    if (missing.length === 1) {
      const [seat] = missing;
      const state = this.seats.get(seat);
      if (now - state.from >= this.#remainingGrace(seat, state)) void this.#timeout(seat);
    }
  }

  finish(endReason, extra = {}) {
    if (this.ending || this.migrating) return;
    this.ending = true;
    const result = this.observer.lastResult();
    const connectionLog = Object.fromEntries(SEATS.map((seat) => [seat, this.seats.get(seat).log]));
    const report = { ...result, endReason, connectionLog, ...extra, ...this.#epochs() };
    this.#broadcast({ type: 'match.end', matchId: this.id, homeScore: result.homeScore,
      awayScore: result.awayScore, eventHash: result.eventHash, endReason });
    this.onEnd(this, report);
    for (const state of this.seats.values()) {
      state.life = 'gone';
      state.client?.socket.close(1000, 'match ended');
    }
  }

  migrate() {
    if (this.migrating || this.ending) return;
    this.migrating = true;
    for (const state of this.seats.values()) {
      send(state.client?.socket, { type: 'relay.migrate', retryAfterMs: 500 });
      state.client?.socket.close(1012, 'relay restart');
    }
  }
}
