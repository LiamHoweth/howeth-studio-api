// A test double for Sign in with Apple (appleid.apple.com), built from Apple's documented contract:
// "Authenticating users with Sign in with Apple", "Generate and validate tokens" and "Revoke tokens".
//
// - Identity tokens are RS256 JWTs from Apple's key set: iss https://appleid.apple.com, aud = the app's bundle ID,
//   sub = the stable user ID, nonce = exactly the string the app put on the authorization request (the app passes
//   SHA-256(raw nonce) hex, so the token carries that hex), optional email.
// - POST /auth/token exchanges a one-time authorization code (valid for minutes) for { access_token, token_type,
//   expires_in, refresh_token, id_token }. The client authenticates with client_secret: an ES256 JWT signed by the
//   developer's Sign in with Apple key (header kid = key ID; iss = team ID, sub = client ID, aud = Apple, iat/exp at
//   most six months apart). Errors are 400 { error: invalid_grant | invalid_client | invalid_request }.
// - POST /auth/revoke takes client_id, client_secret, token and token_type_hint.
//
// Nothing here talks to the network. Every value is invented for tests.
import { createHash, createPrivateKey, createPublicKey, randomBytes } from "node:crypto";
import { createLocalJWKSet, exportJWK, generateKeyPair, importSPKI, jwtVerify, SignJWT } from "jose";

export const APPLE_ISSUER = "https://appleid.apple.com";
export const sha256Hex = (value) => createHash("sha256").update(value).digest("hex");

export async function createFakeAppleId({ clientId, teamId, keyId, clientPrivateKeyPem, now = () => Date.now() }) {
  const signing = await generateKeyPair("RS256", { extractable: true });
  const jwk = { ...(await exportJWK(signing.publicKey)), kid: "fake-apple-1", alg: "RS256", use: "sig" };
  const keys = createLocalJWKSet({ keys: [jwk] });
  // The public half of the developer's key, which Apple holds after the key is created in the developer account.
  const clientPublic = await importSPKI(
    createPublicKey(createPrivateKey(clientPrivateKeyPem)).export({ type: "spki", format: "pem" }), "ES256");

  const codes = new Map(); // code -> { subject, used, expiresAt }
  const refreshTokens = new Map(); // token -> { subject, revoked }
  const log = [];

  async function identityToken({ subject, nonce, email = null, audience = clientId, issuer = APPLE_ISSUER,
    issuedAt = Math.floor(now() / 1000), lifetime = 600, signer = signing.privateKey, kid = "fake-apple-1" } = {}) {
    return new SignJWT({ ...(nonce === undefined ? {} : { nonce }), ...(email ? { email, email_verified: true } : {}),
      nonce_supported: true, auth_time: issuedAt })
      .setProtectedHeader({ alg: "RS256", kid })
      .setIssuer(issuer).setAudience(audience).setSubject(subject)
      .setIssuedAt(issuedAt).setExpirationTime(issuedAt + lifetime)
      .sign(signer);
  }

  /** What the device receives from ASAuthorizationAppleIDCredential: an identity token and a one-time code. */
  async function authorize({ subject, rawNonce, email = null }) {
    const code = `c${randomBytes(24).toString("hex")}.0.fake.${randomBytes(8).toString("hex")}`;
    codes.set(code, { subject, used: false, expiresAt: now() + 5 * 60_000 });
    return { identityToken: await identityToken({ subject, nonce: sha256Hex(rawNonce), email }), authorizationCode: code };
  }

  async function verifyClientSecret(secret, expectedClientId) {
    const { payload, protectedHeader } = await jwtVerify(secret, clientPublic, { issuer: teamId, audience: APPLE_ISSUER, subject: expectedClientId });
    if (protectedHeader.alg !== "ES256" || protectedHeader.kid !== keyId) throw new Error("kid");
    if (!Number.isInteger(payload.iat) || !Number.isInteger(payload.exp) || payload.exp - payload.iat > 15_777_000) throw new Error("lifetime");
  }

  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  async function fetchImpl(url, init = {}) {
    const target = new URL(typeof url === "string" ? url : url.url);
    if (target.origin !== APPLE_ISSUER) throw new Error(`unexpected request to ${target.origin}`);
    const form = new URLSearchParams(init.body instanceof URLSearchParams ? init.body.toString() : String(init.body ?? ""));
    const entry = { path: target.pathname, grantType: form.get("grant_type"), clientId: form.get("client_id") };
    log.push(entry);
    if (init.method !== "POST" || !/application\/x-www-form-urlencoded/.test(init.headers?.["content-type"] ?? "")) {
      return json(400, { error: "invalid_request" });
    }
    if (form.get("client_id") !== clientId) return json(400, { error: "invalid_client" });
    try {
      await verifyClientSecret(form.get("client_secret") ?? "", clientId);
    } catch {
      return json(400, { error: "invalid_client" });
    }
    if (target.pathname === "/auth/token") {
      if (form.get("grant_type") !== "authorization_code") return json(400, { error: "unsupported_grant_type" });
      const code = codes.get(form.get("code") ?? "");
      if (!code || code.used || code.expiresAt <= now()) return json(400, { error: "invalid_grant" });
      code.used = true;
      const refreshToken = `r${randomBytes(24).toString("hex")}.0.fake`;
      refreshTokens.set(refreshToken, { subject: code.subject, revoked: false });
      return json(200, {
        access_token: `a${randomBytes(16).toString("hex")}`,
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: refreshToken,
        id_token: await identityToken({ subject: code.subject })
      });
    }
    if (target.pathname === "/auth/revoke") {
      const token = refreshTokens.get(form.get("token") ?? "");
      if (token) token.revoked = true;
      // Apple answers 200 for a token it doesn't know or already revoked.
      return new Response(null, { status: 200 });
    }
    return json(404, { error: "not_found" });
  }

  return { keys, identityToken, authorize, fetchImpl, codes, refreshTokens, log };
}

