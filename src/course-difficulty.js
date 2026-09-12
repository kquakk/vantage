const CONFIDENCE_K = 20;

const MAX_DIFFICULTY = 6.0;

const MIN_ROUNDS_TO_APPLY = 10;

const MAX_STEP = 0.5;

const POINTS_PER_STROKE = 100;

function expectedScore(playerRating, coursePar, courseDifficulty, baselineRating = 1500) {
  const strokesFromRating = (baselineRating - playerRating) / POINTS_PER_STROKE;
  return coursePar + courseDifficulty + strokesFromRating;
}

function updateCourseDifficulty(course, rounds) {
  const current = course.difficultyParam ?? 0;
  const confidence = course.difficultyConfidence ?? 0;
 
  if (!rounds || rounds.length === 0) {
    return {
      difficultyParam: current,
      difficultyConfidence: confidence,
      roundsAdded: 0,
    };
  }

  let residualSum = 0;
  for (const r of rounds) {
    const predicted = expectedScore(r.playerRating, course.totalPar, current);
    residualSum += r.grossTotal - predicted;
  }
  const meanResidual = residualSum / rounds.length;
 
  const newConfidence = confidence + rounds.length;

  const damping = newConfidence / (newConfidence + CONFIDENCE_K);
  let step = meanResidual * damping;

  step = Math.max(-MAX_STEP, Math.min(MAX_STEP, step));

  const updated = Math.max(
    -MAX_DIFFICULTY,
    Math.min(MAX_DIFFICULTY, current + step)
  );
 
  return {
    difficultyParam: updated,
    difficultyConfidence: newConfidence,
    roundsAdded: rounds.length,
  };
}

function effectiveDifficulty(course) {
  if ((course.difficultyConfidence ?? 0) < MIN_ROUNDS_TO_APPLY) return 0;
  return course.difficultyParam ?? 0;
}

function netScore(grossTotal, course) {
  return grossTotal - effectiveDifficulty(course);
}
 
module.exports = {
  updateCourseDifficulty,
  effectiveDifficulty,
  expectedScore,
  netScore,
  CONFIDENCE_K,
  MAX_DIFFICULTY,
  MIN_ROUNDS_TO_APPLY,
  MAX_STEP,
  POINTS_PER_STROKE,
};