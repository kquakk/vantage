const test = require('node:test');
const assert = require('node:assert/strict');

const { Store } = require('../src/store');
const {
  VantageService,
  CHALLENGE_TTL_HOURS,
  FUNDING_WINDOW_HOURS,
  PLAY_WINDOW_DAYS,
  SUBMISSION_WINDOW_DAYS,
} = require('../src/service');

function setup() {
  let now = new Date('2026-05-01T12:00:00Z');
  const store = new Store();
  const service = new VantageService({ store, now: () => now });

  const verifiedPlayer = (displayName) => {
    const p = service.createPlayer({ displayName });
    return service.markVerified(p.id, { stripeAccountId: `acct_${p.id}` });
  };

  const course = () => service.createCourse({ name: 'Ridgeline', totalPar: 72 });

  const acceptedMatch = (a, b, courseId) => {
    const challenge = service.createChallenge({
      creatorId: a.id,
      type: 'direct',
      opponentId: b.id,
      courseId,
      wagerAmountCents: 1000,
    });
    return service.acceptChallenge(challenge.id, b.id);
  };

  return {
    service,
    store,
    verifiedPlayer,
    course,
    acceptedMatch,
    advanceHours: (h) => {
      now = new Date(now.getTime() + h * 3600 * 1000);
    },
  };
}

const photo = (t) => `https://cdn.example/${t}.jpg`;

// ------------------------------------------------------------ idempotency

test('a redelivered payment webhook is a no-op, not an error', () => {
  const { service, verifiedPlayer, course, acceptedMatch } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const match = acceptedMatch(a, b, course().id);

  const first = service.fundMatch(match.id, a.id, { paymentIntentId: 'pi_a' });
  const replay = service.fundMatch(match.id, a.id, { paymentIntentId: 'pi_a' });

  assert.equal(replay.status, first.status);
  assert.equal(replay.escrow.funded.length, 1, 'the stake must not be counted twice');
  assert.equal(Object.keys(replay.escrow.legs).length, 1);
});

test('a replay after both stakes are in still succeeds', () => {
  const { service, verifiedPlayer, course, acceptedMatch } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const match = acceptedMatch(a, b, course().id);

  service.fundMatch(match.id, a.id, { paymentIntentId: 'pi_a' });
  service.fundMatch(match.id, b.id, { paymentIntentId: 'pi_b' });

  // Stripe redelivers the first event after the match has already gone live.
  const replay = service.fundMatch(match.id, a.id, { paymentIntentId: 'pi_a' });
  assert.equal(replay.status, 'live');
  assert.equal(replay.escrow.funded.length, 2);
});

test('a different payment intent for the same player is still a conflict', () => {
  const { service, verifiedPlayer, course, acceptedMatch } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const match = acceptedMatch(a, b, course().id);

  service.fundMatch(match.id, a.id, { paymentIntentId: 'pi_a' });

  assert.throws(() => service.fundMatch(match.id, a.id, { paymentIntentId: 'pi_different' }), {
    code: 'CONFLICT',
  });
});

// ----------------------------------------------------------------- sweeps

test('open challenges past their TTL are closed out', () => {
  const { service, verifiedPlayer, course, advanceHours } = setup();
  const a = verifiedPlayer('Ada');
  const c = course();

  const challenge = service.createChallenge({
    creatorId: a.id,
    type: 'open',
    courseId: c.id,
    wagerAmountCents: 1000,
  });

  assert.deepEqual(service.expireChallenges(), []);

  advanceHours(73);
  const expired = service.expireChallenges();

  assert.equal(expired.length, 1);
  assert.equal(service.store.require('challenges', challenge.id).status, 'expired');
  assert.deepEqual(service.expireChallenges(), [], 'sweeping twice must not re-expire');
});

test('a match nobody funded is cancelled once the funding window elapses', () => {
  const { service, verifiedPlayer, course, acceptedMatch, advanceHours } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const match = acceptedMatch(a, b, course().id);

  assert.deepEqual(service.sweepAbandonedMatches().cancelled, []);

  advanceHours(FUNDING_WINDOW_HOURS + 1);
  const { cancelled } = service.sweepAbandonedMatches();

  assert.equal(cancelled.length, 1);
  assert.equal(service.store.require('matches', match.id).status, 'cancelled');
  assert.equal(cancelled[0].payout, null, 'nothing was collected, so nothing to refund');
});

test('a half-funded match returns the one stake that did arrive', () => {
  const { service, verifiedPlayer, course, acceptedMatch, advanceHours } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const match = acceptedMatch(a, b, course().id);
  service.fundMatch(match.id, a.id, { paymentIntentId: 'pi_a' });

  advanceHours(FUNDING_WINDOW_HOURS + 1);
  const { cancelled } = service.sweepAbandonedMatches();

  assert.equal(cancelled.length, 1);
  assert.deepEqual(cancelled[0].payout.transfers, [
    { playerId: a.id, amountCents: 1000, reason: 'funding_window_elapsed' },
  ]);
});

test('a funded match that is never played refunds both stakes', () => {
  const { service, verifiedPlayer, course, acceptedMatch, advanceHours } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const match = acceptedMatch(a, b, course().id);
  service.fundMatch(match.id, a.id, { paymentIntentId: 'pi_a' });
  service.fundMatch(match.id, b.id, { paymentIntentId: 'pi_b' });

  advanceHours(PLAY_WINDOW_DAYS * 24 - 1);
  assert.deepEqual(service.sweepAbandonedMatches().voided, [], 'still inside the window');

  advanceHours(2);
  const { voided } = service.sweepAbandonedMatches();

  assert.equal(voided.length, 1);
  assert.equal(voided[0].status, 'voided');
  assert.equal(voided[0].payout.transfers.length, 2);
  assert.ok(voided[0].payout.transfers.every((t) => t.amountCents === 1000));
});

test('a single scorecard left hanging becomes a dispute, not a win', () => {
  const { service, verifiedPlayer, course, acceptedMatch, advanceHours } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const match = acceptedMatch(a, b, course().id);
  service.fundMatch(match.id, a.id, { paymentIntentId: 'pi_a' });
  service.fundMatch(match.id, b.id, { paymentIntentId: 'pi_b' });

  service.submitScorecard(match.id, {
    playerId: a.id,
    grossTotal: 78,
    opponentGrossTotal: 90,
    photoUrl: photo('a'),
  });

  advanceHours(SUBMISSION_WINDOW_DAYS * 24 + 1);
  const { disputed } = service.sweepAbandonedMatches();

  assert.equal(disputed.length, 1);
  assert.equal(disputed[0].status, 'disputed');
  assert.equal(disputed[0].dispute.reason, 'opponent_never_submitted');
  assert.equal(disputed[0].dispute.waitingOn, b.id);
  assert.equal(disputed[0].result, null, 'the submitter must not simply be handed the pot');
});

test('a settled match is never touched by the abandoned sweep', () => {
  const { service, verifiedPlayer, course, acceptedMatch, advanceHours } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const match = acceptedMatch(a, b, course().id);
  service.fundMatch(match.id, a.id, { paymentIntentId: 'pi_a' });
  service.fundMatch(match.id, b.id, { paymentIntentId: 'pi_b' });
  service.submitScorecard(match.id, { playerId: a.id, grossTotal: 78, opponentGrossTotal: 90, photoUrl: photo('a') });
  service.submitScorecard(match.id, { playerId: b.id, grossTotal: 90, opponentGrossTotal: 78, photoUrl: photo('b') });

  advanceHours(PLAY_WINDOW_DAYS * 24 * 3);
  const swept = service.sweepAbandonedMatches();

  assert.deepEqual(swept, { cancelled: [], voided: [], disputed: [] });
  assert.equal(service.store.require('matches', match.id).status, 'settled');
});

test('housekeeping reports every action it took in one pass', () => {
  const { service, verifiedPlayer, course, acceptedMatch, advanceHours } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const c = course();

  service.createChallenge({ creatorId: a.id, type: 'open', courseId: c.id, wagerAmountCents: 1000 });
  const stalled = acceptedMatch(a, b, c.id);

  const settling = acceptedMatch(a, b, c.id);
  service.fundMatch(settling.id, a.id, { paymentIntentId: 'pi_sa' });
  service.fundMatch(settling.id, b.id, { paymentIntentId: 'pi_sb' });
  service.submitScorecard(settling.id, { playerId: a.id, grossTotal: 78, opponentGrossTotal: 90, photoUrl: photo('a') });
  service.submitScorecard(settling.id, { playerId: b.id, grossTotal: 90, opponentGrossTotal: 78, photoUrl: photo('b') });

  // Past the longest of the three windows in play: the 72h challenge TTL.
  advanceHours(CHALLENGE_TTL_HOURS + 1);
  const result = service.runHousekeeping();

  const ids = (xs) => xs.map((x) => x.id);

  assert.equal(result.expiredChallenges.length, 1);
  assert.deepEqual(ids(result.abandoned.cancelled), [stalled.id]);
  assert.deepEqual(ids(result.payouts.released), [settling.id], 'the 48h hold has lapsed by now');
  assert.ok(result.ranAt);
});

/*
 * The scheduled caller is the only consumer of these plans. By the time
 * housekeeping answers, the matches have already left 'settled', so a
 * follow-up /payouts/release returns nothing. If the response carried ids
 * alone, the service would consider the money moved and the caller would have
 * no amounts, destinations or payment intents to move it with.
 */
test('housekeeping hands back the plans needed to actually move the money', () => {
  const { service, verifiedPlayer, course, acceptedMatch, advanceHours } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const c = course();

  const paying = acceptedMatch(a, b, c.id);
  service.fundMatch(paying.id, a.id, { paymentIntentId: 'pi_pa' });
  service.fundMatch(paying.id, b.id, { paymentIntentId: 'pi_pb' });
  service.submitScorecard(paying.id, { playerId: a.id, grossTotal: 78, opponentGrossTotal: 90, photoUrl: photo('a') });
  service.submitScorecard(paying.id, { playerId: b.id, grossTotal: 90, opponentGrossTotal: 78, photoUrl: photo('b') });

  const refunding = acceptedMatch(a, b, c.id);
  service.fundMatch(refunding.id, a.id, { paymentIntentId: 'pi_ra' });

  advanceHours(CHALLENGE_TTL_HOURS + 1);
  const result = service.runHousekeeping();

  const [released] = result.payouts.released;
  assert.equal(released.id, paying.id);
  assert.ok(released.payout.transfers.length > 0, 'winner transfers are spelled out');
  assert.ok(released.payout.transfers.every((t) => t.amountCents > 0 && t.playerId));

  const [cancelled] = result.abandoned.cancelled;
  assert.equal(cancelled.id, refunding.id);
  assert.ok(cancelled.payout.transfers.length > 0, 'the one stake that arrived is refunded');

  // And the follow-up call the old shape would have required finds nothing.
  assert.deepEqual(service.releasePayouts().released, []);
});

// ------------------------------------------------------------ durability

test('a snapshot can be reloaded as a working store', (t) => {
  const dir = require('node:fs').mkdtempSync(
    require('node:path').join(require('node:os').tmpdir(), 'vantage-')
  );
  t.after(() => require('node:fs').rmSync(dir, { recursive: true, force: true }));

  const file = require('node:path').join(dir, 'live.json');
  const store = new Store(file);
  const service = new VantageService({ store });
  const player = service.createPlayer({ displayName: 'Ada' });

  const backup = store.snapshot(require('node:path').join(dir, 'backups', 'snap.json'));
  const restored = new Store(backup);

  assert.equal(restored.require('players', player.id).displayName, 'Ada');
});

test('no temp file is left behind after a save', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const p = require('node:path');
  const dir = fs.mkdtempSync(p.join(os.tmpdir(), 'vantage-'));

  try {
    const file = p.join(dir, 'live.json');
    const service = new VantageService({ store: new Store(file) });
    service.createPlayer({ displayName: 'Ada' });

    assert.deepEqual(fs.readdirSync(dir), ['live.json']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/*
 * Form tooling sends "" for an optional date far more often than it omits the
 * field. `??` does not catch an empty string, so it used to reach the sweep,
 * where new Date("") is Invalid Date and every comparison against it is false
 * — which voided a perfectly live match and refunded both stakes.
 */
test('a blank playByDate does not void a live match', () => {
  const { service, verifiedPlayer, course, advanceHours } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const c = course();

  const ch = service.createChallenge({
    creatorId: a.id,
    type: 'direct',
    opponentId: b.id,
    courseId: c.id,
    wagerAmountCents: 1000,
    playByDate: '',
  });
  assert.equal(service.store.require('challenges', ch.id).playByDate, null, 'blank is stored as absent');

  const match = service.acceptChallenge(ch.id, b.id);
  service.fundMatch(match.id, a.id, { paymentIntentId: 'pi_a' });
  service.fundMatch(match.id, b.id, { paymentIntentId: 'pi_b' });

  advanceHours(24);
  assert.deepEqual(service.sweepAbandonedMatches().voided, []);
  assert.equal(service.store.require('matches', match.id).status, 'live');
});

test('a playByDate that is not a date is refused up front', () => {
  const { service, verifiedPlayer, course } = setup();
  const a = verifiedPlayer('Ada');
  const c = course();

  assert.throws(
    () =>
      service.createChallenge({
        creatorId: a.id,
        type: 'open',
        courseId: c.id,
        wagerAmountCents: 1000,
        playByDate: 'next Saturday',
      }),
    /playByDate must be an ISO date string/
  );
});

test('a match whose stored playByDate is unusable falls back to its creation date', () => {
  const { service, verifiedPlayer, course, acceptedMatch, advanceHours } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const c = course();

  const match = acceptedMatch(a, b, c.id);
  service.fundMatch(match.id, a.id, { paymentIntentId: 'pi_a' });
  service.fundMatch(match.id, b.id, { paymentIntentId: 'pi_b' });

  // Simulate a record written before the boundary check existed.
  const stored = service.store.require('matches', match.id);
  stored.playByDate = '';
  service.store.put('matches', stored);

  advanceHours(24);
  assert.deepEqual(service.sweepAbandonedMatches().voided, [], 'still inside the play window');

  advanceHours(PLAY_WINDOW_DAYS * 24 + 1);
  assert.equal(service.sweepAbandonedMatches().voided.length, 1, 'and still voids once genuinely stale');
});
