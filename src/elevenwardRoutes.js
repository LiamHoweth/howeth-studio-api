import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import express from "express";
import { installElevenwardFeatureRoutes } from "./elevenwardFeaturesRoutes.js";
import { installElevenwardFranchiseRoutes } from "./elevenwardFranchiseRoutes.js";
import { elevenwardClientGate, refusalStatus, sendRefusal } from "./elevenwardClientGate.js";
import { RANKED_RULES_VERSIONS, careerIdentifier, careerIdRefusalReason } from "./elevenwardRules.js";
import { CONTENT_KEY_ERROR, createContentSigner, createContentStore, prepareContentRelease } from "./elevenwardContent.js";
import { silentAlerts } from "./elevenwardAlerts.js";
import { createHealthProbe, createTrafficCounter } from "./elevenwardHealth.js";
import { apiOrigins, localizeAssetUrl } from "./elevenwardOrigins.js";
import { classifyRevenueCatEvent } from "./elevenwardRevenueCat.js";
import { STAFF_ROLES, createStaffAuth } from "./elevenwardStaffAuth.js";
import { staffSignInPage, staffSignInScript } from "./elevenwardStaffSignInPage.js";
import {
  canonicalJson,
  isFunnelAnalyticsEvent,
  leaderboardRejection,
  sha256,
  validateAnalytics,
  validateConflictResolution,
  validateConsent,
  validateContentBundle,
  validateLeaderboardQuery,
  validateLeaderboardSubmission,
  validateSyncRequest
} from "./elevenwardValidation.js";
import { validateProviderCredential, validatePublicUsername, validateUsernameReport } from "./validation.js";

const SESSION_DAYS = 90;
// Analytics consent policy versions a grant may name. A denial is always
// recorded whatever version it carries; a grant under an unlisted version is
// refused, and events are accepted only under a listed version's grant.
const DEFAULT_ANALYTICS_POLICY_VERSIONS = Object.freeze(["2026-09"]);

export function analyticsPolicyVersions(env = process.env) {
  const listed = typeof env.ELEVENWARD_ANALYTICS_POLICY_VERSIONS === "string"
    ? env.ELEVENWARD_ANALYTICS_POLICY_VERSIONS.split(",").map((value) => value.trim()).filter(Boolean)
    : [];
  return listed.length ? listed : [...DEFAULT_ANALYTICS_POLICY_VERSIONS];
}

function analyticsFunnelPolicyVersion(env, policyVersions) {
  const value = env.ELEVENWARD_ANALYTICS_FUNNEL_POLICY_VERSION;
  if (typeof value !== "string" || !/^20\d{2}-(?:0[1-9]|1[0-2])$/.test(value) ||
      DEFAULT_ANALYTICS_POLICY_VERSIONS.some((legacyVersion) => value <= legacyVersion) ||
      !policyVersions.includes(value)) return null;
  return value;
}

function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

function leaderboardAlias(account, careerId, position) {
  return account.public_username && !account.username_suspended_at
    ? account.public_username
    : `${position} Player ${hash(`${account.id}:${careerId}`).slice(0, 6).toUpperCase()}`;
}

function bearer(req) {
  const value = req.get("authorization");
  return value?.startsWith("Bearer ") ? value.slice(7).trim() : null;
}

// Install-bound sessions (migration 015, docs/ELEVENWARD_SESSIONS.md): a random ID the client keeps in its app
// sandbox, never in the Keychain, so a reinstall gets a new one. Only its SHA-256 is stored.
export const INSTALL_HEADER = "x-elevenward-install";
const INSTALL_ID = /^[A-Za-z0-9_-]{16,128}$/;

/** `{ hash: null }` without the header, `{ hash }` for a well-formed install ID, `{ invalid: true }` otherwise. */
export function installIdentity(req) {
  const value = req.get(INSTALL_HEADER);
  if (value == null) return { hash: null };
  return INSTALL_ID.test(value) ? { hash: hash(value) } : { invalid: true, hash: null };
}

function secureEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function basic(req) {
  const value = req.get("authorization");
  if (!value?.startsWith("Basic ")) return null;
  try {
    const decoded = Buffer.from(value.slice(6), "base64").toString("utf8");
    const separator = decoded.indexOf(":");
    return separator > 0 ? { username: decoded.slice(0, separator), password: decoded.slice(separator + 1) } : null;
  } catch {
    return null;
  }
}

function staffActor(req, env) {
  if (env.ADMIN_API_KEY && secureEqual(bearer(req), env.ADMIN_API_KEY)) {
    return hash(`api-key:${env.ADMIN_API_KEY}`);
  }
  const credentials = basic(req);
  if (
    credentials && env.ADMIN_DASHBOARD_USER && env.ADMIN_DASHBOARD_PASSWORD &&
    secureEqual(credentials.username, env.ADMIN_DASHBOARD_USER) &&
    secureEqual(credentials.password, env.ADMIN_DASHBOARD_PASSWORD)
  ) {
    return hash(`staff:${credentials.username}`);
  }
  return null;
}

function releaseResponse(row) {
  if (!row) return null;
  return {
    releaseVersion: row.release_version,
    compatibleClient: { minimum: row.min_client_version, maximum: row.max_client_version ?? null },
    checksum: `sha256:${row.checksum}`,
    signature: row.signature,
    signatureAlgorithm: "Ed25519",
    // Releases signed before key IDs existed stay unkeyed; clients verify
    // them with the original pinned key.
    ...(row.key_id ? { keyId: row.key_id } : {}),
    locales: row.locales,
    assets: [{ kind: "content-bundle", url: row.public_url, checksum: `sha256:${row.checksum}` }],
    status: row.status,
    publishedAt: row.published_at ? new Date(row.published_at).toISOString() : null
  };
}

// Public manifests name an asset URL on the origin the client asked through
// (see elevenwardOrigins.js); staff listings keep the stored URL.
function publicReleaseResponse(row, req, origins) {
  const body = releaseResponse(row);
  if (!body) return body;
  body.assets = body.assets.map((asset) => ({ ...asset, url: localizeAssetUrl(asset.url, req.get("host"), origins) }));
  return body;
}

function publicAccount(account) {
  const suspended = Boolean(account.username_suspended_at);
  const publicUsername = suspended ? null : account.public_username ?? null;
  return {
    id: account.id,
    alias: account.alias,
    provider: account.provider,
    email: account.email ?? account.verified_email ?? null,
    publicUsername,
    usernameStatus: suspended ? "suspended" : publicUsername ? "active" : "unset",
    leaderboardSharingEnabled: account.leaderboard_sharing_enabled === true,
    usernameCanChangeAt: publicUsername && account.username_updated_at
      ? new Date(new Date(account.username_updated_at).getTime() + 30 * 86_400_000).toISOString()
      : null
  };
}

// The career is already saved in another slot of this account (unique
// account_id + career_id). Before, this surfaced as a 500.
const CAREER_IN_OTHER_SLOT = Object.freeze({
  status: 422,
  body: Object.freeze({ error: "This career is already saved in another slot.", code: "career_in_other_slot" })
});
const careerInOtherSlot = (error) =>
  error?.code === "23505" && error?.constraint === "career_slots_account_id_career_id_key";

export function createElevenwardRouter({
  database,
  env = process.env,
  providerAuth,
  contentStore = createContentStore(env),
  contentSigner = createContentSigner(env),
  replayChallenge,
  alerts = silentAlerts,
  revocationWorker = null,
  immediateRevocationMs = 3_000,
  traffic = createTrafficCounter(),
  health = {},
  staffNow = () => Date.now(),
  pvp
}) {
  const router = express.Router();
  const origins = apiOrigins(env);
  const policyVersions = analyticsPolicyVersions(env);
  const funnelPolicyVersion = analyticsFunnelPolicyVersion(env, policyVersions);
  const healthProbe = createHealthProbe({ database, env, contentStore, alerts, traffic, ...health });
  // Staff: per-person sessions (docs/ELEVENWARD_STAFF_IDENTITY.md); the shared Basic credential and
  // ADMIN_API_KEY only while break-glass is open.
  const staffAuth = createStaffAuth({ database, env, legacyActor: (req) => staffActor(req, env), alerts, now: staffNow });
  // Count response classes (5xx, provider sign-in failures, sync conflicts,
  // client refusals) for the monitor. Routes keep raising their own alerts.
  router.use(traffic.middleware());
  // Every route sees the client's version and save capabilities (contract v1).
  router.use(elevenwardClientGate(env));

  // Deletion has already committed. Give provider revocation a short, bounded
  // chance to finish now; anything left stays in the durable retry queue.
  async function attemptProviderRevocation(result) {
    const ids = Array.isArray(result?.jobIds) ? result.jobIds : [];
    if (!ids.length || !revocationWorker) return;
    let timer;
    const attempt = revocationWorker.runDue({ ids, limit: ids.length }).catch(() =>
      alerts.notify("provider_revocation_worker_error", { jobs: ids.length }));
    await Promise.race([attempt, new Promise((resolve) => { timer = setTimeout(resolve, immediateRevocationMs); })]);
    clearTimeout(timer);
  }

  async function reportWebhookFailure(event, reason) {
    try {
      if (database.recordWebhookFailure) {
        await database.recordWebhookFailure({ eventId: event?.eventId ?? null, eventType: event?.eventType ?? null, reason });
      }
    } catch {
      // The alert below still reaches the logs.
    }
    await alerts.notify("revenuecat_webhook_failure", { reason, eventType: event?.eventType ?? "unknown" });
  }

  // Readiness: database, applied migrations, replay helper, content storage and
  // provider configuration, plus the serving build. A monitor token or staff
  // credentials add provider presence, traffic counters and recent alert counts.
  router.get("/health", async (req, res, next) => {
    try {
      const monitorToken = typeof env.ELEVENWARD_MONITOR_TOKEN === "string" && env.ELEVENWARD_MONITOR_TOKEN.length >= 32
        ? env.ELEVENWARD_MONITOR_TOKEN : null;
      const detailed = Boolean((monitorToken && secureEqual(bearer(req), monitorToken)) || await staffAuth.identify(req));
      const result = await healthProbe.run({ detailed });
      res.set("Cache-Control", "no-store");
      return res.status(result.httpStatus).json(result.body);
    } catch (error) {
      return next(error);
    }
  });

  async function requireAccount(req, res, next) {
    try {
      const token = bearer(req);
      if (!token || token.length < 32 || token.length > 200) return res.status(401).json({ error: "Unauthorized" });
      // A malformed install ID can never match a bound session; an unbound session ignores it.
      const install = installIdentity(req);
      const account = await database.findAccountBySessionTokenHash(hash(token), install.invalid ? "invalid" : install.hash);
      if (!account) return res.status(401).json({ error: "Unauthorized" });
      req.elevenwardAccount = account;
      req.elevenwardSessionHash = hash(token);
      return next();
    } catch (error) {
      return next(error);
    }
  }

  // Reads need viewer, writes operator, staff administration admin. Writes also need the CSRF token.
  const requireStaff = staffAuth.requireRole();
  const requireViewer = staffAuth.requireRole("viewer");
  const requireAdmin = staffAuth.requireRole("admin");

  // Who is acting, for audit rows written inside a database transaction.
  function auditActor(req) {
    return { actorHash: req.elevenwardStaffActorHash, actorStaffId: req.elevenwardStaff?.id ?? null };
  }

  async function auditStaff(req, action, resourceId, metadata = {}, resourceType = "content_release") {
    if (!database.recordStaffAction) return;
    await database.recordStaffAction({
      actorHash: req.elevenwardStaffActorHash,
      actorStaffId: req.elevenwardStaff?.id ?? null,
      action,
      resourceType,
      resourceId,
      metadata
    });
  }

  router.get("/staff/sign-in", (_req, res) => {
    res.set("Cache-Control", "no-store");
    res.type("html").send(staffSignInPage());
  });
  router.get("/staff/sign-in.js", (_req, res) => {
    res.set("Cache-Control", "no-store");
    res.type("js").send(staffSignInScript);
  });
  router.post("/staff/sessions", staffAuth.signIn);
  router.get("/staff/session", requireViewer, (req, res) => {
    if (!req.elevenwardStaff) return res.json({ staff: null, sharedCredential: true });
    return res.json({ staff: req.elevenwardStaff });
  });
  router.delete("/staff/session", requireViewer, staffAuth.signOut);

  router.get("/admin/staff", requireAdmin, async (_req, res, next) => {
    try {
      return res.json({ staff: await database.listStaffUsers() });
    } catch (error) {
      return next(error);
    }
  });

  router.patch("/admin/staff/:id", requireAdmin, async (req, res, next) => {
    try {
      const { role, disabled } = req.body ?? {};
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)) return res.status(404).json({ error: "Staff member not found" });
      if ((role !== undefined && !STAFF_ROLES.includes(role)) || (disabled !== undefined && typeof disabled !== "boolean") ||
        (role === undefined && disabled === undefined)) {
        return res.status(400).json({ error: "Send role (viewer, operator or admin) and/or disabled (boolean)" });
      }
      // No self-lockout: an admin cannot remove their own admin role or access.
      if (req.elevenwardStaff?.id === req.params.id.toLowerCase() && (disabled === true || (role && role !== "admin"))) {
        return res.status(409).json({ error: "staff_cannot_lock_out_self" });
      }
      const result = await database.updateStaffUser(req.params.id.toLowerCase(), { role, disabled });
      if (!result) return res.status(404).json({ error: "Staff member not found" });
      const { before, after } = result;
      if (before.role !== after.role) {
        await auditStaff(req, "staff_role_changed", after.id, { from: before.role, to: after.role }, "staff_user");
      }
      if (Boolean(before.disabledAt) !== Boolean(after.disabledAt)) {
        await auditStaff(req, after.disabledAt ? "staff_disabled" : "staff_enabled", after.id, {}, "staff_user");
      }
      return res.json({ staff: after });
    } catch (error) {
      return next(error);
    }
  });

  installElevenwardFeatureRoutes(router, { database, requireAccount, requireStaff, ...(replayChallenge ? { replayChallenge } : {}) });
  installElevenwardFranchiseRoutes(router, { database, requireAccount });
  if (pvp) {
    pvp.mountAccount(router, requireAccount);
    pvp.mountStaff(router, requireStaff, (req, action, resourceId, metadata) =>
      auditStaff(req, action, resourceId, metadata, "pvp"));
  }

  async function signIn(provider, req, res, next) {
    try {
      const credential = validateProviderCredential(provider, req.body);
      if (!credential) return res.status(400).json({ error: "Invalid provider credential" });
      const install = installIdentity(req);
      if (install.invalid) return res.status(400).json({ error: "invalid_install_id" });
      const identity = provider === "apple"
        ? await providerAuth.verifyApple(credential)
        : await providerAuth.verifyGoogle(credential);
      const token = randomBytes(32).toString("base64url");
      const expiresAt = new Date(Date.now() + SESSION_DAYS * 86_400_000);
      const account = await database.createAccountSession({
        identity, tokenHash: hash(token), expiresAt, installIdHash: install.hash
      });
      return res.json({
        account: publicAccount(account),
        accessToken: token,
        expiresAt: expiresAt.toISOString()
      });
    } catch (error) {
      if (error?.code?.startsWith("ERR_J") || /identity|credential|token exchange/i.test(error?.message ?? "")) {
        return res.status(401).json({ error: "Provider authentication failed" });
      }
      return next(error);
    }
  }

  router.post("/auth/apple", (req, res, next) => signIn("apple", req, res, next));
  router.post("/auth/google", (req, res, next) => signIn("google", req, res, next));

  router.get("/account", requireAccount, (req, res) => {
    const account = req.elevenwardAccount;
    res.json({
      account: publicAccount(account),
      expiresAt: new Date(account.expires_at).toISOString()
    });
  });

  router.put("/account/username", requireAccount, async (req, res, next) => {
    try {
      const validation = validatePublicUsername(req.body?.username);
      const productNameKey = validation.ok ? validation.normalized
        .replaceAll("0", "o").replaceAll("1", "l").replaceAll("3", "e")
        .replaceAll("4", "a").replaceAll("5", "s").replaceAll("7", "t")
        .replaceAll("_", "") : null;
      if (!validation.ok || ["elevenward", "elevenwardofficial"].includes(productNameKey)) {
        return res.status(422).json({ error: validation.ok ? "username_reserved" : validation.reason });
      }
      const result = await database.setPublicUsername(
        req.elevenwardAccount.id, validation.username, validation.normalized
      );
      if (result.status === "taken") return res.status(409).json({ error: "username_taken" });
      if (result.status === "cooldown") return res.status(429).json({ error: "username_cooldown", usernameCanChangeAt: result.canChangeAt });
      if (result.status === "suspended") return res.status(403).json({ error: "username_suspended" });
      if (result.status !== "updated") return res.status(404).json({ error: "account_not_found" });
      return res.json({
        account: publicAccount({ ...req.elevenwardAccount, ...result.account }),
        expiresAt: new Date(req.elevenwardAccount.expires_at).toISOString()
      });
    } catch (error) {
      return next(error);
    }
  });

  router.put("/account/leaderboard-sharing", requireAccount, async (req, res, next) => {
    try {
      if (typeof req.body?.enabled !== "boolean") {
        return res.status(400).json({ error: "enabled must be a boolean" });
      }
      const result = await database.setLeaderboardSharing(req.elevenwardAccount.id, req.body.enabled);
      if (!result) return res.status(404).json({ error: "account_not_found" });
      return res.json({ account: publicAccount({ ...req.elevenwardAccount, ...result }) });
    } catch (error) {
      return next(error);
    }
  });

  // Binds the presented session to this install (docs/ELEVENWARD_SESSIONS.md "Binding an adopted session"). For a
  // session created before the client sent x-elevenward-install: a token a Unity build adopts from Flutter, or a
  // 1.0-era token-only session, once GET /account has validated it and the client's own install check passed. After
  // this a reinstall is server-detected like any session bound at sign-in. Never rebinds: a session already bound to
  // another install never reaches this handler (requireAccount revokes it with 401).
  router.post("/auth/session/install", requireAccount, async (req, res, next) => {
    try {
      const install = installIdentity(req);
      if (install.invalid) return res.status(400).json({ error: "invalid_install_id" });
      if (!install.hash) return res.status(400).json({ error: "install_id_required" });
      const result = await database.bindSessionInstall(req.elevenwardSessionHash, install.hash);
      if (result === "bound" || result === "already_bound") {
        return res.json({ installBound: true, alreadyBound: result === "already_bound" });
      }
      return res.status(401).json({ error: "Unauthorized" });
    } catch (error) {
      return next(error);
    }
  });

  router.post("/auth/sign-out", requireAccount, async (req, res, next) => {
    try {
      await database.revokeSession(req.elevenwardSessionHash);
      return res.status(204).end();
    } catch (error) {
      return next(error);
    }
  });

  router.delete("/account", requireAccount, async (req, res, next) => {
    try {
      const result = await database.deleteAccount(req.elevenwardAccount.id, hash(req.elevenwardAccount.id));
      await attemptProviderRevocation(result);
      return res.status(204).end();
    } catch (error) {
      return next(error);
    }
  });

  router.post("/account/deletion-challenge", requireAccount, async (req, res, next) => {
    try {
      const code = randomInt(0, 1_000_000).toString().padStart(6, "0");
      const expiresAt = new Date(Date.now() + 15 * 60_000);
      const challenge = await database.createDeletionChallenge(req.elevenwardAccount.id, hash(code), expiresAt);
      return res.status(201).json({
        accountId: req.elevenwardAccount.id,
        deletionCode: code,
        expiresAt: new Date(challenge.expires_at).toISOString()
      });
    } catch (error) {
      return next(error);
    }
  });

  router.post("/account/deletion-confirm", async (req, res, next) => {
    try {
      const accountId = typeof req.body?.accountId === "string" && /^[0-9a-f-]{36}$/i.test(req.body.accountId)
        ? req.body.accountId.toLowerCase()
        : null;
      const code = typeof req.body?.deletionCode === "string" && /^\d{6}$/.test(req.body.deletionCode)
        ? req.body.deletionCode
        : null;
      if (!accountId || !code) return res.status(400).json({ error: "Invalid deletion confirmation" });
      if (database.verifyDeletionChallenge && !await database.verifyDeletionChallenge(accountId, hash(code))) {
        return res.status(400).json({ error: "Deletion code is invalid or expired" });
      }
      const deleted = await database.confirmDeletion(accountId, hash(code), hash(accountId));
      if (!deleted) return res.status(400).json({ error: "Deletion code is invalid or expired" });
      await attemptProviderRevocation(deleted);
      return res.status(204).end();
    } catch (error) {
      return next(error);
    }
  });

  router.get("/career-slots", requireAccount, async (req, res, next) => {
    try {
      // Withhold careers this client cannot execute; 1.2.1+ skips withheld slot
      // indexes entirely and legacy clients simply never see them.
      const slots = [];
      const withheldSlots = [];
      for (const slot of await database.getCareerSlots(req.elevenwardAccount.id)) {
        if (req.elevenwardSupports(slot.snapshot)) slots.push(slot);
        else withheldSlots.push(slot.slotIndex);
      }
      return res.json({ slots, withheldSlots });
    } catch (error) {
      return next(error);
    }
  });

  router.put("/career-slots/:slotIndex/sync", requireAccount, async (req, res, next) => {
    try {
      const sync = validateSyncRequest(req.params.slotIndex, req.body);
      if (!sync) {
        const snapshot = req.body?.snapshot;
        return res.status(400).json({ error: "Invalid SyncRequest", ...careerIdRefusalReason(snapshot?.careerId ?? snapshot?.id) });
      }
      const result = await database.syncCareer(req.elevenwardAccount.id, sync, { supports: req.elevenwardSupports });
      return res.status(refusalStatus(req.elevenwardSaveCapabilities, result)).json(result.body);
    } catch (error) {
      if (error?.code === "IDEMPOTENCY_MISMATCH") return res.status(422).json({ error: error.message });
      if (careerInOtherSlot(error)) return sendRefusal(req, res, CAREER_IN_OTHER_SLOT);
      return next(error);
    }
  });

  router.delete("/career-slots/:slotIndex", requireAccount, async (req, res, next) => {
    try {
      const slotIndex = Number(req.params.slotIndex);
      const baseRevision = Number(req.query.baseRevision);
      if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex > 4 ||
          !Number.isSafeInteger(baseRevision) || baseRevision < 0) {
        return res.status(400).json({ error: "Invalid slot deletion request" });
      }
      const result = await database.deleteCareerSlot(
        req.elevenwardAccount.id,
        slotIndex,
        baseRevision,
        { supports: req.elevenwardSupports }
      );
      return result.status === 204
        ? res.status(204).end()
        : res.status(refusalStatus(req.elevenwardSaveCapabilities, result)).json(result.body);
    } catch (error) {
      return next(error);
    }
  });

  router.get("/career-slots/:slotIndex/conflicts", requireAccount, async (req, res, next) => {
    try {
      const slotIndex = Number(req.params.slotIndex);
      if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex > 4) return res.status(400).json({ error: "Invalid slot" });
      const conflicts = await database.listConflicts(req.elevenwardAccount.id, slotIndex);
      return res.json({ conflicts: conflicts.filter((conflict) =>
        req.elevenwardSupports(conflict.localSnapshot) && req.elevenwardSupports(conflict.remoteSnapshot)) });
    } catch (error) {
      return next(error);
    }
  });

  router.post("/career-slots/:slotIndex/conflicts/:conflictId/resolve", requireAccount, async (req, res, next) => {
    try {
      const slotIndex = Number(req.params.slotIndex);
      const resolution = validateConflictResolution(req.body);
      if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex > 4 ||
          !/^[0-9a-f-]{36}$/i.test(req.params.conflictId) || !resolution) {
        return res.status(400).json({ error: "Invalid conflict resolution" });
      }
      if (resolution.localSnapshot && !validateSyncRequest(slotIndex, {
        baseRevision: 0, idempotencyKey: "00000000-0000-4000-8000-000000000000",
        snapshot: resolution.localSnapshot, publishLeaderboard: resolution.publishLeaderboard
      })) {
        const local = resolution.localSnapshot;
        return res.status(422).json({ error: "Invalid latest local snapshot", ...careerIdRefusalReason(local.careerId ?? local.id) });
      }
      if (resolution.localSnapshot && !req.elevenwardSupports(resolution.localSnapshot)) {
        return res.status(422).json({ error: "Invalid latest local snapshot" });
      }
      const slot = await database.resolveConflict(
        req.elevenwardAccount.id,
        slotIndex,
        req.params.conflictId,
        resolution.choice,
        resolution.publishLeaderboard,
        (snapshot) => validateSyncRequest(slotIndex, {
          baseRevision: 0,
          idempotencyKey: "00000000-0000-4000-8000-000000000000",
          snapshot,
          publishLeaderboard: resolution.publishLeaderboard
        }),
        resolution.localSnapshot,
        resolution.expectedRemoteRevision,
        { supports: req.elevenwardSupports }
      );
      return slot === undefined
        ? res.status(404).json({ error: "Pending conflict not found" })
        : res.json({ slot, resolution: resolution.choice });
    } catch (error) {
      if (error?.code === "CONFLICT_REMOTE_CHANGED") return res.status(409).json({ error: "conflict_remote_changed" });
      if (error?.code === "CONFLICT_LOCAL_MISMATCH") return res.status(422).json({ error: "conflict_local_snapshot_mismatch" });
      if (error?.refusal) return sendRefusal(req, res, error.refusal);
      if (careerInOtherSlot(error)) return sendRefusal(req, res, CAREER_IN_OTHER_SLOT);
      return next(error);
    }
  });

  router.get("/content/manifest", async (req, res, next) => {
    try {
      const release = await database.getContentManifest();
      if (!release) return res.status(404).json({ error: "No published content release" });
      res.set("Cache-Control", "public, max-age=300, stale-while-revalidate=3600");
      res.set("Vary", "Host");
      return res.json(publicReleaseResponse(release, req, origins));
    } catch (error) {
      return next(error);
    }
  });

  router.get("/content/manifests/:releaseVersion", async (req, res, next) => {
    try {
      const version = typeof req.params.releaseVersion === "string" && req.params.releaseVersion.length <= 64
        ? req.params.releaseVersion : null;
      if (!version) return res.status(400).json({ error: "Invalid release version" });
      const release = await database.getContentManifest(version);
      if (!release?.published_at) return res.status(404).json({ error: "Content release not found" });
      res.set("Vary", "Host");
      return res.json(publicReleaseResponse(release, req, origins));
    } catch (error) {
      return next(error);
    }
  });

  // Railway buckets are private. Expose only exact, previously published
  // content-addressed objects; never proxy arbitrary bucket keys or drafts.
  router.get("/content/objects/elevenward/content/:releaseVersion/:filename", async (req, res, next) => {
    try {
      const { releaseVersion, filename } = req.params;
      if (releaseVersion.length > 32 || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:[-+][0-9A-Za-z.-]+)?$/.test(releaseVersion) || !/^[a-f0-9]{64}\.json$/.test(filename)) {
        return res.status(404).json({ error: "Content object not found" });
      }
      const key = `elevenward/content/${releaseVersion}/${filename}`;
      const release = await database.getContentManifest(releaseVersion);
      if (!release?.published_at || release.object_key !== key) {
        return res.status(404).json({ error: "Content object not found" });
      }
      const bytes = await contentStore.get(key);
      if (Buffer.byteLength(bytes) > 5_000_000 || `${sha256(bytes)}.json` !== filename) {
        return res.status(502).json({ error: "Content object failed integrity verification" });
      }
      res.set("Cache-Control", "public, max-age=31536000, immutable");
      res.set("X-Content-Type-Options", "nosniff");
      return res.type("application/json").send(bytes);
    } catch (error) {
      return next(error);
    }
  });

  router.post("/leaderboards/submissions", requireAccount, async (req, res, next) => {
    try {
      const submission = validateLeaderboardSubmission(req.body);
      if (!submission) {
        return res.status(400).json({ error: "Invalid LeaderboardSubmission", ...careerIdRefusalReason(req.body?.careerId) });
      }
      // Simulation-only ranked policy: played-match rules never reach a public board.
      if (!RANKED_RULES_VERSIONS.has(submission.rulesVersion)) {
        return res.status(422).json({ error: "Career is not eligible for the leaderboard", reason: "ranked_simulation_only" });
      }
      const rejection = leaderboardRejection(submission);
      if (rejection) return res.status(422).json({ error: "Submission rejected", reason: rejection });
      const result = await database.upsertLeaderboardSubmission(req.elevenwardAccount.id, submission);
      if (result.status === "disabled") return res.status(403).json({ error: "leaderboard_sharing_disabled" });
      if (result.status === "missing") return res.status(404).json({ error: "career_not_synced" });
      if (result.status === "stale") return res.status(409).json({ error: "career_snapshot_changed" });
      if (result.status === "invalid") return res.status(422).json({ error: "Career is not eligible for the leaderboard" });
      return res.status(202).json({
        accepted: true,
        alias: leaderboardAlias(req.elevenwardAccount, submission.careerId, submission.position)
      });
    } catch (error) {
      return next(error);
    }
  });

  router.get("/leaderboards", requireAccount, async (req, res, next) => {
    try {
      const query = validateLeaderboardQuery(req.query);
      if (!query) return res.status(400).json({ error: "position, difficulty, and rulesVersion are required" });
      const careerId = req.query.careerId == null ? null : careerIdentifier(req.query.careerId);
      if (req.query.careerId != null && !careerId) {
        return res.status(400).json({ error: "Invalid careerId", ...careerIdRefusalReason(req.query.careerId) });
      }
      // A known but unranked partition (played-match rules) is always empty.
      const ranked = RANKED_RULES_VERSIONS.has(query.rulesVersion);
      const context = !ranked
        ? { totalEntries: 0, entries: [], myEntry: null, nearbyEntries: [] }
        : database.getLeaderboardContext
          ? await database.getLeaderboardContext(req.elevenwardAccount.id, query, careerId)
          : null;
      const rows = context?.entries ?? await database.getLeaderboard(query);
      const mapEntry = (row, index = 0) => ({
        rank: Number(row.rank ?? index + 1), alias: row.alias,
        profileId: row.public_profile_id, isCurrentUser: row.account_id === req.elevenwardAccount.id,
        reportable: Boolean(row.reportable) && row.account_id !== req.elevenwardAccount.id,
        careerId: row.career_id, legacyScore: Number(row.legacy_score), aggregateMetrics: row.aggregate_metrics,
        updatedAt: new Date(row.updated_at).toISOString()
      });
      return res.json({
        totalEntries: context?.totalEntries ?? rows.length,
        myEntry: context?.myEntry ? mapEntry(context.myEntry) : null,
        nearbyEntries: context?.nearbyEntries?.map(mapEntry) ?? [],
        board: { position: query.position, difficulty: query.difficulty, rulesVersion: query.rulesVersion },
        entries: rows.map(mapEntry),
        notice: "Offline careers cannot be perfectly cheat-proof; this board awards no prizes."
      });
    } catch (error) {
      return next(error);
    }
  });

  router.post("/leaderboard-reports", requireAccount, async (req, res, next) => {
    try {
      const report = validateUsernameReport(req.body);
      if (!report) return res.status(400).json({ error: "Invalid report payload" });
      const result = await database.createUsernameReport(req.elevenwardAccount.id, report.profileId, report.reason);
      if (result.status === "self") return res.status(400).json({ error: "cannot_report_self" });
      if (result.status === "missing") return res.status(404).json({ error: "profile_not_found" });
      return res.status(result.status === "created" ? 202 : 200).json({ received: true });
    } catch (error) {
      return next(error);
    }
  });

  router.get("/admin/username-reports", requireStaff, async (req, res, next) => {
    try {
      const status = ["new", "dismissed", "actioned"].includes(req.query.status) ? req.query.status : "new";
      return res.json({ reports: await database.getUsernameReports({ status, limit: 100 }) });
    } catch (error) {
      return next(error);
    }
  });

  router.patch("/admin/username-reports/:id", requireStaff, async (req, res, next) => {
    try {
      const action = req.body?.action;
      if (!["dismiss", "suspend", "restore"].includes(action)) {
        return res.status(400).json({ error: "Invalid moderation action" });
      }
      const updated = await database.resolveUsernameReport(req.params.id, action);
      if (updated) await auditStaff(req, "username_report_resolved", String(req.params.id), { action }, "username_report");
      return updated ? res.json(updated) : res.status(404).json({ error: "Report not found" });
    } catch (error) {
      return next(error);
    }
  });

  // Elevenward rows of the shared feedback inbox (player messages, optional contact email), through the
  // scoped elevenward.feedback_inbox view. Reading needs viewer, changing a status operator + CSRF; both
  // are audited against the person (the shared credential only while break-glass is open, with no person).
  const FEEDBACK_STATUSES = ["new", "reviewed", "resolved"];
  router.get("/admin/feedback", requireViewer, async (req, res, next) => {
    try {
      const status = req.query.status ?? null;
      if ((status !== null && !FEEDBACK_STATUSES.includes(status)) || Object.keys(req.query).some((key) => key !== "status")) {
        return res.status(400).json({ error: "Send status (new, reviewed or resolved) or nothing" });
      }
      const inbox = await database.getElevenwardFeedbackInbox({ status, limit: 100 });
      await auditStaff(req, "feedback_inbox_viewed", "elevenward", { status, returned: inbox.submissions.length }, "feedback_inbox");
      res.set("Cache-Control", "no-store");
      return res.json(inbox);
    } catch (error) {
      return next(error);
    }
  });

  router.patch("/admin/feedback/:id", requireStaff, async (req, res, next) => {
    try {
      const status = req.body?.status;
      if (!FEEDBACK_STATUSES.includes(status)) return res.status(400).json({ error: "Invalid feedback status" });
      if (typeof req.params.id !== "string" || req.params.id.length > 100) return res.status(404).json({ error: "Feedback not found" });
      const result = await database.updateElevenwardFeedbackStatus(req.params.id, status, auditActor(req));
      if (!result) return res.status(404).json({ error: "Feedback not found" });
      res.set("Cache-Control", "no-store");
      return res.json(result.after);
    } catch (error) {
      return next(error);
    }
  });

  // A player's request to erase what they sent (support runbook, deletion requests): blanks the contact
  // email, message and diagnostics of one ticket. Operator + CSRF, audited with the person in the same
  // transaction. Repeating it is harmless.
  router.post("/admin/feedback/:id/erasure", requireStaff, async (req, res, next) => {
    try {
      if (typeof req.params.id !== "string" || req.params.id.length > 100) return res.status(404).json({ error: "Feedback not found" });
      if (req.body?.confirm !== "erase") return res.status(400).json({ error: "Send confirm: \"erase\"" });
      const erased = await database.eraseElevenwardFeedback(req.params.id, auditActor(req));
      if (!erased) return res.status(404).json({ error: "Feedback not found" });
      res.set("Cache-Control", "no-store");
      return res.json({ erasure: erased });
    } catch (error) {
      return next(error);
    }
  });

  router.get("/entitlements", requireAccount, async (req, res, next) => {
    try {
      const rows = await database.getEntitlements(req.elevenwardAccount.id);
      return res.json({ entitlements: rows.map((row) => ({
        id: row.entitlement_id,
        productId: row.product_id,
        sourceStore: row.source_store,
        transactionId: row.transaction_id,
        state: row.state,
        purchasedAt: row.purchased_at ? new Date(row.purchased_at).toISOString() : null,
        updatedAt: new Date(row.updated_at).toISOString()
      })) });
    } catch (error) {
      return next(error);
    }
  });

  // RevenueCat counts only HTTP 200 as delivered and retries anything else. Every
  // authenticated event we deliberately ignore is therefore acknowledged with 200;
  // malformed or contradictory events return 400 and raise an alert.
  router.post("/webhooks/revenuecat", async (req, res, next) => {
    if (!env.REVENUECAT_WEBHOOK_SECRET || !secureEqual(bearer(req), env.REVENUECAT_WEBHOOK_SECRET)) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const event = classifyRevenueCatEvent(req.body);
    if (event.kind === "invalid") {
      await reportWebhookFailure(event, event.reason);
      return res.status(400).json({ error: "Invalid RevenueCat event", reason: event.reason });
    }
    try {
      const result = await database.processRevenueCatEvent(event, sha256(canonicalJson(req.body)));
      if (event.alert && !result.duplicate) await reportWebhookFailure(event, event.reason);
      return res.status(200).json({ accepted: true, duplicate: result.duplicate, outcome: result.outcome ?? null });
    } catch (error) {
      await reportWebhookFailure(event, "processing_error");
      return next(error);
    }
  });

  router.put("/analytics/consent", requireAccount, async (req, res, next) => {
    try {
      const consent = validateConsent(req.body);
      if (!consent) return res.status(400).json({ error: "Invalid analytics consent" });
      if (consent.state === "granted" && !policyVersions.includes(consent.policyVersion)) {
        return res.status(422).json({ error: "unsupported_policy_version", supportedPolicyVersions: policyVersions });
      }
      const row = await database.setAnalyticsConsent(req.elevenwardAccount.id, consent);
      return res.json({ state: row.state, policyVersion: row.policy_version, updatedAt: new Date(row.updated_at).toISOString() });
    } catch (error) {
      return next(error);
    }
  });

  router.post("/analytics/events", requireAccount, async (req, res, next) => {
    try {
      const client = req.elevenwardClient;
      const includeFunnel = funnelPolicyVersion !== null && client?.product === "unity" && (client.version?.[0] ?? 0) >= 2;
      const events = validateAnalytics(req.body, { includeFunnel });
      if (!events) return res.status(400).json({ error: "Invalid analytics events" });
      const requiredPolicyVersions = events.some((event) => isFunnelAnalyticsEvent(event.eventName))
        ? [funnelPolicyVersion]
        : policyVersions;
      const result = await database.insertAnalyticsEvents(req.elevenwardAccount.id, events, { policyVersions: requiredPolicyVersions });
      return result.consent
        ? res.status(202).json({ accepted: result.accepted })
        : res.status(403).json({ error: "Analytics consent not granted" });
    } catch (error) {
      return next(error);
    }
  });

  router.post("/admin/content/validate", requireViewer, (req, res) => {
    const report = validateContentBundle(req.body);
    return res.status(report.valid ? 200 : 422).json(report);
  });

  router.post("/admin/content/preview", requireViewer, (req, res) => {
    const report = validateContentBundle(req.body);
    return res.status(report.valid ? 200 : 422).json({
      ...report,
      preview: report.valid ? {
        featuredClubs: req.body.clubs.slice(0, 6),
        featuredSituations: req.body.matchSituations.slice(0, 4),
        featuredEvents: req.body.events.slice(0, 4)
      } : null
    });
  });

  router.post("/admin/content/releases", requireStaff, async (req, res, next) => {
    try {
      const prepared = prepareContentRelease(req.body, contentSigner);
      if (!prepared.validation.valid) return res.status(422).json(prepared.validation);
      const publicUrl = await contentStore.put(prepared.objectKey, prepared.bytes);
      const row = await database.createContentRelease({
        releaseVersion: prepared.validation.releaseVersion,
        minClientVersion: prepared.validation.minClientVersion,
        maxClientVersion: prepared.validation.maxClientVersion,
        locales: prepared.validation.locales,
        checksum: prepared.checksum,
        signature: prepared.signature,
        keyId: prepared.keyId,
        objectKey: prepared.objectKey,
        publicUrl,
        manifest: { ...prepared.manifest, assets: [{ ...prepared.manifest.assets[0], url: publicUrl }] },
        validationReport: prepared.validation
      });
      await auditStaff(req, "content_release_created", prepared.validation.releaseVersion, {
        checksum: prepared.checksum,
        locales: prepared.validation.locales,
        keyId: prepared.keyId ?? null
      });
      return res.status(201).json(releaseResponse(row));
    } catch (error) {
      if (error?.code === "23505") return res.status(409).json({ error: "Release version already exists" });
      if (error?.code === CONTENT_KEY_ERROR) return res.status(409).json({ error: error.message });
      return next(error);
    }
  });

  // Public identity of the production signing key (never private material), so
  // staff can confirm it matches the key set in the app builds before the
  // first keyed release (docs/ELEVENWARD_CONTENT_KEY_ROTATION.md).
  router.get("/admin/content/signing-key", requireStaff, (_req, res) => {
    if (typeof contentSigner.identity !== "function") {
      return res.status(501).json({ error: "Content signer does not report its identity" });
    }
    try {
      return res.json(contentSigner.identity());
    } catch (error) {
      return res.status(503).json({ error: "Content signing key is not usable", detail: error.message });
    }
  });

  router.get("/admin/content/releases", requireStaff, async (_req, res, next) => {
    try {
      const rows = await database.listContentReleases();
      return res.json({ releases: rows.map(releaseResponse) });
    } catch (error) {
      return next(error);
    }
  });

  router.get("/admin/operations", requireStaff, async (_req, res, next) => {
    try {
      const summary = database.getOperationalSummary
        ? await database.getOperationalSummary()
        : null;
      const actions = database.listStaffActions
        ? await database.listStaffActions(25)
        : [];
      return res.json({ summary, actions, generatedAt: new Date().toISOString() });
    } catch (error) {
      return next(error);
    }
  });

  router.get("/admin/content/releases/:releaseVersion/preview", requireStaff, async (req, res, next) => {
    try {
      const row = await database.getContentManifest(req.params.releaseVersion);
      if (!row) return res.status(404).json({ error: "Content release not found" });
      const bundle = JSON.parse(await contentStore.get(row.object_key));
      return res.json({ release: releaseResponse(row), validation: row.validation_report, bundle });
    } catch (error) {
      return next(error);
    }
  });

  router.post("/admin/content/releases/:releaseVersion/publish", requireStaff, async (req, res, next) => {
    try {
      const row = await database.publishContentRelease(req.params.releaseVersion);
      if (row) {
        await auditStaff(req, "content_release_published", req.params.releaseVersion);
      }
      return row ? res.json(releaseResponse(row)) : res.status(404).json({ error: "Content release not found" });
    } catch (error) {
      return next(error);
    }
  });

  router.post("/admin/content/releases/:releaseVersion/rollback", requireStaff, async (req, res, next) => {
    try {
      const row = await database.rollbackContentRelease(req.params.releaseVersion);
      if (row) {
        await auditStaff(req, "content_release_rollback", req.params.releaseVersion);
      }
      return row ? res.json({ rolledBackTo: releaseResponse(row) }) : res.status(404).json({ error: "Content release not found" });
    } catch (error) {
      return next(error);
    }
  });

  // The studio console (src/app.js) opens /admin with a staff session and applies the same
  // break-glass rule to Elevenward rows of the shared feedback inbox.
  router.staffAuth = staffAuth;
  return router;
}
