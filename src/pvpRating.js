const scale = 173.7178;
const tau = 0.5;
const epsilon = 0.000001;

export const INITIAL_PVP_RATING = Object.freeze({ rating: 1500, rd: 350, volatility: 0.06 });

export function resetPvpRating(previous) {
  return {
    rating: 1500 + 0.5 * (previous.rating - 1500),
    rd: Math.max(previous.rd, 200),
    volatility: previous.volatility,
  };
}

export function pvpRankedTier(rating) {
  if (rating >= 1900) return "elite";
  if (rating >= 1700) return "gold";
  if (rating >= 1500) return "silver";
  return "bronze";
}

function newVolatility(phi, volatility, variance, delta) {
  const logVariance = Math.log(volatility ** 2);
  function f(x) {
    const ex = Math.exp(x);
    return ex * (delta ** 2 - phi ** 2 - variance - ex) /
      (2 * (phi ** 2 + variance + ex) ** 2) - (x - logVariance) / tau ** 2;
  }
  let lower = logVariance;
  let upper;
  if (delta ** 2 > phi ** 2 + variance) {
    upper = Math.log(delta ** 2 - phi ** 2 - variance);
  } else {
    let step = 1;
    while (f(logVariance - step * tau) < 0) step += 1;
    upper = logVariance - step * tau;
  }

  // Glickman's Step 5 follows the Illinois modification of regula falsi.
  let atLower = f(lower);
  let atUpper = f(upper);
  while (Math.abs(upper - lower) > epsilon) {
    const candidate = lower + (lower - upper) * atLower / (atUpper - atLower);
    const atCandidate = f(candidate);
    if (atCandidate * atUpper <= 0) {
      lower = upper;
      atLower = atUpper;
    } else {
      atLower /= 2;
    }
    upper = candidate;
    atUpper = atCandidate;
  }
  return Math.exp(lower / 2);
}

// Each actual match is a single rating period. A list also lets the published
// multi-opponent example exercise the exact same formula as production.
export function updatePvpRating(player, results) {
  const mu = (player.rating - 1500) / scale;
  const phi = player.rd / scale;
  if (results.length === 0) {
    return { ...player, rd: scale * Math.hypot(phi, player.volatility) };
  }

  let precision = 0;
  let surprise = 0;
  for (const { opponent, score } of results) {
    const theirPhi = opponent.rd / scale;
    const g = 1 / Math.sqrt(1 + 3 * theirPhi ** 2 / Math.PI ** 2);
    const expected = 1 / (1 + Math.exp(-g * (mu - (opponent.rating - 1500) / scale)));
    precision += g ** 2 * expected * (1 - expected);
    surprise += g * (score - expected);
  }
  const variance = 1 / precision;
  const volatility = newVolatility(phi, player.volatility, variance, variance * surprise);
  const nextPhi = 1 / Math.sqrt(1 / (phi ** 2 + volatility ** 2) + precision);
  return {
    rating: scale * (mu + nextPhi ** 2 * surprise) + 1500,
    rd: scale * nextPhi,
    volatility,
  };
}
