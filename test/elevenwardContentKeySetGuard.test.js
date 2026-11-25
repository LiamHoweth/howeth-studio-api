import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { createApp } from "../src/app.js";
import {
  contentSigningIdentity,
  createContentSigner,
  parseContentKeySet,
  prepareContentRelease
} from "../src/elevenwardContent.js";

const launchBundle = JSON.parse(readFileSync(
  new URL("./fixtures/elevenward-launch.json", import.meta.url),
  "utf8"
));

function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    pem: privateKey.export({ type: "pkcs8", format: "pem" }),
    raw: publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64")
  };
}

describe("Elevenward content key set guard", () => {
  const signing = keyPair();
  const other = keyPair();

  it("parses the client key-set grammar and refuses malformed sets", () => {
    const keys = parseContentKeySet(` a.1:${signing.raw} , b:${other.raw}:retired,`);
    assert.deepEqual([...keys.values()], [
      { keyId: "a.1", publicKey: signing.raw, status: "active" },
      { keyId: "b", publicKey: other.raw, status: "retired" }
    ]);
    for (const bad of [
      "nokey",
      `a:${signing.raw}:active:extra`,
      `bad id:${signing.raw}`,
      `a:${signing.raw}:paused`,
      "a:AAAA",
      `a:${signing.raw},a:${other.raw}`,
      `a:${signing.raw},b:${signing.raw}`
    ]) {
      assert.throws(() => parseContentKeySet(bad), (error) => error.code === "ELEVENWARD_CONTENT_KEY", bad);
    }
  });

  function attempt(env) {
    let signed = false;
    const signer = createContentSigner({ ELEVENWARD_CONTENT_SIGNING_PRIVATE_KEY: signing.pem, ...env });
    const wrapped = { ...signer, sign(bytes) { signed = true; return signer.sign(bytes); } };
    try {
      return { prepared: prepareContentRelease(structuredClone(launchBundle), wrapped), signed };
    } catch (error) {
      return { error, signed };
    }
  }

  it("signs a keyed release only when its key is listed, active and matches", () => {
    const ok = attempt({
      ELEVENWARD_CONTENT_SIGNING_KEY_ID: "elw-content-2026-12",
      ELEVENWARD_CONTENT_PUBLIC_KEYS: `elw-content-2026-10:${other.raw}:retired,elw-content-2026-12:${signing.raw}`
    });
    assert.equal(ok.error, undefined);
    assert.equal(ok.prepared.manifest.keyId, "elw-content-2026-12");

    for (const [keySet, reason] of [
      [`elw-content-2026-10:${other.raw}`, /not in ELEVENWARD_CONTENT_PUBLIC_KEYS/],
      [`elw-content-2026-12:${signing.raw}:retired`, /retired/],
      [`elw-content-2026-12:${other.raw}`, /does not match/],
      ["elw-content-2026-12", /malformed entry/]
    ]) {
      const refused = attempt({ ELEVENWARD_CONTENT_SIGNING_KEY_ID: "elw-content-2026-12", ELEVENWARD_CONTENT_PUBLIC_KEYS: keySet });
      assert.match(refused.error?.message ?? "", reason);
      assert.equal(refused.error.code, "ELEVENWARD_CONTENT_KEY");
      assert.equal(refused.signed, false, "nothing is signed when the key would be rejected by clients");
    }
  });

  it("leaves unkeyed releases and backends without a key set unchanged", () => {
    const unkeyed = attempt({ ELEVENWARD_CONTENT_PUBLIC_KEYS: `elw-content-2026-12:${other.raw}` });
    assert.equal(unkeyed.error, undefined);
    assert.equal("keyId" in unkeyed.prepared.manifest, false);
    const noSet = attempt({ ELEVENWARD_CONTENT_SIGNING_KEY_ID: "elw-content-2026-12" });
    assert.equal(noSet.error, undefined);
    assert.equal(noSet.prepared.manifest.keyId, "elw-content-2026-12");
  });

  it("reports the signing key's public identity without private material", () => {
    const identity = contentSigningIdentity({
      ELEVENWARD_CONTENT_SIGNING_PRIVATE_KEY: signing.pem,
      ELEVENWARD_CONTENT_SIGNING_KEY_ID: "elw-content-2026-12",
      ELEVENWARD_CONTENT_PUBLIC_KEYS: `elw-content-2026-12:${signing.raw}`
    });
    assert.equal(identity.algorithm, "Ed25519");
    assert.equal(identity.keyId, "elw-content-2026-12");
    assert.equal(identity.publicKey, signing.raw);
    assert.match(identity.publicKeySha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(identity.keySet, {
      configured: true,
      keyIds: ["elw-content-2026-12"],
      entry: { status: "active", matchesSigningKey: true }
    });
    assert.equal(JSON.stringify(identity).includes("PRIVATE"), false);
    assert.deepEqual(contentSigningIdentity({ ELEVENWARD_CONTENT_SIGNING_PRIVATE_KEY: signing.pem }).keySet, { configured: false });
  });
});

describe("Elevenward admin content signing routes", () => {
  const signing = keyPair();
  const other = keyPair();
  const env = {
    ELEVENWARD_CONTENT_SIGNING_PRIVATE_KEY: signing.pem,
    ELEVENWARD_CONTENT_SIGNING_KEY_ID: "elw-content-2026-12",
    ELEVENWARD_CONTENT_PUBLIC_KEYS: `elw-content-2026-12:${other.raw}`
  };
  const stored = [];
  let server;
  let origin;

  before(async () => {
    const app = createApp({
      database: {},
      env: { ADMIN_API_KEY: "elevenward-admin" },
      elevenwardDatabase: {
        async createContentRelease(release) { stored.push(release); return null; },
        async recordStaffAction() {}
      },
      elevenwardContentStore: { async put(key) { stored.push(key); return `https://content.example/${key}`; } },
      elevenwardContentSigner: createContentSigner(env),
      elevenwardRevocationWorker: { async runDue() {} }
    });
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it("shows staff the signing key identity and refuses anonymous callers", async () => {
    const anonymous = await fetch(`${origin}/v1/elevenward/admin/content/signing-key`);
    assert.equal(anonymous.status, 401);
    const response = await fetch(`${origin}/v1/elevenward/admin/content/signing-key`, {
      headers: { authorization: "Bearer elevenward-admin" }
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.publicKey, signing.raw);
    assert.deepEqual(body.keySet.entry, { status: "active", matchesSigningKey: false });
  });

  it("refuses with 409 a release clients would reject, before storing anything", async () => {
    const response = await fetch(`${origin}/v1/elevenward/admin/content/releases`, {
      method: "POST",
      headers: { authorization: "Bearer elevenward-admin", "content-type": "application/json" },
      body: JSON.stringify(launchBundle)
    });
    assert.equal(response.status, 409);
    assert.match((await response.json()).error, /does not match its published public key/);
    assert.deepEqual(stored, []);
  });
});
