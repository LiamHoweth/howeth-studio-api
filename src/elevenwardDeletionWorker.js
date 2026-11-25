import { silentAlerts } from "./elevenwardAlerts.js";

// Best-effort provider cleanup after an Elevenward account is deleted. The
// account rows are already gone when a job runs; jobs only revoke the Apple
// refresh token and delete the RevenueCat customer (app user ID = account UUID).
// Google sign-in stores no Google token on the server, so there is nothing to
// revoke here: the app disconnects Google locally.

const MINUTE = 60;
const MAX_DELAY_SECONDS = 12 * 60 * MINUTE;
export const REVOCATION_MAX_AGE_DAYS = 30;

export function revocationRetryDelaySeconds(attempts) {
  return Math.min(MAX_DELAY_SECONDS, MINUTE * 2 ** Math.max(0, Math.min(attempts - 1, 20)));
}

function errorCode(error) {
  const code = typeof error?.code === "string" ? error.code : "";
  return /^[a-z0-9_]{1,64}$/.test(code) ? code : "unexpected_error";
}

export function createProviderRevocationWorker({
  database,
  providerAuth,
  revenueCat,
  alerts = silentAlerts,
  maxAgeDays = REVOCATION_MAX_AGE_DAYS,
  now = () => Date.now()
}) {
  async function execute(job) {
    if (job.kind === "apple_refresh_token") return providerAuth.revokeApple(job.payload);
    if (job.kind === "revenuecat_customer") return revenueCat.deleteCustomer(job.payload);
    const error = new Error("Unknown revocation job");
    error.code = "unknown_job_kind";
    throw error;
  }

  return {
    /**
     * Runs due jobs (optionally only `ids`). Never throws for provider failures:
     * they are rescheduled with exponential backoff, and abandoned with an alert
     * after `maxAgeDays`. Returns counts for logging and tests.
     */
    async runDue({ ids = null, limit = 25 } = {}) {
      const counts = { completed: 0, retried: 0, abandoned: 0 };
      if (!database?.claimRevocationJob) return counts;
      for (let index = 0; index < limit; index += 1) {
        const job = await database.claimRevocationJob({ ids });
        if (!job) break;
        try {
          await execute(job);
          await database.finishRevocationJob(job.id, "completed");
          counts.completed += 1;
        } catch (error) {
          const code = errorCode(error);
          const ageMs = now() - new Date(job.created_at).getTime();
          const permanent = code === "undecryptable_token" || code === "unknown_job_kind";
          if (permanent || ageMs >= maxAgeDays * 86_400_000) {
            await database.finishRevocationJob(job.id, "abandoned", code);
            counts.abandoned += 1;
            await alerts.notify("provider_revocation_abandoned", { kind: job.kind, reason: code, attempts: job.attempts });
          } else {
            await database.rescheduleRevocationJob(job.id, code, revocationRetryDelaySeconds(job.attempts));
            counts.retried += 1;
            if (code === "provider_rejected" || code === "not_configured" || job.attempts === 5) {
              await alerts.notify("provider_revocation_failing", { kind: job.kind, reason: code, attempts: job.attempts });
            }
          }
        }
      }
      return counts;
    }
  };
}
