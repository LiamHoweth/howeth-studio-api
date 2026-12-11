// Install-bound sessions: a client that keeps a random install ID in its app sandbox and sends it as
// x-elevenward-install gets a session bound to it, so a token that survives an app deletion in the Keychain is
// refused (and revoked) after a reinstall. Unbound sessions, including 1.0-era token-only ones, keep today's rules.
// scripts/verifyElevenwardOperations.js proves the SQL against real PostgreSQL.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, it } from "node:test";
import express from "express";
import { createElevenwardRouter, INSTALL_HEADER, installIdentity } from "../src/elevenwardRoutes.js";

const sha = (value) => createHash("sha256").update(value).digest("hex");
const INSTALL = "Zk3pQ0vW8yL2nR5tX7aB9c";
const OTHER_INSTALL = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

describe("install identity header", () => {
  const req = (value) => ({ get: (name) => (name === INSTALL_HEADER ? value : undefined) });
  it("hashes a well-formed install ID and never keeps the raw value", () => {
    assert.deepEqual(installIdentity(req(undefined)), { hash: null });
    assert.deepEqual(installIdentity(req(INSTALL)), { hash: sha(INSTALL) });
    assert.deepEqual(installIdentity(req(OTHER_INSTALL)), { hash: sha(OTHER_INSTALL) });
  });
  it("marks short, long or non-base64url values invalid", () => {
    for (const value of ["", "short", "x".repeat(129), "has space in it 1234", "slash/slash/slash/sl", "émoji-émoji-émoji"]) {
      assert.deepEqual(installIdentity(req(value)), { invalid: true, hash: null }, value);
    }
  });
});

describe("routes bind sessions to the install", () => {
  // A fake that models migration 015 exactly as findAccountBySessionTokenHash's SQL does.
  const sessions = new Map();
  const account = { id: "11111111-1111-4111-8111-111111111111", alias: "Still Lake 01234", provider: "apple",
    verified_email: null, leaderboard_sharing_enabled: false, expires_at: new Date("2027-01-01T00:00:00Z") };
  const created = [];
  const database = {
    async createAccountSession({ tokenHash, installIdHash }) {
      created.push(installIdHash);
      sessions.set(tokenHash, { installIdHash, revoked: false });
      return account;
    },
    async findAccountBySessionTokenHash(tokenHash, installIdHash = null) {
      const row = sessions.get(tokenHash);
      if (!row || row.revoked) return null;
      if (row.installIdHash !== null && row.installIdHash !== installIdHash) {
        row.revoked = true;
        return null;
      }
      return account;
    },
    async revokeSession(tokenHash) { const row = sessions.get(tokenHash); if (row) row.revoked = true; }
  };
  const providerAuth = {
    async verifyApple() { return { provider: "apple", subject: "subject-1", email: null, refreshTokenCiphertext: null }; },
    async verifyGoogle() { throw new Error("identity unavailable"); }
  };
  let server;
  let origin;
  before(async () => {
    const app = express();
    app.use(express.json());
    app.use("/v1/elevenward", createElevenwardRouter({ database, env: {}, providerAuth }));
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    origin = `http://127.0.0.1:${server.address().port}/v1/elevenward`;
  });
  after(async () => { await new Promise((resolve) => server.close(resolve)); });

  const signIn = async (headers = {}) => fetch(`${origin}/auth/apple`, {
    method: "POST", headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ identityToken: "x".repeat(120), authorizationCode: "y".repeat(20), nonce: "n".repeat(64) })
  });
  const account_ = (token, headers = {}) => fetch(`${origin}/account`, { headers: { authorization: `Bearer ${token}`, ...headers } });

  it("stores only the install ID's hash at sign-in and refuses a malformed one", async () => {
    created.length = 0;
    const response = await signIn({ [INSTALL_HEADER]: INSTALL });
    assert.equal(response.status, 200);
    assert.deepEqual(created, [sha(INSTALL)]);
    const bad = await signIn({ [INSTALL_HEADER]: "not valid!" });
    assert.equal(bad.status, 400);
    assert.deepEqual(await bad.json(), { error: "invalid_install_id" });
    assert.deepEqual(created, [sha(INSTALL)], "no session for a malformed install ID");
  });

  it("a reinstalled app (new install ID) gets 401 and the session is gone for good, even for the old install", async () => {
    const { accessToken } = await (await signIn({ [INSTALL_HEADER]: INSTALL })).json();
    assert.equal((await account_(accessToken, { [INSTALL_HEADER]: INSTALL })).status, 200);
    assert.equal((await account_(accessToken, { [INSTALL_HEADER]: OTHER_INSTALL })).status, 401);
    assert.equal((await account_(accessToken, { [INSTALL_HEADER]: INSTALL })).status, 401, "never resurrected");
  });

  it("a bound session presented without the header, or with a malformed one, is refused", async () => {
    const missing = (await (await signIn({ [INSTALL_HEADER]: INSTALL })).json()).accessToken;
    assert.equal((await account_(missing)).status, 401);
    const malformed = (await (await signIn({ [INSTALL_HEADER]: INSTALL })).json()).accessToken;
    assert.equal((await account_(malformed, { [INSTALL_HEADER]: "bad value" })).status, 401);
  });

  it("an unbound session (released clients, 1.0 tokens) ignores the header", async () => {
    const { accessToken } = await (await signIn()).json();
    assert.equal((await account_(accessToken)).status, 200);
    assert.equal((await account_(accessToken, { [INSTALL_HEADER]: OTHER_INSTALL })).status, 200);
    assert.equal((await account_(accessToken, { [INSTALL_HEADER]: "bad value" })).status, 200);
  });
});
