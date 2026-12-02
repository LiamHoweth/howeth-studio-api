import { createHash, timingSafeEqual } from "node:crypto";
import express from "express";
import { rateLimit } from "express-rate-limit";
import { createPvpConfig, createRelayHealthCheck } from "./elevenwardPvpConfig.js";
import {
  parseLimit,
  parsePositiveInteger,
  parseUuid,
  protocol,
  regionPattern,
  validateCheckpoint,
  validateClientReport,
  validateInvite,
  validateInviteResponse,
  validateOpponentAction,
  validatePairing,
  validateProfile,
  validateQueueTicket,
  validateRelayReport,
  validateRelayWrite,
  validateResume,
  validateSanction,
  validateStaffReportQuery,
  validateStarted
} from "./elevenwardPvpValidation.js";
import { createPvpTicketSigner, ticketLifetimeSeconds } from "./pvpTickets.js";

function noStore(_req, res, next) {
  res.set("Cache-Control", "no-store");
  next();
}

function error(res, status, code, extra = {}) {
  return res.status(status).json({ error: code, ...extra });
}

function invalid(res) {
  return error(res, 400, "invalid_pvp_request");
}

function sendResult(res, { status, ...body }) {
  if (status === 204) return res.status(204).end();
  return res.status(status).json(body);
}

function unavailable(res) {
  return error(res, 503, "pvp_unavailable");
}

function requestFailed(errorValue, _req, res, _next) {
  if (errorValue instanceof URIError && errorValue.status === 400) return invalid(res);
  console.error("Elevenward PvP request failed");
  return unavailable(res);
}

export function pvpJsonError(errorValue, _req, res, next) {
  res.set("Cache-Control", "no-store");
  if (errorValue?.type === "entity.too.large") return error(res, 413, "pvp_payload_too_large");
  if (errorValue?.status === 415) return error(res, 415, "unsupported_pvp_encoding");
  if (errorValue?.status === 400) return invalid(res);
  return requestFailed(errorValue, _req, res, next);
}

function limiter(limit, keyGenerator, identifier, windowMs = 15 * 60_000) {
  return rateLimit({
    windowMs,
    limit,
    keyGenerator,
    identifier,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (req, res) => error(res, 429, "rate_limited", {
      retryInMs: Math.max(0, req.rateLimit.resetTime.getTime() - Date.now())
    })
  });
}

function accountLimiter(limit, identifier) {
  return limiter(limit, (req) => req.elevenwardAccount.id, identifier);
}

function requireBuild(config) {
  return (req, res, next) => {
    const header = req.get("x-elevenward-client");
    const match = header?.match(/^unity; version=[0-9]{1,10}\.[0-9]{1,10}\.[0-9]{1,10}; build=(0|[1-9][0-9]{0,9}); platform=(?:ios|macos|other)$/);
    const build = header === undefined || match?.[1] === "0" ? 0 : parsePositiveInteger(match?.[1], 2_147_483_647);
    if (build === null || build < config.minBuild) return error(res, 426, "update_required", { minBuild: config.minBuild });
    return next();
  };
}

function requireRelay(token) {
  const expected = token ? createHash("sha256").update(token).digest() : null;
  return (req, res, next) => {
    const authorization = req.get("authorization");
    if (!expected || !authorization?.startsWith("Bearer ") || authorization.length > 207) {
      return error(res, 401, "unauthorized");
    }
    const presented = createHash("sha256").update(authorization.slice(7)).digest();
    return timingSafeEqual(expected, presented) ? next() : error(res, 401, "unauthorized");
  };
}

function queueCandidates(regions, suppliedRtts) {
  return suppliedRtts
    .filter(([region]) => regions.has(region))
    .sort(([idA, rttA], [idB, rttB]) => rttA - rttB || idA.localeCompare(idB))
    .map(([region]) => regions.get(region));
}

function accountId(req) {
  return req.elevenwardAccount.id;
}

export function createElevenwardPvpRouters({ database, env, relayFetch }) {
  const signTicket = createPvpTicketSigner(env.ELEVENWARD_PVP_TICKET_PRIVATE_KEY);
  const config = createPvpConfig(env, signTicket);
  const checkRelay = createRelayHealthCheck(relayFetch);
  const buildGate = requireBuild(config);

  function mountAccount(parent, requireAccount) {
    const router = express.Router();
    router.use(noStore, requireAccount);

    const readLimit = accountLimiter(300, "pvp-read");
    const profileLimit = accountLimiter(20, "pvp-profile");
    const ticketLimit = accountLimiter(30, "pvp-tickets");
    const inviteLimit = accountLimiter(20, "pvp-invites");
    const safetyLimit = accountLimiter(10, "pvp-safety");
    const resultLimit = accountLimiter(10, "pvp-client-results");

    router.get("/status", readLimit, buildGate, async (req, res) => {
      const { status, ...player } = await database.status(accountId(req));
      if (status !== 200) return sendResult(res, { status, ...player });
      return res.json({
        ...player,
        protocol,
        mode: player.season ? config.mode : "off",
        minBuild: config.minBuild,
        regions: [...config.regions.values()]
      });
    });

    router.put("/profile", profileLimit, async (req, res) => {
      const ageBand = validateProfile(req.body);
      if (!ageBand) return invalid(res);
      return sendResult(res, await database.setProfile(accountId(req), ageBand));
    });

    router.post("/queue-tickets", ticketLimit, buildGate, async (req, res) => {
      const input = validateQueueTicket(req.body);
      if (!input) return invalid(res);
      if (!config.permits(input.mode)) return unavailable(res);

      const regions = queueCandidates(config.regions, input.regionRtts);
      if (!regions.length) return unavailable(res);

      let busy = false;
      for (const region of regions) {
        const context = await database.queueContext({
          accountId: accountId(req),
          mode: input.mode,
          region: region.id,
          compat: input.compat,
          inviteId: input.inviteId,
          maximumMatches: config.maximumMatches
        });
        if (context.status !== 200) return sendResult(res, context);
        const relayLoad = await checkRelay(region);
        if (relayLoad === null) continue;
        if (relayLoad >= config.maximumMatches) {
          busy = true;
          continue;
        }

        const ticket = await signTicket(region.id, {
          pid: context.pid,
          dn: context.dn,
          generated: context.generated ?? context.dn,
          generatedOnly: context.ageBand === "under13",
          kit: context.kit ?? config.defaultKit,
          mmr: context.mmr,
          mode: input.mode,
          compat: input.compat,
          ...(input.inviteId ? { inv: input.inviteId } : {}),
          blk: context.blk,
          recent: context.recent,
          flagged: context.flagged === true
        });
        if (!ticket) return unavailable(res);
        return res.json({ ticket, relayUrl: region.relayUrl, region: region.id, expiresInMs: ticketLifetimeSeconds * 1000 });
      }

      return busy ? error(res, 503, "pvp_busy") : unavailable(res);
    });

    router.post("/invites", inviteLimit, buildGate, async (req, res) => {
      const friendProfileId = validateInvite(req.body);
      if (!friendProfileId) return invalid(res);
      if (!config.permits("friendly")) return unavailable(res);
      return sendResult(res, await database.createInvite(accountId(req), friendProfileId));
    });

    router.get("/invites", readLimit, async (req, res) => {
      return sendResult(res, await database.listInvites(accountId(req)));
    });

    router.post("/invites/:id/respond", inviteLimit, async (req, res) => {
      const id = parseUuid(req.params.id);
      const accept = validateInviteResponse(req.body);
      if (!id || accept === null) return invalid(res);
      if (accept && !config.permits("friendly")) return unavailable(res);
      return sendResult(res, await database.respondInvite(accountId(req), id, accept));
    });

    router.delete("/invites/:id", inviteLimit, async (req, res) => {
      const id = parseUuid(req.params.id);
      if (!id) return invalid(res);
      return sendResult(res, await database.cancelInvite(accountId(req), id));
    });

    router.post("/matches/:id/reports", resultLimit, async (req, res) => {
      const matchId = parseUuid(req.params.id);
      const report = validateClientReport(req.body);
      if (!matchId || !report || req.get("idempotency-key") !== `${matchId}:${report.seat}`) return invalid(res);
      return sendResult(res, await database.submitClientReport({ accountId: accountId(req), matchId, report }));
    });

    router.get("/matches/:id", readLimit, async (req, res) => {
      const id = parseUuid(req.params.id);
      if (!id) return invalid(res);
      const result = await database.getMatch(accountId(req), id);
      return result.status === 200 ? res.json(result.match) : sendResult(res, result);
    });

    router.get("/history", readLimit, async (req, res) => {
      const limit = parseLimit(req.query, 20, 100);
      if (!limit) return invalid(res);
      return sendResult(res, await database.history(accountId(req), limit));
    });

    router.post("/reports", safetyLimit, async (req, res) => {
      const input = validateOpponentAction(req.body, true);
      if (!input) return invalid(res);
      return sendResult(res, await database.reportOpponent(accountId(req), input.matchId, input.reason));
    });

    router.post("/blocks", safetyLimit, async (req, res) => {
      const input = validateOpponentAction(req.body, false);
      if (!input) return invalid(res);
      return sendResult(res, await database.blockOpponent(accountId(req), input.matchId));
    });

    router.use(requestFailed);
    parent.use("/pvp", router);
  }

  function mountStaff(parent, requireStaff, auditStaff) {
    const router = express.Router();
    router.use(noStore, requireStaff);

    router.get("/overview", async (req, res) => {
      await auditStaff(req, "pvp_overview_read", "overview");
      return sendResult(res, await database.staffOverview());
    });

    router.get("/reports", async (req, res) => {
      const query = validateStaffReportQuery(req.query);
      if (!query) return invalid(res);
      await auditStaff(req, "pvp_reports_read", "reports", { status: query.status });
      return sendResult(res, await database.staffReports(query));
    });

    router.post("/sanctions", async (req, res) => {
      const sanction = validateSanction(req.body);
      if (!sanction) return invalid(res);
      await auditStaff(req, "pvp_sanction_requested", "sanctions", { kind: sanction.kind });
      const result = await database.createSanction({ ...sanction, actorHash: req.elevenwardStaffActorHash });
      if (result.status === 201) {
        await auditStaff(req, "pvp_sanction_created", result.sanctionId, { kind: sanction.kind })
          .catch(() => console.error("Elevenward PvP sanction readback audit failed"));
      }
      return sendResult(res, result);
    });

    router.use(requestFailed);
    parent.use("/admin/pvp", router);
  }

  const internal = express.Router();
  const relayLimit = Math.max(2400, config.maximumMatches * 24);
  internal.use(noStore, requireRelay(config.relayToken), limiter(relayLimit, () => "relay", "pvp-relay", 60_000));

  internal.get("/relay-config", async (req, res) => {
    const { region } = req.query;
    if (Object.keys(req.query).length !== 1 || typeof region !== "string" || !regionPattern.test(region)) {
      return invalid(res);
    }
    const { status, season, rulesHash, activeMatches, ...extra } = await database.relayConfig();
    if (status !== 200) return sendResult(res, { status, ...extra });
    return res.json({
      mode: season && config.regions.has(region) ? config.mode : "off",
      maxMatches: config.maximumMatches,
      season,
      rulesHash,
      activeMatches,
      minBuild: config.minBuild
    });
  });

  internal.post("/matches", async (req, res) => {
    const input = validatePairing(req.body);
    if (!input) return invalid(res);
    if (!config.permits(input.mode) || !config.regions.has(input.region)) return unavailable(res);
    return sendResult(res, await database.createMatch({ ...input, maximumMatches: config.maximumMatches }));
  });

  internal.get("/matches/:id/relay-state", async (req, res) => {
    const id = parseUuid(req.params.id);
    if (!id) return invalid(res);
    const { status, matchStatus, ...result } = await database.recoverMatch(id);
    return status === 200 ? res.json({ ...result, status: matchStatus }) : sendResult(res, { status, ...result });
  });

  internal.post("/matches/:id/started", async (req, res) => {
    const id = parseUuid(req.params.id);
    const input = validateRelayWrite(req.body, validateStarted);
    if (!id || !input) return invalid(res);
    const result = await database.startMatch(id, input.payload, input.epochs);
    return result.status === 200 ? res.status(204).end() : sendResult(res, result);
  });

  internal.post("/matches/:id/checkpoint", async (req, res) => {
    const id = parseUuid(req.params.id);
    const input = validateRelayWrite(req.body, validateCheckpoint);
    if (!id || !input) return invalid(res);
    return sendResult(res, await database.checkpointMatch(id, input.payload, input.epochs));
  });

  internal.post("/matches/:id/relay-resume", async (req, res) => {
    const id = parseUuid(req.params.id);
    const input = validateResume(req.body);
    if (!id || !input) return invalid(res);
    return sendResult(res, await database.resumeMatch(id, input));
  });

  internal.post("/matches/:id/relay-report", async (req, res) => {
    const id = parseUuid(req.params.id);
    const input = validateRelayWrite(req.body, validateRelayReport);
    if (!id || !input) return invalid(res);
    return sendResult(res, await database.submitRelayReport(id, input.payload, input.epochs));
  });

  internal.use(requestFailed);
  return { mountAccount, mountStaff, internal };
}
