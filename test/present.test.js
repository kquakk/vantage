const test = require('node:test');
const assert = require('node:assert/strict');

const { Store } = require('../src/store');
const { VantageService } = require('../src/service');
const { presentMatch, presentAssessment, presentFeedEntry } = require('../src/present');
const { assessPairing } = require('../src/matchmaking');
const { PAYOUT_HOLD_HOURS } = require('../src/wager');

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

  const fundedMatch = (a, b, courseId) => {
    const match = acceptedMatch(a, b, courseId);
    service.fundMatch(match.id, a.id, { paymentIntentId: `pi_${a.id}` });
    return service.fundMatch(match.id, b.id, { paymentIntentId: `pi_${b.id}` });
  };

  return {
    service,
    verifiedPlayer,
    course,
    acceptedMatch,
    fundedMatch,
    advanceHours: (h) => {
      now = new Date(now.getTime() + h * 3600 * 1000);
    },
    nowMs: () => now.getTime(),
  };
}

const photo = (t) => `https://cdn.example/${t}.jpg`;

// --------------------------------------------------------------- flattening

test('player-keyed match fields are mirrored onto flat A/B fields', () => {
  const { service, verifiedPlayer, course, fundedMatch } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const match = fundedMatch(a, b, course().id);

  service.submitScorecard(match.id, {
    playerId: a.id,
    grossTotal: 82,
    opponentGrossTotal: 85,
    photoUrl: photo('a'),
  });
  const settled = service.submitScorecard(match.id, {
    playerId: b.id,
    grossTotal: 85,
    opponentGrossTotal: 82,
    photoUrl: photo('b'),
  });
  assert.equal(settled.status, 'settled');

  const view = presentMatch(settled);

  // The keyed originals survive untouched — this is additive, not a rename.
  assert.deepEqual(view.result.netScores, settled.result.netScores);
  assert.equal(view.scorecards[a.id].grossTotal, 82);

  assert.equal(view.grossScoreA, 82);
  assert.equal(view.grossScoreB, 85);
  assert.equal(view.netScoreA, settled.result.netScores[a.id]);
  assert.equal(view.netScoreB, settled.result.netScores[b.id]);
  assert.equal(view.outcome, 'win');
  assert.equal(view.winnerId, a.id);

  assert.equal(view.scorecardA.photoUrl, photo('a'));
  assert.equal(view.scorecardB.photoUrl, photo('b'));
  assert.equal(view.ratingAtAcceptanceA, settled.ratingsAtAcceptance[a.id]);
  assert.equal(view.openingWinProbabilityB, settled.openingWinProbability[b.id]);

  assert.equal(view.fundedA, true);
  assert.equal(view.fundedB, true);
  assert.equal(view.escrowLegA.paymentIntentId, `pi_${a.id}`);
});

test('fields that are not populated yet come back as explicit nulls', () => {
  const { verifiedPlayer, course, acceptedMatch } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');

  const view = presentMatch(acceptedMatch(a, b, course().id));

  // A typed client cannot describe a field that is simply absent, so every
  // mirror has to exist even before there is anything behind it.
  for (const field of [
    'grossScoreA',
    'netScoreB',
    'outcome',
    'winnerId',
    'scorecardA',
    'escrowLegB',
    'disputeOpenedAt',
    'disputeReason',
  ]) {
    assert.ok(field in view, `${field} should be present`);
    assert.equal(view[field], null, `${field} should be null`);
  }

  assert.deepEqual(view.disputeDiscrepancies, []);
  assert.deepEqual(view.priorDisputes, []);
  assert.equal(view.fundedA, false);
});

test('only one side funded is visible per side', () => {
  const { service, verifiedPlayer, course, acceptedMatch } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const match = acceptedMatch(a, b, course().id);

  const view = presentMatch(service.fundMatch(match.id, a.id, { paymentIntentId: 'pi_a' }));

  assert.equal(view.fundedA, true);
  assert.equal(view.fundedB, false);
  assert.ok(view.escrowLegA);
  assert.equal(view.escrowLegB, null);
  assert.equal(view.status, 'pending_funding');
});

test('a system-opened dispute exposes its discrepancies flat', () => {
  const { service, verifiedPlayer, course, fundedMatch } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const match = fundedMatch(a, b, course().id);

  service.submitScorecard(match.id, {
    playerId: a.id,
    grossTotal: 82,
    opponentGrossTotal: 85,
    photoUrl: photo('a'),
  });
  // B claims a different number for A than A claimed for themselves.
  const disputed = service.submitScorecard(match.id, {
    playerId: b.id,
    grossTotal: 85,
    opponentGrossTotal: 91,
    photoUrl: photo('b'),
  });
  assert.equal(disputed.status, 'disputed');

  const view = presentMatch(disputed);
  assert.equal(view.disputeReason, 'scorecard_mismatch');
  assert.equal(view.disputeOpenedBy, 'system');
  assert.equal(view.disputeDiscrepancies.length, 1);
  assert.equal(view.disputeDiscrepancies[0].playerId, a.id);
});

test('the pairing preview mirrors win probability and wager ceilings', () => {
  const { verifiedPlayer } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');

  const assessment = assessPairing({ playerA: a, playerB: b, format: 'net' });
  const limits = { [a.id]: 2500, [b.id]: 5000 };
  const view = presentAssessment({ ...assessment, limits }, { playerAId: a.id, playerBId: b.id, limits });

  assert.equal(view.winProbabilityA, assessment.winProbability[a.id]);
  assert.equal(view.winProbabilityB, assessment.winProbability[b.id]);
  assert.equal(view.maxWagerA, 2500);
  assert.equal(view.maxWagerB, 5000);
});

test('a feed entry is mirrored against the viewer, not the challenge creator', () => {
  const { service, verifiedPlayer, course } = setup();
  const creator = verifiedPlayer('Ada');
  const viewer = verifiedPlayer('Ben');

  service.createChallenge({
    creatorId: creator.id,
    type: 'direct',
    opponentId: viewer.id,
    courseId: course().id,
    wagerAmountCents: 1000,
  });

  const feed = service.listOpenChallenges(viewer.id);
  const view = presentFeedEntry(feed.direct[0], viewer.id);

  assert.equal(view.assessment.winProbabilityA, view.assessment.winProbability[viewer.id]);
  assert.equal(view.assessment.winProbabilityB, view.assessment.winProbability[creator.id]);
});

// ------------------------------------------------------------ review window

test('reviewWindowOpen tracks the states a dispute is actually allowed from', () => {
  const { service, verifiedPlayer, course, fundedMatch, advanceHours, nowMs } = setup();
  const a = verifiedPlayer('Ada');
  const b = verifiedPlayer('Ben');
  const match = fundedMatch(a, b, course().id);
  assert.equal(presentMatch(match, { now: nowMs() }).reviewWindowOpen, true);

  service.submitScorecard(match.id, {
    playerId: a.id,
    grossTotal: 82,
    opponentGrossTotal: 85,
    photoUrl: photo('a'),
  });
  const settled = service.submitScorecard(match.id, {
    playerId: b.id,
    grossTotal: 85,
    opponentGrossTotal: 82,
    photoUrl: photo('b'),
  });

  assert.equal(presentMatch(settled, { now: nowMs() }).reviewWindowOpen, true);

  advanceHours(PAYOUT_HOLD_HOURS + 1);
  assert.equal(presentMatch(settled, { now: nowMs() }).reviewWindowOpen, false);
});
