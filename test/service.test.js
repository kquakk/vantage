const test = require('node:test');
const assert = require('node:assert/strict');

const { Store } = require('../src/store');
const { VantageService } = require('../src/service');
const { runPeriod, ratableMatches } = require('../src/rating-run');
const { PAYOUT_HOLD_HOURS } = require('../src/wager');

function setup() {
  let now = new Date('2026-05-01T12:00:00Z');
  const store = new Store();
  const service = new VantageService({ store, now: () => now });

  const verifiedPlayer = (displayName) => {
    const p = service.createPlayer({ displayName });
    return service.markVerified(p.id, { stripeAccountId: `acct_${p.id}` });
  };

  return {
    service,
    store,
    verifiedPlayer,
    advanceHours: (h) => {
      now = new Date(now.getTime() + h * 3600 * 1000);
    },
  };
}

const photo = (tag) => `https://cdn.example/${tag}.jpg`;

test('a match runs from challenge to payout', () => {
  const { service, verifiedPlayer, advanceHours } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const course = service.createCourse({ name: 'Ridgeline', totalPar: 72 });

  const challenge = service.createChallenge({
    creatorId: a.id,
    type: 'direct',
    opponentId: b.id,
    courseId: course.id,
    wagerAmountCents: 2500,
  });
  assert.equal(challenge.status, 'open');

  let match = service.acceptChallenge(challenge.id, b.id);
  assert.equal(match.status, 'pending_funding');
  assert.equal(match.strokesGiven, 0, 'both players start at 1500');
  assert.equal(match.pricing.winnerPayoutCents, 4750);

  match = service.fundMatch(match.id, a.id, { paymentIntentId: 'pi_a' });
  assert.equal(match.status, 'pending_funding', 'one leg is not enough');

  match = service.fundMatch(match.id, b.id, { paymentIntentId: 'pi_b' });
  assert.equal(match.status, 'live');

  service.submitScorecard(match.id, {
    playerId: a.id,
    grossTotal: 80,
    opponentGrossTotal: 86,
    photoUrl: photo('a'),
  });
  match = service.submitScorecard(match.id, {
    playerId: b.id,
    grossTotal: 86,
    opponentGrossTotal: 80,
    photoUrl: photo('b'),
  });

  assert.equal(match.status, 'settled');
  assert.equal(match.result.winnerId, a.id);
  assert.equal(service.getPlayer(a.id).matchesPlayed, 1);

  const early = service.releasePayouts();
  assert.deepEqual(early.released, []);
  assert.equal(early.held[0].reason, 'hold_active');

  advanceHours(PAYOUT_HOLD_HOURS + 1);
  const { released } = service.releasePayouts();

  assert.equal(released.length, 1);
  assert.equal(released[0].status, 'paid_out');
  assert.deepEqual(released[0].payout.transfers, [
    { playerId: a.id, amountCents: 4750, reason: 'winner_payout' },
  ]);
});

test('contradicting scorecards send the match to dispute rather than settling it', () => {
  const { service, verifiedPlayer } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const course = service.createCourse({ name: 'Ridgeline', totalPar: 72 });

  const challenge = service.createChallenge({
    creatorId: a.id,
    type: 'direct',
    opponentId: b.id,
    courseId: course.id,
    wagerAmountCents: 1000,
  });
  let match = service.acceptChallenge(challenge.id, b.id);
  service.fundMatch(match.id, a.id, { paymentIntentId: 'pi_a' });
  service.fundMatch(match.id, b.id, { paymentIntentId: 'pi_b' });

  service.submitScorecard(match.id, { playerId: a.id, grossTotal: 80, opponentGrossTotal: 86, photoUrl: photo('a') });
  match = service.submitScorecard(match.id, {
    playerId: b.id,
    grossTotal: 86,
    opponentGrossTotal: 84,
    photoUrl: photo('b'),
  });

  assert.equal(match.status, 'disputed');
  assert.equal(match.dispute.reason, 'scorecard_mismatch');
  assert.equal(match.result, null, 'a disputed match must not settle');

  const resolved = service.resolveDispute(match.id, { grossScores: { [a.id]: 84, [b.id]: 86 } });
  assert.equal(resolved.status, 'settled');
  assert.equal(resolved.result.winnerId, a.id);
  assert.equal(resolved.dispute.resolution, 'adjudicated');
});

test('an unresolvable dispute voids the match and refunds both stakes', () => {
  const { service, verifiedPlayer } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const course = service.createCourse({ name: 'Ridgeline', totalPar: 72 });

  const challenge = service.createChallenge({
    creatorId: a.id,
    type: 'direct',
    opponentId: b.id,
    courseId: course.id,
    wagerAmountCents: 1000,
  });
  const match = service.acceptChallenge(challenge.id, b.id);
  service.fundMatch(match.id, a.id, { paymentIntentId: 'pi_a' });
  service.fundMatch(match.id, b.id, { paymentIntentId: 'pi_b' });
  service.disputeMatch(match.id, a.id, 'he moved my ball');

  const voided = service.resolveDispute(match.id, { grossScores: null });

  assert.equal(voided.status, 'voided');
  assert.equal(voided.payout.transfers.length, 2);
  assert.ok(voided.payout.transfers.every((t) => t.amountCents === 1000));
});

test('an unfunded match cancels rather than voiding, with nothing to refund', () => {
  const { service, verifiedPlayer } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const course = service.createCourse({ name: 'Ridgeline', totalPar: 72 });

  const challenge = service.createChallenge({
    creatorId: a.id,
    type: 'direct',
    opponentId: b.id,
    courseId: course.id,
    wagerAmountCents: 1000,
  });
  const match = service.acceptChallenge(challenge.id, b.id);
  const cancelled = service.voidMatch(match.id, 'never_funded');

  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.payout, null);
});

test('verification gates challenge creation', () => {
  const { service } = setup();
  const unverified = service.createPlayer({ displayName: 'Nope' });
  const course = service.createCourse({ name: 'Ridgeline', totalPar: 72 });

  assert.throws(
    () =>
      service.createChallenge({
        creatorId: unverified.id,
        type: 'open',
        courseId: course.id,
        wagerAmountCents: 1000,
      }),
    { code: 'NOT_ELIGIBLE' }
  );
});

test('a new account cannot open a challenge above its stake ceiling', () => {
  const { service, verifiedPlayer } = setup();
  const a = verifiedPlayer('Ada');
  const course = service.createCourse({ name: 'Ridgeline', totalPar: 72 });

  assert.throws(
    () => service.createChallenge({ creatorId: a.id, type: 'open', courseId: course.id, wagerAmountCents: 50000 }),
    { code: 'LIMIT_EXCEEDED' }
  );
});

test('a direct challenge is only acceptable by its named opponent', () => {
  const { service, verifiedPlayer } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const c = verifiedPlayer('Cora');
  const course = service.createCourse({ name: 'Ridgeline', totalPar: 72 });

  const challenge = service.createChallenge({
    creatorId: a.id,
    type: 'direct',
    opponentId: b.id,
    courseId: course.id,
    wagerAmountCents: 1000,
  });

  assert.throws(() => service.acceptChallenge(challenge.id, c.id), { code: 'FORBIDDEN' });
  assert.throws(() => service.acceptChallenge(challenge.id, a.id), /Cannot accept your own/);
  assert.doesNotThrow(() => service.acceptChallenge(challenge.id, b.id));
});

test('an accepted challenge cannot be accepted twice', () => {
  const { service, verifiedPlayer } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const course = service.createCourse({ name: 'Ridgeline', totalPar: 72 });

  const challenge = service.createChallenge({
    creatorId: a.id,
    type: 'open',
    courseId: course.id,
    wagerAmountCents: 1000,
  });
  service.acceptChallenge(challenge.id, b.id);

  assert.throws(() => service.acceptChallenge(challenge.id, b.id), /not open/);
});

test('an open challenge rejects a player outside its rating band', () => {
  const { service, store, verifiedPlayer } = setup();
  const a = verifiedPlayer('Ada');
  const sharp = verifiedPlayer('Sharp');
  const course = service.createCourse({ name: 'Ridgeline', totalPar: 72 });

  const challenge = service.createChallenge({
    creatorId: a.id,
    type: 'open',
    courseId: course.id,
    wagerAmountCents: 1000,
    bandWidth: 100,
  });

  sharp.rating = 1900;
  store.put('players', sharp);

  assert.throws(() => service.acceptChallenge(challenge.id, sharp.id), { code: 'OUTSIDE_BAND' });
});

test('a challenge expires and cannot be accepted afterwards', () => {
  const { service, verifiedPlayer, advanceHours } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const course = service.createCourse({ name: 'Ridgeline', totalPar: 72 });

  const challenge = service.createChallenge({
    creatorId: a.id,
    type: 'open',
    courseId: course.id,
    wagerAmountCents: 1000,
  });

  advanceHours(73);
  assert.throws(() => service.acceptChallenge(challenge.id, b.id), { code: 'CHALLENGE_EXPIRED' });
  assert.equal(service.store.require('challenges', challenge.id).status, 'expired');
});

test('the open feed excludes expired listings', () => {
  const { service, verifiedPlayer, advanceHours } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const course = service.createCourse({ name: 'Ridgeline', totalPar: 72 });

  service.createChallenge({ creatorId: a.id, type: 'open', courseId: course.id, wagerAmountCents: 1000 });
  assert.equal(service.listOpenChallenges(b.id).open.length, 1);

  advanceHours(73);
  assert.equal(service.listOpenChallenges(b.id).open.length, 0);
});

test('the feed separates direct invitations from the open board', () => {
  const { service, verifiedPlayer } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const c = verifiedPlayer('Cora');
  const course = service.createCourse({ name: 'Ridgeline', totalPar: 72 });

  service.createChallenge({
    creatorId: a.id,
    type: 'direct',
    opponentId: b.id,
    courseId: course.id,
    wagerAmountCents: 1000,
  });
  service.createChallenge({ creatorId: c.id, type: 'open', courseId: course.id, wagerAmountCents: 1000 });

  const feed = service.listOpenChallenges(b.id);
  assert.equal(feed.direct.length, 1);
  assert.equal(feed.open.length, 1);

  // Cora was not invited to Ada's direct challenge.
  assert.equal(service.listOpenChallenges(c.id).direct.length, 0);
});

test('a stake can only be posted once, and only by a participant', () => {
  const { service, verifiedPlayer } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const c = verifiedPlayer('Cora');
  const course = service.createCourse({ name: 'Ridgeline', totalPar: 72 });

  const challenge = service.createChallenge({
    creatorId: a.id,
    type: 'direct',
    opponentId: b.id,
    courseId: course.id,
    wagerAmountCents: 1000,
  });
  const match = service.acceptChallenge(challenge.id, b.id);

  service.fundMatch(match.id, a.id, { paymentIntentId: 'pi_a' });
  assert.throws(() => service.fundMatch(match.id, a.id, { paymentIntentId: 'pi_a2' }), /already funded/);
  assert.throws(() => service.fundMatch(match.id, c.id, { paymentIntentId: 'pi_c' }), { code: 'FORBIDDEN' });
  assert.throws(() => service.fundMatch(match.id, b.id, {}), /paymentIntentId is required/);
});

test('scores cannot be submitted before both stakes are held', () => {
  const { service, verifiedPlayer } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const course = service.createCourse({ name: 'Ridgeline', totalPar: 72 });

  const challenge = service.createChallenge({
    creatorId: a.id,
    type: 'direct',
    opponentId: b.id,
    courseId: course.id,
    wagerAmountCents: 1000,
  });
  const match = service.acceptChallenge(challenge.id, b.id);

  assert.throws(
    () =>
      service.submitScorecard(match.id, {
        playerId: a.id,
        grossTotal: 80,
        opponentGrossTotal: 86,
        photoUrl: photo('a'),
      }),
    /scores cannot be submitted/
  );
});

test('match terms stay frozen when ratings move after acceptance', () => {
  const { service, store, verifiedPlayer } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const course = service.createCourse({ name: 'Ridgeline', totalPar: 72 });

  a.rating = 1700;
  store.put('players', a);

  const challenge = service.createChallenge({
    creatorId: a.id,
    type: 'direct',
    opponentId: b.id,
    courseId: course.id,
    wagerAmountCents: 1000,
  });
  const match = service.acceptChallenge(challenge.id, b.id);
  assert.equal(match.strokesGiven, 2);
  assert.equal(match.strokeReceiverId, b.id);

  // Ada's rating jumps after the terms were agreed.
  a.rating = 2000;
  store.put('players', a);

  const reread = service.store.require('matches', match.id);
  assert.equal(reread.strokesGiven, 2, 'agreed strokes must not change');
  assert.equal(reread.ratingsAtAcceptance[a.id], 1700);
});

test('a score anomaly withholds the payout until an operator clears it', () => {
  const { service, store, verifiedPlayer, advanceHours } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  for (const p of [a, b]) {
    p.matchesPlayed = 30;
    store.put('players', p);
  }
  const course = service.createCourse({ name: 'Ridgeline', totalPar: 72 });

  const challenge = service.createChallenge({
    creatorId: a.id,
    type: 'direct',
    opponentId: b.id,
    courseId: course.id,
    wagerAmountCents: 2500,
  });
  const match = service.acceptChallenge(challenge.id, b.id);
  assert.deepEqual(match.flags, [], 'two seasoned accounts at a mid stake are unremarkable');

  service.fundMatch(match.id, a.id, { paymentIntentId: 'pi_a' });
  service.fundMatch(match.id, b.id, { paymentIntentId: 'pi_b' });

  // A 1500 rating predicts par 72; a 60 is twelve strokes better than that.
  service.submitScorecard(match.id, { playerId: a.id, grossTotal: 60, opponentGrossTotal: 86, photoUrl: photo('a') });
  const settled = service.submitScorecard(match.id, {
    playerId: b.id,
    grossTotal: 86,
    opponentGrossTotal: 60,
    photoUrl: photo('b'),
  });
  assert.ok(settled.flags.some((f) => f.reason === 'score_anomaly'));

  advanceHours(PAYOUT_HOLD_HOURS + 1);

  const withheld = service.releasePayouts();
  assert.deepEqual(withheld.released, []);
  assert.equal(withheld.held[0].reason, 'awaiting_integrity_review');
  assert.deepEqual(withheld.held[0].flags, ['score_anomaly']);
  assert.equal(service.openFlags().length, 1);

  const overridden = service.releasePayouts({ includeFlagged: true });
  assert.equal(overridden.released.length, 1);
});

test('informational flags are recorded but never hold a payout', () => {
  const { service, verifiedPlayer, advanceHours } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const course = service.createCourse({ name: 'Ridgeline', totalPar: 72 });

  // Both accounts are brand new and betting their full 2500 ceiling.
  const challenge = service.createChallenge({
    creatorId: a.id,
    type: 'direct',
    opponentId: b.id,
    courseId: course.id,
    wagerAmountCents: 2500,
  });
  const match = service.acceptChallenge(challenge.id, b.id);

  assert.equal(match.flags.filter((f) => f.reason === 'new_account_max_stake').length, 2);
  assert.ok(match.flags.every((f) => f.severity === 'info'));

  service.fundMatch(match.id, a.id, { paymentIntentId: 'pi_a' });
  service.fundMatch(match.id, b.id, { paymentIntentId: 'pi_b' });
  service.submitScorecard(match.id, { playerId: a.id, grossTotal: 80, opponentGrossTotal: 86, photoUrl: photo('a') });
  service.submitScorecard(match.id, { playerId: b.id, grossTotal: 86, opponentGrossTotal: 80, photoUrl: photo('b') });

  advanceHours(PAYOUT_HOLD_HOURS + 1);

  assert.equal(service.releasePayouts().released.length, 1, 'info flags must not gate money');
  assert.equal(service.openFlags().length, 0, 'and must stay out of the operator queue');
  assert.equal(service.openFlags({ includeInfo: true }).length, 0, 'a paid-out match leaves the queue');
});

test('every state change lands in the audit trail', () => {
  const { service, verifiedPlayer } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const course = service.createCourse({ name: 'Ridgeline', totalPar: 72 });

  const challenge = service.createChallenge({
    creatorId: a.id,
    type: 'direct',
    opponentId: b.id,
    courseId: course.id,
    wagerAmountCents: 1000,
  });
  const match = service.acceptChallenge(challenge.id, b.id);
  service.fundMatch(match.id, a.id, { paymentIntentId: 'pi_a' });
  service.fundMatch(match.id, b.id, { paymentIntentId: 'pi_b' });
  service.submitScorecard(match.id, { playerId: a.id, grossTotal: 80, opponentGrossTotal: 86, photoUrl: photo('a') });
  service.submitScorecard(match.id, { playerId: b.id, grossTotal: 86, opponentGrossTotal: 80, photoUrl: photo('b') });

  const actions = service.auditTrail(match.id).map((e) => e.action);
  assert.deepEqual(actions, [
    'challenge.accepted',
    'match.funded',
    'match.funded',
    'match.score_submitted',
    'match.score_submitted',
    'match.settled',
  ]);
  assert.ok(service.auditTrail(a.id).some((e) => e.action === 'player.verified'));
});

test('a rating period rates settled matches exactly once', () => {
  const { service, verifiedPlayer, store } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const course = service.createCourse({ name: 'Ridgeline', totalPar: 72 });

  const challenge = service.createChallenge({
    creatorId: a.id,
    type: 'direct',
    opponentId: b.id,
    courseId: course.id,
    wagerAmountCents: 1000,
  });
  const match = service.acceptChallenge(challenge.id, b.id);
  service.fundMatch(match.id, a.id, { paymentIntentId: 'pi_a' });
  service.fundMatch(match.id, b.id, { paymentIntentId: 'pi_b' });
  service.submitScorecard(match.id, { playerId: a.id, grossTotal: 78, opponentGrossTotal: 88, photoUrl: photo('a') });
  service.submitScorecard(match.id, { playerId: b.id, grossTotal: 88, opponentGrossTotal: 78, photoUrl: photo('b') });

  assert.equal(ratableMatches(store).length, 1);
  assert.equal(service.getPlayer(a.id).rating, 1500, 'ratings only move when the period closes');

  const period = runPeriod(store, { periodEnd: '2026-05-08T00:00:00.000Z' });

  assert.equal(period.matchesRated, 1);
  assert.ok(service.getPlayer(a.id).rating > 1500, 'the winner gains rating');
  assert.ok(service.getPlayer(b.id).rating < 1500, 'the loser sheds rating');
  assert.equal(store.require('matches', match.id).ratedInPeriodId, period.id);

  // Two rounds recorded, but a course needs ten before its difficulty applies.
  assert.equal(store.require('courses', course.id).difficultyConfidence, 2);
  assert.equal(store.require('courses', course.id).isCalibrated, false);

  assert.equal(ratableMatches(store).length, 0);
  assert.equal(runPeriod(store, { periodEnd: '2026-05-15T00:00:00.000Z' }).matchesRated, 0);
});

test('a suspended player can no longer be challenged', () => {
  const { service, verifiedPlayer } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const course = service.createCourse({ name: 'Ridgeline', totalPar: 72 });

  service.suspendPlayer(b.id, 'chargeback_abuse');

  assert.throws(
    () =>
      service.createChallenge({
        creatorId: a.id,
        type: 'direct',
        opponentId: b.id,
        courseId: course.id,
        wagerAmountCents: 1000,
      }),
    { code: 'NOT_ELIGIBLE' }
  );
});

test('verification requires a Connect account to pay winnings into', () => {
  const { service } = setup();
  const p = service.createPlayer({ displayName: 'Ada' });

  assert.throws(() => service.markVerified(p.id, {}), /stripeAccountId is required/);
});

test('unknown ids surface as not-found', () => {
  const { service } = setup();

  assert.throws(() => service.getPlayer('plr_missing'), { code: 'NOT_FOUND' });
  assert.throws(() => service.store.require('matches', 'mtc_missing'), /match not found/);
});

// ------------------------------------------------------------ course dedupe

test('the same Google place maps to one course, however many times it is submitted', () => {
  const { service } = setup();

  const first = service.createCourse({
    name: 'Ridgeline National',
    totalPar: 72,
    placeId: 'ChIJ_ridgeline',
    lat: 40.1,
    lng: -74.2,
  });
  const again = service.createCourse({
    name: 'Ridgeline National Golf Club',
    totalPar: 71,
    placeId: 'ChIJ_ridgeline',
  });

  assert.equal(again.id, first.id);
  assert.equal(service.store.all('courses').length, 1);
  // The stored record wins: a calibrated difficulty is worth more than a
  // slightly different name off a later map pick.
  assert.equal(again.name, 'Ridgeline National');
  assert.equal(again.totalPar, 72);
});

test('a deduped course keeps the difficulty it has already earned', () => {
  const { service } = setup();
  const course = service.createCourse({ name: 'Marsh Creek', totalPar: 70, placeId: 'ChIJ_marsh' });

  course.difficultyParam = 1.8;
  course.difficultyConfidence = 14;
  service.store.put('courses', course);

  const resubmitted = service.createCourse({ name: 'Marsh Creek', totalPar: 70, placeId: 'ChIJ_marsh' });
  assert.equal(resubmitted.difficultyParam, 1.8);
  assert.equal(resubmitted.difficultyConfidence, 14);
});

test('hand-entered courses with no place id are never merged by name', () => {
  const { service } = setup();
  const a = service.createCourse({ name: 'Municipal Golf Course', totalPar: 72 });
  const b = service.createCourse({ name: 'Municipal Golf Course', totalPar: 72 });

  assert.notEqual(a.id, b.id);
  assert.equal(service.store.all('courses').length, 2);
});

// ------------------------------------------------- contesting after settlement

function settledMatch(service, a, b, courseId) {
  const challenge = service.createChallenge({
    creatorId: a.id,
    type: 'direct',
    opponentId: b.id,
    courseId,
    wagerAmountCents: 2500,
  });
  const match = service.acceptChallenge(challenge.id, b.id);
  service.fundMatch(match.id, a.id, { paymentIntentId: 'pi_a' });
  service.fundMatch(match.id, b.id, { paymentIntentId: 'pi_b' });
  service.submitScorecard(match.id, {
    playerId: a.id,
    grossTotal: 82,
    opponentGrossTotal: 85,
    photoUrl: photo('a'),
  });
  return service.submitScorecard(match.id, {
    playerId: b.id,
    grossTotal: 85,
    opponentGrossTotal: 82,
    photoUrl: photo('b'),
  });
}

test('a settled match can still be contested while the payout hold runs', () => {
  const { service, verifiedPlayer } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const course = service.createCourse({ name: 'Ridgeline', totalPar: 72 });

  const settled = settledMatch(service, a, b, course.id);
  assert.equal(settled.status, 'settled');

  const disputed = service.disputeMatch(settled.id, b.id, 'I typed his total wrong');
  assert.equal(disputed.status, 'disputed');
  assert.equal(disputed.dispute.openedBy, b.id);
  assert.equal(disputed.dispute.reason, 'player_contested');
});

test('contesting a settled match keeps the money from going out', () => {
  const { service, verifiedPlayer, advanceHours } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const course = service.createCourse({ name: 'Ridgeline', totalPar: 72 });

  const settled = settledMatch(service, a, b, course.id);
  service.disputeMatch(settled.id, b.id, 'wrong card');

  advanceHours(PAYOUT_HOLD_HOURS + 1);
  const { released } = service.releasePayouts();

  assert.equal(released.length, 0, 'a contested match must not pay out');
  assert.equal(service.store.require('matches', settled.id).status, 'disputed');
});

test('the review window closes when the hold lapses', () => {
  const { service, verifiedPlayer, advanceHours } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const course = service.createCourse({ name: 'Ridgeline', totalPar: 72 });

  const settled = settledMatch(service, a, b, course.id);
  advanceHours(PAYOUT_HOLD_HOURS + 1);

  assert.throws(
    () => service.disputeMatch(settled.id, b.id, 'too late'),
    (err) => err.code === 'REVIEW_WINDOW_CLOSED'
  );
});

test('a paid out match cannot be contested at all', () => {
  const { service, verifiedPlayer, advanceHours } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const course = service.createCourse({ name: 'Ridgeline', totalPar: 72 });

  const settled = settledMatch(service, a, b, course.id);
  advanceHours(PAYOUT_HOLD_HOURS + 1);
  service.releasePayouts();
  assert.equal(service.store.require('matches', settled.id).status, 'paid_out');

  assert.throws(
    () => service.disputeMatch(settled.id, b.id, 'give it back'),
    (err) => err.code === 'ILLEGAL_TRANSITION'
  );
});

test('re-adjudicating keeps the first ruling on the record', () => {
  const { service, verifiedPlayer } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const course = service.createCourse({ name: 'Ridgeline', totalPar: 72 });

  const settled = settledMatch(service, a, b, course.id);
  service.disputeMatch(settled.id, b.id, 'first complaint');

  const adjudicated = service.resolveDispute(settled.id, {
    grossScores: { [a.id]: 84, [b.id]: 85 },
    note: 'card photo reviewed',
  });
  assert.equal(adjudicated.status, 'settled');

  const again = service.disputeMatch(settled.id, a.id, 'still wrong');
  assert.equal(again.priorDisputes.length, 1);
  assert.equal(again.priorDisputes[0].resolution, 'adjudicated');
  assert.equal(again.priorDisputes[0].note, 'card photo reviewed');
  assert.equal(again.dispute.note, 'still wrong');
});
