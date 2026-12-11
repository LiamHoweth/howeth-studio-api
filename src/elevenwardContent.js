import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { GetObjectCommand, HeadBucketCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { canonicalJson, sha256, validateContentBundle } from "./elevenwardValidation.js";

function required(value, name) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} is not configured`);
  return value.trim();
}

function normalizePem(value) {
  return value.replace(/\\n/g, "\n");
}

// Content signing key IDs match the client key-set grammar
// (`keyId:base64PublicKey[:active|retired]`). An unset ID keeps manifests
// unkeyed, which every client verifies with its original pinned key.
const CONTENT_KEY_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

// Signing-key configuration errors carry this code so the release route can
// refuse with 409 instead of failing as an internal error.
export const CONTENT_KEY_ERROR = "ELEVENWARD_CONTENT_KEY";

function keyError(message) {
  return Object.assign(new Error(message), { code: CONTENT_KEY_ERROR });
}

export function contentSigningKeyId(env = process.env) {
  const raw = env.ELEVENWARD_CONTENT_SIGNING_KEY_ID;
  if (raw === undefined || raw === null || !String(raw).trim()) return null;
  const keyId = String(raw).trim();
  if (!CONTENT_KEY_ID_PATTERN.test(keyId)) {
    throw keyError("ELEVENWARD_CONTENT_SIGNING_KEY_ID is malformed");
  }
  return keyId;
}

// The client key set (`ELEVENWARD_CONTENT_PUBLIC_KEYS` in the app builds):
// comma-separated `keyId:base64RawEd25519PublicKey[:active|retired]`. The
// backend may carry the same value so it refuses to sign a keyed release that
// shipped clients would reject (unknown ID, retired key, or a private key that
// does not match the published public key). Malformed configuration throws,
// like the client, which then trusts no remote content.
export function parseContentKeySet(value) {
  const keys = new Map();
  const publicKeys = new Set();
  for (const raw of String(value ?? "").split(",")) {
    const entry = raw.trim();
    if (!entry) continue;
    const parts = entry.split(":");
    if (parts.length < 2 || parts.length > 3) throw keyError("ELEVENWARD_CONTENT_PUBLIC_KEYS has a malformed entry");
    const keyId = parts[0].trim();
    if (!CONTENT_KEY_ID_PATTERN.test(keyId)) throw keyError("ELEVENWARD_CONTENT_PUBLIC_KEYS has an invalid key ID");
    const status = parts.length === 3 ? parts[2].trim() : "active";
    if (status !== "active" && status !== "retired") throw keyError("ELEVENWARD_CONTENT_PUBLIC_KEYS has an invalid key status");
    const encoded = parts[1].trim();
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.length !== 32 || bytes.toString("base64") !== encoded) {
      throw keyError("ELEVENWARD_CONTENT_PUBLIC_KEYS keys must be base64 32-byte Ed25519 public keys");
    }
    if (keys.has(keyId)) throw keyError("ELEVENWARD_CONTENT_PUBLIC_KEYS has a duplicate key ID");
    if (publicKeys.has(encoded)) throw keyError("ELEVENWARD_CONTENT_PUBLIC_KEYS has a duplicate public key");
    publicKeys.add(encoded);
    keys.set(keyId, { keyId, publicKey: encoded, status });
  }
  return keys;
}

function signingKey(env) {
  const key = createPrivateKey(normalizePem(required(
    env.ELEVENWARD_CONTENT_SIGNING_PRIVATE_KEY,
    "ELEVENWARD_CONTENT_SIGNING_PRIVATE_KEY"
  )));
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Elevenward content key must be Ed25519");
  return key;
}

// Raw 32-byte Ed25519 public key (base64), the format the app builds pin.
function rawPublicKey(privateKey) {
  return createPublicKey(privateKey).export({ type: "spki", format: "der" }).subarray(-32).toString("base64");
}

// Public identity of the configured signing key. Never includes private
// material; staff compare it with the key set shipped in the app builds before
// publishing the first release signed with a new key.
export function contentSigningIdentity(env = process.env) {
  const keyId = contentSigningKeyId(env);
  const publicKey = rawPublicKey(signingKey(env));
  const configured = String(env.ELEVENWARD_CONTENT_PUBLIC_KEYS ?? "").trim();
  const keySet = configured ? parseContentKeySet(configured) : null;
  const entry = keyId && keySet ? keySet.get(keyId) ?? null : null;
  return {
    algorithm: "Ed25519",
    keyId,
    publicKey,
    publicKeySha256: createHash("sha256").update(Buffer.from(publicKey, "base64")).digest("hex"),
    keySet: keySet === null
      ? { configured: false }
      : {
        configured: true,
        keyIds: [...keySet.keys()],
        entry: entry ? { status: entry.status, matchesSigningKey: entry.publicKey === publicKey } : null
      }
  };
}

// Throws unless a keyed release would verify on clients that ship the
// configured key set. Unkeyed releases use the original pinned key and are not
// checked here; neither is anything when the backend has no key set.
export function assertSigningKeyPublishable(env = process.env, keyId = contentSigningKeyId(env)) {
  if (keyId === null) return;
  const configured = String(env.ELEVENWARD_CONTENT_PUBLIC_KEYS ?? "").trim();
  if (!configured) return;
  const entry = parseContentKeySet(configured).get(keyId);
  if (!entry) throw keyError(`Content signing key ${keyId} is not in ELEVENWARD_CONTENT_PUBLIC_KEYS`);
  if (entry.status !== "active") throw keyError(`Content signing key ${keyId} is retired`);
  if (entry.publicKey !== rawPublicKey(signingKey(env))) {
    throw keyError(`Content signing key ${keyId} does not match its published public key`);
  }
}

export function createContentSigner(env = process.env) {
  return {
    keyId() {
      return contentSigningKeyId(env);
    },
    assertPublishable(keyId) {
      assertSigningKeyPublishable(env, keyId);
    },
    identity() {
      return contentSigningIdentity(env);
    },
    sign(bytes) {
      return sign(null, Buffer.from(bytes), signingKey(env)).toString("base64url");
    }
  };
}

export function createContentStore(env = process.env) {
  const bucket = env.ELEVENWARD_CONTENT_BUCKET;
  const endpoint = env.ELEVENWARD_CONTENT_ENDPOINT;
  const publicBaseUrl = env.ELEVENWARD_CONTENT_PUBLIC_BASE_URL;
  const configured = Boolean(
    bucket && endpoint && publicBaseUrl && env.ELEVENWARD_CONTENT_ACCESS_KEY_ID &&
    env.ELEVENWARD_CONTENT_SECRET_ACCESS_KEY
  );
  const client = configured ? new S3Client({
    endpoint,
    region: env.ELEVENWARD_CONTENT_REGION || "auto",
    forcePathStyle: env.ELEVENWARD_CONTENT_FORCE_PATH_STYLE !== "false",
    credentials: {
      accessKeyId: env.ELEVENWARD_CONTENT_ACCESS_KEY_ID,
      secretAccessKey: env.ELEVENWARD_CONTENT_SECRET_ACCESS_KEY
    }
  }) : null;

  return {
    configured,
    // Readiness: HEAD the published object when one exists, otherwise the bucket.
    // Reads no bytes and returns nothing about the store to the caller.
    async probe(key = null, timeoutMs = 3_000) {
      if (!client) throw new Error("Elevenward content object storage is not configured");
      const command = key
        ? new HeadObjectCommand({ Bucket: bucket, Key: key })
        : new HeadBucketCommand({ Bucket: bucket });
      await client.send(command, { abortSignal: AbortSignal.timeout(timeoutMs) });
      return true;
    },
    async put(key, bytes) {
      if (!client) throw new Error("Elevenward content object storage is not configured");
      try {
        await client.send(new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: Buffer.from(bytes),
        IfNoneMatch: "*",
        ContentType: "application/json; charset=utf-8",
        CacheControl: "public, max-age=31536000, immutable",
        Metadata: { sha256: sha256(bytes) }
        }));
      } catch (error) {
        if (error?.$metadata?.httpStatusCode !== 412) throw error;
        // An interrupted stage may retry the same content-addressed object.
        // Never overwrite it; verify that the existing bytes really match.
        const existing = await this.get(key);
        if (sha256(existing) !== sha256(bytes)) throw new Error('Immutable content collision');
      }
      return `${publicBaseUrl.replace(/\/$/, "")}/${key.split("/").map(encodeURIComponent).join("/")}`;
    },
    async get(key) {
      if (!client) throw new Error("Elevenward content object storage is not configured");
      const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      if (response.ContentLength > 5_000_000) throw new Error('Content object exceeds size limit');
      const chunks = [];
      let size = 0;
      for await (const chunk of response.Body) {
        size += chunk.length;
        if (size > 5_000_000) {
          response.Body.destroy?.();
          throw new Error('Content object exceeds size limit');
        }
        chunks.push(Buffer.from(chunk));
      }
      return Buffer.concat(chunks).toString('utf8');
    }
  };
}

export function prepareContentRelease(bundle, signer) {
  const validation = validateContentBundle(bundle);
  if (!validation.valid) return { validation };
  const bytes = canonicalJson(bundle);
  const checksum = sha256(bytes);
  // Read the key ID before signing so a malformed ID never yields a signature
  // that clients would attribute to the wrong key.
  const keyId = typeof signer.keyId === "function" ? signer.keyId() : (signer.keyId ?? null);
  if (keyId !== null && (typeof keyId !== "string" || !CONTENT_KEY_ID_PATTERN.test(keyId))) {
    throw keyError("Content signing key ID is malformed");
  }
  if (typeof signer.assertPublishable === "function") signer.assertPublishable(keyId);
  const signature = signer.sign(bytes);
  const objectKey = `elevenward/content/${validation.releaseVersion}/${checksum}.json`;
  const manifest = {
    releaseVersion: validation.releaseVersion,
    compatibleClient: {
      minimum: validation.minClientVersion,
      maximum: validation.maxClientVersion
    },
    checksum: `sha256:${checksum}`,
    signatureAlgorithm: "Ed25519",
    ...(keyId ? { keyId } : {}),
    signature,
    locales: validation.locales,
    assets: [{ kind: "content-bundle", path: objectKey, checksum: `sha256:${checksum}` }]
  };
  return { validation, bytes, checksum, signature, keyId, objectKey, manifest };
}
