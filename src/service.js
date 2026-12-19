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
const {
  assertIntentUnused,
  checkConnectAccount,
  checkPaymentIntent,
  simulationEnabledFromEnv,
} = require('./payments');

const CHALLENGE_TTL_HOURS = 72;

// A 9-hole par-3 course is about 27; the longest 18-hole courses reach 80.
const MIN_TOTAL_PAR = 27;
const MAX_TOTAL_PAR = 80;

// Widening past the pairing ceiling would make the band meaningless.
const MAX_BAND_WIDTH = 600;

// How long an accepted match may sit waiting for both stakes.
const FUNDING_WINDOW_HOURS = 24;

// How long a funded match may go unplayed before the stakes go back.
const PLAY_WINDOW_DAYS = 14;

// How long the second player has to submit once the first one has.
const SUBMISSION_WINDOW_DAYS = 7;

class VantageService {
  constructor({
    store = new Store(),
    now = () => new Date(),
    simulatedPayments = simulationEnabledFromEnv(),
  } = {}) {
    this.store = store;
    this.now = now;
    /*
     * When true, stake and payout identifiers are minted here rather than
     * taken from the caller — see src/payments.js. Nothing in this mode
     * moves real money, and the service refuses live-looking Stripe ids so
     * that a half-configured deploy cannot straddle the two.
     */
    this.simulatedPayments = simulatedPayments;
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
   *
   * `stripeAccountId` is the payout destination and this route is
   * actor-bound, so a player can name their own. See src/payments.js for
   * why that is survivable only while the destination cannot receive real
   * money, and what changes when it can.
   */
  markVerified(playerId, { stripeAccountId } = {}) {
    const account = checkConnectAccount({
      simulated: this.simulatedPayments,
      supplied: stripeAccountId,
    });
    const player = this.store.require('players', playerId);
    player.kycStatus = 'verified';
    player.stripeAccountId = account;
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

  /*
   * Idempotent on placeId. Courses are created by whichever player first picks
   * one from the map, so the same club gets submitted over and over by
   * different people — and a duplicate row is not merely untidy. Difficulty is
   * calibrated per course from the rounds played on it, and it needs ten
   * rounds before it applies at all, so splitting one real course across three
   * records can keep every copy permanently below that threshold. The ratings
   * then quietly lose the course adjustment they were supposed to get.
   *
   * Courses without a placeId (hand-entered, no map pick) are not deduped:
   * name matching would collide every "Municipal Golf Course" in the country.
   */
  createCourse({ name, totalPar, placeId = null, lat = null, lng = null }) {
    if (!name) throw badRequest('name is required');
    if (!Number.isInteger(totalPar)) throw badRequest('totalPar must be a whole number');
    /*
     * `totalPar` drives `expectedScore`, which is how the settlement screen
     * decides whether a round is anomalous — the only review-severity flag
     * that holds a payout. A course created with par 0 can never trigger it
     * (play your win-trades there and the money releases unreviewed); one
     * with par 1,000,000 triggers it on every match (a payout-denial grief).
     * Real courses are 27 to 80.
     */
    if (totalPar < MIN_TOTAL_PAR || totalPar > MAX_TOTAL_PAR) {
      throw badRequest(`totalPar ${totalPar} is outside the plausible range ${MIN_TOTAL_PAR}-${MAX_TOTAL_PAR}`);
    }
    for (const [label, value] of [['lat', lat], ['lng', lng]]) {
      if (value === null || value === undefined) continue;
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw badRequest(`${label} must be a number`);
      }
    }
    if (lat !== null && lat !== undefined && (lat < -90 || lat > 90)) {
      throw badRequest('lat must be between -90 and 90');
    }
    if (lng !== null && lng !== undefined && (lng < -180 || lng > 180)) {
      throw badRequest('lng must be between -180 and 180');
    }

    if (placeId) {
      const existing = this.store.find('courses', (c) => c.placeId === placeId)[0];
      // Returned as-is: the stored difficulty is worth more than a fresher name.
      if (existing) return existing;
    }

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
    /*
     * The band is what stops a sharp listing an open challenge that every
     * weaker player qualifies for. Unchecked, the creator sets it: a width
     * of 100000 covers the whole roster, a negative one inverts the band so
     * nobody can accept, and a string concatenates into the stored record
     * ("1500abc") and poisons it. MAX_NET_RATING_GAP still backstops the
     * pairing, but that is a far wider net than the band is meant to be.
     */
    if (!Number.isInteger(bandWidth) || bandWidth <= 0 || bandWidth > MAX_BAND_WIDTH) {
      throw badRequest(`bandWidth must be a whole number between 1 and ${MAX_BAND_WIDTH}`);
    }
    playByDate = normaliseOptionalDate(playByDate, 'playByDate');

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
   *
   * Idempotent on paymentIntentId, because Stripe redelivers a webhook until
   * it gets a 2xx. Replaying the same intent returns the match unchanged
   * rather than erroring, which would otherwise leave the endpoint retrying
   * forever and eventually disabled.
   */
  fundMatch(matchId, playerId, { paymentIntentId } = {}) {
    const match = this.store.require('matches', matchId);
    if (playerId !== match.playerAId && playerId !== match.playerBId) {
      throw forbidden(`Player ${playerId} is not in match ${matchId}`);
    }

    checkPaymentIntent({ simulated: this.simulatedPayments, supplied: paymentIntentId });

    const existing = match.escrow.legs[playerId];
    if (existing) {
      if (existing.paymentIntentId === paymentIntentId) return match;
      throw conflict(
        `Player ${playerId} already funded match ${matchId} with a different payment intent`
      );
    }

    // Past the replay branch, so a genuine webhook retry is unaffected: this
    // only rejects an id already spent on some *other* match.
    assertIntentUnused(this.store, paymentIntentId, matchId);

    if (match.status !== 'pending_funding') throw conflict(`Match is ${match.status}, not awaiting funding`);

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

    applySubmission(match, submission, this.nowIso());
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

  // True while a settled match's funds are still held and therefore recoverable.
  withinPayoutHold(match) {
    return Boolean(match.holdExpiresAt) && new Date(match.holdExpiresAt) > this.now();
  }

  disputeMatch(matchId, playerId, note) {
    const match = this.store.require('matches', matchId);

    /*
     * A settled match can still be contested, but only until the hold lapses.
     * Before that the money is sitting in escrow and unwinding costs nothing
     * but an operator's time; after it, the transfers have gone out and a
     * reversal means clawing funds back from a player who has already been
     * paid. Refusing here is what keeps the second case from arising.
     */
    if (match.status === 'settled' && !this.withinPayoutHold(match)) {
      throw conflict(
        `The review window for match ${matchId} closed at ${match.holdExpiresAt}`,
        'REVIEW_WINDOW_CLOSED'
      );
    }

    assertTransition(match.status, 'disputed');

    /*
     * A match can reach `settled` by adjudication and then be contested
     * again, so keep the resolved dispute rather than writing over it. An
     * operator reviewing the second complaint needs to see how the first one
     * was decided, and the audit log alone makes that a reconstruction job.
     */
    if (match.dispute?.resolvedAt) {
      match.priorDisputes = [...(match.priorDisputes ?? []), match.dispute];
    }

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
    /*
     * Dedupe rather than append. A match can settle more than once —
     * settled -> disputed -> resolve -> settled is a legal path — and
     * re-running the screen would otherwise stack a second copy of every
     * flag into the operator queue on each adjudication.
     */
    const seen = new Set(match.flags.map((f) => `${f.reason}:${f.playerId ?? ''}`));
    for (const flag of screening.flags) {
      const key = `${flag.reason}:${flag.playerId ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      match.flags = [...match.flags, flag];
    }

    /*
     * The stake ladder counts rounds played, not times settled. Without
     * this guard four dispute-and-adjudicate cycles on a single match took
     * a brand-new account from the $25 tier to the $100 tier without it
     * ever teeing off again — which is precisely the sandbagging the
     * ladder exists to slow down.
     */
    if (!match.countedForLadder) {
      match.countedForLadder = true;
      for (const player of [playerA, playerB]) {
        player.matchesPlayed += 1;
        this.store.put('players', player);
      }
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

  // -------------------------------------------------------------- housekeeping

  /*
   * Challenges expire by time, but nothing notices until someone tries to
   * accept one. This closes them out so the status reflects reality.
   */
  expireChallenges() {
    const expired = [];
    for (const challenge of this.store.find('challenges', (c) => c.status === 'open')) {
      if (!this.isExpired(challenge)) continue;
      challenge.status = 'expired';
      this.store.put('challenges', challenge);
      this.audit({ action: 'challenge.expired', subject: challenge.id });
      expired.push(challenge);
    }
    return expired;
  }

  /*
   * Money must never sit in escrow indefinitely because someone lost interest.
   * Three ways a match stalls, and each needs a different answer:
   *
   *   never funded     -> cancel, refunding whichever stake did arrive
   *   funded, unplayed -> void, refunding both
   *   one card only    -> dispute, because auto-awarding the pot to whoever
   *                       submitted first would be trivially gameable
   */
  sweepAbandonedMatches() {
    const now = this.now();
    const cancelled = [];
    const voided = [];
    const disputed = [];

    for (const match of this.store.find('matches', (m) => m.status === 'pending_funding')) {
      if (now < hoursAfter(match.createdAt, FUNDING_WINDOW_HOURS)) continue;
      cancelled.push(this.voidMatch(match.id, 'funding_window_elapsed'));
    }

    for (const match of this.store.find('matches', (m) => m.status === 'live')) {
      // Never trust this to be a usable date: an unparseable one would make
      // every comparison below false and void a live match on the next pass.
      const from = parseableDate(match.playByDate) ?? match.createdAt;
      if (now < daysAfter(from, PLAY_WINDOW_DAYS)) continue;
      voided.push(this.voidMatch(match.id, 'never_played'));
    }

    for (const match of this.store.find('matches', (m) => m.status === 'awaiting_review')) {
      const submitted = Object.values(match.scorecards);
      if (submitted.length !== 1) continue;
      if (now < daysAfter(submitted[0].submittedAt, SUBMISSION_WINDOW_DAYS)) continue;

      assertTransition(match.status, 'disputed');
      match.status = 'disputed';
      match.dispute = {
        openedAt: this.nowIso(),
        openedBy: 'system',
        reason: 'opponent_never_submitted',
        waitingOn: submitted[0].playerId === match.playerAId ? match.playerBId : match.playerAId,
      };
      this.store.put('matches', match);
      this.audit({ action: 'match.disputed', subject: match.id, detail: match.dispute });
      disputed.push(match);
    }

    return { cancelled, voided, disputed };
  }

  /*
   * One call for the scheduled job: expire stale listings, unstick abandoned
   * matches, then release anything whose hold has lapsed.
   *
   * This returns whole match objects rather than ids, and that is deliberate.
   * Each of these transitions attaches a `payout` plan the caller still has to
   * execute — refunds for a cancelled or voided match, transfers for a
   * released one — and this response is the only time that plan is handed
   * out, because the status has already moved by the time it is written. A
   * second call to /payouts/release would find nothing left in `settled`. An
   * id-only response would therefore record the money as moved while giving
   * the caller nothing to move it with.
   */
  runHousekeeping() {
    const expiredChallenges = this.expireChallenges().map((c) => c.id);
    const abandoned = this.sweepAbandonedMatches();
    const payouts = this.releasePayouts();

    return { ranAt: this.nowIso(), expiredChallenges, abandoned, payouts };
  }

  // ------------------------------------------------------------------- misc

  /*
   * Every match the player is in, newest first.
   *
   * The service was written for a caller that already held its own copy of
   * the data and only needed the authoritative parts computed; a phone holds
   * nothing, so without this there is no way to answer "what am I playing?"
   * short of walking every match id the client has ever seen.
   */
  listPlayerMatches(playerId) {
    this.store.require('players', playerId);
    return this.store
      .find('matches', (m) => m.playerAId === playerId || m.playerBId === playerId)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  }

  /*
   * Challenges this player issued. `listOpenChallenges` deliberately answers
   * the opposite question — what is open TO me — so without this neither call
   * shows a player their own outbox.
   */
  listPlayerChallenges(playerId) {
    this.store.require('players', playerId);
    return this.store
      .find('challenges', (c) => c.creatorId === playerId)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  }

  /*
   * Opponent picker. Returns the fields needed to choose someone to play and
   * nothing else — in particular not email or the Connect account id, which
   * have no business leaving the account they belong to.
   */
  directory({ query = null, excludeId = null, limit = 50 } = {}) {
    const needle = typeof query === 'string' ? query.trim().toLowerCase() : '';
    return this.store
      .all('players')
      .filter((p) => p.id !== excludeId)
      .filter((p) => p.status === 'active')
      .filter((p) => (needle ? p.displayName.toLowerCase().includes(needle) || p.id === query : true))
      .sort((a, b) => a.displayName.localeCompare(b.displayName))
      .slice(0, Math.max(1, Math.min(200, limit)))
      .map((p) => publicPlayer(p));
  }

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

/*
 * The shape of another player as seen by someone who is not them. Email and
 * the Stripe account id are omitted deliberately: the directory exists so a
 * player can pick an opponent, and neither field helps with that.
 */
function publicPlayer(player) {
  return {
    id: player.id,
    displayName: player.displayName,
    rating: player.rating,
    rd: player.rd,
    matchesPlayed: player.matchesPlayed,
    kycStatus: player.kycStatus,
    status: player.status,
    maxWagerCents: maxWagerFor(player),
    createdAt: player.createdAt,
  };
}

const hoursAfter = (iso, hours) => new Date(new Date(iso).getTime() + hours * 3600 * 1000);
const daysAfter = (iso, days) => hoursAfter(iso, days * 24);

// Returns the value only if it is a date we can actually do arithmetic on.
const parseableDate = (iso) =>
  typeof iso === 'string' && iso !== '' && !Number.isNaN(new Date(iso).getTime()) ? iso : null;

/*
 * Optional dates arrive from form tooling as empty strings as often as they
 * arrive absent, and the two mean the same thing. Anything else that will not
 * parse is a caller error worth surfacing now, rather than a silent Invalid
 * Date that only shows up later as a wrongly voided match.
 */
function normaliseOptionalDate(value, field) {
  if (value === null || value === undefined || value === '') return null;
  const ok = parseableDate(value);
  if (!ok) throw badRequest(`${field} must be an ISO date string`);
  return ok;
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

module.exports = {
  VantageService,
  publicPlayer,
  CHALLENGE_TTL_HOURS,
  FUNDING_WINDOW_HOURS,
  PLAY_WINDOW_DAYS,
  SUBMISSION_WINDOW_DAYS,
};
