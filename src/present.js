/*
 * Response shaping for the HTTP layer.
 *
 * Several fields on a match are objects keyed by player id — win probability,
 * ratings at acceptance, scorecards, escrow legs, the reconciled scores. That
 * is the right shape to store, because it cannot drift out of step with the
 * ids it describes. It is the wrong shape to hand to the client: Bubble's API
 * Connector addresses fields by literal name, so a key that is only known at
 * runtime is unreadable there, and the data behind it may as well not exist.
 *
 * So the stored record keeps its keyed objects and we mirror them onto flat
 * `...A` / `...B` fields on the way out, resolved against playerAId and
 * playerBId. Nothing is removed: callers that can read the keyed form still
 * get it. The mirrors are additive sugar for callers that cannot.
 *
 * Nested optional objects are flattened for the same reason. A field that is
 * absent on most records (dispute) or null until late in the lifecycle gives
 * the client nothing to infer a type from, so each leaf is surfaced
 * individually and explicitly as null rather than left missing.
 */

// Present rather than absent: a missing key tells a typed client nothing.
const at = (obj, id) =>
  obj && id && Object.prototype.hasOwnProperty.call(obj, id) ? obj[id] : null;

/*
 * Adds flat mirrors of every player-keyed field to a match. Returns a shallow
 * copy; the stored record is never touched.
 */
function presentMatch(match, { now = Date.now() } = {}) {
  if (!match || typeof match !== 'object' || !match.id) return match;

  const a = match.playerAId;
  const b = match.playerBId;
  const funded = match.escrow?.funded ?? [];
  const legs = match.escrow?.legs;
  const result = match.result;
  const dispute = match.dispute;

  return {
    ...match,

    // Frozen terms, per side.
    openingWinProbabilityA: at(match.openingWinProbability, a),
    openingWinProbabilityB: at(match.openingWinProbability, b),
    ratingAtAcceptanceA: at(match.ratingsAtAcceptance, a),
    ratingAtAcceptanceB: at(match.ratingsAtAcceptance, b),

    // Escrow, per side. The booleans save the client a list lookup on what is
    // the most-rendered piece of state in the app.
    fundedA: funded.includes(a),
    fundedB: funded.includes(b),
    escrowLegA: at(legs, a),
    escrowLegB: at(legs, b),

    // Cards as submitted, per side. Null until that player reports.
    scorecardA: at(match.scorecards, a),
    scorecardB: at(match.scorecards, b),

    // The reconciled numbers. Net is what decides the match, so it is the pair
    // a result screen actually renders.
    grossScoreA: at(result?.grossScores, a),
    grossScoreB: at(result?.grossScores, b),
    netScoreA: at(result?.netScores, a),
    netScoreB: at(result?.netScores, b),
    outcome: result?.outcome ?? null,
    winnerId: result?.winnerId ?? null,
    loserId: result?.loserId ?? null,

    /*
     * Dispute detail is absent entirely on a match that was never contested,
     * which leaves a typed client unable to describe the field at all. Flat
     * nulls let one definition of a match cover both cases, so an operator
     * view and a player view can share it.
     */
    disputeOpenedAt: dispute?.openedAt ?? null,
    disputeOpenedBy: dispute?.openedBy ?? null,
    disputeReason: dispute?.reason ?? null,
    disputeNote: dispute?.note ?? null,
    disputeResolvedAt: dispute?.resolvedAt ?? null,
    disputeResolution: dispute?.resolution ?? null,
    // Already fixed-key objects, so these need no flattening — only a reliable
    // empty list in place of an absent one.
    disputeDiscrepancies: dispute?.discrepancies ?? [],
    priorDisputes: match.priorDisputes ?? [],

    /*
     * Whether this match can still be contested. The client could derive it
     * from status and holdExpiresAt, but then the deadline rule would live in
     * two places and drift; a button that offers a dispute the service will
     * refuse is worse than no button.
     */
    reviewWindowOpen:
      match.status === 'live' ||
      match.status === 'awaiting_review' ||
      (match.status === 'settled' &&
        Boolean(match.holdExpiresAt) &&
        new Date(match.holdExpiresAt).getTime() > now),
  };
}

/*
 * The pairing assessment keys win probability by player id too, and the
 * preview handler adds wager ceilings the same way. Both are mirrored against
 * the ids the caller passed in, since a preview has no match to read them from.
 */
function presentAssessment(assessment, { playerAId, playerBId, limits } = {}) {
  if (!assessment || typeof assessment !== 'object') return assessment;

  return {
    ...assessment,
    winProbabilityA: at(assessment.winProbability, playerAId),
    winProbabilityB: at(assessment.winProbability, playerBId),
    maxWagerA: at(limits, playerAId),
    maxWagerB: at(limits, playerBId),
  };
}

/*
 * A feed entry pairs a challenge with the assessment of playing it. The
 * assessment is always against the requesting player, so that player is the
 * A side of the mirrors by construction.
 */
function presentFeedEntry(entry, viewerId) {
  if (!entry || typeof entry !== 'object' || !entry.challenge) return entry;

  return {
    ...entry,
    assessment: presentAssessment(entry.assessment, {
      playerAId: viewerId,
      playerBId: entry.challenge.creatorId,
    }),
  };
}

/*
 * The payout sweep hands back whole matches under `released`, because the
 * transfer plan attached during that transition is only ever handed out once.
 * `held` carries bare reasons rather than matches and is already flat.
 */
function presentPayouts(payouts, present = presentMatch) {
  if (!payouts || typeof payouts !== 'object') return payouts;
  return { ...payouts, released: (payouts.released ?? []).map((m) => present(m)) };
}

module.exports = { presentMatch, presentAssessment, presentFeedEntry, presentPayouts };
