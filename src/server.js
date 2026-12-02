import { createApp } from "./app.js";
import { createDatabase } from "./database.js";
import { createElevenwardDatabase } from "./elevenwardDatabase.js";

const port = Number(process.env.PORT) || 8787;
const database = createDatabase();
const elevenwardDatabase = createElevenwardDatabase();
const app = createApp({ database, elevenwardDatabase });

function purgeExpiredData() {
  void database.purgeExpiredData().catch((error) => console.error("Retention cleanup failed", error));
  void elevenwardDatabase.purgeExpiredData().catch((error) => console.error("Elevenward retention cleanup failed", error));
  if (elevenwardDatabase.configured) {
    void elevenwardDatabase.pvp.purgeExpiredData().catch(() => console.error("Elevenward PvP retention cleanup failed"));
  }
}
purgeExpiredData();
setInterval(purgeExpiredData, 24 * 60 * 60 * 1000).unref();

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
