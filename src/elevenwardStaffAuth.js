// Per-person staff identities for the Elevenward staff API (migration 017,
// docs/ELEVENWARD_STAFF_IDENTITY.md): email + password + TOTP sign-in, roles
// viewer < operator < admin, an HttpOnly SameSite=Strict session cookie with a
// double-submit CSRF token on every mutating request, and audit rows that name
// the staff member. The shared Basic credential and ADMIN_API_KEY become a
// break-glass path for Elevenward data that turns itself off once a staff member
// exists. The studio console page (/admin) also opens with a staff session,
// scoped to the Elevenward workspace (src/app.js).
import { createHash, createHmac, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { decryptProviderToken, encryptProviderToken, previousEncryptionKeys } from "./providerAuth.js";

const scrypt = promisify(scryptCallback);

export const STAFF_ROLES = Object.freeze(["viewer", "operator", "admin"]);
export const SESSION_COOKIE = "__Host-elw_staff";
export const CSRF_COOKIE = "__Host-elw_staff_csrf";
export const CSRF_HEADER = "x-elevenward-csrf";
export const SESSION_ABSOLUTE_MS = 12 * 60 * 60_000;
export const SESSION_IDLE_MS = 30 * 60_000;
export const MAX_FAILED_SIGN_INS = 5;
export const LOCKOUT_MS = 15 * 60_000;
const BREAK_GLASS_CACHE_MS = 60_000;
const TOTP_STEP_SECONDS = 30;
const TOTP_DIGITS = 6;
const SCRYPT = Object.freeze({ N: 32768, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 });
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,189}$/;

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

export function roleAllows(role, required) {
  const have = STAFF_ROLES.indexOf(role);
  const need = STAFF_ROLES.indexOf(required);
  return have >= 0 && need >= 0 && have >= need;
}

export function normalizeStaffEmail(value) {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  return email.length <= 254 && EMAIL.test(email) ? email : null;
}

export function validStaffPassword(value) {
  return typeof value === "string" && value.length >= 12 && value.length <= 256;
}

// --- Passwords: scrypt ------------------------------------------------------------

export async function hashStaffPassword(password) {
  if (!validStaffPassword(password)) throw new Error("A staff password needs 12 to 256 characters");
  const salt = randomBytes(16);
  const key = await scrypt(password.normalize("NFKC"), salt, SCRYPT.keylen, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

// A fixed hash so an unknown email costs the same as a wrong password.
const DUMMY_HASH = `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${Buffer.alloc(16).toString("base64url")}$${Buffer.alloc(64).toString("base64url")}`;

export async function verifyStaffPassword(password, stored) {
  const parts = typeof stored === "string" ? stored.split("$") : [];
  if (parts.length !== 6 || parts[0] !== "scrypt" || typeof password !== "string" || password.length > 256) return false;
  const [N, r, p] = parts.slice(1, 4).map(Number);
  if (![N, r, p].every(Number.isInteger) || N > 1 << 17 || r > 16 || p > 4) return false;
  const expected = Buffer.from(parts[5], "base64url");
  const key = await scrypt(password.normalize("NFKC"), Buffer.from(parts[4], "base64url"), expected.length, { N, r, p, maxmem: SCRYPT.maxmem });
  return expected.length > 0 && timingSafeEqual(key, expected);
}

// --- TOTP (RFC 6238, SHA-1, 6 digits, 30 s) ------------------------------------------

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(bytes) {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += BASE32[(value << (5 - bits)) & 31];
  return output;
}

export function base32Decode(text) {
  const clean = String(text).toUpperCase().replace(/[\s=-]/g, "");
  let bits = 0;
  let value = 0;
  const output = [];
  for (const char of clean) {
    const index = BASE32.indexOf(char);
    if (index < 0) throw new Error("Invalid base32");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(output);
}

export function generateTotpSecret() {
  return base32Encode(randomBytes(20));
}

export function totpCode(secret, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac("sha1", base32Decode(secret)).update(counter).digest();
  const offset = digest[digest.length - 1] & 15;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, "0");
}

export const totpStep = (nowMs) => Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);

/** The matched step (current ±1) or null. A step at or before `lastStep` is a replay and never matches. */
export function verifyTotp(secret, code, nowMs, lastStep = null) {
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) return null;
  const current = totpStep(nowMs);
  for (const step of [current - 1, current, current + 1]) {
    if (lastStep != null && step <= Number(lastStep)) continue;
    const expected = Buffer.from(totpCode(secret, step));
    if (timingSafeEqual(expected, Buffer.from(code))) return step;
  }
  return null;
}

export function totpUri(secret, email, issuer = "Elevenward Staff") {
  const label = encodeURIComponent(`${issuer}:${email}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_STEP_SECONDS}`;
}

// TOTP secrets are stored encrypted (AES-256-GCM) under ELEVENWARD_STAFF_SECRET_KEY.
export function encryptTotpSecret(secret, env = process.env) {
  return encryptProviderToken(secret, env.ELEVENWARD_STAFF_SECRET_KEY);
}

export function decryptTotpSecret(ciphertext, env = process.env) {
  return decryptProviderToken(ciphertext, env.ELEVENWARD_STAFF_SECRET_KEY, previousEncryptionKeys(env.ELEVENWARD_STAFF_SECRET_KEY_PREVIOUS));
}

// --- Cookies --------------------------------------------------------------------------

export function parseCookies(header) {
  const cookies = new Map();
  if (typeof header !== "string" || header.length > 8192) return cookies;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    if (!cookies.has(name)) cookies.set(name, part.slice(index + 1).trim());
  }
  return cookies;
}

function cookie(name, value, { httpOnly, maxAgeSeconds }) {
  return [
    `${name}=${value}`, "Path=/", "Secure", "SameSite=Strict", `Max-Age=${maxAgeSeconds}`,
    ...(httpOnly ? ["HttpOnly"] : [])
  ].join("; ");
}

function secureEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/**
 * The staff gate. `legacyActor(req)` is the existing shared-credential check
 * (Basic or ADMIN_API_KEY); it is honoured only while break-glass is on.
 */
export function createStaffAuth({ database, env = process.env, legacyActor, now = () => Date.now(), alerts = null }) {
  let breakGlassCache = null;

  async function breakGlassOpen() {
    if (env.ELEVENWARD_STAFF_BREAK_GLASS === "1") return true;
    if (env.ELEVENWARD_STAFF_BREAK_GLASS === "0") return false;
    // Unset: open only while no enabled staff member exists (first enrolment needs it).
    if (typeof database.countActiveStaffUsers !== "function") return true;
    if (breakGlassCache && breakGlassCache.until > now()) return breakGlassCache.open;
    let open;
    try {
      open = (await database.countActiveStaffUsers()) === 0;
    } catch {
      open = false; // Fail closed; staff sessions still work if the database does.
    }
    breakGlassCache = { open, until: now() + BREAK_GLASS_CACHE_MS };
    return open;
  }

  async function sessionStaff(req) {
    const token = parseCookies(req.get("cookie")).get(SESSION_COOKIE);
    if (!token || !TOKEN.test(token) || typeof database.findStaffSession !== "function") return null;
    const found = await database.findStaffSession(sha256(token), { idleMs: SESSION_IDLE_MS });
    return found ? { ...found, tokenHash: sha256(token) } : null;
  }

  /** The signed-in staff member ({ id, email, role }) or null. Never the shared credential. */
  async function currentStaff(req) {
    return (await sessionStaff(req))?.staff ?? null;
  }

  /** Who is calling, without enforcing role or CSRF (used for detail on /health). */
  async function identify(req) {
    const session = await sessionStaff(req);
    if (session) return { kind: "staff", staffId: session.staff.id, role: session.staff.role };
    const actorHash = legacyActor(req);
    if (actorHash && await breakGlassOpen()) return { kind: "legacy", role: "admin" };
    return null;
  }

  function requireRole(minimumRole = null) {
    return async (req, res, next) => {
      try {
        const role = minimumRole ?? (SAFE_METHODS.has(req.method) ? "viewer" : "operator");
        const session = await sessionStaff(req);
        if (session) {
          if (!SAFE_METHODS.has(req.method)) {
            const header = req.get(CSRF_HEADER);
            const cookieValue = parseCookies(req.get("cookie")).get(CSRF_COOKIE);
            if (!header || !secureEqual(header, cookieValue ?? "") || !secureEqual(sha256(header), session.csrfHash)) {
              return res.status(403).json({ error: "csrf_token_invalid" });
            }
          }
          if (!roleAllows(session.staff.role, role)) {
            return res.status(403).json({ error: "staff_role_insufficient", required: role });
          }
          req.elevenwardStaff = session.staff;
          req.elevenwardStaffSessionHash = session.tokenHash;
          req.elevenwardStaffActorHash = sha256(`staff-user:${session.staff.id}`);
          res.set("Cache-Control", "no-store");
          return next();
        }
        const actorHash = legacyActor(req);
        if (actorHash) {
          if (!(await breakGlassOpen())) {
            alerts?.notify?.("staff_break_glass_refused", {});
            return res.status(401).json({ error: "staff_sign_in_required" });
          }
          req.elevenwardStaff = null;
          req.elevenwardStaffActorHash = actorHash;
          return next();
        }
        res.set("WWW-Authenticate", 'Basic realm="Elevenward content studio", charset="UTF-8"');
        return res.status(401).json({ error: "Unauthorized" });
      } catch (error) {
        return next(error);
      }
    };
  }

  function sameOrigin(req) {
    const origin = req.get("origin");
    if (!origin) return true; // Non-browser clients (curl, scripts) send none.
    try {
      return new URL(origin).host === req.get("host");
    } catch {
      return false;
    }
  }

  async function signIn(req, res, next) {
    try {
      // Login CSRF: a browser sign-in must come from this origin.
      if (!sameOrigin(req)) return res.status(403).json({ error: "cross_origin_sign_in" });
      if (!env.ELEVENWARD_STAFF_SECRET_KEY) return res.status(503).json({ error: "staff_sign_in_not_configured" });
      const email = normalizeStaffEmail(req.body?.email);
      const password = req.body?.password;
      const code = typeof req.body?.code === "string" ? req.body.code.replace(/\s/g, "") : null;
      const generic = () => res.status(401).json({ error: "staff_sign_in_failed" });
      if (!email || typeof password !== "string" || !code) return res.status(400).json({ error: "email, password and code are required" });
      const user = await database.findStaffUserByEmail(email);
      const passwordOk = await verifyStaffPassword(password, user?.password_hash ?? DUMMY_HASH);
      if (!user || user.disabled_at || !user.totp_secret_ciphertext) return generic();
      if (user.locked_until && new Date(user.locked_until).getTime() > now()) return generic();
      let step = null;
      if (passwordOk) {
        step = verifyTotp(decryptTotpSecret(user.totp_secret_ciphertext, env), code, now(), user.totp_last_step);
      }
      if (!passwordOk || step == null) {
        await database.recordStaffSignInFailure(user.id, { maxFailures: MAX_FAILED_SIGN_INS, lockoutMs: LOCKOUT_MS });
        await database.recordStaffAction?.({
          actorHash: sha256(`staff-user:${user.id}`), actorStaffId: user.id,
          action: "staff_sign_in_failed", resourceType: "staff_user", resourceId: user.id, metadata: {}
        });
        return generic();
      }
      const token = randomBytes(32).toString("base64url");
      const csrf = randomBytes(32).toString("base64url");
      const expiresAt = new Date(now() + SESSION_ABSOLUTE_MS);
      const session = await database.completeStaffSignIn({
        staffUserId: user.id, step, tokenHash: sha256(token), csrfHash: sha256(csrf), expiresAt
      });
      if (!session) return generic(); // The same code was used concurrently: a replay.
      await database.recordStaffAction?.({
        actorHash: sha256(`staff-user:${user.id}`), actorStaffId: user.id,
        action: "staff_signed_in", resourceType: "staff_user", resourceId: user.id, metadata: {}
      });
      const maxAgeSeconds = Math.floor(SESSION_ABSOLUTE_MS / 1000);
      res.set("Cache-Control", "no-store");
      res.append("Set-Cookie", cookie(SESSION_COOKIE, token, { httpOnly: true, maxAgeSeconds }));
      res.append("Set-Cookie", cookie(CSRF_COOKIE, csrf, { httpOnly: false, maxAgeSeconds }));
      return res.status(201).json({
        staff: { id: user.id, email: user.email, role: user.role },
        csrfToken: csrf,
        expiresAt: expiresAt.toISOString()
      });
    } catch (error) {
      return next(error);
    }
  }

  async function signOut(req, res, next) {
    try {
      if (!req.elevenwardStaff) return res.status(400).json({ error: "no_staff_session" });
      await database.revokeStaffSession(req.elevenwardStaffSessionHash);
      await database.recordStaffAction?.({
        actorHash: req.elevenwardStaffActorHash, actorStaffId: req.elevenwardStaff.id,
        action: "staff_signed_out", resourceType: "staff_user", resourceId: req.elevenwardStaff.id, metadata: {}
      });
      res.append("Set-Cookie", cookie(SESSION_COOKIE, "", { httpOnly: true, maxAgeSeconds: 0 }));
      res.append("Set-Cookie", cookie(CSRF_COOKIE, "", { httpOnly: false, maxAgeSeconds: 0 }));
      return res.status(204).end();
    } catch (error) {
      return next(error);
    }
  }

  return { requireRole, identify, currentStaff, signIn, signOut, breakGlassOpen };
}
