const { Store, newId } = require('./store');
const { DEFAULT_RATING, DEFAULT_RD, DEFAULT_VOLATILITY } = require('./glicko2');
const { assessPairing, withinBand, defaultBand, rankOpenChallenges, FORMATS, DEFAULT_OPEN_BAND } = require('./matchmaking');
const {
  quote,
  assertWagerAllowed,
  assertTransition,
  holdExpiresAt,
  payoutPlan,
  refundPlan,
  maxWagerFor,
} = require('./wager');
const { applySubmission, reconcile, computeResult } = require('./scoring');
const { screenPairing, screenSettlement, holdsFunds } = require('./integrity');

const CHALLENGE_TTL_HOURS = 72;

class VantageService {
  constructor({ store = new Store(), now = () => new Date() } = {}) {
    this.store = store;
    this.now = now;
  }

  // ---------------------------------------------------------------- players

  createPlayer({ displayName, email }) {
    if (!displayName) throw badRequest('displayName is required');
    const player = {
      id: newId('plr'),
      displayName,
      email: email ?? null,
      rating: DEFAULT_RATING,
      rd: DEFAULT_RD,
      volatility: DEFAULT_VOLATILITY,
      matchesPlayed: 0,
      kycStatus: 'unverified',
      status: 'active',
      stripeAccountId: null,
      createdAt: this.nowIso(),
    };
    this.store.put('players', player);
    this.audit({ actorId: player.id, action: 'player.created', subject: player.id });
    return player;
  }

  /*
   * Called from the Stripe Identity webhook once a verification session
   * reports `verified`. The Connect account id must be on file first, or we
   * would have nowhere to send winnings.
   */
  markVerified(playerId, { stripeAccountId }) {
    if (!stripeAccountId) throw badRequest('stripeAccountId is required to complete verification');
    const player = this.store.require('players', playerId);
    player.kycStatus = 'verified';
    player.stripeAccountId = stripeAccountId;
    this.store.put('players', player);
    this.audit({ actorId: playerId, action: 'player.verified', subject: playerId });
    return player;
  }

  suspendPlayer(playerId, reason) {
    const player = this.store.require('players', playerId);
    player.status = 'suspended';
    this.store.put('players', player);
    this.audit({ action: 'player.suspended', subject: playerId, detail: { reason } });
    return player;
  }

  getPlayer(playerId) {
    const player = this.store.require('players', playerId);
    return { ...player, maxWagerCents: maxWagerFor(player) };
  }

  // ---------------------------------------------------------------- courses

  createCourse({ name, totalPar, placeId = null, lat = null, lng = null }) {
    if (!name) throw badRequest('name is required');
    if (!Number.isInteger(totalPar)) throw badRequest('totalPar must be a whole number');
    const course = {
      id: newId('crs'),
      name,
      totalPar,
      placeId,
      lat,
      lng,
      difficultyParam: 0,
      difficultyConfidence: 0,
      createdAt: this.nowIso(),
    };
    this.store.put('courses', course);
    this.audit({ action: 'course.created', subject: course.id });
    return course;
  }

  // ------------------------------------------------------------- challenges

  createChallenge({
    creatorId,
    type,
    opponentId = null,
    courseId,
    playByDate = null,
    wagerAmountCents,
    format = 'net',
    bandWidth = DEFAULT_OPEN_BAND,
  }) {
    if (type !== 'direct' && type !== 'open') throw badRequest('type must be "direct" or "open"');
    if (!FORMATS.includes(format)) throw badRequest(`format must be one of ${FORMATS.join(', ')}`);

    const creator = this.store.require('players', creatorId);
    const course = this.store.require('courses', courseId);
    quote(wagerAmountCents);
    assertWagerAllowed(creator, wagerAmountCents);

    const challenge = {
      id: newId('chl'),
      type,
      creatorId,
      creatorRating: creator.rating,
      opponentId: type === 'direct' ? opponentId : null,
      courseId: course.id,
      playByDate,
      wagerAmountCents,
      format,
      status: 'open',
      createdAt: this.nowIso(),
      expiresAt: new Date(this.now().getTime() + CHALLENGE_TTL_HOURS * 3600 * 1000).toISOString(),
      ...(type === 'open' ? defaultBand(creator.rating, bandWidth) : { ratingBandMin: null, ratingBandMax: null }),
    };

    if (type === 'direct') {
      if (!opponentId) throw badRequest('opponentId is required for a direct challenge');
      const opponent = this.store.require('players', opponentId);
      assertWagerAllowed(opponent, wagerAmountCents);
      const assessment = assessPairing({ playerA: creator, playerB: opponent, format });
      if (!assessment.allowed) {
        throw conflict(`Pairing not permitted: ${assessment.reasons.join(', ')}`, 'PAIRING_REJECTED');
      }
    }

    this.store.put('challenges', challenge);
    this.audit({ actorId: creatorId, action: 'challenge.created', subject: challenge.id, detail: { type, wagerAmountCents } });
    return challenge;
  }

  listOpenChallenges(playerId) {
    const player = this.store.require('players', playerId);
    const playersById = Object.fromEntries(this.store.all('players').map((p) => [p.id, p]));

    const visible = this.store
      .find('challenges', (c) => c.status === 'open' && !this.isExpired(c))
      .filter((c) => (c.type === 'direct' ? c.opponentId === playerId : true));

    const direct = visible
      .filter((c) => c.type === 'direct')
      .map((c) => ({
        challenge: c,
        assessment: assessPairing({ playerA: player, playerB: playersById[c.creatorId], format: c.format }),
      }));

    const open = rankOpenChallenges({
      player,
      challenges: visible.filter((c) => c.type === 'open'),
      playersById,
    });

    return { direct, open };
  }

  cancelChallenge(challengeId, actorId) {
    const challenge = this.store.require('challenges', challengeId);
    if (challenge.creatorId !== actorId) throw forbidden('Only the creator can cancel a challenge');
    if (challenge.status !== 'open') throw conflict(`Challenge is ${challenge.status}, not open`);
    challenge.status = 'cancelled';
    this.store.put('challenges', challenge);
    this.audit({ actorId, action: 'challenge.cancelled', subject: challengeId });
    return challenge;
  }

  /*
   * Acceptance is where the match terms are frozen. Ratings keep moving after
   * this point, but the strokes and odds a player agreed to must not.
   */
  acceptChallenge(challengeId, accepterId) {
    const challenge = this.store.require('challenges', challengeId);
    const accepter = this.store.require('players', accepterId);

    if (challenge.status !== 'open') throw conflict(`Challenge is ${challenge.status}, not open`);
    if (this.isExpired(challenge)) {
      challenge.status = 'expired';
      this.store.put('challenges', challenge);
      throw conflict('Challenge has expired', 'CHALLENGE_EXPIRED');
    }
    if (challenge.creatorId === accepterId) throw badRequest('Cannot accept your own challenge');
    if (challenge.type === 'direct' && challenge.opponentId !== accepterId) {
      throw forbidden('This challenge was issued to a different player');
    }

    const creator = this.store.require('players', challenge.creatorId);
    assertWagerAllowed(accepter, challenge.wagerAmountCents);
    assertWagerAllowed(creator, challenge.wagerAmountCents);

    if (challenge.type === 'open' && !withinBand(challenge, accepter)) {
      throw conflict(
        `Rating ${Math.round(accepter.rating)} is outside the challenge band ${challenge.ratingBandMin}-${challenge.ratingBandMax}`,
        'OUTSIDE_BAND'
      );
    }

    const assessment = assessPairing({ playerA: creator, playerB: accepter, format: challenge.format });
    if (!assessment.allowed) {
      throw conflict(`Pairing not permitted: ${assessment.reasons.join(', ')}`, 'PAIRING_REJECTED');
    }

    const screening = screenPairing({
      playerA: creator,
      playerB: accepter,
      wagerAmountCents: challenge.wagerAmountCents,
      priorMatches: this.matchesBetween(creator.id, accepter.id),
      now: this.now(),
    });
    if (screening.blocked) {
      throw conflict('Match blocked by integrity screening', 'INTEGRITY_BLOCK');
    }

    const pricing = quote(challenge.wagerAmountCents);
    const match = {
      id: newId('mtc'),
      challengeId: challenge.id,
      playerAId: creator.id,
      playerBId: accepter.id,
      courseId: challenge.courseId,
      format: challenge.format,
      playByDate: challenge.playByDate,

      // Frozen terms.
      strokesGiven: assessment.strokesGiven,
      strokeReceiverId: assessment.strokeReceiverId,
      favoredPlayerId: assessment.favoredPlayerId,
      openingWinProbability: assessment.winProbability,
      ratingsAtAcceptance: { [creator.id]: creator.rating, [accepter.id]: accepter.rating },

      wagerAmountCents: challenge.wagerAmountCents,
      pricing,

      status: 'pending_funding',
      escrow: { funded: [], legs: {} },
      scorecards: {},
      result: null,
      flags: screening.flags,
      payout: null,
      ratedInPeriodId: null,
      createdAt: this.nowIso(),
      settledAt: null,
      holdExpiresAt: null,
    };

    challenge.status = 'accepted';
    challenge.matchId = match.id;
    this.store.put('challenges', challenge);
    this.store.put('matches', match);
    this.audit({
      actorId: accepterId,
      action: 'challenge.accepted',
      subject: match.id,
      detail: { challengeId, strokesGiven: match.strokesGiven, flags: screening.flags.length },
    });
    return match;
  }

  // ------------------------------------------------------------------ escrow

  /*
   * Records one player's stake as held. The Stripe PaymentIntent is authorised
   * and captured upstream; we only ever store its id, never card data.
   */
  fundMatch(matchId, playerId, { paymentIntentId }) {
    if (!paymentIntentId) throw badRequest('paymentIntentId is required');
    const match = this.store.require('matches', matchId);
    if (match.status !== 'pending_funding') throw conflict(`Match is ${match.status}, not awaiting funding`);
    if (playerId !== match.playerAId && playerId !== match.playerBId) {
      throw forbidden(`Player ${playerId} is not in match ${matchId}`);
    }
    if (match.escrow.legs[playerId]) throw conflict(`Player ${playerId} has already funded this match`);

    match.escrow.legs[playerId] = {
      paymentIntentId,
      amountCents: match.pricing.stakePerPlayerCents,
      heldAt: this.nowIso(),
    };
    match.escrow.funded.push(playerId);

    if (match.escrow.funded.length === 2) {
      assertTransition(match.status, 'live');
      match.status = 'live';
    }

    this.store.put('matches', match);
    this.audit({ actorId: playerId, action: 'match.funded', subject: matchId, detail: { status: match.status } });
    return match;
  }

  /*
   * Abandons a match. Unfunded matches are simply cancelled; funded ones
   * release every stake that was collected.
   */
  voidMatch(matchId, reason) {
    const match = this.store.require('matches', matchId);
    const target = match.status === 'pending_funding' ? 'cancelled' : 'voided';
    assertTransition(match.status, target);

    match.status = target;
    match.payout = match.escrow.funded.length > 0 ? refundPlan(match, reason) : null;
    this.store.put('matches', match);
    this.audit({ action: `match.${target}`, subject: matchId, detail: { reason } });
    return match;
  }

  // ----------------------------------------------------------------- scoring

  submitScorecard(matchId, submission) {
    const match = this.store.require('matches', matchId);
    if (match.status !== 'live' && match.status !== 'awaiting_review') {
      throw conflict(`Match is ${match.status}; scores cannot be submitted`);
    }

    applySubmission(match, submission);
    if (match.status === 'live') {
      assertTransition(match.status, 'awaiting_review');
      match.status = 'awaiting_review';
    }

    const reconciliation = reconcile(match);
    this.store.put('matches', match);
    this.audit({
      actorId: submission.playerId,
      action: 'match.score_submitted',
      subject: matchId,
      detail: { state: reconciliation.state },
    });

    if (reconciliation.state === 'agreed') {
      return this.settleMatch(matchId);
    }

    if (reconciliation.state === 'mismatch') {
      assertTransition(match.status, 'disputed');
      match.status = 'disputed';
      match.dispute = {
        openedAt: this.nowIso(),
        openedBy: 'system',
        reason: 'scorecard_mismatch',
        discrepancies: reconciliation.discrepancies,
      };
      this.store.put('matches', match);
      this.audit({ action: 'match.disputed', subject: matchId, detail: match.dispute });
      return match;
    }

    this.store.put('matches', match);
    return match;
  }

  disputeMatch(matchId, playerId, note) {
    const match = this.store.require('matches', matchId);
    assertTransition(match.status, 'disputed');
    match.status = 'disputed';
    match.dispute = { openedAt: this.nowIso(), openedBy: playerId, reason: 'player_contested', note: note ?? null };
    this.store.put('matches', match);
    this.audit({ actorId: playerId, action: 'match.disputed', subject: matchId, detail: match.dispute });
    return match;
  }

  /*
   * Operator override. `grossScores` is the reviewed card that becomes the
   * number of record; omitting it voids the match and refunds both stakes.
   */
  resolveDispute(matchId, { grossScores = null, actorId = 'operator', note = null }) {
    const match = this.store.require('matches', matchId);
    if (match.status !== 'disputed') throw conflict(`Match is ${match.status}, not disputed`);

    match.dispute.resolvedAt = this.nowIso();
    match.dispute.note = note;

    if (!grossScores) {
      match.dispute.resolution = 'voided';
      this.store.put('matches', match);
      return this.voidMatch(matchId, 'dispute_unresolvable');
    }

    match.dispute.resolution = 'adjudicated';
    this.store.put('matches', match);
    this.audit({ actorId, action: 'match.dispute_resolved', subject: matchId, detail: { grossScores } });
    return this.settleMatch(matchId, grossScores);
  }

  settleMatch(matchId, grossOverrides = null) {
    const match = this.store.require('matches', matchId);
    assertTransition(match.status, 'settled');

    match.result = computeResult(match, grossOverrides);
    match.status = 'settled';
    match.settledAt = this.nowIso();
    match.holdExpiresAt = holdExpiresAt(match.settledAt);

    const course = this.store.require('courses', match.courseId);
    const playerA = this.store.require('players', match.playerAId);
    const playerB = this.store.require('players', match.playerBId);

    const screening = screenSettlement({
      match,
      course,
      players: [playerA, playerB],
      priorMatches: this.matchesBetween(playerA.id, playerB.id).filter((m) => m.id !== match.id),
    });
    match.flags = [...match.flags, ...screening.flags];

    for (const player of [playerA, playerB]) {
      player.matchesPlayed += 1;
      this.store.put('players', player);
    }

    this.store.put('matches', match);
    this.audit({
      action: 'match.settled',
      subject: matchId,
      detail: { outcome: match.result.outcome, winnerId: match.result.winnerId, flags: screening.flags.length },
    });
    return match;
  }

  // ----------------------------------------------------------------- payouts

  /*
   * Sweeps every settled match whose chargeback hold has lapsed. Matches
   * carrying unreviewed flags are held back for an operator.
   */
  releasePayouts({ includeFlagged = false } = {}) {
    const now = this.now();
    const released = [];
    const held = [];

    for (const match of this.store.find('matches', (m) => m.status === 'settled')) {
      if (new Date(match.holdExpiresAt) > now) {
        held.push({ matchId: match.id, reason: 'hold_active', until: match.holdExpiresAt });
        continue;
      }
      const blocking = match.flags.filter(holdsFunds);
      if (blocking.length > 0 && !includeFlagged) {
        held.push({
          matchId: match.id,
          reason: 'awaiting_integrity_review',
          flags: blocking.map((f) => f.reason),
        });
        continue;
      }

      assertTransition(match.status, 'paid_out');
      match.status = 'paid_out';
      match.payout = { ...payoutPlan(match), executedAt: this.nowIso() };
      this.store.put('matches', match);
      this.audit({ action: 'match.paid_out', subject: match.id, detail: match.payout });
      released.push(match);
    }

    return { released, held };
  }

  // ------------------------------------------------------------------- misc

  matchesBetween(playerAId, playerBId) {
    return this.store.find(
      'matches',
      (m) =>
        (m.playerAId === playerAId && m.playerBId === playerBId) ||
        (m.playerAId === playerBId && m.playerBId === playerAId)
    );
  }

  /*
   * The operator queue: flags on matches that have not yet been closed out,
   * newest first. Informational flags are excluded by default so the queue
   * only shows what is actually holding money.
   */
  openFlags({ includeInfo = false } = {}) {
    return this.store
      .find('matches', (m) => m.flags.length > 0 && m.status !== 'paid_out' && m.status !== 'voided')
      .flatMap((m) =>
        m.flags
          .filter((f) => includeInfo || holdsFunds(f))
          .map((f) => ({ ...f, matchId: m.id, matchStatus: m.status, at: m.createdAt }))
      )
      .sort((a, b) => new Date(b.at) - new Date(a.at));
  }

  isExpired(challenge) {
    return new Date(challenge.expiresAt) <= this.now();
  }

  audit({ actorId = null, action, subject, detail = null }) {
    const entry = { id: newId('aud'), at: this.nowIso(), actorId, action, subject, detail };
    this.store.put('auditLog', entry);
    return entry;
  }

  auditTrail(subject) {
    return this.store.find('auditLog', (e) => e.subject === subject).sort((a, b) => new Date(a.at) - new Date(b.at));
  }

  nowIso() {
    return this.now().toISOString();
  }
}

function err(message, code, status) {
  const e = new Error(message);
  e.code = code;
  e.status = status;
  return e;
}
const badRequest = (m) => err(m, 'BAD_REQUEST', 400);
const forbidden = (m) => err(m, 'FORBIDDEN', 403);
const conflict = (m, code = 'CONFLICT') => err(m, code, 409);

module.exports = { VantageService, CHALLENGE_TTL_HOURS };
