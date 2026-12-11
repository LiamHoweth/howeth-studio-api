# Elevenward content signing key IDs

Server contract for rotating the Ed25519 key that signs remote content
bundles. Contains no key material.

## Contract

- `ELEVENWARD_CONTENT_SIGNING_KEY_ID` (optional, `^[A-Za-z0-9._-]{1,64}$`).
  Empty or unset: releases are **unkeyed**, exactly as before. Clients verify
  them with their original pinned public key. A malformed value refuses to
  sign (409 on `POST /admin/content/releases`).
- When set, each new release stores `content_releases.key_id` and both the
  stored manifest and every release response (`/content/manifest`,
  `/content/manifests/:version`, admin list) carry `keyId`. The signed bytes
  are unchanged: the signature still covers only the canonical bundle.
- Releases created before the variable was set keep `key_id` NULL forever and
  stay unkeyed. Migration 013 adds the column with no backfill.
- `ELEVENWARD_CONTENT_PUBLIC_KEYS` (optional) is the backend's copy of the app
  builds' key set, same grammar: comma-separated
  `keyId:base64RawPublicKey[:active|retired]`, public keys only. When set, a
  keyed release is refused (409, nothing signed or stored) unless its key ID is
  listed, `active`, and equals the public key derived from the configured
  private key. Malformed configuration also refuses. Unkeyed releases are not
  checked.
- `GET /admin/content/signing-key` (staff) returns the signing key's public
  identity: `{ algorithm, keyId, publicKey, publicKeySha256, keySet }`, where
  `keySet.entry.matchesSigningKey` says whether the configured key set agrees.
  It never returns private material. 503 when the signing key is unusable.

## Switching production signing to a new key

Only after a client release that trusts the new key is broadly installed:

1. Set `ELEVENWARD_CONTENT_PUBLIC_KEYS` to the exact value shipped in that
   client release, `ELEVENWARD_CONTENT_SIGNING_PRIVATE_KEY` to the new key and
   `ELEVENWARD_CONTENT_SIGNING_KEY_ID` to its ID, in the Elevenward service's
   own variables, in one deploy.
2. `GET /admin/content/signing-key`: expect `keyId` as set and
   `keySet.entry = { status: "active", matchesSigningKey: true }`, and compare
   `publicKey` with the custody record.
3. Create the first keyed release with `minClientVersion` at or above the
   first key-set-capable client, publish it, and confirm the public manifest
   carries `keyId`.

To undo before any keyed release exists, clear
`ELEVENWARD_CONTENT_SIGNING_KEY_ID` and restore the previous private key. After
keyed releases exist, use `POST /admin/content/releases/:version/rollback` to
republish an earlier release; never edit stored rows.

## Migration 013 rollback

Forward-only like every migration here. If the release carrying migration 013
must be reverted, the older code ignores the nullable `key_id` column, so the
column can stay. Drop it only if no row has a key ID:

```sql
-- Only when: SELECT count(*) FROM elevenward.content_releases WHERE key_id IS NOT NULL; returns 0
ALTER TABLE elevenward.content_releases DROP COLUMN key_id;
DELETE FROM schema_migrations WHERE name = '013_elevenward_content_key_ids.sql';
```

## Verification

- `node --test test/elevenwardContentKeyId.test.js test/elevenwardContentKeySetGuard.test.js`
- `TASK_TEST_DATABASE_URL=<disposable local> node scripts/verifyElevenwardContentKeyIds.js`
  (migration 013, no backfill, CHECK constraint, keyed and unkeyed releases
  over HTTP, signature verification, rollback and pinned-release fetch). In CI.
