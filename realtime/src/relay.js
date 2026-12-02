import { EVENT, INPUT, SNAPSHOT } from './protocol.js';

export const SNAPSHOT_WATERMARK = 32 * 1024;
const SOCKET_LIMIT = 256 * 1024;

export function send(socket, message, binary = false) {
  if (!socket || socket.readyState !== socket.OPEN) return false;
  if (socket.bufferedAmount > SOCKET_LIMIT) {
    // Reliable frames resume from the last acknowledged event with a fresh peer.
    socket.terminate();
    return false;
  }
  socket.send(binary ? message : JSON.stringify(message), { binary }, (error) => {
    if (error) socket.terminate();
  });
  return true;
}

function bucket(capacity, rate, now) {
  return { capacity, rate, tokens: capacity, at: now };
}

function refill(state, now) {
  state.tokens = Math.min(state.capacity, state.tokens + Math.max(0, now - state.at) * state.rate / 1000);
  state.at = now;
}

export class PacketBudget {
  constructor(now) {
    this.general = bucket(160, 120, now);
    this.input = bucket(90, 90, now);
    this.snapshot = bucket(40, 40, now);
    this.event = bucket(80, 60, now);
    this.upload = bucket(16 * 1024, 8 * 1024, now);
  }

  allow(bytes, now, type, host) {
    if (host) {
      this.upload.rate = 64 * 1024;
      this.upload.capacity = 128 * 1024;
    }
    const frames = type === INPUT ? this.input : type === SNAPSHOT ? this.snapshot
      : type === EVENT ? this.event : this.general;
    refill(frames, now);
    refill(this.upload, now);
    if (frames.tokens < 1) return 'slow_down';
    if (this.upload.tokens < bytes) return 'bandwidth_exceeded';
    frames.tokens--;
    this.upload.tokens -= bytes;
    return null;
  }
}
