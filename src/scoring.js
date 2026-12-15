const MIN_GROSS_TOTAL = 50;
const MAX_GROSS_TOTAL = 200;

/*
 * Each player reports their own total AND what they saw the opponent shoot.
 * Two independent accounts of the same card is what lets us settle without a
 * referee: they either corroborate each other or the match goes to dispute.
 */
function validateSubmission(submission) {
  const { playerId, grossTotal, opponentGrossTotal, photoUrl, holes } = submission;

  if (!playerId) throw badRequest('playerId is required');
  if (!photoUrl) throw badRequest('A scorecard photo is required to submit a score');

  for (const [label, value] of [
    ['grossTotal', grossTotal],
    ['opponentGrossTotal', opponentGrossTotal],
  ]) {
    if (!Number.isInteger(value)) throw badRequest(`${label} must be a whole number of strokes`);
    if (value < MIN_GROSS_TOTAL || value > MAX_GROSS_TOTAL) {
      throw badRequest(`${label} ${value} is outside the plausible range ${MIN_GROSS_TOTAL}-${MAX_GROSS_TOTAL}`);
    }
  }

  if (holes) {
    const sum = holes.reduce((acc, n) => acc + n, 0);
    if (sum !== grossTotal) {
      throw badRequest(`Hole-by-hole scores sum to ${sum}, which does not match grossTotal ${grossTotal}`);
    }
  }
}

/*
 * `submittedAt` is injected rather than read from the clock here, so it comes
 * from the same source as every other timestamp on the match. The submission
 * window sweep compares against it, and the two must not drift apart.
 */
function applySubmission(match, submission, submittedAt = new Date().toISOString()) {
  validateSubmission(submission);

  const { playerId } = submission;
  if (playerId !== match.playerAId && playerId !== match.playerBId) {
    throw badRequest(`Player ${playerId} is not in match ${match.id}`);
  }
  if (match.scorecards[playerId]) {
    const err = badRequest(`Player ${playerId} has already submitted a scorecard for ${match.id}`);
    err.code = 'ALREADY_SUBMITTED';
    throw err;
  }

  match.scorecards[playerId] = {
    playerId,
    grossTotal: submission.grossTotal,
    opponentGrossTotal: submission.opponentGrossTotal,
    holes: submission.holes ?? null,
    photoUrl: submission.photoUrl,
    submittedAt,
  };
  return match;
}

/*
 * Cross-checks the two cards. A player's self-reported total is the number of
 * record; the opponent's attestation is what confirms it.
 */
function reconcile(match) {
  const a = match.scorecards[match.playerAId];
  const b = match.scorecards[match.playerBId];

  if (!a || !b) {
    return { state: 'awaiting_opponent', pending: !a ? match.playerAId : match.playerBId, discrepancies: [] };
  }

  const discrepancies = [];
  if (a.grossTotal !== b.opponentGrossTotal) {
    discrepancies.push({
      playerId: match.playerAId,
      selfReported: a.grossTotal,
      opponentReported: b.opponentGrossTotal,
    });
  }
  if (b.grossTotal !== a.opponentGrossTotal) {
    discrepancies.push({
      playerId: match.playerBId,
      selfReported: b.grossTotal,
      opponentReported: a.opponentGrossTotal,
    });
  }

  return {
    state: discrepancies.length === 0 ? 'agreed' : 'mismatch',
    pending: null,
    discrepancies,
  };
}

/*
 * Net score decides the match. Course difficulty deliberately plays no part
 * here — both players walked the same course, so it cancels out. It matters
 * only when the rating engine compares rounds across different courses.
 */
function computeResult(match, grossOverrides = null) {
  const gross = grossOverrides ?? {
    [match.playerAId]: match.scorecards[match.playerAId].grossTotal,
    [match.playerBId]: match.scorecards[match.playerBId].grossTotal,
  };

  const strokesFor = (playerId) => (match.strokeReceiverId === playerId ? match.strokesGiven : 0);

  const net = {
    [match.playerAId]: gross[match.playerAId] - strokesFor(match.playerAId),
    [match.playerBId]: gross[match.playerBId] - strokesFor(match.playerBId),
  };

  const netA = net[match.playerAId];
  const netB = net[match.playerBId];

  if (netA === netB) {
    return { outcome: 'push', winnerId: null, loserId: null, grossScores: gross, netScores: net, scoreA: 0.5 };
  }

  const aWins = netA < netB;
  return {
    outcome: 'win',
    winnerId: aWins ? match.playerAId : match.playerBId,
    loserId: aWins ? match.playerBId : match.playerAId,
    grossScores: gross,
    netScores: net,
    scoreA: aWins ? 1 : 0,
  };
}

function badRequest(message) {
  const err = new Error(message);
  err.code = err.code ?? 'BAD_REQUEST';
  return err;
}

module.exports = {
  validateSubmission,
  applySubmission,
  reconcile,
  computeResult,
  MIN_GROSS_TOTAL,
  MAX_GROSS_TOTAL,
};
