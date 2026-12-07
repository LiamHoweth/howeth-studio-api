// Reviewed allowlists for Elevenward career identity and executable rules. Every
// career route reads these instead of accepting free-form labels.

// Executable rules, oldest first. 2026.1-2026.5 are shared by the Dart and C#
// cores. Unity adds played matches in 2026.6, perks in 2026.7 and season
// realism in 2026.8. A new rules ID is appended here
// together with its scoring and validation; an existing entry never changes.
export const ELEVENWARD_RULES_VERSIONS = Object.freeze([
  "2026.1", "2026.2", "2026.3", "2026.4", "2026.5", "2026.6", "2026.7", "2026.8"
]);
const RULES_ORDER = new Map(ELEVENWARD_RULES_VERSIONS.map((rules, index) => [rules, index]));

// Rules whose legacy score uses the role-specific weights and role contributions
// (C# CareerSnapshot.UsesModernCareerRules).
export const MODERN_RULES_VERSIONS = new Set(["2026.5", "2026.6", "2026.7", "2026.8"]);
// Rules on which WeeklySimulator.Advance accepts a played match
// (C# CareerSnapshot.UsesPlayedMatchRules).
export const PLAYED_MATCH_RULES_VERSIONS = new Set(["2026.6", "2026.7", "2026.8"]);
// Rules that interpret the `career.perks.v1` story flag (C# CareerPerkProgression).
export const PERK_RULES_VERSIONS = new Set(["2026.7", "2026.8"]);

// Ranked policy: public boards are simulation-only. A 2026.6–2026.8 career
// can contain played weeks, and its 40-entry match journal cannot prove that
// older weeks were simulated, so every career on played-match rules is excluded
// from ranked boards. Private archives and friend comparisons still score it.
export const RANKED_RULES_VERSIONS = new Set(["2026.1", "2026.2", "2026.3", "2026.4", "2026.5"]);

// What a client that sends no capability header (Flutter <= 1.2.0) can execute.
export const LEGACY_CLIENT_RULES = Object.freeze(["2026.1", "2026.2", "2026.3", "2026.4", "2026.5"]);
export const LEGACY_CLIENT_SCHEMA_MAX = 14;

export function knownRulesVersion(value) {
  return typeof value === "string" && RULES_ORDER.has(value) ? value : null;
}

/** Position of a known rules ID in release order, or -1 for anything else. */
export function rulesOrdinal(value) {
  return RULES_ORDER.get(value) ?? -1;
}

// Career identifiers are canonical UUIDs (versions 1-8, RFC 4122 variant, any
// case, stored lowercase) on every client: Flutter, and Unity from the release
// that creates UUIDv4 IDs and re-identifies its older careers on the device.
// The pre-UUID Unity format ("career-" + the hex creation seed) is refused: it
// would publish the career's seed on public boards, and the columns are uuid.
export const CAREER_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Unity's pre-UUID form exactly as C# CareerIds.IsLegacyUnityId reads it: "career-" + lowercase hex (a long prints at
// most 16 digits). It is still refused; refusals that carry it say so with this reason, so a Unity client runs
// CareerSaveStore.ReIdentifyLegacyCareers and retries instead of reporting a broken request. Re-identification is
// necessary for such a request, not proof that the rest of it is valid.
export const CAREER_ID_REQUIRES_REID = "career_id_requires_reid";
const LEGACY_UNITY_CAREER_ID = /^career-[0-9a-f]{1,16}$/;

/** True for a pre-UUID Unity career ID ("career-" + lowercase hex seed). */
export function isLegacyUnityCareerId(value) {
  return typeof value === "string" && LEGACY_UNITY_CAREER_ID.test(value);
}

/** `{ reason }` to merge into a refusal body when the refused career ID is a pre-UUID Unity ID, else `{}`. */
export function careerIdRefusalReason(value) {
  return isLegacyUnityCareerId(value) ? { reason: CAREER_ID_REQUIRES_REID } : {};
}

/** The stored (lowercase) form of a career ID, or null when it is not a canonical UUID. */
export function careerIdentifier(value) {
  if (typeof value !== "string") return null;
  // Exactly the original uuid() check (elevenwardValidation.js cleanText + pattern).
  const trimmed = value.trim().replace(/[\u0000-\u001f\u007f]/g, "");
  return trimmed.length === 36 && CAREER_UUID_PATTERN.test(trimmed) ? trimmed.toLowerCase() : null;
}

/** True when a journal entry records a match the user played (C# PlayedMatchRules.ModeKey). */
export function isPlayedJournalEntry(entry) {
  return Boolean(entry) && typeof entry === "object" && Boolean(entry.metrics) &&
    typeof entry.metrics === "object" && Object.hasOwn(entry.metrics, "mode");
}

/**
 * Ranked policy: a career may appear on a ranked board only when its rules are simulation-only
 * and its snapshot records no played match.
 */
export function rankedCareerAllowed(rulesVersion, snapshot) {
  if (!RANKED_RULES_VERSIONS.has(rulesVersion)) return false;
  if (snapshot?.rulesVersion != null && !RANKED_RULES_VERSIONS.has(snapshot.rulesVersion)) return false;
  const journal = Array.isArray(snapshot?.matchJournal) ? snapshot.matchJournal : [];
  return !journal.some(isPlayedJournalEntry);
}
