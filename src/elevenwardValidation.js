import { createHash } from "node:crypto";
import { validateCareerFeatures, modernRoleContribution, PLAYED_MATCH_MAX_GOALS } from "./elevenwardDurableValidation.js";
import {
  MODERN_RULES_VERSIONS,
  PLAYED_MATCH_RULES_VERSIONS,
  careerIdentifier,
  knownRulesVersion,
  rankedCareerAllowed
} from "./elevenwardRules.js";

export const ELEVENWARD_POSITIONS = new Set(["striker", "winger", "midfielder", "defender"]);
export const ELEVENWARD_DIFFICULTIES = new Set(["story", "balanced", "elite"]);
export const ELEVENWARD_ENTITLEMENTS = new Set([
  "extra_career_slots",
  "supporter_pack",
  "vip_starter_pack",
  "double_development",
  "double_money",
  "all_access"
]);
export const ELEVENWARD_LOCALES = ["en", "es", "pt-BR", "fr"];

export const ELEVENWARD_PRODUCTS = new Map([
  ["extra_career_slots", "com.howethstudio.elevenward.extra_slots"],
  ["supporter_pack", "com.howethstudio.elevenward.supporter_pack"],
  ["vip_starter_pack", "com.howethstudio.elevenward.vip"],
  ["double_development", "com.howethstudio.elevenward.double_development"],
  ["double_money", "com.howethstudio.elevenward.double_money"],
  ["all_access", "com.howethstudio.elevenward.all_access"]
]);

const ELEVENWARD_BOOST_IDS = new Set(["vip", "doubleDevelopment", "doubleMoney", "allAccess"]);
const ELEVENWARD_ATTRIBUTES = new Set([
  "pace", "technique", "passing", "finishing", "defending", "strength", "stamina", "composure"
]);

const ANALYTICS_EVENTS = {
  app_started: [],
  career_started: ["position", "difficulty"],
  week_completed: ["position", "difficulty", "season", "week", "result"],
  season_completed: ["position", "difficulty", "season", "placement"],
  career_retired: ["position", "difficulty", "seasons", "legacyScore"],
  purchase_screen_opened: ["product"],
  entitlement_restored: ["product"],
  client_error: ["area", "category", "code"]
};
const FUNNEL_MODES = new Set(["exhibition", "whole", "moments", "introduction", "daily", "practice", "franchise"]);
const FUNNEL_COHORTS = new Set(["new_player", "imported_player", "existing_player"]);
const RETURN_DAYS = new Set([1, 7, 30]);
const FUNNEL_ANALYTICS_FIELDS = {
  first_goal_scored: { mode: (value) => FUNNEL_MODES.has(value) },
  first_match_completed: { mode: (value) => value !== "introduction" && FUNNEL_MODES.has(value) },
  first_week_completed: {},
  session_observed: {
    cohort: (value) => FUNNEL_COHORTS.has(value),
    days_since_cohort: (value) => int(value, 0, 30) !== null
  },
  retention_observed: {
    cohort: (value) => FUNNEL_COHORTS.has(value),
    day: (value) => RETURN_DAYS.has(value)
  }
};

function object(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cleanText(value, min = 1, max = 100) {
  if (typeof value !== "string") return null;
  const result = value.trim().replace(/[\u0000-\u001f\u007f]/g, "");
  return result.length >= min && result.length <= max ? result : null;
}

function int(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max ? value : null;
}

function uuid(value) {
  const result = cleanText(value, 36, 36);
  return result && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(result)
    ? result.toLowerCase()
    : null;
}

function iso(value, { futureMinutes = 1440, pastDays = 36500 } = {}) {
  if (typeof value !== "string") return null;
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return null;
  const now = Date.now();
  if (parsed.getTime() > now + futureMinutes * 60_000 || parsed.getTime() < now - pastDays * 86_400_000) return null;
  return parsed.toISOString();
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!object(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]));
}

export function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

export function sha256(value) {
  return createHash("sha256").update(typeof value === "string" || Buffer.isBuffer(value) ? value : canonicalJson(value)).digest("hex");
}

export function validateSyncRequest(slotParam, body) {
  if (!object(body) || !object(body.snapshot)) return null;
  if (body.publishLeaderboard != null && typeof body.publishLeaderboard !== "boolean") return null;
  const slotIndex = int(Number(slotParam), 0, 4);
  const baseRevision = int(body.baseRevision, 0, Number.MAX_SAFE_INTEGER);
  const idempotencyKey = uuid(body.idempotencyKey);
  const snapshot = body.snapshot;
  // Flutter writes `id`, the Unity core writes `careerId`; both must be canonical
  // UUIDs (a Unity "career-<hex>" career is re-identified on the device first).
  const careerId = careerIdentifier(snapshot.careerId ?? snapshot.id);
  const schemaVersion = int(snapshot.schemaVersion, 1, 1000);
  // Only reviewed, executable rules IDs; never a free-form label.
  const rulesVersion = knownRulesVersion(snapshot.rulesVersion);
  const contentVersion = cleanText(snapshot.contentVersion, 1, 64);
  const position = cleanText(snapshot?.player?.position, 1, 32)?.toLowerCase();
  const rawDifficulty = cleanText(snapshot.difficulty, 1, 32)?.toLowerCase();
  // Preserve the signed/canonical snapshot exactly; normalize only the indexed
  // API partition to match the native client's durable enum names.
  const difficulty = { professional: "balanced", worldclass: "elite" }[rawDifficulty] ?? rawDifficulty;
  const seed = int(snapshot.seed, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  const revision = int(snapshot.revision, 0, Number.MAX_SAFE_INTEGER);
  const updatedAt = iso(snapshot.updatedAt);
  if (slotIndex == null || baseRevision == null || !idempotencyKey || !careerId || schemaVersion == null ||
      !rulesVersion || !contentVersion || !ELEVENWARD_POSITIONS.has(position) ||
      !ELEVENWARD_DIFFICULTIES.has(difficulty) || seed == null || revision == null || !updatedAt) return null;
  if (!validateCareerFeatures(snapshot)) return null;
  const encoded = canonicalJson(snapshot);
  if (Buffer.byteLength(encoded, "utf8") > 5_000_000) return null;
  return {
    slotIndex, baseRevision, idempotencyKey, snapshot, careerId, schemaVersion,
    rulesVersion, contentVersion, position, difficulty, seed, updatedAt,
    publishLeaderboard: body.publishLeaderboard === true,
    checksum: sha256(encoded),
    requestHash: sha256(body.publishLeaderboard == null
      ? { slotIndex, baseRevision, snapshot }
      : { slotIndex, baseRevision, snapshot, publishLeaderboard: body.publishLeaderboard })
  };
}

export function validateConflictResolution(body) {
  if (!object(body) || !["local", "remote"].includes(body.choice) ||
      (body.publishLeaderboard != null && typeof body.publishLeaderboard !== "boolean")) return null;
  const hasLocalSnapshot = Object.hasOwn(body, "localSnapshot");
  if (hasLocalSnapshot && (body.choice !== "local" || !object(body.localSnapshot))) return null;
  const expectedRemoteRevision = body.expectedRemoteRevision == null ? null
    : int(body.expectedRemoteRevision, 0, Number.MAX_SAFE_INTEGER);
  if ((body.expectedRemoteRevision != null && expectedRemoteRevision == null) ||
      (hasLocalSnapshot && expectedRemoteRevision == null)) return null;
  return { choice: body.choice, publishLeaderboard: body.publishLeaderboard === true,
    ...(hasLocalSnapshot ? { localSnapshot: body.localSnapshot } : {}), expectedRemoteRevision };
}

const OVERALL_WEIGHTS = {
  striker: { finishing: .27, composure: .18, technique: .16, pace: .14, strength: .09, stamina: .07, passing: .06, defending: .03 },
  winger: { pace: .23, technique: .22, passing: .16, composure: .11, finishing: .11, stamina: .09, strength: .05, defending: .03 },
  midfielder: { passing: .23, technique: .20, stamina: .15, composure: .13, defending: .10, pace: .08, strength: .07, finishing: .04 },
  defender: { defending: .27, strength: .19, composure: .15, passing: .11, pace: .10, stamina: .09, technique: .06, finishing: .03 }
};

// Career goal and assist totals: simulated weeks score at most 8 per match, a
// played week at most PLAYED_MATCH_MAX_GOALS.
function careerCountCeiling(rulesVersion) {
  return PLAYED_MATCH_RULES_VERSIONS.has(rulesVersion) ? 800 * PLAYED_MATCH_MAX_GOALS : 5000;
}

// Read only bounded career aggregates from the saved snapshot. The server never
// uses a separately supplied leaderboard score or a player's free-text name.
// The score is C# CareerLifecycle.CalculateLegacyVerdict / Dart
// calculateLegacyVerdict: integer contributions summed first, then the average
// rating and the role contributions, rounded once.
export function leaderboardSubmissionFromSync(sync) {
  const snapshot = sync.snapshot;
  const player = snapshot.player;
  const history = snapshot.seasonHistory;
  if (!object(player) || !object(player.attributes) || !Array.isArray(history) || history.length > 20) return null;
  const countCeiling = careerCountCeiling(sync.rulesVersion);
  const appearances = int(player.appearances, 0, 800);
  const goals = int(player.goals, 0, countCeiling);
  const assists = int(player.assists, 0, countCeiling);
  const reputation = int(player.reputation, 0, 100);
  if ([appearances, goals, assists, reputation].some((value) => value == null)) return null;
  let weightedOverall = 0;
  for (const [attribute, weight] of Object.entries(OVERALL_WEIGHTS[sync.position])) {
    const value = int(player.attributes[attribute], 1, 99);
    if (value == null) return null;
    weightedOverall += value * weight;
  }
  let trophies = 0;
  let ratings = 0;
  for (const season of history) {
    if (!object(season) || !Array.isArray(season.trophies) || season.trophies.length > 10 ||
        typeof season.averageRating !== "number" || !Number.isFinite(season.averageRating) ||
        season.averageRating < 0 || season.averageRating > 10) return null;
    trophies += season.trophies.length;
    ratings += season.averageRating;
  }
  const averageRating = history.length ? ratings / history.length : 0;
  const currentSeason = snapshot.season == null ? history.length + 1 : int(snapshot.season, 1, 21);
  if (currentSeason == null) return null;
  const seasons = Math.min(20, Math.max(1, history.length, currentSeason));
  if (!validateCareerFeatures(snapshot)) return null;
  const modern = MODERN_RULES_VERSIONS.has(sync.rulesVersion);
  const weights = modern ? { striker: [12, 8], winger: [8, 12], midfielder: [5, 12], defender: [5, 6] }[sync.position] : [12, 8];
  const legacyScore = Math.round(
    appearances * 4 + goals * weights[0] + assists * weights[1] + trophies * 180 +
    reputation * 9 + Math.round(weightedOverall) * 5 + averageRating * 75 +
    (modern ? modernRoleContribution(sync.position, snapshot.roleStats) : 0)
  );
  const submission = validateLeaderboardSubmission({
    careerId: sync.careerId,
    position: sync.position,
    difficulty: sync.difficulty,
    rulesVersion: sync.rulesVersion,
    aggregateMetrics: { seasons, matches: appearances, legacyScore, goals, assists, trophies },
    validationEvidence: {
      seed: sync.seed,
      finalRevision: Math.max(1, snapshot.revision),
      snapshotChecksum: sync.checksum,
      boostIdsUsed: snapshot.boostIdsUsed ?? [],
      developmentProgress: snapshot.developmentProgress ?? {}
    }
  });
  return submission && !leaderboardRejection(submission)
    ? { ...submission, aggregateMetrics: { ...submission.aggregateMetrics, ...(modern ? snapshot.roleStats ?? {} : {}) } }
    : null;
}

/**
 * Simulation-only public boards: the scored submission for a career only when the career may
 * be ranked (simulation-only rules and no played week), otherwise null.
 */
export function rankedSubmissionFromSync(sync) {
  if (!sync || !rankedCareerAllowed(sync.rulesVersion, sync.snapshot)) return null;
  return leaderboardSubmissionFromSync(sync);
}

export function validateLeaderboardSubmission(body) {
  if (!object(body) || !object(body.aggregateMetrics) || !object(body.validationEvidence)) return null;
  const careerId = careerIdentifier(body.careerId);
  const position = cleanText(body.position, 1, 32)?.toLowerCase();
  const difficulty = cleanText(body.difficulty, 1, 32)?.toLowerCase();
  const rulesVersion = knownRulesVersion(body.rulesVersion);
  const countCeiling = careerCountCeiling(rulesVersion);
  const seasons = int(body.aggregateMetrics.seasons, 1, 20);
  const matches = int(body.aggregateMetrics.matches, 0, 800);
  const legacyScore = int(body.aggregateMetrics.legacyScore, 0, 10_000_000);
  const goals = int(body.aggregateMetrics.goals ?? 0, 0, countCeiling);
  const assists = int(body.aggregateMetrics.assists ?? 0, 0, countCeiling);
  const trophies = int(body.aggregateMetrics.trophies ?? 0, 0, 200);
  const evidenceSeed = int(body.validationEvidence.seed, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  const finalRevision = int(body.validationEvidence.finalRevision, 1, Number.MAX_SAFE_INTEGER);
  const checksum = cleanText(body.validationEvidence.snapshotChecksum, 64, 64);
  const rawBoostIds = body.validationEvidence.boostIdsUsed ?? [];
  const rawDevelopmentProgress = body.validationEvidence.developmentProgress ?? {};
  if (!careerId || !ELEVENWARD_POSITIONS.has(position) || !ELEVENWARD_DIFFICULTIES.has(difficulty) ||
      !rulesVersion || seasons == null || matches == null || legacyScore == null || goals == null ||
      assists == null || trophies == null || evidenceSeed == null || finalRevision == null ||
      !checksum || !/^[a-f0-9]{64}$/.test(checksum)) return null;
  if (!Array.isArray(rawBoostIds) || rawBoostIds.length > 3 || !object(rawDevelopmentProgress)) return null;
  const boostIdsUsed = rawBoostIds.map((value) => cleanText(value, 1, 32));
  if (boostIdsUsed.some((value) => !value || !ELEVENWARD_BOOST_IDS.has(value)) ||
      new Set(boostIdsUsed).size !== boostIdsUsed.length ||
      (boostIdsUsed.includes("allAccess") && boostIdsUsed.length !== 1)) return null;
  const progressEntries = Object.entries(rawDevelopmentProgress);
  if (progressEntries.length > ELEVENWARD_ATTRIBUTES.size) return null;
  const developmentProgress = {};
  for (const [attribute, value] of progressEntries) {
    if (!ELEVENWARD_ATTRIBUTES.has(attribute) || typeof value !== "number" ||
        !Number.isFinite(value) || value < 0 || value >= 1) return null;
    developmentProgress[attribute] = value;
  }
  return {
    careerId, position, difficulty, rulesVersion, seasons, matches, legacyScore,
    aggregateMetrics: { seasons, matches, legacyScore, goals, assists, trophies },
    validationEvidence: {
      seed: evidenceSeed,
      finalRevision,
      snapshotChecksum: checksum,
      boostIdsUsed,
      developmentProgress
    }
  };
}

function leaderboardBoostCeiling(boostIdsUsed) {
  if (boostIdsUsed.includes("allAccess")) return 3;
  const vip = boostIdsUsed.includes("vip") ? 1.5 : 1;
  const development = vip * (boostIdsUsed.includes("doubleDevelopment") ? 2 : 1);
  const money = vip * (boostIdsUsed.includes("doubleMoney") ? 2 : 1);
  return Math.max(development, money);
}

export function leaderboardRejection(submission) {
  // Played weeks record the user's own line; their per-match
  // ceilings are the reviewed transport bounds, not the simulation's.
  const played = PLAYED_MATCH_RULES_VERSIONS.has(submission.rulesVersion);
  const perMatchCount = played ? PLAYED_MATCH_MAX_GOALS : 8;
  if (submission.matches > submission.seasons * 60) return "matches_exceed_calendar";
  if (submission.aggregateMetrics.goals > submission.matches * perMatchCount) return "goals_exceed_match_bound";
  if (submission.aggregateMetrics.assists > submission.matches * perMatchCount) return "assists_exceed_match_bound";
  if (submission.aggregateMetrics.trophies > submission.seasons * 5) return "trophies_exceed_season_bound";
  const baseScoreCeiling = 5000 + submission.matches * (played ? 3000 : 750) + submission.aggregateMetrics.trophies * 10_000;
  const scoreCeiling = Math.round(
    baseScoreCeiling * leaderboardBoostCeiling(submission.validationEvidence.boostIdsUsed)
  );
  if (submission.legacyScore > scoreCeiling) return "legacy_score_implausible";
  return null;
}

export function validateLeaderboardQuery(query) {
  const position = cleanText(query.position, 1, 32)?.toLowerCase();
  const difficulty = cleanText(query.difficulty, 1, 32)?.toLowerCase();
  const rulesVersion = knownRulesVersion(query.rulesVersion);
  const limit = query.limit == null ? 100 : int(Number(query.limit), 1, 100);
  return ELEVENWARD_POSITIONS.has(position) && ELEVENWARD_DIFFICULTIES.has(difficulty) && rulesVersion && limit
    ? { position, difficulty, rulesVersion, limit }
    : null;
}

export function validateConsent(body) {
  if (!object(body)) return null;
  const state = cleanText(body.state, 1, 16);
  const policyVersion = cleanText(body.policyVersion, 1, 32);
  return ["granted", "denied"].includes(state) && policyVersion ? { state, policyVersion } : null;
}

export function isFunnelAnalyticsEvent(name) {
  return Object.hasOwn(FUNNEL_ANALYTICS_FIELDS, name);
}

function validateFunnelProperties(source, eventName) {
  if (!object(source)) return null;
  const fields = Object.entries(FUNNEL_ANALYTICS_FIELDS[eventName]);
  if (Object.keys(source).length !== fields.length) return null;
  return fields.every(([key, valid]) => Object.hasOwn(source, key) && valid(source[key])) ? source : null;
}

export function validateAnalytics(body, { includeFunnel = false } = {}) {
  if (!object(body) || !Array.isArray(body.events) || body.events.length < 1 || body.events.length > 50) return null;
  const events = [];
  for (const raw of body.events) {
    if (!object(raw)) return null;
    const eventId = uuid(raw.eventId);
    const eventName = cleanText(raw.eventName, 1, 48);
    const occurredAt = iso(raw.occurredAt, { futureMinutes: 10, pastDays: 90 });
    if (!eventId || !eventName || !occurredAt) return null;
    if (isFunnelAnalyticsEvent(eventName)) {
      if (!includeFunnel || raw.eventName !== eventName || Object.keys(body).length !== 1 ||
          Object.keys(raw).length !== 4 || !Object.hasOwn(raw, "properties")) return null;
      const properties = validateFunnelProperties(raw.properties, eventName);
      if (!properties) return null;
      events.push({ eventId, eventName, occurredAt, properties });
      continue;
    }
    if (!Object.hasOwn(ANALYTICS_EVENTS, eventName)) return null;
    const allowed = ANALYTICS_EVENTS[eventName];
    const source = object(raw.properties) ? raw.properties : {};
    if (Object.keys(source).some((key) => !allowed.includes(key))) return null;
    const properties = {};
    for (const key of allowed) {
      const value = source[key];
      if (typeof value === "string") {
        const cleaned = cleanText(value, 1, 64);
        if (!cleaned) return null;
        properties[key] = cleaned;
      } else if (Number.isInteger(value) && value >= 0 && value <= 10_000_000) {
        properties[key] = value;
      } else {
        return null;
      }
    }
    events.push({ eventId, eventName, occurredAt, properties });
  }
  return events;
}

function translated(record) {
  return object(record?.text) && ELEVENWARD_LOCALES.every((locale) => cleanText(record.text[locale], 1, 4000));
}

function translatedField(value) {
  return object(value) && ELEVENWARD_LOCALES.every((locale) => cleanText(value[locale], 1, 4000));
}

function semver(value) {
  const cleaned = cleanText(value, 1, 32);
  const match = cleaned?.match(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:[-+][0-9A-Za-z.-]+)?$/);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function compareVersion(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}

export function validateContentBundle(body) {
  if (!object(body) || !object(body.metadata)) return { valid: false, errors: ["Bundle metadata is required."] };
  const releaseVersion = cleanText(body.metadata.releaseVersion, 1, 64);
  const minClientVersion = cleanText(body.metadata.minClientVersion, 1, 32);
  const maxClientVersion = body.metadata.maxClientVersion == null ? null : cleanText(body.metadata.maxClientVersion, 1, 32);
  const expanded = ["2026.4", "2026.5"].includes(body.metadata.rulesVersion);
  const collections = [
    ["clubs", expanded ? 520 : 120], ["nationalTeams", expanded ? 48 : 24], ["matchSituations", 160],
    ["events", body.metadata.rulesVersion === "2026.5" ? 104 : body.metadata.rulesVersion === "2026.4" ? 100 : 200], ["lifestyleItems", 120]
  ];
  const errors = [];
  const releaseSemver = semver(releaseVersion);
  const minimumSemver = semver(minClientVersion);
  const maximumSemver = maxClientVersion == null ? null : semver(maxClientVersion);
  if (!releaseSemver || !minimumSemver || (maxClientVersion != null && !maximumSemver)) {
    errors.push("Release and compatible client versions must use semantic versions.");
  } else if (maximumSemver && compareVersion(minimumSemver, maximumSemver) > 0) {
    errors.push("Minimum client version cannot exceed maximum client version.");
  }
  if (body.metadata.rulesVersion === "2026.5" && minimumSemver && compareVersion(minimumSemver, [1, 1, 0]) < 0) {
    errors.push("2026.5 content requires client version 1.1.0 or later.");
  }
  if (!["2026.2", "2026.3", "2026.4", "2026.5"].includes(body.metadata.rulesVersion)) {
    errors.push("Content must target an executable 2026.2 through 2026.5 rules version.");
  }
  const ids = new Set();
  for (const [key, exact] of collections) {
    const rows = body[key];
    if (!Array.isArray(rows) || rows.length !== exact) {
      errors.push(`${key} must contain exactly ${exact} records.`);
      continue;
    }
    for (const row of rows) {
      const id = cleanText(row?.id, 1, 100);
      if (!id) errors.push(`${key} contains a missing or invalid id.`);
      else if (ids.has(id)) errors.push(`Duplicate id: ${id}.`);
      else ids.add(id);
      if (!translated(row)) errors.push(`${key}/${id ?? "unknown"} is missing a launch locale.`);
    }
  }

  const clubIds = new Set(Array.isArray(body.clubs) ? body.clubs.map((club) => club?.id).filter(Boolean) : []);
  const nationalIds = new Set(Array.isArray(body.nationalTeams) ? body.nationalTeams.map((team) => team?.id).filter(Boolean) : []);
  const positionCounts = new Map(ELEVENWARD_POSITIONS.values().map((position) => [position, 0]));
  for (const situation of Array.isArray(body.matchSituations) ? body.matchSituations : []) {
    if (!ELEVENWARD_POSITIONS.has(situation?.position)) errors.push(`Match situation ${situation?.id ?? "unknown"} has an invalid position.`);
    else positionCounts.set(situation.position, positionCounts.get(situation.position) + 1);
    if (!translatedField(situation?.prompt)) errors.push(`Match situation ${situation?.id ?? "unknown"} has an incomplete prompt.`);
    if (!int(situation?.minuteFrom, 1, 90) || !int(situation?.minuteTo, 1, 90) || situation.minuteFrom > situation.minuteTo) {
      errors.push(`Match situation ${situation?.id ?? "unknown"} has an impossible minute range.`);
    }
    if (!Array.isArray(situation?.options) || situation.options.length !== 3 ||
        new Set(situation.options?.map((option) => option?.approach)).size !== 3) {
      errors.push(`Match situation ${situation?.id ?? "unknown"} must have safe, balanced, and bold options.`);
    } else {
      for (const option of situation.options) {
        if (!["safe", "balanced", "bold"].includes(option?.approach) || !translatedField(option?.title)) {
          errors.push(`Match situation ${situation.id} has an invalid or untranslated option.`);
        }
      }
    }
  }
  for (const [position, count] of positionCounts) {
    if (count !== 40) errors.push(`Position ${position} must have exactly 40 match situations.`);
  }

  const eventCategories = new Set(["manager", "teammate", "agent", "sponsor", "press", "family", "reputation", "wellness", "community", "contract"]);
  for (const event of Array.isArray(body.events) ? body.events : []) {
    if (!eventCategories.has(event?.category) || !translatedField(event?.title) || !translatedField(event?.body)) {
      errors.push(`Event ${event?.id ?? "unknown"} has invalid category or translations.`);
    }
    if (!Array.isArray(event?.choices) || event.choices.length < 2) {
      errors.push(`Event ${event?.id ?? "unknown"} needs at least two choices.`);
    } else {
      const choiceIds = new Set();
      for (const choice of event.choices) {
        if (!cleanText(choice?.id, 1, 80) || choiceIds.has(choice.id) || !translatedField(choice?.label)) {
          errors.push(`Event ${event.id} has an invalid, duplicate, or untranslated choice.`);
        }
        choiceIds.add(choice?.id);
        for (const field of ["trustDelta", "reputationDelta", "moneyDelta", "wellnessDelta"]) {
          if (!Number.isInteger(choice?.[field]) || Math.abs(choice[field]) > (field === "moneyDelta" ? 1_000_000 : 25)) {
            errors.push(`Event ${event.id}/${choice?.id ?? "unknown"} has an unsafe ${field}.`);
          }
        }
      }
    }
  }

  const itemCategories = new Set(["home", "transportation", "style", "wellness"]);
  const rarity = new Set(["common", "uncommon", "rare", "epic", "legendary"]);
  const itemCategoryCounts = new Map([...itemCategories].map((category) => [category, 0]));
  for (const item of Array.isArray(body.lifestyleItems) ? body.lifestyleItems : []) {
    if (!itemCategories.has(item?.category)) errors.push(`Lifestyle item ${item?.id ?? "unknown"} has an invalid category.`);
    else itemCategoryCounts.set(item.category, itemCategoryCounts.get(item.category) + 1);
    if (!rarity.has(item?.rarity) || !translatedField(item?.name) || !translatedField(item?.description)) {
      errors.push(`Lifestyle item ${item?.id ?? "unknown"} has invalid metadata or translations.`);
    }
    if (int(item?.price, 0, 5_000_000) == null || int(item?.reputationEffect, -20, 20) == null || int(item?.wellnessEffect, -20, 20) == null) {
      errors.push(`Lifestyle item ${item?.id ?? "unknown"} is outside the launch economy bounds.`);
    }
  }
  for (const [category, count] of itemCategoryCounts) {
    if (count !== 30) errors.push(`Lifestyle category ${category} must contain exactly 30 items.`);
  }

  const leagues = Array.isArray(body.leagues) ? body.leagues : [];
  if (leagues.length !== (expanded ? 52 : 12)) errors.push("League division count does not match the executable rules.");
  const leagueIds = new Set();
  const assignedClubs = new Set();
  for (const league of leagues) {
    if (!cleanText(league?.id, 1, 100) || leagueIds.has(league.id)) errors.push(`League ${league?.id ?? "unknown"} has an invalid or duplicate id.`);
    leagueIds.add(league?.id);
    if (!Array.isArray(league?.clubIds) || league.clubIds.length !== 10 || new Set(league.clubIds).size !== 10) {
      errors.push(`League ${league?.id ?? "unknown"} must contain ten unique clubs.`);
      continue;
    }
    for (const clubId of league.clubIds) {
      if (!clubIds.has(clubId)) errors.push(`League ${league.id} references unknown club ${clubId}.`);
      if (assignedClubs.has(clubId)) errors.push(`Club ${clubId} is assigned to more than one league.`);
      assignedClubs.add(clubId);
    }
  }
  if (assignedClubs.size !== (expanded ? 520 : 120)) errors.push("Every launch club must be assigned to exactly one league.");

  const fixtures = Array.isArray(body.fixtures) ? body.fixtures : [];
  if (fixtures.length !== (expanded ? 4680 : 1080)) errors.push("League fixture count does not match the executable rules.");
  const fixtureIds = new Set();
  const fixturesByLeague = new Map([...leagueIds].map((id) => [id, []]));
  for (const fixture of fixtures) {
    if (!cleanText(fixture?.id, 1, 140) || fixtureIds.has(fixture.id)) errors.push(`Fixture ${fixture?.id ?? "unknown"} has an invalid or duplicate id.`);
    fixtureIds.add(fixture?.id);
    if (!leagueIds.has(fixture?.competitionId)) errors.push(`Fixture ${fixture?.id ?? "unknown"} references an unknown league.`);
    else fixturesByLeague.get(fixture.competitionId).push(fixture);
    if (!clubIds.has(fixture?.homeId) || !clubIds.has(fixture?.awayId) || fixture.homeId === fixture.awayId || int(fixture?.matchweek, 1, 18) == null ||
        !["regulation", "extraTime", "penalties"].includes(fixture?.decision)) {
      errors.push(`Fixture ${fixture?.id ?? "unknown"} has invalid participants or matchweek.`);
    }
  }
  for (const league of leagues) {
    const leagueFixtures = fixturesByLeague.get(league.id) ?? [];
    if (leagueFixtures.length !== 90) errors.push(`League ${league.id} must have exactly 90 fixtures.`);
    const appearances = new Map((league.clubIds ?? []).map((id) => [id, 0]));
    const opponents = new Map((league.clubIds ?? []).map((id) => [id, new Map()]));
    for (const fixture of leagueFixtures) {
      if (!appearances.has(fixture.homeId) || !appearances.has(fixture.awayId)) {
        errors.push(`Fixture ${fixture.id} uses a club outside ${league.id}.`);
        continue;
      }
      appearances.set(fixture.homeId, appearances.get(fixture.homeId) + 1);
      appearances.set(fixture.awayId, appearances.get(fixture.awayId) + 1);
      opponents.get(fixture.homeId).set(fixture.awayId, (opponents.get(fixture.homeId).get(fixture.awayId) ?? 0) + 1);
      opponents.get(fixture.awayId).set(fixture.homeId, (opponents.get(fixture.awayId).get(fixture.homeId) ?? 0) + 1);
    }
    for (const clubId of league.clubIds ?? []) {
      if (appearances.get(clubId) !== 18 || [...opponents.get(clubId).values()].some((count) => count !== 2) || opponents.get(clubId).size !== 9) {
        errors.push(`League ${league.id} does not give ${clubId} a valid double round robin schedule.`);
      }
    }
  }

  const cups = Array.isArray(body.domesticCups) ? body.domesticCups : [];
  if (cups.length !== (expanded ? 26 : 6)) errors.push("Domestic cup count does not match the executable rules.");
  const competitionIds = new Set(leagueIds);
  const validateCompetitionFixture = (fixture, competitionId, participants) => {
    if (!cleanText(fixture?.id, 1, 140) || fixtureIds.has(fixture.id)) {
      errors.push(`Fixture ${fixture?.id ?? "unknown"} has an invalid or duplicate id.`);
    }
    fixtureIds.add(fixture?.id);
    if (fixture?.competitionId !== competitionId ||
        !participants.has(fixture?.homeId) ||
        !participants.has(fixture?.awayId) ||
        fixture.homeId === fixture.awayId ||
        int(fixture?.matchweek, 1, 52) == null ||
        !["regulation", "extraTime", "penalties"].includes(fixture?.decision)) {
      errors.push(`Fixture ${fixture?.id ?? "unknown"} is invalid for ${competitionId}.`);
    }
  };
  for (const cup of cups) {
    const cupId = cleanText(cup?.id, 1, 100);
    if (!cupId || competitionIds.has(cupId)) errors.push(`Domestic cup ${cup?.id ?? "unknown"} has an invalid or duplicate id.`);
    else competitionIds.add(cupId);
    const participants = new Set(Array.isArray(cup?.participantIds) ? cup.participantIds : []);
    if (!Array.isArray(cup?.participantIds) || cup.participantIds.length !== 20 || participants.size !== 20 || cup.participantIds.some((id) => !clubIds.has(id))) {
      errors.push(`Domestic cup ${cup?.id ?? "unknown"} must reference twenty unique clubs.`);
    }
    if (!Array.isArray(cup?.openingFixtures) || cup.openingFixtures.length !== 4) {
      errors.push(`Domestic cup ${cup?.id ?? "unknown"} must contain four opening fixtures.`);
    } else {
      for (const fixture of cup.openingFixtures) validateCompetitionFixture(fixture, cupId, participants);
    }
  }
  const international = body.internationalClubCompetition;
  const internationalId = cleanText(international?.id, 1, 100);
  const internationalParticipants = new Set(Array.isArray(international?.participantIds) ? international.participantIds : []);
  if (!object(international) || !internationalId || competitionIds.has(internationalId) || !Array.isArray(international.participantIds) || international.participantIds.length !== (expanded ? 32 : 12) ||
      internationalParticipants.size !== (expanded ? 32 : 12) || international.participantIds.some((id) => !clubIds.has(id))) {
    errors.push("The international club participant count must match the executable rules.");
  } else {
    competitionIds.add(internationalId);
  }
  if (!Array.isArray(international?.fixtures) || international.fixtures.length !== (expanded ? 48 : 18)) {
    errors.push("The international club fixture count must match the executable rules.");
  } else {
    const appearances = new Map([...internationalParticipants].map((id) => [id, 0]));
    for (const fixture of international.fixtures) {
      validateCompetitionFixture(fixture, internationalId, internationalParticipants);
      if (appearances.has(fixture.homeId)) appearances.set(fixture.homeId, appearances.get(fixture.homeId) + 1);
      if (appearances.has(fixture.awayId)) appearances.set(fixture.awayId, appearances.get(fixture.awayId) + 1);
    }
    if ([...appearances.values()].some((count) => count !== 3)) {
      errors.push("Every international club must have exactly three group fixtures.");
    }
  }
  if (nationalIds.size !== (expanded ? 48 : 24)) errors.push("National team identifiers must be unique.");
  if (errors.length > 100) errors.splice(100, errors.length - 100, "Additional validation errors omitted.");
  return {
    valid: errors.length === 0,
    errors,
    releaseVersion,
    minClientVersion,
    maxClientVersion,
    locales: ELEVENWARD_LOCALES,
    counts: Object.fromEntries(collections.map(([key]) => [key, Array.isArray(body[key]) ? body[key].length : 0]))
  };
}
