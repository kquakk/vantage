const { toGlicko2Scale, E } = require('./glicko2');
const { POINTS_PER_STROKE } = require('./course-difficulty');

// Scratch matches carry no strokes, so the raw gap is the whole story.
const MAX_GROSS_RATING_GAP = 150;

// Past ~6 strokes a handicap stops predicting outcomes reliably.
const MAX_NET_RATING_GAP = 600;

// One stroke per hole is the ceiling for an 18-hole round.
const MAX_STROKES_GIVEN = 18;

const DEFAULT_OPEN_BAND = 200;

// Outside this the match is lopsided enough that we surface a warning.
const FAIR_WIN_PROBABILITY_MARGIN = 0.1;

const FORMATS = ['net', 'gross'];

/*
 * Whole strokes the favorite concedes to close a rating gap. Golf scorecards
 * only handle whole strokes, so the rounding residual is what actually decides
 * who stays favored — see `assessPairing`.
 */
function strokesGiven(favoredRating, underdogRating) {
  const raw = (favoredRating - underdogRating) / POINTS_PER_STROKE;
  return Math.min(MAX_STROKES_GIVEN, Math.round(raw));
}

/*
 * Probability the first player wins, widening the curve by both players'
 * uncertainty so provisional ratings produce less confident predictions.
 */
function winProbability(a, b) {
  const { mu: muA, phi: phiA } = toGlicko2Scale(a.rating, a.rd);
  const { mu: muB, phi: phiB } = toGlicko2Scale(b.rating, b.rd);
  return E(muA, muB, Math.hypot(phiA, phiB));
}

/*
 * Everything the app needs to show a player before they accept: who is favored,
 * the strokes that level it, and whether the pairing clears our fairness gates.
 */
function assessPairing({ playerA, playerB, format = 'net', maxRatingGap = null }) {
  if (!FORMATS.includes(format)) {
    throw new Error(`Unknown format "${format}" — expected one of ${FORMATS.join(', ')}`);
  }

  const gap = Math.abs(playerA.rating - playerB.rating);
  const favoredPlayerId =
    playerA.rating === playerB.rating
      ? null
      : playerA.rating > playerB.rating
        ? playerA.id
        : playerB.id;

  const strokes = format === 'net' && favoredPlayerId ? strokesGiven(
    Math.max(playerA.rating, playerB.rating),
    Math.min(playerA.rating, playerB.rating)
  ) : 0;

  // Credit the strokes to the underdog before predicting, so the quoted odds
  // describe the match as it will actually be played.
  const handicapped = {
    a: { ...playerA, rating: playerA.rating + (favoredPlayerId === playerB.id ? strokes * POINTS_PER_STROKE : 0) },
    b: { ...playerB, rating: playerB.rating + (favoredPlayerId === playerA.id ? strokes * POINTS_PER_STROKE : 0) },
  };

  const probabilityA = winProbability(handicapped.a, handicapped.b);

  const ceiling = maxRatingGap ?? (format === 'gross' ? MAX_GROSS_RATING_GAP : MAX_NET_RATING_GAP);
  const reasons = [];
  if (playerA.id === playerB.id) reasons.push('same_player');
  if (gap > ceiling) {
    reasons.push(
      format === 'gross' ? 'rating_gap_exceeds_scratch_limit' : 'rating_gap_exceeds_handicap_limit'
    );
  }

  const warnings = [];
  if (Math.abs(probabilityA - 0.5) > FAIR_WIN_PROBABILITY_MARGIN) {
    warnings.push('lopsided_odds');
  }

  return {
    format,
    ratingGap: round1(gap),
    favoredPlayerId,
    strokesGiven: strokes,
    // Who receives the strokes on the card.
    strokeReceiverId: strokes === 0 ? null : favoredPlayerId === playerA.id ? playerB.id : playerA.id,
    winProbability: { [playerA.id]: round4(probabilityA), [playerB.id]: round4(1 - probabilityA) },
    fairness: round4(1 - Math.abs(probabilityA - 0.5) * 2),
    allowed: reasons.length === 0,
    reasons,
    warnings,
  };
}

/*
 * Open challenges advertise a rating band. A player may only accept one they
 * sit inside, which stops a sharp from picking off every soft listing.
 */
function withinBand(challenge, player) {
  const min = challenge.ratingBandMin ?? challenge.creatorRating - DEFAULT_OPEN_BAND;
  const max = challenge.ratingBandMax ?? challenge.creatorRating + DEFAULT_OPEN_BAND;
  return player.rating >= min && player.rating <= max;
}

function defaultBand(rating, width = DEFAULT_OPEN_BAND) {
  return { ratingBandMin: rating - width, ratingBandMax: rating + width };
}

/*
 * Orders the open-challenge feed by how even the match would be, then by stake,
 * so the first thing a player sees is the fairest game available to them.
 */
function rankOpenChallenges({ player, challenges, playersById }) {
  return challenges
    .filter((c) => c.status === 'open' && c.creatorId !== player.id && withinBand(c, player))
    .map((c) => {
      const creator = playersById[c.creatorId];
      const assessment = assessPairing({ playerA: player, playerB: creator, format: c.format });
      return { challenge: c, assessment };
    })
    .filter(({ assessment }) => assessment.allowed)
    .sort(
      (x, y) =>
        y.assessment.fairness - x.assessment.fairness ||
        x.challenge.wagerAmountCents - y.challenge.wagerAmountCents ||
        // Keep the feed order stable across refetches when everything else ties.
        x.challenge.id.localeCompare(y.challenge.id)
    );
}

const round1 = (n) => Math.round(n * 10) / 10;
const round4 = (n) => Math.round(n * 1e4) / 1e4;

module.exports = {
  assessPairing,
  strokesGiven,
  winProbability,
  withinBand,
  defaultBand,
  rankOpenChallenges,
  FORMATS,
  MAX_GROSS_RATING_GAP,
  MAX_NET_RATING_GAP,
  MAX_STROKES_GIVEN,
  DEFAULT_OPEN_BAND,
  FAIR_WIN_PROBABILITY_MARGIN,
};
