import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { createApp } from "../src/app.js";
import {
  contentSigningKeyId,
  createContentSigner,
  prepareContentRelease
} from "../src/elevenwardContent.js";

const launchBundle = JSON.parse(readFileSync(
  new URL("./fixtures/elevenward-launch.json", import.meta.url),
  "utf8"
));

function bundle() {
  return structuredClone(launchBundle);
}

function testSigningEnv(keyId) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    publicKey,
    env: {
      ELEVENWARD_CONTENT_SIGNING_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }),
      ...(keyId === undefined ? {} : { ELEVENWARD_CONTENT_SIGNING_KEY_ID: keyId })
    }
  };
}

describe("Elevenward content signing key IDs", () => {
  it("leaves manifests unkeyed when no signing key ID is configured", () => {
    for (const keyId of [undefined, "", "   "]) {
      const { env, publicKey } = testSigningEnv(keyId);
      const prepared = prepareContentRelease(bundle(), createContentSigner(env));
      assert.equal(prepared.keyId, null);
      assert.equal("keyId" in prepared.manifest, false);
      assert.equal(verify(null, Buffer.from(prepared.bytes), publicKey,
        Buffer.from(prepared.signature, "base64url")), true);
    }
  });

  it("names the configured signing key in the manifest", () => {
    const { env, publicKey } = testSigningEnv(" elw-content-2026-12 ");
    const prepared = prepareContentRelease(bundle(), createContentSigner(env));
    assert.equal(prepared.keyId, "elw-content-2026-12");
    assert.equal(prepared.manifest.keyId, "elw-content-2026-12");
    assert.equal(verify(null, Buffer.from(prepared.bytes), publicKey,
      Buffer.from(prepared.signature, "base64url")), true);
  });

  it("refuses to sign with a malformed key ID", () => {
    for (const keyId of ["has space", "x".repeat(65), "comma,separated", "colon:id"]) {
      assert.throws(() => contentSigningKeyId({ ELEVENWARD_CONTENT_SIGNING_KEY_ID: keyId }), /malformed/);
      let signed = false;
      const signer = { keyId, sign() { signed = true; return "never"; } };
      assert.throws(() => prepareContentRelease(bundle(), signer), /malformed/);
      assert.equal(signed, false, "no signature is produced for a malformed key ID");
    }
  });
});

describe("Elevenward content manifests carry the signing key ID", () => {
  let server;
  let origin;
  let rows = new Map();
  let published = null;

  const database = {
    async getContentManifest(version = null) {
      if (version) {
        const row = rows.get(version);
        return row?.published_at ? row : null;
      }
      return published ? rows.get(published) : null;
    },
    async createContentRelease(release) {
      const row = {
        release_version: release.releaseVersion,
        min_client_version: release.minClientVersion,
        max_client_version: release.maxClientVersion,
        checksum: release.checksum,
        locales: release.locales,
        object_key: release.objectKey,
        public_url: release.publicUrl,
        signature: release.signature,
        key_id: release.keyId ?? null,
        manifest: release.manifest,
        validation_report: release.validationReport,
        status: "draft",
        published_at: null
      };
      rows.set(row.release_version, row);
      return row;
    },
    async publishContentRelease(version) {
      const row = rows.get(version);
      if (!row) return null;
      Object.assign(row, { status: "published", published_at: new Date() });
      published = version;
      return row;
    },
    async recordStaffAction() {}
  };

  // The signer reads its key ID per release, like production reads the
  // environment, so the test can switch keys between releases.
  const signerEnv = {};
  const signer = {
    keyId: () => contentSigningKeyId(signerEnv),
    sign: () => "test-ed25519-signature"
  };

  before(async () => {
    const app = createApp({
      database: {},
      env: { ADMIN_API_KEY: "elevenward-admin" },
      elevenwardDatabase: database,
      elevenwardContentStore: { async put(key) { return `https://content.example/${key}`; } },
      elevenwardContentSigner: signer,
      elevenwardRevocationWorker: { async runDue() {} }
    });
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  async function createAndPublish(releaseVersion) {
    const body = bundle();
    body.metadata.releaseVersion = releaseVersion;
    const created = await fetch(`${origin}/v1/elevenward/admin/content/releases`, {
      method: "POST",
      headers: { authorization: "Bearer elevenward-admin", "content-type": "application/json" },
      body: JSON.stringify(body)
    });
    assert.equal(created.status, 201);
    const publishedResponse = await fetch(
      `${origin}/v1/elevenward/admin/content/releases/${releaseVersion}/publish`,
      { method: "POST", headers: { authorization: "Bearer elevenward-admin" } }
    );
    assert.equal(publishedResponse.status, 200);
    return created.json();
  }

  it("keeps pre-rotation releases unkeyed and keys releases after rotation", async () => {
    const unkeyedVersion = bundle().metadata.releaseVersion;
    const unkeyed = await createAndPublish(unkeyedVersion);
    assert.equal("keyId" in unkeyed, false);

    signerEnv.ELEVENWARD_CONTENT_SIGNING_KEY_ID = "elw-content-2026-12";
    const keyedVersion = "2099.1.0";
    const keyed = await createAndPublish(keyedVersion);
    assert.equal(keyed.keyId, "elw-content-2026-12");
    assert.equal(rows.get(keyedVersion).manifest.keyId, "elw-content-2026-12");

    const latest = await (await fetch(`${origin}/v1/elevenward/content/manifest`)).json();
    assert.equal(latest.releaseVersion, keyedVersion);
    assert.equal(latest.keyId, "elw-content-2026-12");

    const older = await (await fetch(`${origin}/v1/elevenward/content/manifests/${unkeyedVersion}`)).json();
    assert.equal(older.releaseVersion, unkeyedVersion);
    assert.equal("keyId" in older, false, "rotation never rewrites an older release");
  });
});
