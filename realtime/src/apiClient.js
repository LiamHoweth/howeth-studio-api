import { setTimeout as pause } from 'node:timers/promises';
import { UUID } from './tickets.js';

export class ApiError extends Error {
  constructor(status, code, detail) {
    super(code);
    this.status = status;
    this.code = code;
    this.pid = UUID.test(detail?.pid) ? detail.pid : undefined;
    this.matchId = UUID.test(detail?.matchId) ? detail.matchId : undefined;
  }
}

function internalOrigin(origin, allowLoopback) {
  let url;
  try {
    url = new URL(origin);
  } catch {
    throw new Error('invalid_api_origin');
  }
  const railwayPrivate = url.hostname.endsWith('.railway.internal');
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash
      || !(url.protocol === 'https:' || (url.protocol === 'http:' && (railwayPrivate || (allowLoopback && loopback))))) {
    throw new Error('invalid_api_origin');
  }
  return url.origin;
}

export function createApiClient({ origin, token, allowLoopback = false, fetchImpl = fetch }) {
  const base = `${internalOrigin(origin, allowLoopback)}/internal/elevenward/pvp`;
  if (typeof token !== 'string' || token.length < 1 || /[\r\n]/.test(token)) {
    throw new Error('invalid_service_token');
  }

  async function request(path, body) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const response = await fetchImpl(base + path, {
          method: body === undefined ? 'GET' : 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(2500),
          redirect: 'error',
        });
        if (response.status === 204) return;
        const data = await response.json();
        if (!response.ok) {
          const code = typeof data.error === 'string' && /^[a-z0-9_]{1,64}$/.test(data.error)
            ? data.error
            : 'api_unavailable';
          throw new ApiError(response.status, code, data);
        }
        return data;
      } catch (error) {
        if (error instanceof ApiError && error.status < 500 && error.status !== 429) throw error;
        if (attempt === 2) throw error instanceof ApiError ? error : new ApiError(503, 'api_unavailable');
        await pause(100 * (2 ** attempt) + Math.floor(Math.random() * 100));
      }
    }
  }
  return {
    config: (region) => request(`/relay-config?region=${encodeURIComponent(region)}`),
    createMatch: (body) => request('/matches', body),
    started: (id, body) => request(`/matches/${id}/started`, body),
    report: (id, body) => request(`/matches/${id}/relay-report`, body),
    state: (id) => request(`/matches/${id}/relay-state`),
    checkpoint: (id, body) => request(`/matches/${id}/checkpoint`, body),
    resume: (id, body) => request(`/matches/${id}/relay-resume`, body),
  };
}
