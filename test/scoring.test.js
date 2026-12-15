const test = require('node:test');
const assert = require('node:assert/strict');

const { applySubmission, reconcile, computeResult, validateSubmission } = require('../src/scoring');

const newMatch = (overrides = {}) => ({
  id: 'm1',
  playerAId: 'a',
  playerBId: 'b',
  strokesGiven: 0,
  strokeReceiverId: null,
  scorecards: {},
  ...overrides,
});

const card = (playerId, self, opponent) => ({
  playerId,
  grossTotal: self,
  opponentGrossTotal: opponent,
  photoUrl: 'https://cdn.example/card.jpg',
});

test('a scorecard photo is mandatory', () => {
  assert.throws(
    () => validateSubmission({ playerId: 'a', grossTotal: 82, opponentGrossTotal: 85 }),
    /photo is required/
  );
});

test('implausible and non-integer totals are rejected', () => {
  assert.throws(() => validateSubmission(card('a', 12, 85)), /outside the plausible range/);
  assert.throws(() => validateSubmission(card('a', 400, 85)), /outside the plausible range/);
  assert.throws(() => validateSubmission(card('a', 82.5, 85)), /whole number of strokes/);
});

test('hole-by-hole scores must add up to the total', () => {
  assert.throws(
    () => validateSubmission({ ...card('a', 72, 80), holes: Array(18).fill(4).concat([5]) }),
    /do(es)? not match grossTotal/
  );
  assert.doesNotThrow(() => validateSubmission({ ...card('a', 72, 80), holes: Array(18).fill(4) }));
});

test('a player cannot submit twice', () => {
  const match = newMatch();
  applySubmission(match, card('a', 82, 88));

  assert.throws(() => applySubmission(match, card('a', 80, 88)), { code: 'ALREADY_SUBMITTED' });
});

test('an outsider cannot submit a scorecard', () => {
  assert.throws(() => applySubmission(newMatch(), card('stranger', 82, 88)), /is not in match/);
});

test('reconciliation waits for the second card', () => {
  const match = newMatch();
  applySubmission(match, card('a', 82, 88));

  const state = reconcile(match);
  assert.equal(state.state, 'awaiting_opponent');
  assert.equal(state.pending, 'b');
});

test('two corroborating cards agree', () => {
  const match = newMatch();
  applySubmission(match, card('a', 82, 88));
  applySubmission(match, card('b', 88, 82));

  const state = reconcile(match);
  assert.equal(state.state, 'agreed');
  assert.deepEqual(state.discrepancies, []);
});

test('a contradicted total is reported as a discrepancy against that player', () => {
  const match = newMatch();
  applySubmission(match, card('a', 82, 88));
  // B agrees about their own 88 but claims A actually shot 86.
  applySubmission(match, card('b', 88, 86));

  const state = reconcile(match);
  assert.equal(state.state, 'mismatch');
  assert.deepEqual(state.discrepancies, [
    { playerId: 'a', selfReported: 82, opponentReported: 86 },
  ]);
});

test('lower gross wins a scratch match', () => {
  const match = newMatch();
  applySubmission(match, card('a', 82, 88));
  applySubmission(match, card('b', 88, 82));

  const result = computeResult(match);
  assert.equal(result.outcome, 'win');
  assert.equal(result.winnerId, 'a');
  assert.equal(result.scoreA, 1);
  assert.deepEqual(result.netScores, { a: 82, b: 88 });
});

test('strokes are deducted from the receiver before comparing', () => {
  const match = newMatch({ strokesGiven: 8, strokeReceiverId: 'b' });
  applySubmission(match, card('a', 82, 88));
  applySubmission(match, card('b', 88, 82));

  const result = computeResult(match);
  // B shot six worse but receives eight, so B wins on net.
  assert.equal(result.winnerId, 'b');
  assert.equal(result.scoreA, 0);
  assert.deepEqual(result.netScores, { a: 82, b: 80 });
});

test('equal net scores are a push worth half a point', () => {
  const match = newMatch({ strokesGiven: 6, strokeReceiverId: 'b' });
  applySubmission(match, card('a', 82, 88));
  applySubmission(match, card('b', 88, 82));

  const result = computeResult(match);
  assert.equal(result.outcome, 'push');
  assert.equal(result.winnerId, null);
  assert.equal(result.scoreA, 0.5);
});

test('an adjudicated card overrides what the players submitted', () => {
  const match = newMatch();
  applySubmission(match, card('a', 82, 88));
  applySubmission(match, card('b', 88, 86));

  const result = computeResult(match, { a: 86, b: 88 });
  assert.equal(result.winnerId, 'a');
  assert.deepEqual(result.grossScores, { a: 86, b: 88 });
});
