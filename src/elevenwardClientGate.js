// Client version gate and save capabilities (contract: client-version-gate v1,
// docs/ELEVENWARD_CLIENT_COMPATIBILITY.md). Flutter and Unity devices can share
// one account; a client must never download, continue or overwrite a career
// saved under rules or a schema it cannot execute.
import {
  ELEVENWARD_RULES_VERSIONS,
  LEGACY_CLIENT_RULES,
  LEGACY_CLIENT_SCHEMA_MAX,
  knownRulesVersion,
  rulesOrdinal
} from "./elevenwardRules.js";
import {
  FRANCHISE_RULES_VERSIONS,
  FRANCHISE_SCHEMA_VERSION,
  franchiseRulesOrdinal,
  knownFranchiseRules
} from "./elevenwardFranchiseValidation.js";

export const CLIENT_HEADER = "x-elevenward-client";
export const CAPABILITIES_HEADER = "x-elevenward-save-capabilities";

const SEMVER = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})(?:[-+][0-9A-Za-z.-]{1,32})?$/;

function semver(value) {
  const match = typeof value === "string" ? value.match(SEMVER) : null;
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function compareVersion(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}

// `<product>; key=value; key=value`. The first key wins; unknown keys are ignored.
function fields(segments) {
  const result = new Map();
  for (const segment of segments) {
    const separator = segment.indexOf("=");
    if (separator <= 0) continue;
    const key = segment.slice(0, separator).trim().toLowerCase();
    if (!result.has(key)) result.set(key, segment.slice(separator + 1).trim());
  }
  return result;
}

/**
 * `x-elevenward-client: flutter; version=1.2.1; build=10; platform=ios`.
 * Returns null when absent or unreadable. `version` is null when the client
 * reported `unknown` (or anything that is not a semantic version).
 */
export function parseClientHeader(value) {
  if (typeof value !== "string" || value.length < 1 || value.length > 256 || /[\u0000-\u001f\u007f]/.test(value)) return null;
  const segments = value.split(";").map((segment) => segment.trim());
  const product = segments[0].toLowerCase();
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(product)) return null;
  const values = fields(segments.slice(1));
  const build = values.get("build");
  const platform = values.get("platform")?.toLowerCase();
  return {
    product,
    version: semver(values.get("version")),
    build: build && /^\d{1,9}$/.test(build) ? Number(build) : null,
    platform: platform && /^[a-z]{1,16}$/.test(platform) ? platform : null
  };
}

function legacyCapabilities(declared = false) {
  return { rules: new Set(LEGACY_CLIENT_RULES), schemaMax: LEGACY_CLIENT_SCHEMA_MAX, declared, franchiseRules: new Set() };
}

// `franchise=franchise.2026.1..franchise.2026.4` (or a comma list). Independent of the Career rules: a client
// that declares nothing here executes no Franchise save, so every Franchise slot is withheld from it.
function expandFranchiseRules(list) {
  const rules = new Set();
  for (const raw of list.split(",")) {
    const item = raw.trim();
    const range = item.split("..");
    if (range.length === 2) {
      const from = franchiseRulesOrdinal(range[0].trim());
      const to = franchiseRulesOrdinal(range[1].trim());
      if (from < 0 || to < from) continue;
      for (let index = from; index <= to; index += 1) rules.add(FRANCHISE_RULES_VERSIONS[index]);
    } else if (knownFranchiseRules(item)) {
      rules.add(item);
    }
  }
  return rules;
}

function expandRules(list) {
  const rules = new Set();
  for (const raw of list.split(",")) {
    const item = raw.trim();
    const range = item.split("..");
    if (range.length === 2) {
      const from = rulesOrdinal(range[0].trim());
      const to = rulesOrdinal(range[1].trim());
      if (from < 0 || to < from) continue;
      for (let index = from; index <= to; index += 1) rules.add(ELEVENWARD_RULES_VERSIONS[index]);
    } else if (knownRulesVersion(item)) {
      rules.add(item);
    }
  }
  return rules;
}

/**
 * `x-elevenward-save-capabilities: rules=2026.1,2026.2,...; schema=1-14`.
 * Absent or unreadable headers mean a legacy client (Flutter <= 1.2.0):
 * rules 2026.1-2026.5, schema up to 14. Unknown rules IDs are ignored; a range
 * `a..b` covers the reviewed IDs between them. Failing closed to the legacy set
 * can only withhold careers, never expose one a client cannot execute.
 */
export function parseSaveCapabilities(value) {
  if (typeof value !== "string" || value.length < 1 || value.length > 512 || /[\u0000-\u001f\u007f]/.test(value)) {
    return legacyCapabilities();
  }
  const values = fields(value.split(";").map((segment) => segment.trim()));
  const franchiseRules = values.has("franchise") ? expandFranchiseRules(values.get("franchise")) : new Set();
  const rules = values.has("rules") ? expandRules(values.get("rules")) : new Set();
  const schema = values.get("schema")?.match(/^(?:([1-9]\d{0,3})-)?([1-9]\d{0,3})$/);
  if (!rules.size || !schema || (schema[1] && Number(schema[1]) > Number(schema[2]))) {
    return { ...legacyCapabilities(), franchiseRules };
  }
  return { rules, schemaMax: Number(schema[2]), declared: true, franchiseRules };
}

/** True when the client declared it executes this Franchise save's rules (schema 1 only). */
export function franchiseSupported(capabilities, meta) {
  if (meta == null) return true;
  const rules = knownFranchiseRules(meta.rulesVersion);
  return Boolean(rules) && Boolean(capabilities?.franchiseRules?.has(rules)) &&
    meta.schemaVersion === FRANCHISE_SCHEMA_VERSION;
}

/** True when the client can execute this snapshot (a missing snapshot is always fine). */
export function snapshotSupported(capabilities, snapshot) {
  if (snapshot == null) return true;
  if (typeof snapshot !== "object") return false;
  const rules = knownRulesVersion(snapshot.rulesVersion);
  return Boolean(rules) && capabilities.rules.has(rules) &&
    Number.isInteger(snapshot.schemaVersion) && snapshot.schemaVersion <= capabilities.schemaMax;
}

export const SLOT_REQUIRES_NEWER_CLIENT = Object.freeze({
  status: 409,
  body: Object.freeze({
    error: "This slot holds a career saved by a newer version of Elevenward.",
    code: "slot_requires_newer_client"
  })
});

export const ARCHIVE_REQUIRES_NEWER_CLIENT = Object.freeze({
  status: 409,
  body: Object.freeze({
    error: "This Hall of Fame career was saved by a newer version of Elevenward.",
    code: "archive_requires_newer_client"
  })
});

export const CAREER_RULES_DOWNGRADE = Object.freeze({
  status: 409,
  body: Object.freeze({
    error: "This career was saved under newer rules; an older copy cannot replace it.",
    code: "career_rules_downgrade"
  })
});

// Flutter <= 1.2.0 (no capability header) reads every 409 from a slot write as
// a sync conflict and casts body.conflict, so a 409 without one would throw a
// TypeError mid-pass. Those clients get the same body under 412, which they
// handle as an ordinary request failure (ApiFailure). Clients that declare
// capabilities (Flutter 1.2.1+, Unity) get 409 and branch on `code`.
export const LEGACY_REFUSAL_STATUS = 412;
const CLIENT_REFUSAL_CODES = new Set([
  "slot_requires_newer_client", "archive_requires_newer_client", "career_rules_downgrade"
]);

/** The HTTP status for a client-gate refusal, given the requesting client's capabilities. */
export function refusalStatus(capabilities, refusal) {
  if (!refusal) return null;
  return CLIENT_REFUSAL_CODES.has(refusal.body?.code) && capabilities?.declared !== true
    ? LEGACY_REFUSAL_STATUS : refusal.status;
}

/** Sends a refusal (any `{status, body}`) with the status this client handles. */
export function sendRefusal(req, res, refusal) {
  return res.status(refusalStatus(req.elevenwardSaveCapabilities, refusal)).json({ ...refusal.body });
}

/**
 * Whether a slot write must be refused before it can expose or overwrite a career
 * the client cannot execute. `pending` is a pending sync_conflicts row and
 * `current` the career_slots row (both may be missing). Returns a refusal or null.
 */
export function slotAccessRefusal(supports, { current = null, pending = null } = {}) {
  if (!supports) return null;
  if (pending && (!supports(pending.local_snapshot) || !supports(pending.remote_snapshot))) return SLOT_REQUIRES_NEWER_CLIENT;
  if (current && !supports(current.snapshot)) return SLOT_REQUIRES_NEWER_CLIENT;
  return null;
}

/**
 * A write of the same career under older rules than the stored copy (for example
 * a 2026.5 copy over its 2026.6 continuation) would silently undo formula
 * changes. Different careers replace each other normally.
 */
export function rulesDowngradeRefusal(current, incoming) {
  if (!current || !incoming || current.career_id !== incoming.careerId) return null;
  return rulesOrdinal(incoming.rulesVersion) < rulesOrdinal(current.rules_version) ? CAREER_RULES_DOWNGRADE : null;
}

// Online endpoints may answer 426; account deletion, sign-out and support never do.
function hardGated(method, path) {
  if (path === "/feedback" || path === "/auth/sign-out" || path.startsWith("/account/deletion")) return false;
  if (path === "/account" && method === "DELETE") return false;
  if (/^\/(career-slots|career-archives|franchise-slots|leaderboards|leaderboard-reports|friends|challenges)(\/|$)/.test(path)) return true;
  return path.startsWith("/account") && method !== "GET";
}

function platformSetting(env, name, platform) {
  const specific = platform ? env[`${name}_${platform.toUpperCase()}`] : undefined;
  return specific ?? env[name];
}

/** What the update headers say for this client under the configured versions. */
export function clientUpdateState(client, env = {}) {
  const minimumText = platformSetting(env, "ELEVENWARD_CLIENT_MINIMUM_VERSION", client?.platform);
  const latestText = platformSetting(env, "ELEVENWARD_CLIENT_LATEST_VERSION", client?.platform);
  const notice = platformSetting(env, "ELEVENWARD_CLIENT_UPDATE_NOTICE", client?.platform);
  const minimum = semver(minimumText);
  const latest = semver(latestText);
  // Legacy clients (no header) and clients whose version is unknown are never forced.
  const required = Boolean(client?.version && minimum && compareVersion(client.version, minimum) < 0);
  let update = null;
  if (required) update = "required";
  else if (client?.version && latest && compareVersion(client.version, latest) < 0 &&
           (notice === "available" || notice === "required")) update = notice;
  return { required, update, minimum: minimum ? minimumText : null, latest: latest ? latestText : null };
}

/** Express middleware: parses both headers, sets update notices and applies the hard gate. */
export function elevenwardClientGate(env = process.env) {
  return (req, res, next) => {
    const client = parseClientHeader(req.get(CLIENT_HEADER));
    const capabilities = parseSaveCapabilities(req.get(CAPABILITIES_HEADER));
    req.elevenwardClient = client;
    req.elevenwardSaveCapabilities = capabilities;
    req.elevenwardSupports = (snapshot) => snapshotSupported(capabilities, snapshot);
    req.elevenwardSupportsFranchise = (meta) => franchiseSupported(capabilities, meta);
    if (!client) return next();
    const state = clientUpdateState(client, env);
    if (state.update) res.set("x-elevenward-update", state.update);
    if (state.latest) res.set("x-elevenward-latest-version", state.latest);
    if (state.minimum) res.set("x-elevenward-minimum-version", state.minimum);
    if (state.required && hardGated(req.method, req.path)) {
      return res.status(426).json({
        error: "Update Elevenward to keep using online features.",
        code: "client_update_required",
        ...(state.minimum ? { minimumVersion: state.minimum } : {})
      });
    }
    return next();
  };
}
