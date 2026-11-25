// Operational alerts for Elevenward. Every alert is written as one structured
// log line (Railway log alerts can match `"level":"alert"`). When
// ELEVENWARD_ALERT_WEBHOOK_URL is configured, a bounded Slack-compatible message is
// also posted, at most once per code per throttle window. Details must be
// categories and counts only: never payloads, tokens, emails or account IDs.

const SAFE_VALUE = /^[A-Za-z0-9_.:-]{0,80}$/;
// `sent` is a bounded recent-history buffer (health detail and tests), never an
// unbounded log: a long-running process raising alerts must not grow forever.
export const ALERT_HISTORY_LIMIT = 200;

function safeDetails(details) {
  const result = {};
  for (const [key, value] of Object.entries(details ?? {})) {
    if (!/^[a-zA-Z]{1,32}$/.test(key)) continue;
    if (typeof value === "number" && Number.isFinite(value)) result[key] = value;
    else if (typeof value === "boolean") result[key] = value;
    else if (typeof value === "string" && SAFE_VALUE.test(value)) result[key] = value;
  }
  return result;
}

export function createAlertSink({
  env = process.env,
  fetchImpl = fetch,
  logger = console,
  throttleMs = 10 * 60_000,
  now = () => Date.now()
} = {}) {
  const url = typeof env.ELEVENWARD_ALERT_WEBHOOK_URL === "string" && env.ELEVENWARD_ALERT_WEBHOOK_URL.startsWith("https://")
    ? env.ELEVENWARD_ALERT_WEBHOOK_URL
    : null;
  const lastSent = new Map();
  const sent = [];

  return {
    remoteConfigured: Boolean(url),
    sent,
    // Counts by alert code over the last windowMs, from the bounded history.
    recent(windowMs) {
      const cutoff = now() - windowMs;
      const counts = {};
      for (const entry of sent) {
        if (Date.parse(entry.at) >= cutoff) counts[entry.code] = (counts[entry.code] ?? 0) + 1;
      }
      return counts;
    },
    async notify(code, details = {}) {
      const safeCode = SAFE_VALUE.test(code) ? code : "invalid_alert_code";
      const payload = { level: "alert", service: "elevenward-api", code: safeCode, ...safeDetails(details), at: new Date(now()).toISOString() };
      sent.push(payload);
      if (sent.length > ALERT_HISTORY_LIMIT) sent.splice(0, sent.length - ALERT_HISTORY_LIMIT);
      try {
        logger.error(JSON.stringify(payload));
      } catch {
        // Logging must never break the request that raised the alert.
      }
      if (!url) return;
      const previous = lastSent.get(safeCode);
      if (previous !== undefined && now() - previous < throttleMs) return;
      lastSent.set(safeCode, now());
      const summary = Object.entries(safeDetails(details)).map(([key, value]) => `${key}=${value}`).join(" ");
      try {
        await fetchImpl(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: `[elevenward-api] ${safeCode}${summary ? ` ${summary}` : ""}` }),
          signal: AbortSignal.timeout(5_000)
        });
      } catch {
        // The structured log line above is the durable record.
      }
    }
  };
}

export const silentAlerts = { remoteConfigured: false, sent: [], recent() { return {}; }, async notify() {} };
