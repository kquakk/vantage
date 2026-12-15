const { newId } = require('./store');
const { runRatingPeriod } = require('./rating-period');
const { DEFAULT_TAU } = require('./glicko2');

/*
 * Glicko-2 is a batch algorithm: ratings are only correct when every result in
 * a period is evaluated against the ratings players held at the start of it.
 * Matches therefore settle and pay out immediately, but stay unrated until the
 * period closes here.
 */
function ratableMatches(store) {
  return store.find(
    'matches',
    (m) => m.result !== null && m.ratedInPeriodId === null && (m.status === 'settled' || m.status === 'paid_out')
  );
}

function buildInput(store, { periodEnd, tau = DEFAULT_TAU }) {
  const matches = ratableMatches(store);

  const engineMatches = matches.map((m) => ({
    playerAId: m.playerAId,
    playerBId: m.playerBId,
    scoreA: m.result.scoreA,
  }));

  // One round per player per match, used to calibrate course difficulty.
  const rounds = matches.flatMap((m) =>
    [m.playerAId, m.playerBId].map((playerId) => ({
      courseId: m.courseId,
      playerId,
      grossTotal: m.result.grossScores[playerId],
    }))
  );

  return {
    input: {
      periodEnd,
      tau,
      players: store.all('players').map((p) => ({ id: p.id, rating: p.rating, rd: p.rd, volatility: p.volatility })),
      matches: engineMatches,
      courses: store.all('courses').map((c) => ({
        id: c.id,
        totalPar: c.totalPar,
        difficultyParam: c.difficultyParam,
        difficultyConfidence: c.difficultyConfidence,
      })),
      rounds,
    },
    matches,
  };
}

function runPeriod(store, { periodEnd = new Date().toISOString(), tau = DEFAULT_TAU } = {}) {
  const { input, matches } = buildInput(store, { periodEnd, tau });
  const result = runRatingPeriod(input);

  const periodId = newId('per');
  const deltas = [];

  for (const updated of result.players) {
    const player = store.require('players', updated.id);
    deltas.push({
      playerId: player.id,
      before: { rating: player.rating, rd: player.rd, volatility: player.volatility },
      after: { rating: updated.rating, rd: updated.rd, volatility: updated.volatility },
      matchesInPeriod: updated.matchesPlayed,
    });

    // matchesPlayed on the player is a lifetime count maintained at settlement;
    // the engine's figure is per-period, so it must not overwrite it here.
    player.rating = updated.rating;
    player.rd = updated.rd;
    player.volatility = updated.volatility;
    store.put('players', player);
  }

  for (const updated of result.courses) {
    const course = store.require('courses', updated.id);
    course.difficultyParam = updated.difficultyParam;
    course.difficultyConfidence = updated.difficultyConfidence;
    course.effectiveDifficulty = updated.effectiveDifficulty;
    course.isCalibrated = updated.isActive;
    store.put('courses', course);
  }

  for (const match of matches) {
    match.ratedInPeriodId = periodId;
    store.put('matches', match);
  }

  const record = {
    id: periodId,
    periodEnd,
    tau,
    ranAt: new Date().toISOString(),
    matchesRated: matches.length,
    matchIds: matches.map((m) => m.id),
    deltas,
    courses: result.courses,
    flags: result.flags,
  };
  store.put('ratingPeriods', record);
  return record;
}

module.exports = { runPeriod, buildInput, ratableMatches };
