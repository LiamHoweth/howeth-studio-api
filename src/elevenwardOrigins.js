// The Elevenward API is served from more than one hostname (the legacy studio
// domain compiled into shipped 1.x apps and the newer studio domain). Clients
// require the content asset URL to share the configured API origin, so a
// manifest stored with one origin breaks a client configured for another.
//
// ELEVENWARD_API_ORIGINS lists every https origin that serves this API. When a
// manifest is requested through one of them, an asset URL that points at another
// listed origin is rewritten to the requesting origin. The signature and
// checksum cover the bundle bytes, not the URL, and the object route serves the
// same bytes on every origin. Unlisted hosts and unlisted asset origins are left
// unchanged, so a forged Host header can never steer clients elsewhere.

function normalizeOrigin(value) {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || url.username || url.password) return null;
    if (url.pathname !== "/" || url.search || url.hash) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function apiOrigins(env = process.env) {
  if (typeof env.ELEVENWARD_API_ORIGINS !== "string") return [];
  return [...new Set(env.ELEVENWARD_API_ORIGINS.split(",").map(normalizeOrigin).filter(Boolean))];
}

function requestOrigin(host, origins) {
  if (typeof host !== "string" || !host) return null;
  const lowered = host.trim().toLowerCase().replace(/:443$/, "");
  return origins.find((origin) => new URL(origin).host === lowered) ?? null;
}

export function localizeAssetUrl(assetUrl, host, origins) {
  if (!origins.length || typeof assetUrl !== "string") return assetUrl;
  const target = requestOrigin(host, origins);
  if (!target) return assetUrl;
  let parsed;
  try {
    parsed = new URL(assetUrl);
  } catch {
    return assetUrl;
  }
  if (!origins.includes(parsed.origin) || parsed.origin === target) return assetUrl;
  return `${target}${parsed.pathname}${parsed.search}`;
}
