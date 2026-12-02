import { uuidPattern } from "./elevenwardFeaturesValidation.js";

export const protocol = 1;
export const hashPattern = /^[a-f0-9]{64}$/;
export const regionPattern = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const kitPattern = /^[a-zA-Z0-9._-]{1,48}$/;

const modes = ["friendly", "quick", "ranked"];
const seats = ["home", "away"];
const ageBands = ["unknown", "under13", "13to17", "18plus"];
const userReportReasons = ["offensive_name", "cheating", "unsporting", "other"];
const endReasons = ["fulltime", "forfeit_home", "forfeit_away", "abandoned", "relay_lost", "no_start"];
const connectionKinds = ["connected", "away", "resumed", "timeout", "left", "loaded", "afk"];
const integrityFlagKinds = [
  "clock_rate", "clock_regression", "ball_speed", "ball_teleport", "score_without_goal",
  "score_regression", "event_gap", "event_conflict", "fulltime_mismatch", "observation_lost",
  "actor_speed", "actor_teleport", "kick_distance", "snapshot_rate"
];
const compatibilityPart = /^[a-zA-Z0-9._-]{1,64}$/;
const maxTelemetryMs = 7_200_000;
const maxResumeEpoch = 1_000_000;
export const maxReportBytes = 16_384;

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function fields(value, required, optional = []) {
  return object(value)
    && required.every((key) => Object.hasOwn(value, key))
    && Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
}

function integer(value, min, max) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

export function parseUuid(value) {
  return typeof value === "string" && uuidPattern.test(value) ? value.toLowerCase() : null;
}

export function parsePositiveInteger(value, max) {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,9}$/.test(value)) return null;
  const number = Number(value);
  return integer(number, 1, max) ? number : null;
}

export function parseLimit(query, fallback, max) {
  if (!fields(query, [], ["limit"])) return null;
  return query.limit === undefined ? fallback : parsePositiveInteger(query.limit, max);
}

export function parseCompatibility(value) {
  if (typeof value !== "string" || value.length > 262) return null;
  const parts = value.split("|");
  if (parts.length !== 5) return null;
  const [wireProtocol, simCompat, rulesHash, contentVersion, animTableHash] = parts;
  if (wireProtocol !== String(protocol) || !compatibilityPart.test(simCompat) ||
      !hashPattern.test(rulesHash) || !compatibilityPart.test(contentVersion) ||
      !hashPattern.test(animTableHash)) return null;
  return { rulesHash };
}

export function validateProfile(body) {
  return fields(body, ["ageBand"]) && ageBands.includes(body.ageBand) ? body.ageBand : null;
}

export function validateQueueTicket(body) {
  if (!fields(body, ["mode", "compat", "regionRtts"], ["inviteId"]) ||
      !modes.includes(body.mode) || !parseCompatibility(body.compat) || !object(body.regionRtts)) return null;
  const regionRtts = Object.entries(body.regionRtts);
  if (regionRtts.length < 1 || regionRtts.length > 8 ||
      !regionRtts.every(([region, rtt]) => regionPattern.test(region) && integer(rtt, 0, 10_000))) return null;
  const inviteId = parseUuid(body.inviteId);
  if (body.mode === "friendly" ? !inviteId : Object.hasOwn(body, "inviteId")) return null;
  return { mode: body.mode, compat: body.compat, regionRtts, inviteId };
}

export function validateInvite(body) {
  return fields(body, ["friendProfileId"]) ? parseUuid(body.friendProfileId) : null;
}

export function validateInviteResponse(body) {
  return fields(body, ["accept"]) && typeof body.accept === "boolean" ? body.accept : null;
}

function scoreAndHash(report) {
  return integer(report.homeScore, 0, 40) && integer(report.awayScore, 0, 40) &&
    typeof report.eventHash === "string" && hashPattern.test(report.eventHash);
}

function connectionLog(value) {
  return Array.isArray(value) && value.length <= 32 && value.every((entry, index) =>
    fields(entry, ["kind", "atMs"]) && connectionKinds.includes(entry.kind) &&
    integer(entry.atMs, value[index - 1]?.atMs ?? 0, maxTelemetryMs));
}

function integrityFlags(value) {
  return Array.isArray(value) && value.length <= integrityFlagKinds.length &&
    new Set(value).size === value.length && value.every((flag) => integrityFlagKinds.includes(flag));
}

function deviceSummary(value) {
  return fields(value, [], ["build", "performance", "thermal", "lowPower"]) &&
    (value.build === undefined || integer(value.build, 0, 2_147_483_647)) &&
    (value.performance === undefined || integer(value.performance, 0, 3)) &&
    (value.thermal === undefined || integer(value.thermal, 0, 3)) &&
    (value.lowPower === undefined || typeof value.lowPower === "boolean");
}

export function validateClientReport(body) {
  if (!fields(body, ["seat", "homeScore", "awayScore", "eventHash", "endReason"], ["connectionLog", "deviceSummary"]) ||
      !seats.includes(body.seat) || !scoreAndHash(body) || !endReasons.includes(body.endReason) ||
      (body.connectionLog !== undefined && !connectionLog(body.connectionLog)) ||
      (body.deviceSummary !== undefined && !deviceSummary(body.deviceSummary)) ||
      Buffer.byteLength(JSON.stringify(body), "utf8") > maxReportBytes) return null;
  return body;
}

export function validateRelayReport(body) {
  if (!fields(body, ["homeScore", "awayScore", "eventHash", "endReason", "connectionLog", "integrityFlags"], [
    "leaveKind", "unloadedSeat"
  ]) || !scoreAndHash(body) || !endReasons.includes(body.endReason) ||
      !fields(body.connectionLog, ["home", "away"]) ||
      !connectionLog(body.connectionLog.home) || !connectionLog(body.connectionLog.away) ||
      !integrityFlags(body.integrityFlags) ||
      (body.leaveKind !== undefined &&
        (!["left", "timeout", "afk"].includes(body.leaveKind) || !body.endReason.startsWith("forfeit_"))) ||
      (body.unloadedSeat !== undefined && (!seats.includes(body.unloadedSeat) || body.endReason !== "no_start")) ||
      Buffer.byteLength(JSON.stringify(body), "utf8") > maxReportBytes) return null;
  return body;
}

export function validateOpponentAction(body, isReport) {
  const required = isReport ? ["matchId", "reason"] : ["matchId"];
  if (!fields(body, required)) return null;
  const matchId = parseUuid(body.matchId);
  if (!matchId || (isReport && !userReportReasons.includes(body.reason))) return null;
  return { matchId, reason: body.reason };
}

function pairSeat(value) {
  if (!fields(value, ["pid", "jti"])) return null;
  const pid = parseUuid(value.pid);
  const jti = parseUuid(value.jti);
  return pid && jti ? { pid, jti } : null;
}

export function validatePairing(body) {
  if (!fields(body, ["a", "b", "mode", "region", "compat", "hostPid", "requestId"], ["inviteId"]) ||
      !modes.includes(body.mode) || typeof body.region !== "string" || !regionPattern.test(body.region) ||
      !parseCompatibility(body.compat)) return null;
  const a = pairSeat(body.a);
  const b = pairSeat(body.b);
  const hostPid = parseUuid(body.hostPid);
  const requestId = parseUuid(body.requestId);
  const inviteId = parseUuid(body.inviteId);
  if (!a || !b || a.pid === b.pid || a.jti === b.jti || !requestId || ![a.pid, b.pid].includes(hostPid) ||
      (body.mode === "friendly" ? !inviteId : Object.hasOwn(body, "inviteId"))) return null;
  return { a, b, mode: body.mode, region: body.region, compat: body.compat, inviteId, hostPid, requestId };
}

export function validateStarted(body) {
  return fields(body, ["hostSeat"]) && seats.includes(body.hostSeat) ? body.hostSeat : null;
}

export function validateCheckpoint(body) {
  return fields(body, ["eventSeq", "eventHash", "homeScore", "awayScore", "simTimeMs", "integrityFlags"], ["fullTime"]) &&
    integer(body.eventSeq, 0, 65_535) && scoreAndHash(body) &&
    integer(body.simTimeMs, 0, 0xffffffff) && integrityFlags(body.integrityFlags) &&
    (body.fullTime === undefined || typeof body.fullTime === "boolean") ? body : null;
}

export function validateRelayWrite(body, validatePayload) {
  if (!object(body)) return null;
  const { homeEpoch, awayEpoch, ...candidate } = body;
  if (!integer(homeEpoch, 0, maxResumeEpoch) || !integer(awayEpoch, 0, maxResumeEpoch)) return null;
  const payload = validatePayload(candidate);
  return payload ? { payload, epochs: { homeEpoch, awayEpoch } } : null;
}

export function validateResume(body) {
  if (!fields(body, ["seat", "pid", "epoch", "requestId"]) ||
      !seats.includes(body.seat) || !integer(body.epoch, 0, maxResumeEpoch - 1)) return null;
  const pid = parseUuid(body.pid);
  const requestId = parseUuid(body.requestId);
  return pid && requestId ? { seat: body.seat, pid, epoch: body.epoch, requestId } : null;
}

export function validateStaffReportQuery(query) {
  if (!fields(query, [], ["status", "limit"])) return null;
  const status = query.status ?? "open";
  const limit = query.limit === undefined ? 20 : parsePositiveInteger(query.limit, 100);
  return ["open", "actioned", "dismissed"].includes(status) && limit ? { status, limit } : null;
}

export function validateSanction(body) {
  if (!fields(body, ["reportedProfileId", "kind", "reason"], ["expiresInMs"]) ||
      !["ranked_ban", "online_ban", "name_reset"].includes(body.kind) ||
      ![...userReportReasons, "repeat_leaves", "policy_violation"].includes(body.reason) ||
      (body.expiresInMs != null && !integer(body.expiresInMs, 1, 365 * 86_400_000))) return null;
  const reportedProfileId = parseUuid(body.reportedProfileId);
  return reportedProfileId ? { ...body, reportedProfileId } : null;
}
