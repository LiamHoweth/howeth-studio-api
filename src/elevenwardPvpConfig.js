import { isIP } from "node:net";
import {
  kitPattern,
  parsePositiveInteger,
  protocol,
  regionPattern
} from "./elevenwardPvpValidation.js";

const enabledModes = {
  off: [],
  friends: ["friendly"],
  quick: ["friendly", "quick"],
  ranked: ["friendly", "quick", "ranked"]
};

function parseRelayRegions(value) {
  const regions = new Map();
  if (!value) return regions;
  try {
    const entries = Object.entries(JSON.parse(value));
    if (entries.length > 8) return regions;
    for (const [id, address] of entries) {
      if (!regionPattern.test(id) || typeof address !== "string") return new Map();
      const url = new URL(address);
      if (url.protocol !== "wss:" || url.username || url.password || url.search || url.hash ||
          url.pathname !== "/v1/pvp" || isIP(url.hostname.replace(/^\[|\]$/g, ""))) return new Map();
      regions.set(id, {
        id,
        relayUrl: url.href,
        healthUrl: `https://${url.host}/healthz`
      });
    }
  } catch {
    return new Map();
  }
  return regions;
}

export function createPvpConfig(env, signer) {
  const requestedMode = env.ELEVENWARD_PVP_MODE ?? "off";
  const regions = parseRelayRegions(env.ELEVENWARD_PVP_REGIONS);
  const maximumMatches = env.ELEVENWARD_PVP_MAX_MATCHES == null
    ? 100
    : parsePositiveInteger(env.ELEVENWARD_PVP_MAX_MATCHES, 2_048);
  const minBuild = env.ELEVENWARD_PVP_MIN_BUILD == null || env.ELEVENWARD_PVP_MIN_BUILD === "0"
    ? 0
    : parsePositiveInteger(env.ELEVENWARD_PVP_MIN_BUILD, 2_147_483_647);
  const defaultKit = kitPattern.test(env.ELEVENWARD_PVP_DEFAULT_KIT ?? "")
    ? env.ELEVENWARD_PVP_DEFAULT_KIT
    : "default";
  const relayToken = typeof env.ELEVENWARD_RELAY_SERVICE_TOKEN === "string" &&
    /^[!-~]{32,200}$/.test(env.ELEVENWARD_RELAY_SERVICE_TOKEN)
    ? env.ELEVENWARD_RELAY_SERVICE_TOKEN
    : null;
  const mode = !signer || !regions.size || !relayToken || maximumMatches === null || minBuild === null ||
    !Object.hasOwn(enabledModes, requestedMode) ||
    (requestedMode === "ranked" && env.ELEVENWARD_PVP_RANKED_APPROVED !== "true")
    ? "off"
    : requestedMode;

  return {
    mode,
    maximumMatches: maximumMatches ?? 0,
    minBuild: minBuild ?? 0,
    defaultKit,
    regions,
    relayToken,
    permits(matchMode) {
      return enabledModes[mode].includes(matchMode);
    }
  };
}

export function createRelayHealthCheck(fetchRelay = fetch, now = Date.now) {
  const probes = new Map();

  async function probe(url) {
    try {
      const response = await fetchRelay(url, { redirect: "error", signal: AbortSignal.timeout(1600) });
      if (!response.ok) return null;
      const body = await response.json();
      if (body?.ok !== true || body.protocol !== protocol || body.draining !== false ||
          !Number.isInteger(body.matches) || body.matches < 0) return null;
      return body.matches;
    } catch {
      return null;
    }
  }

  return async (region) => {
    const cached = probes.get(region.id);
    if (cached && cached.validUntil >= now()) return cached.result;
    const result = probe(region.healthUrl);
    probes.set(region.id, { validUntil: now() + 3_000, result });
    return result;
  };
}
