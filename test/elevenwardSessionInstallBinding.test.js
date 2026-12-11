// Binding an adopted session to the install (POST /auth/session/install). A Unity build installed over Flutter, or
// a client holding a 1.0-era token-only session, validates the stored token with GET /account and then binds it, so a
// later delete-and-reinstall is detected by the server exactly like a session bound at sign-in. The fake below models
// findAccountBySessionTokenHash and bindSessionInstall as their SQL does; scripts/verifyElevenwardUnityServices.js
// proves the SQL against real PostgreSQL.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, it } from "node:test";
import express from "express";
import { createElevenwardRouter, INSTALL_HEADER } from "../src/elevenwardRoutes.js";

const sha = (value) => createHash("sha256").update(value).digest("hex");
const INSTALL = "Zk3pQ0vW8yL2nR5tX7aB9c";
const REINSTALL = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

describe("binding an adopted session to the install", () => {
  const sessions = new Map();
  const account = { id: "11111111-1111-4111-8111-111111111111", alias: "Still Lake 01234", provider: "apple",
    verified_email: null, leaderboard_sharing_enabled: false, expires_at: new Date("2027-01-01T00:00:00Z") };
  const binds = [];
  const database = {
    async findAccountBySessionTokenHash(tokenHash, installIdHash = null) {
      const row = sessions.get(tokenHash);
      if (!row || row.revoked) return null;
      if (row.installIdHash !== null && row.installIdHash !== installIdHash) {
        row.revoked = true;
        return null;
      }
      return account;
    },
    async bindSessionInstall(tokenHash, installIdHash) {
      binds.push(installIdHash);
      const row = sessions.get(tokenHash);
      if (!row || row.revoked) return null;
      if (row.installIdHash === null) { row.installIdHash = installIdHash; return "bound"; }
      if (row.installIdHash === installIdHash) return "already_bound";
      row.revoked = true;
      return "foreign";
    },
    async revokeSession(tokenHash) { const row = sessions.get(tokenHash); if (row) row.revoked = true; }
  };
  let server;
  let origin;
  before(async () => {
    const app = express();
    app.use(express.json());
    app.use("/v1/elevenward", createElevenwardRouter({ database, env: {}, providerAuth: {} }));
    server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    origin = `http://127.0.0.1:${server.address().port}/v1/elevenward`;
  });
  after(async () => { await new Promise((resolve) => server.close(resolve)); });

  let counter = 0;
  const unboundToken = () => {
    const token = `legacy-token-${String(counter += 1).padStart(4, "0")}-${"x".repeat(30)}`;
    sessions.set(sha(token), { installIdHash: null, revoked: false });
    return token;
  };
  const unity = (token, install) => ({
    authorization: `Bearer ${token}`,
    "x-elevenward-client": "unity; version=2.0.0; build=1; platform=ios",
    ...(install === undefined ? {} : { [INSTALL_HEADER]: install })
  });
  const bind = (token, install) => fetch(`${origin}/auth/session/install`, { method: "POST", headers: unity(token, install) });
  const accountCall = (token, install) => fetch(`${origin}/account`, { headers: unity(token, install) });

  it("binds a Flutter-era token after it is validated, so a reinstall then gets 401 for good", async () => {
    const token = unboundToken();
    assert.equal((await accountCall(token, INSTALL)).status, 200, "an unbound token ignores the header");
    const response = await bind(token, INSTALL);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { installBound: true, alreadyBound: false });
    assert.equal(sessions.get(sha(token)).installIdHash, sha(INSTALL), "only the hash is stored");
    assert.equal((await accountCall(token, INSTALL)).status, 200);
    assert.equal((await accountCall(token, REINSTALL)).status, 401, "the reinstalled app's surviving token is refused");
    assert.equal((await accountCall(token, INSTALL)).status, 401, "and never resurrected");
  });

  it("is idempotent for the same install", async () => {
    const token = unboundToken();
    assert.equal((await bind(token, INSTALL)).status, 200);
    const again = await bind(token, INSTALL);
    assert.equal(again.status, 200);
    assert.deepEqual(await again.json(), { installBound: true, alreadyBound: true });
  });

  it("never rebinds: another install presenting a bound session is refused and the session revoked", async () => {
    const token = unboundToken();
    assert.equal((await bind(token, INSTALL)).status, 200);
    binds.length = 0;
    assert.equal((await bind(token, REINSTALL)).status, 401);
    assert.deepEqual(binds, [], "the database is never asked to rebind");
    assert.equal((await accountCall(token, INSTALL)).status, 401);
  });

  it("answers a concurrent bind that lost the race with 401", async () => {
    const token = unboundToken();
    const row = sessions.get(sha(token));
    const original = database.bindSessionInstall;
    // The other install binds between this request's lookup and its bind.
    database.bindSessionInstall = async (tokenHash, installIdHash) => {
      row.installIdHash = sha(REINSTALL);
      return original(tokenHash, installIdHash);
    };
    try {
      assert.equal((await bind(token, INSTALL)).status, 401);
    } finally {
      database.bindSessionInstall = original;
    }
    assert.equal(row.revoked, true);
  });

  it("needs a well-formed install ID and a live session", async () => {
    const token = unboundToken();
    const missing = await bind(token);
    assert.equal(missing.status, 400);
    assert.deepEqual(await missing.json(), { error: "install_id_required" });
    const malformed = await bind(token, "not valid!");
    assert.equal(malformed.status, 400);
    assert.deepEqual(await malformed.json(), { error: "invalid_install_id" });
    assert.equal(sessions.get(sha(token)).installIdHash, null, "nothing bound");
    assert.equal((await fetch(`${origin}/auth/session/install`, { method: "POST", headers: { [INSTALL_HEADER]: INSTALL } })).status, 401);
    const revoked = unboundToken();
    sessions.get(sha(revoked)).revoked = true;
    assert.equal((await bind(revoked, INSTALL)).status, 401, "a signed-out or deleted session can't be bound back to life");
  });
});
