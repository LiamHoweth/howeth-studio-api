// Sign in with Apple, server side, end to end through POST /v1/elevenward/auth/apple with the real provider verifier
// (src/providerAuth.js) and a test double for appleid.apple.com (test/support/fakeAppleId.js): identity-token
// signature, issuer, audience (the app's bundle ID, which the Unity and Flutter builds share), expiry and nonce; the
// one-time authorization-code exchange authenticated by the ES256 client secret; the refresh token stored encrypted for
// revocation on account deletion; and the binding between the code and the identity token's user.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import express from "express";
import { exportPKCS8, generateKeyPair, SignJWT } from "jose";
import { createElevenwardRouter, INSTALL_HEADER } from "../src/elevenwardRoutes.js";
import { createProviderAuth, decryptProviderToken } from "../src/providerAuth.js";
import { createFakeAppleId, sha256Hex } from "./support/fakeAppleId.js";

const BUNDLE_ID = "com.howethstudio.elevenward";
const UNITY_CLIENT = "unity; version=2.0.0; build=1; platform=ios";
const INSTALL = "Zk3pQ0vW8yL2nR5tX7aB9c";

describe("Sign in with Apple (server path, Apple test double)", () => {
  const env = {
    APPLE_CLIENT_ID: BUNDLE_ID,
    APPLE_TEAM_ID: "TEAM123456",
    APPLE_KEY_ID: "KEY1234567",
    AUTH_ENCRYPTION_KEY: "sign-in-with-apple-test-encryption-key-32b"
  };
  let apple;
  let server;
  let origin;
  const sessions = [];
  const database = {
    async createAccountSession({ identity, tokenHash, installIdHash }) {
      sessions.push({ identity, tokenHash, installIdHash });
      return { id: "22222222-2222-4222-8222-222222222222", alias: "Quiet Harbour 04821", provider: identity.provider,
        email: identity.email, leaderboard_sharing_enabled: false };
    }
  };

  before(async () => {
    const developerKey = await generateKeyPair("ES256", { extractable: true });
    env.APPLE_PRIVATE_KEY = await exportPKCS8(developerKey.privateKey);
    apple = await createFakeAppleId({ clientId: BUNDLE_ID, teamId: env.APPLE_TEAM_ID, keyId: env.APPLE_KEY_ID,
      clientPrivateKeyPem: env.APPLE_PRIVATE_KEY });
    const providerAuth = createProviderAuth(env, apple.fetchImpl, { appleKeys: apple.keys });
    const app = express();
    app.use(express.json());
    app.use("/v1/elevenward", createElevenwardRouter({ database, env: {}, providerAuth }));
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    origin = `http://127.0.0.1:${server.address().port}/v1/elevenward`;
  });
  after(async () => { await new Promise((resolve) => server.close(resolve)); });

  const rawNonce = () => randomBytes(32).toString("base64url");
  const signIn = (body, headers = {}) => fetch(`${origin}/auth/apple`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-elevenward-client": UNITY_CLIENT, [INSTALL_HEADER]: INSTALL, ...headers },
    body: JSON.stringify(body)
  });
  const refused = async (response, created) => {
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: "Provider authentication failed" });
    assert.equal(sessions.length, created, "no session is created");
  };

  it("signs a Unity client in: hashed nonce, one code exchange, the refresh token stored encrypted, the install bound", async () => {
    const raw = rawNonce();
    const credential = await apple.authorize({ subject: "001234.apple-user-a.0101", rawNonce: raw, email: "Player@PrivateRelay.AppleID.com" });
    apple.log.length = 0;
    const response = await signIn({ ...credential, nonce: sha256Hex(raw) });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.match(body.accessToken, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(body.account.provider, "apple");
    const [session] = sessions.slice(-1);
    assert.equal(session.identity.subject, "001234.apple-user-a.0101");
    assert.equal(session.identity.email, "player@privaterelay.appleid.com");
    assert.equal(session.tokenHash, createHash("sha256").update(body.accessToken).digest("hex"), "only the token hash is stored");
    assert.equal(session.installIdHash, sha256Hex(INSTALL));
    const refreshToken = decryptProviderToken(session.identity.refreshTokenCiphertext, env.AUTH_ENCRYPTION_KEY);
    assert.ok(apple.refreshTokens.has(refreshToken), "the refresh token Apple issued for this code");
    assert.doesNotMatch(session.identity.refreshTokenCiphertext, new RegExp(refreshToken.slice(0, 12)));
    assert.deepEqual(apple.log, [{ path: "/auth/token", grantType: "authorization_code", clientId: BUNDLE_ID }]);
    assert.equal(apple.codes.get(credential.authorizationCode).used, true);
  });

  it("accepts a later sign-in without an email (Apple sends it only the first time)", async () => {
    const raw = rawNonce();
    const credential = await apple.authorize({ subject: "001234.apple-user-a.0101", rawNonce: raw });
    const response = await signIn({ ...credential, nonce: sha256Hex(raw) });
    assert.equal(response.status, 200);
    assert.equal(sessions.at(-1).identity.email, null);
  });

  it("refuses the raw nonce (the token carries its SHA-256) without spending the code", async () => {
    const before_ = sessions.length;
    const raw = rawNonce();
    const credential = await apple.authorize({ subject: "001234.apple-user-b.0202", rawNonce: raw });
    await refused(await signIn({ ...credential, nonce: raw.padEnd(16, "x") }), before_);
    assert.equal(apple.codes.get(credential.authorizationCode).used, false, "the exchange only follows a verified token");
  });

  it("refuses a replayed authorization code", async () => {
    const raw = rawNonce();
    const credential = await apple.authorize({ subject: "001234.apple-user-c.0303", rawNonce: raw });
    assert.equal((await signIn({ ...credential, nonce: sha256Hex(raw) })).status, 200);
    await refused(await signIn({ ...credential, nonce: sha256Hex(raw) }), sessions.length);
  });

  it("refuses a code that belongs to another Apple ID", async () => {
    const raw = rawNonce();
    const victim = await apple.authorize({ subject: "001234.apple-user-d.0404", rawNonce: raw });
    const other = await apple.authorize({ subject: "001234.apple-user-e.0505", rawNonce: rawNonce() });
    await refused(await signIn({ identityToken: victim.identityToken, authorizationCode: other.authorizationCode, nonce: sha256Hex(raw) }),
      sessions.length);
  });

  it("refuses expired, mis-addressed, mis-issued and untrusted identity tokens", async () => {
    const count = sessions.length;
    const raw = rawNonce();
    const nonce = sha256Hex(raw);
    const code = async () => (await apple.authorize({ subject: "001234.apple-user-f.0606", rawNonce: raw })).authorizationCode;
    const expired = await apple.identityToken({ subject: "001234.apple-user-f.0606", nonce,
      issuedAt: Math.floor(Date.now() / 1000) - 3600, lifetime: 600 });
    await refused(await signIn({ identityToken: expired, authorizationCode: await code(), nonce }), count);
    // A development build under another bundle ID gets 401 against this configuration.
    const devBuild = await apple.identityToken({ subject: "001234.apple-user-f.0606", nonce, audience: `${BUNDLE_ID}.dev` });
    await refused(await signIn({ identityToken: devBuild, authorizationCode: await code(), nonce }), count);
    const issuer = await apple.identityToken({ subject: "001234.apple-user-f.0606", nonce, issuer: "https://appleid.example.com" });
    await refused(await signIn({ identityToken: issuer, authorizationCode: await code(), nonce }), count);
    const attacker = (await generateKeyPair("RS256")).privateKey;
    const forged = await new SignJWT({ nonce }).setProtectedHeader({ alg: "RS256", kid: "fake-apple-1" })
      .setIssuer("https://appleid.apple.com").setAudience(BUNDLE_ID).setSubject("001234.apple-user-f.0606")
      .setIssuedAt().setExpirationTime("5m").sign(attacker);
    await refused(await signIn({ identityToken: forged, authorizationCode: await code(), nonce }), count);
    const noNonce = await apple.identityToken({ subject: "001234.apple-user-f.0606" });
    await refused(await signIn({ identityToken: noNonce, authorizationCode: await code(), nonce }), count);
  });

  it("refuses when Apple rejects the server's client secret (a key or team misconfiguration)", async () => {
    const wrongKey = await generateKeyPair("ES256", { extractable: true });
    const misconfigured = createProviderAuth({ ...env, APPLE_PRIVATE_KEY: await exportPKCS8(wrongKey.privateKey) }, apple.fetchImpl,
      { appleKeys: apple.keys });
    const raw = rawNonce();
    const credential = await apple.authorize({ subject: "001234.apple-user-g.0707", rawNonce: raw });
    await assert.rejects(misconfigured.verifyApple({ ...credential, nonce: sha256Hex(raw) }), /token exchange failed: invalid_client/);
  });

  it("validates the request body before contacting Apple", async () => {
    const count = sessions.length;
    apple.log.length = 0;
    const raw = rawNonce();
    const credential = await apple.authorize({ subject: "001234.apple-user-h.0808", rawNonce: raw });
    for (const body of [
      { identityToken: credential.identityToken, nonce: sha256Hex(raw) },
      { ...credential, nonce: "short" },
      { ...credential, authorizationCode: "x", nonce: sha256Hex(raw) },
      { identityToken: "x".repeat(20), authorizationCode: credential.authorizationCode, nonce: sha256Hex(raw) }
    ]) {
      const response = await signIn(body);
      assert.equal(response.status, 400, JSON.stringify(Object.keys(body)));
    }
    assert.equal((await signIn({ ...credential, nonce: sha256Hex(raw) }, { [INSTALL_HEADER]: "bad install" })).status, 400);
    assert.equal(sessions.length, count);
    assert.deepEqual(apple.log, []);
  });

  it("revokes the stored refresh token with Apple on account deletion", async () => {
    const raw = rawNonce();
    const credential = await apple.authorize({ subject: "001234.apple-user-i.0909", rawNonce: raw });
    assert.equal((await signIn({ ...credential, nonce: sha256Hex(raw) })).status, 200);
    const ciphertext = sessions.at(-1).identity.refreshTokenCiphertext;
    const auth = createProviderAuth(env, apple.fetchImpl, { appleKeys: apple.keys });
    assert.deepEqual(await auth.revokeApple(ciphertext), { status: "revoked" });
    const refreshToken = decryptProviderToken(ciphertext, env.AUTH_ENCRYPTION_KEY);
    assert.equal(apple.refreshTokens.get(refreshToken).revoked, true);
    assert.equal(apple.log.at(-1).path, "/auth/revoke");
  });
});
