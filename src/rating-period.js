const { updatePlayer, DEFAULT_TAU } = require('./glicko2');
const {
  updateCourseDifficulty,
  effectiveDifficulty,
} = require('./course-difficulty');
 
const VOLATILITY_SPIKE_THRESHOLD = 0.12;
const RATING_JUMP_THRESHOLD = 150;

function runRatingPeriod(input) {
  const {
    periodEnd,
    players = [],
    matches = [],
    courses = [],
    rounds = [],
    tau = DEFAULT_TAU,
  } = input;
 
  const snapshot = new Map();
  for (const p of players) {
    snapshot.set(p.id, {
      id: p.id,
      rating: p.rating,
      rd: p.rd,
      volatility: p.volatility,
    });
  }
 
  const perPlayerMatches = new Map();
  for (const p of players) perPlayerMatches.set(p.id, []);
 
  for (const m of matches) {
    const a = snapshot.get(m.playerAId);
    const b = snapshot.get(m.playerBId);

    if (!a) throw new Error(`Match references unknown player: ${m.playerAId}`);
    if (!b) throw new Error(`Match references unknown player: ${m.playerBId}`);
 
    if (m.scoreA !== 0 && m.scoreA !== 0.5 && m.scoreA !== 1) {
      throw new Error(
        `Invalid scoreA "${m.scoreA}" — must be 0, 0.5, or 1`
      );
    }
 
    perPlayerMatches.get(a.id).push({
      opponentRating: b.rating,
      opponentRd: b.rd,
      score: m.scoreA,
    });
 
    perPlayerMatches.get(b.id).push({
      opponentRating: a.rating,
      opponentRd: a.rd,
      score: 1 - m.scoreA,
    });
  }
 
  const updatedPlayers = [];
  const flags = [];
 
  for (const p of players) {
    const before = snapshot.get(p.id);
    const playerMatches = perPlayerMatches.get(p.id);
    const after = updatePlayer(before, playerMatches, tau);
 
    updatedPlayers.push({
      id: p.id,
      rating: round2(after.rating),
      rd: round2(after.rd),
      volatility: round6(after.volatility),
      matchesPlayed: playerMatches.length,
    });
 
    if (playerMatches.length > 0) {
      if (after.volatility > VOLATILITY_SPIKE_THRESHOLD) {
        flags.push({
          playerId: p.id,
          reason: 'volatility_anomaly',
          detail: `Volatility ${after.volatility.toFixed(4)} exceeds ${VOLATILITY_SPIKE_THRESHOLD}`,
          severity: 'review',
        });
      }
 
      const jump = Math.abs(after.rating - before.rating);
      if (jump > RATING_JUMP_THRESHOLD) {
        flags.push({
          playerId: p.id,
          reason: 'rating_spike',
          detail: `Rating moved ${jump.toFixed(1)} in one period (${before.rating.toFixed(0)} -> ${after.rating.toFixed(0)})`,
          severity: 'review',
        });
      }
    }
  }
 
  const pairCounts = new Map();
  for (const m of matches) {
    const key = [m.playerAId, m.playerBId].sort().join('::');
    pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
  }
  for (const [key, count] of pairCounts) {
    if (count > 3) {
      const [a, b] = key.split('::');
      flags.push({
        playerId: a,
        counterpartyId: b,
        reason: 'repeat_pairing',
        detail: `${count} wagers between the same two players in one period`,
        severity: 'review',
      });
    }
  }
 
  const roundsByCourse = new Map();
  for (const r of rounds) {
    if (!roundsByCourse.has(r.courseId)) roundsByCourse.set(r.courseId, []);
    const p = snapshot.get(r.playerId);
    if (!p) continue; 
    roundsByCourse.get(r.courseId).push({
      playerRating: p.rating,
      grossTotal: r.grossTotal,
    });
  }
 
  const updatedCourses = courses.map((c) => {
    const cRounds = roundsByCourse.get(c.id) ?? [];
    const result = updateCourseDifficulty(c, cRounds);
 
    const effective = effectiveDifficulty({
      difficultyParam: result.difficultyParam,
      difficultyConfidence: result.difficultyConfidence,
    });
 
    return {
      id: c.id,
      difficultyParam: round3(result.difficultyParam),
      difficultyConfidence: result.difficultyConfidence,
      effectiveDifficulty: round3(effective),
      isActive: effective !== 0,
      roundsAdded: result.roundsAdded,
    };
  });
 
  return {
    periodEnd,
    players: updatedPlayers,
    courses: updatedCourses,
    flags,
  };
}
 
const round2 = (n) => Math.round(n * 100) / 100;
const round3 = (n) => Math.round(n * 1000) / 1000;
const round6 = (n) => Math.round(n * 1e6) / 1e6;
 
module.exports = {
  runRatingPeriod,
  VOLATILITY_SPIKE_THRESHOLD,
  RATING_JUMP_THRESHOLD,
};