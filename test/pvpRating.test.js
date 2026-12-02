import assert from "node:assert/strict";
import test from "node:test";
import { INITIAL_PVP_RATING, pvpRankedTier, resetPvpRating, updatePvpRating } from "../src/pvpRating.js";

test("A-12: Glickman's published Glicko-2 example", () => {
  const next = updatePvpRating({ rating: 1500, rd: 200, volatility: 0.06 }, [
    { opponent: { rating: 1400, rd: 30 }, score: 1 },
    { opponent: { rating: 1550, rd: 100 }, score: 0 },
    { opponent: { rating: 1700, rd: 300 }, score: 0 },
  ]);
  assert.ok(Math.abs(next.rating - 1464.06) < 0.02, next.rating);
  assert.ok(Math.abs(next.rd - 151.52) < 0.01, next.rd);
  assert.ok(Math.abs(next.volatility - 0.05999) < 0.00001, next.volatility);
});

test("ratings update once per match and keep uncertainty at season rollover", () => {
  const winner = updatePvpRating(INITIAL_PVP_RATING, [{ opponent: INITIAL_PVP_RATING, score: 1 }]);
  const loser = updatePvpRating(INITIAL_PVP_RATING, [{ opponent: INITIAL_PVP_RATING, score: 0 }]);
  assert.ok(winner.rating > 1500);
  assert.ok(loser.rating < 1500);
  assert.equal(pvpRankedTier(loser.rating), "bronze");
  assert.equal(pvpRankedTier(winner.rating), "silver");
  assert.ok(winner.rd < 350);
  assert.equal(winner.rd, loser.rd);
  const reset = resetPvpRating({ rating: 1800, rd: 100, volatility: 0.06 });
  assert.deepEqual(reset, { rating: 1650, rd: 200, volatility: 0.06 });
});
