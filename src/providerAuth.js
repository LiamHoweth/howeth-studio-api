import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { createRemoteJWKSet, importPKCS8, jwtVerify, SignJWT } from "jose";

const APPLE_ISSUER = "https://appleid.apple.com";
const APPLE_KEYS = createRemoteJWKSet(new URL("https://appleid.apple.com/auth/keys"));
const GOOGLE_KEYS = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));

function required(value, name) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} is not configured`);
  return value.trim();
}

function normalizePrivateKey(value) {
  return value.replace(/\\n/g, "\n");
}

function encryptionKey(secret) {
  return createHash("sha256").update(required(secret, "AUTH_ENCRYPTION_KEY")).digest();
}

export function encryptProviderToken(token, secret) {
  if (!token) return null;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(secret), iv);
  const ciphertext = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), ciphertext].map((part) => part.toString("base64url")).join(".");
}

function decryptWithKey(value, secret) {
  const [ivValue, tagValue, ciphertextValue] = value.split(".");
  if (!ivValue || !tagValue || !ciphertextValue) throw new Error("Invalid encrypted provider token");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(secret), Buffer.from(ivValue, "base64url"));
  decipher.setAuthTag(Buffer.from(tagValue, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertextValue, "base64url")),
    decipher.final()
  ]).toString("utf8");
}

/** Comma-separated retired AUTH_ENCRYPTION_KEY values kept only during a rotation. */
export function previousEncryptionKeys(value) {
  return typeof value === "string" ? value.split(",").map((item) => item.trim()).filter(Boolean) : [];
}

export function decryptProviderToken(value, secret, previousSecrets = []) {
  if (!value) return null;
  let lastError;
  for (const candidate of [secret, ...previousSecrets]) {
    try {
      return decryptWithKey(value, candidate);
    } catch (error) {
      lastError = error;
      if (/not configured|Invalid encrypted/.test(error?.message ?? "")) break;
    }
  }
  throw lastError;
}

/** Re-encrypts with the current key; used by scripts/reencryptProviderTokens.js during rotation. */
export function reencryptProviderToken(value, secret, previousSecrets = []) {
  if (!value) return null;
  return encryptProviderToken(decryptProviderToken(value, secret, previousSecrets), secret);
}

function revocationError(code, status) {
  const error = new Error(`Apple token revocation ${code}`);
  error.code = code;
  if (status) error.status = status;
  return error;
}

async function appleClientSecret(env) {
  const clientId = required(env.APPLE_CLIENT_ID, "APPLE_CLIENT_ID");
  const teamId = required(env.APPLE_TEAM_ID, "APPLE_TEAM_ID");
  const keyId = required(env.APPLE_KEY_ID, "APPLE_KEY_ID");
  const privateKey = await importPKCS8(normalizePrivateKey(required(env.APPLE_PRIVATE_KEY, "APPLE_PRIVATE_KEY")), "ES256");
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg: "ES256", kid: keyId })
    .setIssuer(teamId)
    .setSubject(clientId)
    .setAudience(APPLE_ISSUER)
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(privateKey);
}

async function appleTokenRequest(env, fetchImpl, values) {
  const body = new URLSearchParams({
    client_id: required(env.APPLE_CLIENT_ID, "APPLE_CLIENT_ID"),
    client_secret: await appleClientSecret(env),
    ...values
  });
  const response = await fetchImpl(`${APPLE_ISSUER}/auth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Apple token exchange failed: ${payload.error ?? response.status}`);
  return payload;
}

export function createProviderAuth(
  env = process.env,
  fetchImpl = fetch,
  { appleKeys = APPLE_KEYS, googleKeys = GOOGLE_KEYS } = {}
) {
  return {
    async verifyApple({ identityToken, authorizationCode, nonce }) {
      const audience = required(env.APPLE_CLIENT_ID, "APPLE_CLIENT_ID");
      const { payload } = await jwtVerify(identityToken, appleKeys, {
        issuer: APPLE_ISSUER,
        audience
      });
      if (!payload.sub || payload.nonce !== nonce) throw new Error("Apple identity nonce mismatch");
      const tokenResponse = await appleTokenRequest(env, fetchImpl, {
        grant_type: "authorization_code",
        code: authorizationCode
      });
      // The code must belong to the user the identity token names. Apple's exchange returns an id_token for the
      // code's user; a code from another Apple ID would otherwise store that user's refresh token on this account,
      // and account deletion would revoke the wrong grant.
      if (typeof tokenResponse.id_token === "string") {
        const exchanged = await jwtVerify(tokenResponse.id_token, appleKeys, { issuer: APPLE_ISSUER, audience });
        if (exchanged.payload.sub !== payload.sub) throw new Error("Apple identity does not match the authorization code");
      }
      return {
        provider: "apple",
        subject: payload.sub,
        email: typeof payload.email === "string" ? payload.email.toLowerCase() : null,
        refreshTokenCiphertext: encryptProviderToken(tokenResponse.refresh_token, env.AUTH_ENCRYPTION_KEY)
      };
    },

    async verifyGoogle({ idToken, nonce }) {
      const audiences = required(env.GOOGLE_OAUTH_CLIENT_IDS, "GOOGLE_OAUTH_CLIENT_IDS")
        .split(",").map((value) => value.trim()).filter(Boolean);
      const { payload } = await jwtVerify(idToken, googleKeys, {
        issuer: ["https://accounts.google.com", "accounts.google.com"],
        audience: audiences
      });
      if (!payload.sub || (nonce && payload.nonce !== nonce)) throw new Error("Google identity nonce mismatch");
      if (payload.email_verified === false) throw new Error("Google email is not verified");
      return {
        provider: "google",
        subject: payload.sub,
        email: typeof payload.email === "string" ? payload.email.toLowerCase() : null,
        refreshTokenCiphertext: null
      };
    },

    /**
     * Revokes a stored Apple refresh token. Resolves `{ status: "revoked" }` or
     * `{ status: "already_invalid" }`; rejects with `error.code` of
     * `not_configured`, `undecryptable_token`, `provider_unavailable` or
     * `provider_rejected` so the deletion queue can retry or abandon it.
     */
    async revokeApple(refreshTokenCiphertext) {
      if (!refreshTokenCiphertext) return { status: "already_invalid" };
      let token;
      try {
        token = decryptProviderToken(
          refreshTokenCiphertext,
          env.AUTH_ENCRYPTION_KEY,
          previousEncryptionKeys(env.AUTH_ENCRYPTION_KEY_PREVIOUS)
        );
      } catch (error) {
        throw revocationError(/not configured/.test(error?.message ?? "") ? "not_configured" : "undecryptable_token");
      }
      let body;
      try {
        body = new URLSearchParams({
          client_id: required(env.APPLE_CLIENT_ID, "APPLE_CLIENT_ID"),
          client_secret: await appleClientSecret(env),
          token,
          token_type_hint: "refresh_token"
        });
      } catch {
        throw revocationError("not_configured");
      }
      let response;
      try {
        response = await fetchImpl(`${APPLE_ISSUER}/auth/revoke`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body,
          signal: AbortSignal.timeout(10_000)
        });
      } catch {
        throw revocationError("provider_unavailable");
      }
      if (response.ok) return { status: "revoked" };
      const payload = await response.json().catch(() => ({}));
      // An expired or already revoked grant leaves nothing to revoke.
      if (response.status === 400 && payload?.error === "invalid_grant") return { status: "already_invalid" };
      if (response.status === 429 || response.status >= 500) throw revocationError("provider_unavailable", response.status);
      throw revocationError("provider_rejected", response.status);
    }
  };
}
