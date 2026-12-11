import {
  MODERN_RULES_VERSIONS,
  PERK_RULES_VERSIONS,
  PLAYED_MATCH_RULES_VERSIONS,
  isPlayedJournalEntry,
} from "./elevenwardRules.js";

const object = (value) =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const integer = (value, min, max) =>
  Number.isInteger(value) && value >= min && value <= max;
const text = (value, max) =>
  typeof value === "string" &&
  value.length >= 1 &&
  value.length <= max &&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
const roleBounds = {
  keyPasses: 3,
  chancesCreated: 3,
  successfulDribbles: 3,
  tackles: 6,
  interceptions: 2,
  cleanSheets: 1,
  playerOfMatchAwards: 1,
};
// Unity played matches record the user's own line.
// The core bounds none of these counts (PlayedMatch only refuses negatives), so
// these are reviewed transport ceilings: two digits per match for the counted
// stats, one clean sheet and one player-of-the-match award per match.
export const PLAYED_ROLE_BOUNDS = Object.freeze({
  keyPasses: 99,
  chancesCreated: 99,
  successfulDribbles: 99,
  tackles: 99,
  interceptions: 99,
  cleanSheets: 1,
  playerOfMatchAwards: 1,
});
// Played scores exclude the shootout; the stored score adds one for its winner.
export const PLAYED_MATCH_MAX_GOALS = 99;
const PLAYED_MODES = new Set(["whole", "moments"]);
const PLAYED_COUNT_METRICS = new Set(["shots", "shotsOnTarget", "bigChances"]);
const PERK_FLAG_KEY = "career.perks.v1";
const ARCHETYPES = new Set([
  "poacher", "targetForward", "completeForward", "touchlineWinger", "invertedWinger", "wideCreator",
  "playmaker", "boxToBox", "ballWinner", "stopper", "ballPlayingCentreBack", "attackingFullback",
]);

export function boundedRoleStats(value, maxMatches, bounds = roleBounds) {
  if (
    !object(value) ||
    Object.keys(value).some((key) => !Object.hasOwn(bounds, key))
  )
    return false;
  return Object.entries(bounds).every(([key, bound]) =>
    integer(value[key] ?? 0, 0, maxMatches * bound),
  );
}

/**
 * C# CareerPerkProgression.TryRead for policy v1: "1|<archetype>|<mask>", a
 * canonical 0-511 mask whose nodes have their prerequisites and whose total cost
 * (tier + 1 per node) does not exceed one point per five appearances, capped at 18.
 */
export function validPerkFlag(raw, archetype, appearances) {
  if (typeof raw !== "string" || raw.length > 80) return false;
  const parts = raw.split("|");
  if (parts.length !== 3 || parts[0] !== "1" || parts[1] !== archetype || !ARCHETYPES.has(archetype)) return false;
  if (!/^(?:0|[1-9][0-9]{0,2})$/.test(parts[2])) return false;
  const mask = Number(parts[2]);
  if (mask > 511) return false;
  const earned = Math.min(18, Math.floor(Math.max(0, appearances) / 5));
  let spent = 0;
  for (let index = 0; index < 9; index += 1) {
    if ((mask & (1 << index)) === 0) continue;
    const tier = Math.floor(index / 3);
    if (tier > 0 && (mask & (1 << (index - 3))) === 0) return false;
    spent += tier + 1;
  }
  return spent <= earned;
}
export function modernRoleContribution(position, stats = {}) {
  stats ??= {};
  const r = Object.fromEntries(
    Object.keys(roleBounds).map((key) => [key, stats[key] ?? 0]),
  );
  switch (position) {
    case "striker":
      return r.playerOfMatchAwards * 15;
    case "winger":
      return (
        r.successfulDribbles * 0.4 +
        r.chancesCreated * 0.5 +
        r.playerOfMatchAwards * 15
      );
    case "midfielder":
      return (
        r.keyPasses * 0.5 + r.chancesCreated * 0.75 + r.playerOfMatchAwards * 15
      );
    case "defender":
      return (
        r.tackles * 0.25 +
        r.interceptions * 0.5 +
        r.cleanSheets * 4 +
        r.playerOfMatchAwards * 15
      );
    default:
      return 0;
  }
}
export function validateCareerFeatures(snapshot) {
  const playedRules = PLAYED_MATCH_RULES_VERSIONS.has(snapshot.rulesVersion);
  // A played week exists only on played-match rules, whatever the schema.
  if (!playedRules && Array.isArray(snapshot.matchJournal) &&
      snapshot.matchJournal.some(isPlayedJournalEntry))
    return false;
  // Older-schema careers on pre-modern rules predate these fields. Modern rules
  // are always checked, whatever schema they claim.
  if (snapshot.schemaVersion < 14 && !MODERN_RULES_VERSIONS.has(snapshot.rulesVersion))
    return true;
  const appearances = snapshot.player?.appearances ?? 0,
    caps = snapshot.nationalTeam?.caps ?? 0;
  if (!integer(appearances, 0, 800) || !integer(caps, 0, 200)) return false;
  if (!boundedRoleStats(snapshot.roleStats ?? {}, appearances + caps,
      playedRules ? PLAYED_ROLE_BOUNDS : roleBounds))
    return false;
  const matches = snapshot.matchJournal ?? [],
    decisions = snapshot.decisionJournal ?? [];
  if (
    !Array.isArray(matches) ||
    matches.length > 40 ||
    !Array.isArray(decisions) ||
    decisions.length > 40
  )
    return false;
  for (const item of matches) {
    const played = isPlayedJournalEntry(item);
    // Only played-match rules record played weeks, and only a selected player plays.
    if (played && (!playedRules || item.appeared !== true || !PLAYED_MODES.has(item.metrics.mode)))
      return false;
    const maxScore = played ? PLAYED_MATCH_MAX_GOALS + 1 : 20;
    const maxGoals = played ? PLAYED_MATCH_MAX_GOALS : 8;
    // The played-week core stores a clamped rating. Simulated and imported
    // journal entries without a played mode retain the earlier range.
    const minRating = played ? 5 : 0;
    const maxRating = played ? 9.8 : 10;
    if (
      !object(item) ||
      !text(item.id, 180) ||
      !integer(item.season, 1, 21) ||
      !integer(item.week, 0, 60) ||
      !text(item.clubName, 160) ||
      !text(item.opponentName, 160) ||
      typeof item.isHome !== "boolean" ||
      typeof item.appeared !== "boolean" ||
      !integer(item.homeScore, 0, maxScore) ||
      !integer(item.awayScore, 0, maxScore) ||
      !integer(item.goals, 0, maxGoals) ||
      !integer(item.assists, 0, maxGoals) ||
      typeof item.rating !== "number" ||
      !Number.isFinite(item.rating) ||
      item.rating < minRating ||
      item.rating > maxRating ||
      !text(item.headline, 2000) ||
      !text(item.report, 8000) ||
      (item.competitionId != null && !text(item.competitionId, 128)) ||
      !boundedRoleStats(item.roleStats ?? {}, item.appeared ? 1 : 0,
        played ? PLAYED_ROLE_BOUNDS : roleBounds)
    )
      return false;
    const teamGoals = item.isHome ? item.homeScore : item.awayScore;
    if (item.goals + item.assists > teamGoals) return false;
    const metrics = item.metrics ?? {};
    if (
      !object(metrics) ||
      Object.keys(metrics).some(
        (key) =>
          ![
            "possession",
            "shots",
            "shotsOnTarget",
            "expectedGoals",
            "opponentExpectedGoals",
            "bigChances",
            "momentumSwings",
            "lateDrama",
            "comeback",
            ...(played ? ["mode"] : []),
          ].includes(key),
      )
    )
      return false;
    for (const [key, value] of Object.entries(metrics)) {
      if (key === "mode") continue;
      if (["lateDrama", "comeback"].includes(key)) {
        if (typeof value !== "boolean") return false;
      } else if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        value < 0 ||
        value > (played && PLAYED_COUNT_METRICS.has(key) ? 999 : 100)
      )
        return false;
    }
  }
  for (const item of decisions)
    if (
      !object(item) ||
      !integer(item.season, 1, 21) ||
      !integer(item.week, 0, 60) ||
      !text(item.eventId, 128) ||
      !text(item.choiceId, 128) ||
      !text(item.title, 2000) ||
      !text(item.choiceLabel, 2000) ||
      !text(item.outcome, 8000)
    )
      return false;
  const flags = snapshot.storyFlags ?? {};
  if (
    !object(flags) ||
    Object.keys(flags).length > 64 ||
    Object.entries(flags).some(
      ([key, value]) => !text(key, 128) || !text(value, 200),
    )
  )
    return false;
  // Keep this aligned with the core's IsPerkFamily predicate.
  if (
    PERK_RULES_VERSIONS.has(snapshot.rulesVersion) &&
    flags[PERK_FLAG_KEY] != null &&
    !validPerkFlag(flags[PERK_FLAG_KEY], snapshot.player?.archetype, appearances)
  )
    return false;
  if (
    flags["career.promotions"] != null &&
    !/^\d{1,2}$/.test(flags["career.promotions"])
  )
    return false;
  const shirtNumber = flags["career.shirt_number.v1"];
  if (shirtNumber != null && (!integer(Number(shirtNumber), 1, 99) || String(Number(shirtNumber)) !== shirtNumber)) return false;
  const goal = snapshot.careerGoal;
  if (
    goal != null &&
    (!object(goal) ||
      ![
        "appearances",
        "goals",
        "assists",
        "cleanSheets",
        "nationalSelection",
        "trophy",
        "promotion",
      ].includes(goal.kind) ||
      !integer(goal.target, 1, 5000) ||
      !integer(goal.startValue, 0, 5000) ||
      !integer(goal.chosenSeason, 1, 21) ||
      (goal.completedSeason != null &&
        !integer(goal.completedSeason, goal.chosenSeason, 21)))
  )
    return false;
  const loan = snapshot.activeLoan;
  if (loan != null) {
    const contract = loan.parentContract;
    if (
      !object(loan) ||
      !text(loan.parentClubId, 128) ||
      !text(loan.hostClubId, 128) ||
      loan.parentClubId === loan.hostClubId ||
      !integer(loan.returnSeason, 1, 21) ||
      !integer(loan.hostWageSharePercent ?? 100, 0, 100) ||
      !object(contract) ||
      !text(contract.clubId, 128) ||
      contract.clubId !== loan.parentClubId ||
      !integer(contract.seasonsRemaining, 0, 20) ||
      !integer(contract.weeklyWage, 0, 2 ** 52) ||
      !integer(contract.appearanceBonus, 0, 2 ** 52) ||
      !text(contract.promisedRole, 64) ||
      !integer(contract.roleSatisfaction, 0, 100)
    )
      return false;
  }
  return true;
}
