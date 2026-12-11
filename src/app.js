import { validateGrowthFilters } from "./growthValidation.js";
import { adminApps } from "./adminApps.js";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import cors from "cors";
import express from "express";
import { rateLimit } from "express-rate-limit";
import helmet from "helmet";
import { adminDashboardCss, adminDashboardJs, renderAdminDashboard } from "./adminDashboard.js";
import { createDatabase } from "./database.js";
import { createElevenwardDatabase } from "./elevenwardDatabase.js";
import { createElevenwardPvpRouters, pvpJsonError } from "./elevenwardPvpRoutes.js";
import { maxReportBytes } from "./elevenwardPvpValidation.js";
import { createElevenwardRouter } from "./elevenwardRoutes.js";
import { createAlertSink } from "./elevenwardAlerts.js";
import { createProviderRevocationWorker } from "./elevenwardDeletionWorker.js";
import { createRevenueCatClient } from "./elevenwardRevenueCat.js";
import { createProviderAuth } from "./providerAuth.js";
import {
  assessCareerPlausibility,
  parseLeaderboardQuery,
  validateAccountCareer,
  validateAppVersion,
  validateCareer,
  validateCloudSaveSlots,
  validateEvents,
  validateFeedback,
  validateInstallation,
  validateProviderCredential,
  validatePublicUsername,
  validateUsernameReport
} from "./validation.js";

const ACCOUNT_SESSION_DAYS = 90;

function tokenHash(token) {
  return createHash("sha256").update(token).digest("hex");
}

function leaderboardAlias(ownerId, careerId, position) {
  const suffix = createHash("sha256")
    .update(`${ownerId}:${careerId}`)
    .digest("hex")
    .slice(0, 6)
    .toUpperCase();
  return `${position} Player ${suffix}`;
}

function publicAccount(account) {
  const suspended = Boolean(account.username_suspended_at);
  const publicUsername = suspended ? null : account.public_username ?? null;
  const usernameStatus = suspended ? "suspended" : publicUsername ? "active" : "unset";
  const usernameCanChangeAt = publicUsername && account.username_updated_at
    ? new Date(new Date(account.username_updated_at).getTime() + 30 * 86_400_000).toISOString()
    : null;
  return {
    id: account.id,
    provider: account.provider,
    email: account.email ?? account.verified_email ?? null,
    publicUsername,
    usernameStatus,
    usernameCanChangeAt
  };
}

function secureEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function bearerToken(req) {
  const value = req.get("authorization");
  return value?.startsWith("Bearer ") ? value.slice(7).trim() : null;
}

function basicCredentials(req) {
  const value = req.get("authorization");
  if (!value?.startsWith("Basic ")) return null;
  try {
    const decoded = Buffer.from(value.slice(6), "base64").toString("utf8");
    const separator = decoded.indexOf(":");
    if (separator < 1) return null;
    return { username: decoded.slice(0, separator), password: decoded.slice(separator + 1) };
  } catch {
    return null;
  }
}

export function createApp({
  database = createDatabase(),
  env = process.env,
  providerAuth = createProviderAuth(env),
  elevenwardDatabase = createElevenwardDatabase(),
  elevenwardProviderAuth = createProviderAuth({
    ...env,
    APPLE_CLIENT_ID: env.ELEVENWARD_APPLE_CLIENT_ID,
    GOOGLE_OAUTH_CLIENT_IDS: env.ELEVENWARD_GOOGLE_OAUTH_CLIENT_IDS
  }),
  elevenwardContentStore,
  elevenwardContentSigner,
  elevenwardAlerts = createAlertSink({ env }),
  elevenwardRevenueCat = createRevenueCatClient(env),
  elevenwardRevocationWorker = createProviderRevocationWorker({
    database: elevenwardDatabase,
    providerAuth: elevenwardProviderAuth,
    revenueCat: elevenwardRevenueCat,
    alerts: elevenwardAlerts
  }),
  elevenwardImmediateRevocationMs = 3_000,
  // Test seams for the readiness probe (see elevenwardHealth.js).
  elevenwardHealth = {},
  // Test seam: the staff sign-in clock (TOTP steps, lockouts).
  elevenwardStaffNow = () => Date.now(),
  // Test seam: the weekly-challenge replay verifier (default: the deployment-configured executable).
  elevenwardReplayChallenge,
  elevenwardPvpDatabase = elevenwardDatabase.pvp,
  elevenwardRelayFetch
} = {}) {
  const app = express();
  app.locals.elevenward = { alerts: elevenwardAlerts, revocationWorker: elevenwardRevocationWorker };
  const pvp = createElevenwardPvpRouters({ database: elevenwardPvpDatabase, env, relayFetch: elevenwardRelayFetch });
  const frontendOrigins = (env.FRONTEND_ORIGIN || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

  if (env.TRUST_PROXY) app.set("trust proxy", Number(env.TRUST_PROXY) || 1);
  app.disable("x-powered-by");
  app.use(helmet());
  app.use(cors({ origin: frontendOrigins.length ? frontendOrigins : false }));
  app.use([
    "/v1/elevenward/pvp", "/v1/elevenward/admin/pvp", "/internal/elevenward/pvp"
  ], express.json({ limit: maxReportBytes, inflate: false }), pvpJsonError);
  app.use("/api/v2/save-slots", express.json({ limit: "6mb" }));
  app.use("/v1/elevenward", express.json({ limit: "6mb" }));
  app.use(express.json({ limit: "64kb" }));

  const apiLimiter = rateLimit({
    windowMs: 15 * 60_000,
    limit: 300,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    skip: (req) => /^\/v1\/elevenward\/pvp(?:\/|$)/i.test(req.baseUrl + req.path)
  });
  const registrationLimiter = rateLimit({ windowMs: 60 * 60_000, limit: 20, standardHeaders: "draft-8", legacyHeaders: false });
  const authLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 30, standardHeaders: "draft-8", legacyHeaders: false });
  const sensitiveLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 12, standardHeaders: "draft-8", legacyHeaders: false });
  const elevenwardReportLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 12, standardHeaders: "draft-8", legacyHeaders: false });
  const feedbackLimiter = rateLimit({ windowMs: 60 * 60_000, limit: 5, standardHeaders: "draft-8", legacyHeaders: false });
  app.use("/api/", apiLimiter);
  app.use("/v1/elevenward", apiLimiter);
  app.use("/v1/elevenward/auth", authLimiter);
  app.use("/v1/elevenward/account/deletion-confirm", sensitiveLimiter);
  app.use("/v1/elevenward/staff/sessions", sensitiveLimiter);
  app.use("/v1/elevenward/leaderboard-reports", elevenwardReportLimiter);
  app.use("/internal/elevenward/pvp", pvp.internal);

  const elevenwardRouter = createElevenwardRouter({
    database: elevenwardDatabase,
    env,
    providerAuth: elevenwardProviderAuth,
    alerts: elevenwardAlerts,
    revocationWorker: elevenwardRevocationWorker,
    immediateRevocationMs: elevenwardImmediateRevocationMs,
    health: elevenwardHealth,
    staffNow: elevenwardStaffNow,
    pvp,
    ...(elevenwardContentStore ? { contentStore: elevenwardContentStore } : {}),
    ...(elevenwardContentSigner ? { contentSigner: elevenwardContentSigner } : {}),
    ...(elevenwardReplayChallenge ? { replayChallenge: elevenwardReplayChallenge } : {})
  });
  app.use("/v1/elevenward", elevenwardRouter);
  // Per-person Elevenward staff identity (docs/ELEVENWARD_STAFF_IDENTITY.md), shared with the console below.
  const elevenwardStaff = elevenwardRouter.staffAuth;
  const ELEVENWARD_PRODUCT = "elevenward";

  async function requireInstallation(req, res, next) {
    try {
      const token = bearerToken(req);
      if (!token || token.length < 32 || token.length > 200) return res.status(401).json({ error: "Unauthorized" });
      const appVersion = validateAppVersion(req.get("x-app-version"));
      const installation = await database.findInstallationByTokenHash(tokenHash(token), appVersion);
      if (!installation) return res.status(401).json({ error: "Unauthorized" });
      req.installation = installation;
      next();
    } catch (error) {
      next(error);
    }
  }

  async function requireAccount(req, res, next) {
    try {
      const token = bearerToken(req);
      if (!token || token.length < 32 || token.length > 200) return res.status(401).json({ error: "Unauthorized" });
      const account = await database.findAccountBySessionTokenHash(tokenHash(token));
      if (!account) return res.status(401).json({ error: "Unauthorized" });
      req.account = account;
      req.accountSessionTokenHash = tokenHash(token);
      next();
    } catch (error) {
      next(error);
    }
  }

  function requireAdmin(req, res, next) {
    const configuredKey = env.ADMIN_API_KEY;
    if (configuredKey && secureEqual(bearerToken(req), configuredKey)) return next();
    const basic = basicCredentials(req);
    if (
      basic && env.ADMIN_DASHBOARD_USER && env.ADMIN_DASHBOARD_PASSWORD &&
      secureEqual(basic.username, env.ADMIN_DASHBOARD_USER) &&
      secureEqual(basic.password, env.ADMIN_DASHBOARD_PASSWORD)
    ) return next();
    res.set("WWW-Authenticate", 'Basic realm="Beopity Studio Console", charset="UTF-8"');
    return res.status(401).json({ error: "Unauthorized" });
  }

  function sharedDashboardCredential(req) {
    const basic = basicCredentials(req);
    return Boolean(
      basic && env.ADMIN_DASHBOARD_USER && env.ADMIN_DASHBOARD_PASSWORD &&
      secureEqual(basic.username, env.ADMIN_DASHBOARD_USER) &&
      secureEqual(basic.password, env.ADMIN_DASHBOARD_PASSWORD)
    );
  }

  // The console page opens with the shared studio credential (every app) or with an Elevenward staff
  // session (the Elevenward workspace only: /api/v1/admin/* data routes stay on the shared credential).
  async function requireDashboard(req, res, next) {
    try {
      if (sharedDashboardCredential(req)) {
        req.consoleScope = "studio";
        return next();
      }
      const staff = await elevenwardStaff.currentStaff(req);
      if (staff) {
        req.consoleScope = "elevenward_staff";
        req.elevenwardStaff = staff;
        res.set("Cache-Control", "no-store");
        return next();
      }
      res.set("WWW-Authenticate", 'Basic realm="Beopity Studio Console", charset="UTF-8"');
      return res.status(401).type("html").send(
        '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow">' +
        "<title>Authentication required</title></head><body><main><h1>Authentication required</h1>" +
        '<p>Elevenward staff: <a href="/v1/elevenward/staff/sign-in">sign in with your own account</a>.</p>' +
        "</main></body></html>"
      );
    } catch (error) {
      return next(error);
    }
  }

  // Elevenward rows of the shared feedback inbox follow the staff break-glass rule: once a staff member
  // exists, the shared credential no longer reads or changes them (the console uses
  // /v1/elevenward/admin/feedback, which names the person in the audit trail). With STUDIO_DATABASE_URL these
  // routes run as studio_app, which cannot see Elevenward rows at all (migration 019), so they never offer them.
  async function sharedCredentialMayUseElevenwardFeedback() {
    if (env.STUDIO_DATABASE_URL) return false;
    return elevenwardStaff.breakGlassOpen();
  }

  app.get("/health", async (_req, res, next) => {
    try {
      const databaseReady = await database.ping();
      res.status(databaseReady ? 200 : 503).json({
        ok: databaseReady,
        service: "howethstudio-api",
        database: databaseReady ? "ready" : "unavailable",
        uptimeSec: Math.round(process.uptime())
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/contact", (req, res) => {
    const { name, email, subject, message } = req.body || {};
    const values = [name, email, subject, message];
    if (values.some((value) => typeof value !== "string" || !value.trim())) {
      return res.status(400).json({ error: "Invalid payload" });
    }
    if (name.length > 100 || email.length > 254 || subject.length > 160 || message.length > 5000) {
      return res.status(400).json({ error: "Payload too long" });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      return res.status(400).json({ error: "Invalid email" });
    }
    return res.status(202).json({ received: true });
  });

  app.post("/api/v1/feedback", feedbackLimiter, async (req, res, next) => {
    try {
      const feedback = validateFeedback(req.body);
      if (!feedback) return res.status(400).json({ error: "Invalid feedback payload" });
      const created = await database.createFeedback(feedback);
      return res.status(created ? 201 : 200).json({ received: true, submissionId: feedback.submissionId });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/v1/installations", registrationLimiter, async (req, res, next) => {
    try {
      const installation = validateInstallation(req.body);
      if (!installation) return res.status(400).json({ error: "Invalid installation payload" });
      const token = randomBytes(32).toString("base64url");
      const created = await database.createInstallation({ ...installation, tokenHash: tokenHash(token) });
      return res.status(201).json({
        installationId: created.id,
        token,
        createdAt: new Date(created.created_at).toISOString()
      });
    } catch (error) {
      next(error);
    }
  });

  async function signIn(provider, req, res, next) {
    try {
      const credential = validateProviderCredential(provider, req.body);
      if (!credential) return res.status(400).json({ error: "Invalid provider credential" });
      const identity = provider === "apple"
        ? await providerAuth.verifyApple(credential)
        : await providerAuth.verifyGoogle(credential);
      const token = randomBytes(32).toString("base64url");
      const expiresAt = new Date(Date.now() + ACCOUNT_SESSION_DAYS * 86_400_000);
      const account = await database.createAccountSession({
        identity,
        tokenHash: tokenHash(token),
        expiresAt
      });
      return res.status(200).json({
        account: publicAccount(account),
        accessToken: token,
        expiresAt: expiresAt.toISOString()
      });
    } catch (error) {
      if (error?.code?.startsWith("ERR_J") || /identity|credential|token exchange/i.test(error?.message ?? "")) {
        return res.status(401).json({ error: "Provider authentication failed" });
      }
      next(error);
    }
  }

  app.post("/api/v2/auth/apple", authLimiter, (req, res, next) => signIn("apple", req, res, next));
  app.post("/api/v2/auth/google", authLimiter, (req, res, next) => signIn("google", req, res, next));

  app.get("/api/v2/account", requireAccount, (req, res) => {
    res.json({
      account: publicAccount(req.account),
      expiresAt: new Date(req.account.expires_at).toISOString()
    });
  });

  app.put("/api/v2/account/username", requireAccount, async (req, res, next) => {
    try {
      const validation = validatePublicUsername(req.body?.username);
      if (!validation.ok) return res.status(422).json({ error: validation.reason });
      const result = await database.setPublicUsername(req.account.id, validation.username, validation.normalized);
      if (result.status === "taken") return res.status(409).json({ error: "username_taken" });
      if (result.status === "cooldown") return res.status(429).json({ error: "username_cooldown", usernameCanChangeAt: result.canChangeAt });
      if (result.status === "suspended") return res.status(403).json({ error: "username_suspended" });
      if (result.status !== "updated") return res.status(404).json({ error: "account_not_found" });
      return res.json({
        account: publicAccount({ ...req.account, ...result.account }),
        expiresAt: new Date(req.account.expires_at).toISOString()
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/v2/auth/sign-out", requireAccount, async (req, res, next) => {
    try {
      await database.revokeAccountSession(req.accountSessionTokenHash);
      return res.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  app.delete("/api/v2/account", requireAccount, async (req, res, next) => {
    try {
      const identities = await database.getAccountIdentities(req.account.id);
      for (const identity of identities) {
        if (identity.provider !== "apple" || !identity.apple_refresh_token_ciphertext) continue;
        await providerAuth.revokeApple(identity.apple_refresh_token_ciphertext);
      }
      await database.deleteAccount(req.account.id);
      return res.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  function mapSaveSlot(row) {
    return {
      slotIndex: Number(row.slot_index),
      saveVersion: Number(row.save_version),
      isOccupied: row.is_occupied,
      payload: row.payload,
      updatedAt: new Date(row.client_updated_at).toISOString(),
      revision: Number(row.revision),
      serverUpdatedAt: new Date(row.server_updated_at).toISOString()
    };
  }

  app.get("/api/v2/save-slots", requireAccount, async (req, res, next) => {
    try {
      const rows = await database.getCloudSaveSlots(req.account.id);
      return res.json({ slots: rows.map(mapSaveSlot) });
    } catch (error) {
      next(error);
    }
  });

  app.put("/api/v2/save-slots", requireAccount, async (req, res, next) => {
    try {
      const slots = validateCloudSaveSlots(req.body);
      if (!slots) return res.status(400).json({ error: "Invalid cloud save payload" });
      const rows = await database.syncCloudSaveSlots(req.account.id, slots);
      return res.json({ slots: rows.map(mapSaveSlot) });
    } catch (error) {
      next(error);
    }
  });

  app.put("/api/v2/careers/:careerId", requireAccount, async (req, res, next) => {
    try {
      const career = validateAccountCareer({ ...req.body, careerId: req.params.careerId });
      if (!career) return res.status(400).json({ error: "Invalid career payload" });
      const plausibilityReason = assessCareerPlausibility(career);
      if (plausibilityReason) {
        await database.recordRejectedAccountCareer(req.account.id, career.careerId, plausibilityReason, career);
        return res.status(422).json({ error: "Career snapshot rejected", reason: plausibilityReason });
      }
      const publishedCareer = {
        ...career,
        displayName: req.account.public_username && !req.account.username_suspended_at
          ? req.account.public_username
          : leaderboardAlias(req.account.id, career.careerId, career.position)
      };
      const result = await database.upsertAccountCareer(req.account.id, publishedCareer);
      if (result?.accepted === false) {
        return res.status(422).json({ error: "Career snapshot rejected", reason: result.reason });
      }
      return res.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  app.delete("/api/v2/careers/:careerId", requireAccount, async (req, res, next) => {
    try {
      await database.deleteAccountCareer(req.account.id, req.params.careerId);
      return res.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/v2/leaderboards", requireAccount, async (req, res, next) => {
    try {
      const query = parseLeaderboardQuery(req.query);
      if (!query) return res.status(400).json({ error: "Invalid leaderboard query" });
      const rows = await database.getAccountLeaderboard(query);
      return res.json({
        metric: query.metric,
        position: query.position,
        entries: rows.map((row, index) => ({
          rank: index + 1,
          displayName: row.display_name,
          profileId: row.public_profile_id,
          isCurrentUser: row.account_id === req.account.id,
          reportable: Boolean(row.reportable) && row.account_id !== req.account.id,
          position: row.position,
          teamId: row.team_id,
          score: Number(row.score),
          updatedAt: new Date(row.updated_at).toISOString()
        }))
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/v2/leaderboard-reports", requireAccount, sensitiveLimiter, async (req, res, next) => {
    try {
      const report = validateUsernameReport(req.body);
      if (!report) return res.status(400).json({ error: "Invalid report payload" });
      const result = await database.createUsernameReport(req.account.id, report.profileId, report.reason);
      if (result.status === "self") return res.status(400).json({ error: "cannot_report_self" });
      if (result.status === "missing") return res.status(404).json({ error: "profile_not_found" });
      return res.status(result.status === "created" ? 202 : 200).json({ received: true });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/v1/events", requireInstallation, async (req, res, next) => {
    try {
      const events = validateEvents(req.body);
      if (!events) return res.status(400).json({ error: "Invalid events payload" });
      const accepted = await database.insertEvents(req.installation.id, events);
      return res.status(202).json({ accepted });
    } catch (error) {
      next(error);
    }
  });

  app.put("/api/v1/careers/:careerId", requireInstallation, async (req, res, next) => {
    try {
      if (env.LEGACY_LEADERBOARDS_ENABLED === "false") return res.status(410).json({ error: "Account required" });
      const career = validateCareer({ ...req.body, careerId: req.params.careerId });
      if (!career) return res.status(400).json({ error: "Invalid career payload" });
      const plausibilityReason = assessCareerPlausibility(career);
      if (plausibilityReason) {
        await database.recordRejectedCareer(req.installation.id, career.careerId, plausibilityReason, career);
        return res.status(422).json({ error: "Career snapshot rejected", reason: plausibilityReason });
      }
      const publishedCareer = career.leaderboardOptIn
        ? {
            ...career,
            displayName: leaderboardAlias(req.installation.id, career.careerId, career.position)
          }
        : career;
      const result = await database.upsertCareer(req.installation.id, publishedCareer);
      if (result?.accepted === false) {
        return res.status(422).json({ error: "Career snapshot rejected", reason: result.reason });
      }
      return res.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  app.delete("/api/v1/installations/me", requireInstallation, async (req, res, next) => {
    try {
      await database.deleteInstallation(req.installation.id);
      return res.status(204).end();
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/v1/leaderboards", async (req, res, next) => {
    try {
      if (env.LEGACY_LEADERBOARDS_ENABLED === "false") return res.status(410).json({ error: "Account required" });
      const query = parseLeaderboardQuery(req.query);
      if (!query) return res.status(400).json({ error: "Invalid leaderboard query" });
      const rows = await database.getLeaderboard(query);
      return res.json({
        metric: query.metric,
        position: query.position,
        entries: rows.map((row, index) => ({
          rank: index + 1,
          displayName: row.display_name,
          position: row.position,
          teamId: row.team_id,
          score: Number(row.score),
          updatedAt: new Date(row.updated_at).toISOString()
        }))
      });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/v1/admin/stats/growth", requireAdmin, async (req, res, next) => {
    const filters = validateGrowthFilters(req.query);
    if (!filters) return res.status(400).json({ error: "Invalid growth filters" });
    try { res.json(await database.getGrowthStats(filters)); } catch (error) { next(error); }
  });

  app.get("/api/v1/admin/stats/overview", requireAdmin, async (_req, res, next) => {
    try {
      res.json(await database.getOverview());
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/v1/admin/stats/retention", requireAdmin, async (_req, res, next) => {
    try {
      const data = await database.getRetention();
      const rate = (retained, eligible) => eligible > 0 ? Number((retained / eligible).toFixed(4)) : null;
      res.json({
        d1: { eligible: data.d1_eligible, retained: data.d1_retained, rate: rate(data.d1_retained, data.d1_eligible) },
        d7: { eligible: data.d7_eligible, retained: data.d7_retained, rate: rate(data.d7_retained, data.d7_eligible) },
        d30: { eligible: data.d30_eligible, retained: data.d30_retained, rate: rate(data.d30_retained, data.d30_eligible) },
        dailyActiveInstallations: data.daily.map((row) => ({ day: row.day, count: row.active_installations }))
      });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/v1/admin/stats/funnel", requireAdmin, async (_req, res, next) => {
    try {
      const steps = await database.getFunnel();
      res.json({ steps });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/v1/admin/stats/balance", requireAdmin, async (_req, res, next) => {
    try {
      const positions = await database.getBalance();
      res.json({ positions });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/v1/admin/stats/leaderboard-health", requireAdmin, async (_req, res, next) => {
    try {
      res.json(await database.getLeaderboardHealth());
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/v1/admin/feedback", requireAdmin, async (req, res, next) => {
    try {
      const status = ["new", "reviewed", "resolved"].includes(req.query.status) ? req.query.status : null;
      const requestedProduct = req.query.product;
      // Reject unknown filters rather than silently returning every app's inbox.
      if (Object.keys(req.query).some(key => !["product", "status", "exclude"].includes(key)) ||
          (requestedProduct !== undefined && !adminApps.some(app => app.id === requestedProduct)) ||
          (req.query.exclude !== undefined && (req.query.exclude !== ELEVENWARD_PRODUCT || requestedProduct !== undefined))) {
        return res.status(400).json({ error: "Unknown app" });
      }
      const product = requestedProduct ?? null;
      const elevenwardAllowed = await sharedCredentialMayUseElevenwardFeedback();
      if (product === ELEVENWARD_PRODUCT && !elevenwardAllowed) {
        return res.status(401).json({ error: "staff_sign_in_required", signIn: "/v1/elevenward/staff/sign-in" });
      }
      const excluded = product === null && (!elevenwardAllowed || req.query.exclude === ELEVENWARD_PRODUCT);
      const filter = excluded ? { product, excludeProduct: ELEVENWARD_PRODUCT } : { product };
      const [summary, submissions] = await Promise.all([
        database.getFeedbackSummary(filter),
        database.getFeedback({ status, ...filter, limit: 100 })
      ]);
      return res.json({ summary, submissions });
    } catch (error) {
      next(error);
    }
  });

  app.patch("/api/v1/admin/feedback/:id", requireAdmin, async (req, res, next) => {
    try {
      const status = req.body?.status;
      if (!["new", "reviewed", "resolved"].includes(status)) return res.status(400).json({ error: "Invalid feedback status" });
      const updated = await sharedCredentialMayUseElevenwardFeedback()
        ? await database.updateFeedbackStatus(req.params.id, status)
        : await database.updateFeedbackStatus(req.params.id, status, { excludeProduct: ELEVENWARD_PRODUCT });
      return updated ? res.json(updated) : res.status(404).json({ error: "Feedback not found" });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/v1/admin/username-reports", requireAdmin, async (req, res, next) => {
    try {
      const status = ["new", "dismissed", "actioned"].includes(req.query.status) ? req.query.status : "new";
      return res.json({ reports: await database.getUsernameReports({ status, limit: 100 }) });
    } catch (error) {
      next(error);
    }
  });

  app.patch("/api/v1/admin/username-reports/:id", requireAdmin, async (req, res, next) => {
    try {
      const action = req.body?.action;
      if (!["dismiss", "suspend", "restore"].includes(action)) return res.status(400).json({ error: "Invalid moderation action" });
      const updated = await database.resolveUsernameReport(req.params.id, action);
      return updated ? res.json(updated) : res.status(404).json({ error: "Report not found" });
    } catch (error) {
      next(error);
    }
  });

  // The app directory: every app for the shared studio credential; only Elevenward for a staff session.
  app.get("/api/v1/admin/apps", async (req, res, next) => {
    try {
      res.set("Cache-Control", "no-store");
      if (!bearerToken(req) && !basicCredentials(req)) {
        const staff = await elevenwardStaff.currentStaff(req);
        if (staff) {
          return res.json({
            apps: adminApps.filter(app => app.id === ELEVENWARD_PRODUCT),
            session: { kind: "elevenward_staff", staff }
          });
        }
      }
      return requireAdmin(req, res, () => res.json({ apps: adminApps, session: { kind: "studio" } }));
    } catch (error) {
      return next(error);
    }
  });

  app.get("/admin", requireDashboard, (_req, res) => {
    res.set("Cache-Control", "no-store");
    res.type("html").send(renderAdminDashboard());
  });
  app.get("/admin/dashboard.css", requireDashboard, (_req, res) => {
    res.set("Cache-Control", "private, max-age=300");
    res.type("css").send(adminDashboardCss);
  });
  app.get("/admin/dashboard.js", requireDashboard, (_req, res) => {
    res.set("Cache-Control", "private, max-age=300");
    res.type("js").send(adminDashboardJs);
  });

  app.use((_req, res) => res.status(404).json({ error: "Not found" }));
  app.use((error, _req, res, _next) => {
    console.error(error);
    res.status(500).json({ error: "Internal server error" });
  });

  return app;
}
