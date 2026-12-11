// Real-PostgreSQL verification for content signing key IDs (migration 013) and
// the release publish/rollback path the content rollback drill relies on.
// Requires a migrated, disposable, loopback TASK_TEST_DATABASE_URL. It
// publishes and rolls back content releases, so never point it at a shared
// database. Safe to run repeatedly on the same database.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomInt, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { createApp } from "../src/app.js";
import { contentSigningKeyId, createContentSigner } from "../src/elevenwardContent.js";
import { createElevenwardDatabase } from "../src/elevenwardDatabase.js";
import { canonicalJson } from "../src/elevenwardValidation.js";

const url = process.env.TASK_TEST_DATABASE_URL;
if (!url || !["127.0.0.1", "localhost"].includes(new URL(url).hostname)) {
  throw new Error("Use an explicit disposable local TASK_TEST_DATABASE_URL");
}
const pool = new pg.Pool({ connectionString: url });
const db = createElevenwardDatabase(url);
const results = [];
const check = (name) => results.push(name);
const MIGRATION = "013_elevenward_content_key_ids.sql";
const launchBundle = JSON.parse(readFileSync(new URL("../test/fixtures/elevenward-launch.json", import.meta.url), "utf8"));
const run = `${randomInt(1, 1_000_000)}`;

let server;
try {
  // --- Migration 013 -----------------------------------------------------------
  assert.ok((await db.appliedMigrations()).includes(MIGRATION));
  const column = await pool.query(
    `SELECT data_type, is_nullable FROM information_schema.columns
     WHERE table_schema='elevenward' AND table_name='content_releases' AND column_name='key_id'`
  );
  assert.deepEqual(column.rows, [{ data_type: "text", is_nullable: "YES" }]);
  check("migration 013 is applied and content_releases.key_id is a nullable text column");

  // A release stored before 013 keeps key_id NULL and its manifest untouched.
  // Simulated in a rolled-back transaction: drop the column, insert a legacy
  // row, replay the migration file, compare.
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("ALTER TABLE elevenward.content_releases DROP COLUMN key_id");
    const legacyManifest = { releaseVersion: `1900.${run}.0`, signatureAlgorithm: "Ed25519", signature: "legacy" };
    await client.query(
      `INSERT INTO elevenward.content_releases
         (release_version, min_client_version, checksum, locales, object_key, public_url, signature, manifest, validation_report)
       VALUES ($1,'1.0.0',$2,ARRAY['en'],'legacy/key','https://content.example/legacy','legacy',$3::jsonb,'{}'::jsonb)`,
      [legacyManifest.releaseVersion, "0".repeat(64), JSON.stringify(legacyManifest)]
    );
    await client.query(readFileSync(new URL(`../migrations/${MIGRATION}`, import.meta.url), "utf8"));
    const legacy = await client.query(
      "SELECT key_id, manifest FROM elevenward.content_releases WHERE release_version=$1",
      [legacyManifest.releaseVersion]
    );
    assert.equal(legacy.rows[0].key_id, null);
    assert.deepEqual(legacy.rows[0].manifest, legacyManifest);
    check("replaying migration 013 over a pre-013 release leaves key_id NULL and the manifest unchanged (no backfill)");
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }

  for (const bad of ["has space", "colon:id", "x".repeat(65), ""]) {
    await assert.rejects(
      pool.query(
        `INSERT INTO elevenward.content_releases
           (release_version, min_client_version, checksum, locales, object_key, public_url, signature, manifest, validation_report, key_id)
         VALUES ($1,'1.0.0',$2,ARRAY['en'],'k','https://content.example/k','s','{}'::jsonb,'{}'::jsonb,$3)`,
        [`1901.${run}.${randomInt(1, 1_000_000)}`, "0".repeat(64), bad]
      ),
      (error) => error.code === "23514"
    );
  }
  check("the key_id CHECK constraint rejects IDs outside ^[A-Za-z0-9._-]{1,64}$");

  // --- HTTP: create, publish and roll back keyed and unkeyed releases ------------
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const signerEnv = { ELEVENWARD_CONTENT_SIGNING_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }) };
  const objects = new Map();
  const app = createApp({
    database: { async ping() { return true; } },
    // The shared key is break-glass once staff are enrolled (migration 017); this script uses it on purpose.
    env: { ADMIN_API_KEY: "verify-admin", ELEVENWARD_STAFF_BREAK_GLASS: "1" },
    elevenwardDatabase: db,
    elevenwardContentStore: {
      configured: true,
      async put(key, bytes) { objects.set(key, Buffer.from(bytes)); return `https://content.example/${key}`; },
      async get(key) { return objects.get(key).toString("utf8"); }
    },
    elevenwardContentSigner: createContentSigner(signerEnv),
    elevenwardRevocationWorker: { async runDue() { return { completed: 0, retried: 0, abandoned: 0 }; } }
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const origin = `http://127.0.0.1:${server.address().port}/v1/elevenward`;
  const admin = (path, init = {}) => fetch(`${origin}${path}`, {
    ...init, headers: { authorization: "Bearer verify-admin", "content-type": "application/json" }
  });
  const create = async (releaseVersion) => {
    const body = structuredClone(launchBundle);
    body.metadata.releaseVersion = releaseVersion;
    const response = await admin("/admin/content/releases", { method: "POST", body: JSON.stringify(body) });
    assert.equal(response.status, 201, await response.clone().text());
    const created = await response.json();
    const bytes = canonicalJson(body);
    assert.equal(verify(null, Buffer.from(bytes), publicKey, Buffer.from(created.signature, "base64url")), true);
    return created;
  };
  const publish = async (releaseVersion) => {
    assert.equal((await admin(`/admin/content/releases/${releaseVersion}/publish`, { method: "POST" })).status, 200);
  };
  const latest = async () => (await fetch(`${origin}/content/manifest`)).json();

  const unkeyedVersion = `2090.${run}.0`;
  const keyedVersion = `2090.${run}.1`;
  const unkeyed = await create(unkeyedVersion);
  assert.equal("keyId" in unkeyed, false);
  await publish(unkeyedVersion);
  const beforeRotation = await latest();
  assert.equal(beforeRotation.releaseVersion, unkeyedVersion);
  assert.equal("keyId" in beforeRotation, false);
  check("with no signing key ID, a stored and published release is unkeyed and its Ed25519 signature verifies");

  signerEnv.ELEVENWARD_CONTENT_SIGNING_KEY_ID = "elw-content-verify";
  assert.equal(contentSigningKeyId(signerEnv), "elw-content-verify");
  const keyed = await create(keyedVersion);
  assert.equal(keyed.keyId, "elw-content-verify");
  const stored = await pool.query(
    "SELECT release_version, key_id, manifest->>'keyId' AS manifest_key_id FROM elevenward.content_releases WHERE release_version = ANY($1) ORDER BY release_version",
    [[unkeyedVersion, keyedVersion]]
  );
  assert.deepEqual(stored.rows, [
    { release_version: unkeyedVersion, key_id: null, manifest_key_id: null },
    { release_version: keyedVersion, key_id: "elw-content-verify", manifest_key_id: "elw-content-verify" }
  ]);
  const listed = await (await admin("/admin/content/releases")).json();
  assert.equal(listed.releases.find((release) => release.releaseVersion === keyedVersion).keyId, "elw-content-verify");
  assert.equal("keyId" in listed.releases.find((release) => release.releaseVersion === unkeyedVersion), false);
  check("after setting the key ID, the new row stores key_id and the stored manifest and admin list name it; the older row stays NULL");

  await publish(keyedVersion);
  const afterRotation = await latest();
  assert.equal(afterRotation.releaseVersion, keyedVersion);
  assert.equal(afterRotation.keyId, "elw-content-verify");
  const older = await (await fetch(`${origin}/content/manifests/${unkeyedVersion}`)).json();
  assert.equal("keyId" in older, false);
  check("the public manifest of the keyed release carries keyId; the older release's manifest stays unkeyed");

  // --- Content rollback (Drill C mechanism) ----------------------------------------
  const rolled = await admin(`/admin/content/releases/${unkeyedVersion}/rollback`, { method: "POST" });
  assert.equal(rolled.status, 200);
  const afterRollback = await latest();
  assert.equal(afterRollback.releaseVersion, unkeyedVersion);
  assert.equal("keyId" in afterRollback, false);
  assert.equal(afterRollback.checksum, unkeyed.checksum);
  assert.equal(afterRollback.signature, unkeyed.signature);
  const statuses = await pool.query(
    "SELECT release_version, status FROM elevenward.content_releases WHERE release_version = ANY($1) ORDER BY release_version",
    [[unkeyedVersion, keyedVersion]]
  );
  assert.deepEqual(statuses.rows, [
    { release_version: unkeyedVersion, status: "published" },
    { release_version: keyedVersion, status: "rolled_back" }
  ]);
  const pinned = await (await fetch(`${origin}/content/manifests/${keyedVersion}`)).json();
  assert.equal(pinned.releaseVersion, keyedVersion);
  assert.equal(pinned.keyId, "elw-content-verify");
  check("rollback republishes the earlier release byte-for-byte, and a career pinned to the rolled-back release can still fetch its manifest");

  const missing = await admin(`/admin/content/releases/2090.${run}.99/rollback`, { method: "POST" });
  assert.equal(missing.status, 404);
  check("rollback to an unknown release is refused with 404 and changes nothing");
  assert.equal((await latest()).releaseVersion, unkeyedVersion);

  console.log(results.map((name) => `ok - ${name}`).join("\n"));
  console.log(`${results.length} content key ID checks passed`);
} finally {
  if (server) await new Promise((resolve) => server.close(resolve));
  await pool.end();
}
process.exit(0);
