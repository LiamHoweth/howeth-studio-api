import { createApp } from "./app.js";
import { createDatabase } from "./database.js";
import { createElevenwardDatabase } from "./elevenwardDatabase.js";

const port = Number(process.env.PORT) || 8787;
const database = createDatabase();
const elevenwardDatabase = createElevenwardDatabase();
const app = createApp({ database, elevenwardDatabase });
const { alerts, revocationWorker } = app.locals.elevenward;

async function runRetention() {
  await database.purgeExpiredData().catch((error) => console.error("Retention cleanup failed", error));
  try {
    const counts = await elevenwardDatabase.purgeExpiredData();
    console.info(JSON.stringify({ level: "info", service: "elevenward-api", job: "retention_purge", counts }));
  } catch (error) {
    console.error("Elevenward retention cleanup failed", error);
    await alerts.notify("retention_purge_failed", {});
  }
  if (elevenwardDatabase.configured) {
    await elevenwardDatabase.pvp.purgeExpiredData().catch(() => console.error("Elevenward PvP retention cleanup failed"));
  }
}

async function runProviderRevocations() {
  try {
    const counts = await revocationWorker.runDue({ limit: 50 });
    if (counts.completed || counts.retried || counts.abandoned) {
      console.info(JSON.stringify({ level: "info", service: "elevenward-api", job: "provider_revocation", counts }));
    }
  } catch (error) {
    console.error("Elevenward provider revocation queue failed", error);
    await alerts.notify("provider_revocation_worker_error", {});
  }
}

void runRetention();
const cleanup = setInterval(() => { void runRetention(); }, 24 * 60 * 60 * 1000);
cleanup.unref();
if (elevenwardDatabase.configured) {
  void runProviderRevocations();
  const revocations = setInterval(() => { void runProviderRevocations(); }, 15 * 60 * 1000);
  revocations.unref();
}

if (elevenwardDatabase.configured) {
  let reconciling = false;
  async function reconcilePvp() {
    if (reconciling) return;
    reconciling = true;
    try {
      await elevenwardDatabase.pvp.reconcileStaleMatches();
    } catch {
      console.error("Elevenward PvP reconciliation failed");
    } finally {
      reconciling = false;
    }
  }
  void reconcilePvp();
  setInterval(reconcilePvp, 60_000).unref();
}

app.listen(port, "::", () => {
  console.info(`howethstudio-api listening on :${port}`);
});
