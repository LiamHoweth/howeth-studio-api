// Franchise cloud saves (contract elevenward-franchise-sync/1, docs/ELEVENWARD_FRANCHISE_SYNC.md).
//
// The source contract is the Unity core's FranchiseSnapshot (Runtime/Franchise): schema 1, rules
// franchise.2026.1-franchise.2026.5, written by FranchiseSnapshot.Encode() and checksummed by
// FranchiseSaveStore as SHA-256 over those exact UTF-8 bytes. The cloud stores those bytes unchanged and never
// re-encodes them: the server's sorted-key canonical JSON (Career slots) is not interchangeable with the Dart/C#
// insertion-ordered encoding, and a re-encoded snapshot would fail the App's canonical-source check.
//
// Validation here is structural plus the snapshot constructor invariants a server can check without the world
// definition. The C# core remains the authority when a device opens the save.
import { createHash } from "node:crypto";

export const FRANCHISE_SCHEMA_VERSION = 1;
// Executable Franchise rules, oldest first. A new rules ID is appended with its validation and a migration
// widening the franchise_slots rules check; an existing entry never changes.
export const FRANCHISE_RULES_VERSIONS = Object.freeze([
  "franchise.2026.1", "franchise.2026.2", "franchise.2026.3", "franchise.2026.4", "franchise.2026.5"
]);
const RULES_ORDER = new Map(FRANCHISE_RULES_VERSIONS.map((rules, index) => [rules, index]));
export const FRANCHISE_SLOT_COUNT = 5; // FranchiseSaveStore.Capacity
export const FRANCHISE_SEASON_WEEKS = 18; // FranchiseEngine.SeasonWeeks
// Largest generated snapshot today is about 0.2 MB; this leaves room for long saves while bounding storage.
export const FRANCHISE_SNAPSHOT_MAX_BYTES = 2_097_152;
export const FRANCHISE_PROVENANCE_POLICY = "elevenward-franchise-provenance/1";

const ATTRIBUTES = ["pace", "technique", "passing", "finishing", "defending", "strength", "stamina", "composure"];
const MENTALITIES = new Set(["Defensive", "Balanced", "Attacking"]);
const PRESSES = new Set(["Conservative", "Balanced", "High"]);
const FORMATIONS = new Set(["4-4-2", "4-3-3", "4-2-3-1"]);
const BASE_KEYS = ["type", "schemaVersion", "rulesVersion", "id", "seed", "revision", "week", "seasonComplete",
  "clubId", "world", "squad", "lineup", "progress", "training", "tactics", "history"];
// FranchiseSnapshot.Decode's conditional objects, in Encode() order.
const RULES_KEYS = Object.freeze({
  "franchise.2026.1": [],
  "franchise.2026.2": ["discipline"],
  "franchise.2026.3": ["discipline", "economy"],
  "franchise.2026.4": ["discipline", "economy", "clubDevelopment"],
  // A .4 save plus the season systems the explicit EnableSeasonSystems opt-in adds (FranchiseSeasonSystems).
  "franchise.2026.5": ["discipline", "economy", "clubDevelopment", "seasonSystems"]
});
// FranchiseSeasonSystems / FranchiseEconomy bounds (franchise.2026.5, policyVersion 1).
const SEASON_SYSTEMS_KEYS = ["policyVersion", "eventsEnabled", "shortlist", "loans", "objectives", "ledger", "seenEvents"];
const SEASON_SYSTEMS_OPTIONAL_KEYS = ["lastLedger", "pendingEvent"];
const LEDGER_LINES = ["matchday", "sponsor", "prize", "rewards", "eventIncome", "eventCosts", "wages", "fees",
  "transferSpend", "transferIncome"];
const OBJECTIVE_KINDS = ["LeagueFinish", "CupWins", "LeagueGoals"];
const MAXIMUM_SHORTLIST = 24;
const MAXIMUM_LOANS_EACH_WAY = 4;
const MAXIMUM_ROSTER = 30;
const MAXIMUM_WEEKLY_WAGE = 10_000;
const MONEY_LIMIT = 1_000_000_000_000;
const DEBT_LIMIT = 1_000_000_000;
// Save IDs are immutable non-empty strings in the core (not necessarily UUIDs). The cloud bounds them; new
// saves should use a UUIDv4 (docs/ELEVENWARD_FRANCHISE_SYNC.md).
export const FRANCHISE_ID_PATTERN = /^[A-Za-z0-9._:#-]{1,64}$/;
const TEXT_ID = /^[\x21-\x7e]{1,96}$/;
const INT32_MIN = -2147483648;
const INT32_MAX = 2147483647;

const object = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const int = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const text = (value) => typeof value === "string" && TEXT_ID.test(value);

export function franchiseRulesOrdinal(value) {
  return RULES_ORDER.get(value) ?? -1;
}

export function knownFranchiseRules(value) {
  return typeof value === "string" && RULES_ORDER.has(value) ? value : null;
}

export function sha256Text(value) {
  return createHash("sha256").update(Buffer.from(value, "utf8")).digest("hex");
}

/** FranchiseContentPin.FromJson: exactly policyVersion 1, a bounded printable content version and a lowercase SHA-256. */
export function validateContentPin(value) {
  if (!object(value) || Object.keys(value).length !== 3 || value.policyVersion !== 1) return null;
  const { contentVersion, sourceSha256 } = value;
  if (typeof contentVersion !== "string" || contentVersion.length < 1 || contentVersion.length > 80) return null;
  for (const char of contentVersion) {
    const code = char.codePointAt(0);
    if (code < 33 || code > 126 || char === "/" || char === "\\") return null;
  }
  if (typeof sourceSha256 !== "string" || !/^[0-9a-f]{64}$/.test(sourceSha256)) return null;
  return { policyVersion: 1, contentVersion, sourceSha256 };
}

export function sameContentPin(left, right) {
  return Boolean(left && right) && left.contentVersion === right.contentVersion && left.sourceSha256 === right.sourceSha256;
}

function validPlayer(player) {
  if (!object(player) || !text(player.id) || typeof player.name !== "string" || typeof player.position !== "string" ||
      !int(player.age, 1, 150) || !int(player.shirtNumber, 1, 99) || !int(player.appearanceSeed, 0, INT32_MAX) ||
      !int(player.overall, 1, 99) || !object(player.attributes)) return false;
  return ATTRIBUTES.every((key) => int(player.attributes[key], 1, 99));
}

function validLineup(lineup, size) {
  if (!object(lineup) || !FORMATIONS.has(lineup.formationId) || !Array.isArray(lineup.slots) ||
      !Array.isArray(lineup.slotRoles) || !Array.isArray(lineup.bench) || lineup.slots.length !== 11 ||
      lineup.slotRoles.length !== 11 || lineup.slotRoles[0] !== "GK") return false;
  const seen = new Set();
  for (const index of [...lineup.slots, ...lineup.bench]) {
    if (!int(index, 0, size - 1) || seen.has(index)) return false;
    seen.add(index);
  }
  return seen.size === size && lineup.slotRoles.every((role) => typeof role === "string" && role.length <= 8);
}

function validHistory(history, season) {
  if (!Array.isArray(history) || history.length > 40) return false;
  let previous = 0;
  for (const record of history) {
    if (!object(record) || !int(record.season, previous + 1, season - 1) || !int(record.rank, 1, 1000) ||
        !int(record.points, 0, 10_000) || !text(record.leagueId) || !text(record.nextLeagueId)) return false;
    previous = record.season;
  }
  return true;
}

const exactKeys = (value, keys) => {
  const actual = Object.keys(value);
  return actual.length === keys.length && actual.every((key, index) => key === keys[index]);
};

function validProgressRow(row, playerId) {
  return object(row) && exactKeys(row, ["playerId", "experience", "points", "trainingWeeks"]) && row.playerId === playerId &&
    int(row.experience, 0, 10_000) && int(row.points, 0, 999) && int(row.trainingWeeks, 0, 1_000);
}

// FranchiseSeasonLedger.ToJson: season, objectivesMet, then every line in order.
function validLedger(ledger) {
  return object(ledger) && exactKeys(ledger, ["season", "objectivesMet", ...LEDGER_LINES]) && int(ledger.season, 1, 10_000) &&
    int(ledger.objectivesMet, 0, 3) && LEDGER_LINES.every((line) => int(ledger[line], 0, MONEY_LIMIT));
}

/**
 * franchise.2026.5 `seasonSystems` (FranchiseSeasonSystems.ToJson/Validate): exact key order, the constructor's bounds
 * and the cross-checks against the saved snapshot a server can make without the world definition or event catalog.
 */
function validSeasonSystems(systems, snapshot, ownIds) {
  if (!object(systems)) return false;
  // The seven required keys in order, then lastLedger and pendingEvent when present, in that order.
  const expected = [...SEASON_SYSTEMS_KEYS, ...SEASON_SYSTEMS_OPTIONAL_KEYS.filter((key) => Object.hasOwn(systems, key))];
  if (!exactKeys(systems, expected)) return false;
  const { world, economy, squad, week, seasonComplete, clubId } = snapshot;
  if (systems.policyVersion !== 1 || typeof systems.eventsEnabled !== "boolean") return false;

  // Shortlist: bounded, unique, ordinal order (C# string.CompareOrdinal and JS code-unit order agree).
  const { shortlist } = systems;
  if (!Array.isArray(shortlist) || shortlist.length > MAXIMUM_SHORTLIST || !shortlist.every(text)) return false;
  for (let index = 1; index < shortlist.length; index += 1) if (!(shortlist[index - 1] < shortlist[index])) return false;

  // Loans: sorted by player, unique, bounded each way, this season, another saved-world club.
  const { loans } = systems;
  if (!Array.isArray(loans)) return false;
  let loansIn = 0;
  let loansOut = 0;
  let previous = null;
  for (const loan of loans) {
    if (!object(loan)) return false;
    const outgoing = loan.direction === "Out";
    const base = ["playerId", "clubId", "direction", "season", "weeklyWage", "ourSharePercent"];
    if (!exactKeys(loan, outgoing ? [...base, "contractExpiresAfterSeason", "progress"] : base)) return false;
    if (!text(loan.playerId) || (previous !== null && !(previous < loan.playerId))) return false;
    previous = loan.playerId;
    if (!["In", "Out"].includes(loan.direction) || !text(loan.clubId) || loan.clubId === clubId ||
        !leagueOf(world, loan.clubId) || loan.season !== world.season || !int(loan.weeklyWage, 1, MAXIMUM_WEEKLY_WAGE) ||
        ![50, 100].includes(loan.ourSharePercent)) return false;
    if (outgoing) {
      loansOut += 1;
      if (loan.ourSharePercent !== 50 || !int(loan.contractExpiresAfterSeason, loan.season, INT32_MAX) ||
          !validProgressRow(loan.progress, loan.playerId) || ownIds.has(loan.playerId)) return false;
      const host = economy.otherSquads.find((other) => object(other) && other.clubId === loan.clubId);
      if (!host || !Array.isArray(host.players) || !host.players.some((player) => object(player) && player.id === loan.playerId)) return false;
      if (Array.isArray(economy.departedProgress) &&
          economy.departedProgress.some((row) => object(row) && row.playerId === loan.playerId)) return false;
    } else {
      loansIn += 1;
      const contract = economy.contracts.find((row) => row.playerId === loan.playerId);
      const share = Math.floor((loan.weeklyWage * loan.ourSharePercent + 99) / 100);
      if (!ownIds.has(loan.playerId) || !contract || contract.expiresAfterSeason !== world.season ||
          contract.weeklyWage !== share || contract.safetyExtension !== false) return false;
    }
  }
  if (loansIn > MAXIMUM_LOANS_EACH_WAY || loansOut > MAXIMUM_LOANS_EACH_WAY || squad.players.length + loansOut > MAXIMUM_ROSTER) return false;

  // Objectives: at most one of each kind, in kind order.
  const { objectives } = systems;
  if (!Array.isArray(objectives) || objectives.length > OBJECTIVE_KINDS.length) return false;
  let lastKind = -1;
  for (const objective of objectives) {
    if (!object(objective) || !exactKeys(objective, ["kind", "target", "reward"])) return false;
    const kind = OBJECTIVE_KINDS.indexOf(objective.kind);
    if (kind <= lastKind || !int(objective.target, 1, 999) || !int(objective.reward, 0, DEBT_LIMIT)) return false;
    lastKind = kind;
  }

  // The season's books belong to the saved season; last season's precede them.
  if (!validLedger(systems.ledger) || systems.ledger.season !== world.season) return false;
  if (systems.lastLedger !== undefined && (!validLedger(systems.lastLedger) || systems.lastLedger.season >= systems.ledger.season)) return false;

  const { seenEvents } = systems;
  if (!Array.isArray(seenEvents) || seenEvents.length > FRANCHISE_SEASON_WEEKS || !seenEvents.every(text) ||
      new Set(seenEvents).size !== seenEvents.length) return false;

  // A pending event waits for the next week to play, and only while events are switched on.
  if (systems.pendingEvent !== undefined) {
    const pending = systems.pendingEvent;
    if (!object(pending) || !exactKeys(pending, ["eventId", "season", "week"]) || !text(pending.eventId) ||
        !systems.eventsEnabled || pending.season !== world.season || pending.week !== week || seasonComplete) return false;
  }
  return true;
}

function leagueOf(world, clubId) {
  if (!object(world.leagueParticipants)) return null;
  for (const [leagueId, clubs] of Object.entries(world.leagueParticipants)) {
    if (Array.isArray(clubs) && clubs.includes(clubId)) return leagueId;
  }
  return null;
}

/**
 * Validates one Franchise snapshot source string (FranchiseSnapshot.Encode() bytes). Returns the indexed metadata,
 * or null with no detail (the client already holds the exact refusal reasons from its own core).
 */
export function validateFranchiseSource(source) {
  if (typeof source !== "string" || source.length < 2 || source.charCodeAt(0) !== 0x7b) return null;
  const bytes = Buffer.byteLength(source, "utf8");
  if (bytes > FRANCHISE_SNAPSHOT_MAX_BYTES) return null;
  let snapshot;
  try {
    snapshot = JSON.parse(source);
  } catch {
    return null;
  }
  if (!object(snapshot)) return null;
  // Canonical bytes only. Schema 1 serializes integers, booleans, strings and nulls, which the Dart/C# encoder and
  // JSON.stringify write identically (checked against the core's own output in the fixtures). This refuses
  // whitespace, duplicate keys and alternative escapes, which the App's canonical-source check would reject later.
  if (JSON.stringify(snapshot) !== source) return null;
  const rulesVersion = knownFranchiseRules(snapshot.rulesVersion);
  if (!rulesVersion) return null;
  // Exact Encode() key order: no unknown, missing, reordered or rules-inappropriate fields.
  const expectedKeys = [...BASE_KEYS, ...RULES_KEYS[rulesVersion]];
  const keys = Object.keys(snapshot);
  if (keys.length !== expectedKeys.length || keys.some((key, index) => key !== expectedKeys[index])) return null;
  if (snapshot.type !== "franchise" || snapshot.schemaVersion !== FRANCHISE_SCHEMA_VERSION) return null;

  const { id, seed, revision, week, seasonComplete, clubId, world, squad, lineup, progress, training, tactics, history } = snapshot;
  if (typeof id !== "string" || !FRANCHISE_ID_PATTERN.test(id) || !int(seed, INT32_MIN, INT32_MAX) ||
      !int(revision, 0, INT32_MAX) || !int(week, 1, FRANCHISE_SEASON_WEEKS) || typeof seasonComplete !== "boolean" ||
      (seasonComplete && week !== FRANCHISE_SEASON_WEEKS) || !text(clubId)) return null;

  // The club belongs to the saved world and the calendar matches its committed league weeks.
  if (!object(world) || !int(world.season, 1, 10_000) || !object(world.leagueRecords)) return null;
  const leagueId = leagueOf(world, clubId);
  const ownRecord = leagueId && object(world.leagueRecords[leagueId]) ? world.leagueRecords[leagueId][clubId] : null;
  if (!object(ownRecord) || ownRecord.played !== (seasonComplete ? FRANCHISE_SEASON_WEEKS : week - 1)) return null;

  if (!object(squad) || squad.clubId !== clubId || !Array.isArray(squad.players) ||
      squad.players.length < 11 || squad.players.length > 30 || !squad.players.every(validPlayer)) return null;
  const playerIds = squad.players.map((player) => player.id);
  if (new Set(playerIds).size !== playerIds.length) return null;
  if (!validLineup(lineup, squad.players.length)) return null;
  if (!Array.isArray(progress) || progress.length !== squad.players.length) return null;
  for (const [index, row] of progress.entries()) {
    if (!object(row) || row.playerId !== playerIds[index] || !int(row.experience, 0, 10_000) ||
        !int(row.points, 0, 999) || !int(row.trainingWeeks, 0, 1_000)) return null;
  }
  if (!ATTRIBUTES.includes(training)) return null;
  if (!object(tactics) || Object.keys(tactics).length !== 2 || !MENTALITIES.has(tactics.mentality) ||
      !PRESSES.has(tactics.press)) return null;
  if (!validHistory(history, world.season)) return null;

  const ownIds = new Set(playerIds);
  if (snapshot.discipline !== undefined) {
    const discipline = snapshot.discipline;
    if (!object(discipline) || !Array.isArray(discipline.entries) || discipline.entries.length > 5_000) return null;
    if (!discipline.entries.every((entry) => object(entry) && text(entry.playerId) && ownIds.has(entry.playerId) &&
        text(entry.competitionId))) return null;
  }
  if (snapshot.economy !== undefined) {
    const economy = snapshot.economy;
    if (!object(economy) || economy.policyVersion !== 1 || !object(economy.budget) || !Array.isArray(economy.contracts) ||
        !Array.isArray(economy.otherSquads) || !Array.isArray(economy.freeAgents)) return null;
    // A contract per squad player, covering the saved season (FranchiseEconomy.Validate).
    const contracted = new Set();
    for (const contract of economy.contracts) {
      if (!object(contract) || !ownIds.has(contract.playerId) || contracted.has(contract.playerId) ||
          !int(contract.expiresAfterSeason, world.season, world.season + 5)) return null;
      contracted.add(contract.playerId);
    }
    if (contracted.size !== ownIds.size) return null;
  }
  let snapshotPin = null;
  if (snapshot.clubDevelopment !== undefined) {
    const development = snapshot.clubDevelopment;
    if (!object(development) || development.policyVersion !== 1) return null;
    if (Object.hasOwn(development, "contentPin")) {
      snapshotPin = validateContentPin(development.contentPin);
      if (!snapshotPin) return null;
    }
  }
  if (snapshot.seasonSystems !== undefined && !validSeasonSystems(snapshot.seasonSystems, snapshot, ownIds)) return null;
  return {
    franchiseId: id,
    schemaVersion: FRANCHISE_SCHEMA_VERSION,
    rulesVersion,
    snapshotRevision: revision,
    season: world.season,
    week,
    seasonComplete,
    clubId,
    snapshotPin,
    bytes,
    sha256: sha256Text(source)
  };
}

function uuid(value) {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value) ? value.toLowerCase() : null;
}

function iso(value, futureMinutes = 1440) {
  if (typeof value !== "string" || value.length > 40) return null;
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return null;
  if (parsed.getTime() > Date.now() + futureMinutes * 60_000 || parsed.getUTCFullYear() < 2020) return null;
  return parsed.toISOString();
}

/**
 * One uploaded Franchise copy: `{ snapshot, sha256, updatedAt, contentPin? }`. `sha256` must be the SHA-256 of the
 * exact snapshot bytes (FranchiseSaveStore's envelope checksum). `contentPin` is what the uploading installation's
 * verified local origin says (never attested); for a .4 save that carries its own pin, the two must agree.
 * Returns `{ value }`, or `{ error }` with a refusal code.
 */
export function validateFranchiseUpload(body) {
  if (!object(body)) return { error: "invalid" };
  const meta = validateFranchiseSource(body.snapshot);
  if (!meta) return { error: "invalid" };
  if (body.sha256 !== meta.sha256) return { error: "checksum_mismatch" };
  const updatedAt = iso(body.updatedAt);
  if (!updatedAt) return { error: "invalid" };
  let declaredPin = null;
  if (body.contentPin != null) {
    declaredPin = validateContentPin(body.contentPin);
    if (!declaredPin) return { error: "invalid" };
  }
  if (declaredPin && meta.snapshotPin && !sameContentPin(declaredPin, meta.snapshotPin)) return { error: "pin_mismatch" };
  const contentPin = meta.snapshotPin ?? declaredPin;
  return {
    value: {
      ...meta,
      source: body.snapshot,
      updatedAt,
      contentPin,
      pinSource: meta.snapshotPin ? "snapshot" : declaredPin ? "device_origin" : null
    }
  };
}

/** PUT /franchise-slots/:slotIndex/sync body: `{ baseRevision, idempotencyKey, snapshot, sha256, updatedAt, contentPin? }`. */
export function validateFranchiseSyncRequest(slotParam, body) {
  const slotIndex = Number(slotParam);
  if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= FRANCHISE_SLOT_COUNT || !object(body)) return { error: "invalid" };
  const baseRevision = body.baseRevision;
  const idempotencyKey = uuid(body.idempotencyKey);
  if (!int(baseRevision, 0, Number.MAX_SAFE_INTEGER) || !idempotencyKey) return { error: "invalid" };
  const upload = validateFranchiseUpload(body);
  if (upload.error) return upload;
  return {
    value: {
      ...upload.value,
      slotIndex,
      baseRevision,
      idempotencyKey,
      // Mode is part of the request identity; Career and Franchise keys never share a replay.
      requestHash: sha256Text(JSON.stringify(["franchise", slotIndex, baseRevision, upload.value.sha256,
        upload.value.updatedAt, upload.value.pinSource === "device_origin" ? upload.value.contentPin : null]))
    }
  };
}

/** POST .../conflicts/:conflictId/resolve body: `{ choice, expectedRemoteRevision, latestLocal? }`. */
export function validateFranchiseResolution(body) {
  if (!object(body) || !["local", "remote"].includes(body.choice)) return { error: "invalid" };
  if (!int(body.expectedRemoteRevision, 0, Number.MAX_SAFE_INTEGER)) return { error: "invalid" };
  if (body.latestLocal === undefined) return { value: { choice: body.choice, expectedRemoteRevision: body.expectedRemoteRevision } };
  if (body.choice !== "local") return { error: "invalid" };
  const upload = validateFranchiseUpload(body.latestLocal);
  if (upload.error) return upload;
  return { value: { choice: "local", expectedRemoteRevision: body.expectedRemoteRevision, latestLocal: upload.value } };
}
