// Re-encrypts stored Apple refresh tokens with the current AUTH_ENCRYPTION_KEY
// during a key rotation (see docs/ELEVENWARD_DATA_LIFECYCLE.md). Requires
// DATABASE_URL, AUTH_ENCRYPTION_KEY and AUTH_ENCRYPTION_KEY_PREVIOUS. Prints counts
// only; never prints tokens or keys. `--dry-run` reports without writing.
import pg from "pg";
import { decryptProviderToken, previousEncryptionKeys, reencryptProviderToken } from "../src/providerAuth.js";

const dryRun = process.argv.includes("--dry-run");
const current = process.env.AUTH_ENCRYPTION_KEY;
const previous = previousEncryptionKeys(process.env.AUTH_ENCRYPTION_KEY_PREVIOUS);
if (!process.env.DATABASE_URL || !current) {
  console.error("DATABASE_URL and AUTH_ENCRYPTION_KEY are required.");
  process.exit(1);
}

const sources = [
  { table: "elevenward.auth_identities", column: "apple_refresh_token_ciphertext", where: "apple_refresh_token_ciphertext IS NOT NULL" },
  { table: "elevenward.provider_revocation_jobs", column: "payload", where: "status = 'pending' AND kind = 'apple_refresh_token'" }
];

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const report = {};
try {
  for (const { table, column, where } of sources) {
    const counts = { current: 0, reencrypted: 0, undecryptable: 0 };
    const rows = await pool.query(`SELECT id, ${column} AS value FROM ${table} WHERE ${where}`);
    for (const row of rows.rows) {
      try {
        decryptProviderToken(row.value, current);
        counts.current += 1;
        continue;
      } catch {
        // Not on the current key yet.
      }
      try {
        const rotated = reencryptProviderToken(row.value, current, previous);
        if (!dryRun) {
          await pool.query(`UPDATE ${table} SET ${column} = $2 WHERE id = $1 AND ${column} = $3`, [row.id, rotated, row.value]);
        }
        counts.reencrypted += 1;
      } catch {
        counts.undecryptable += 1;
      }
    }
    report[table] = counts;
  }
  console.info(JSON.stringify({ dryRun, report }));
} finally {
  await pool.end();
}
