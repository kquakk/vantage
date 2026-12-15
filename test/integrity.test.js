const test = require('node:test');
const assert = require('node:assert/strict');

const { screenPairing, screenSettlement, detectWinTrading } = require('../src/integrity');
const { MIN_ROUNDS_TO_APPLY } = require('../src/course-difficulty');

const NOW = new Date('2026-05-01T12:00:00Z');
const daysAgo = (n) => new Date(NOW.getTime() - n * 86400 * 1000).toISOString();

const player = (id, overrides = {}) => ({
  id,
  rating: 1500,
  rd: 80,
  volatility: 0.06,
  matchesPlayed: 30,
  kycStatus: 'verified',
  status: 'active',
  ...overrides,
});

const decided = (winnerId, createdAt) => ({ createdAt, result: { outcome: 'win', winnerId } });

test('a seasoned pairing at a low stake raises nothing', () => {
  const { flags, blocked } = screenPairing({
    playerA: player('a'),
    playerB: player('b'),
    wagerAmountCents: 1000,
    now: NOW,
  });

  assert.deepEqual(flags, []);
  assert.equal(blocked, false);
});

test('a thin account betting its whole limit is flagged for review', () => {
  // A one-match account is capped at 2500, so 2500 is the top of its ladder.
  const { flags, blocked } = screenPairing({
    playerA: player('rookie', { matchesPlayed: 1 }),
    playerB: player('veteran'),
    wagerAmountCents: 2500,
    now: NOW,
  });

  assert.equal(flags.length, 1);
  assert.equal(flags[0].reason, 'new_account_max_stake');
  assert.equal(flags[0].playerId, 'rookie');
  assert.equal(blocked, false, 'review must not block the match');
});

test('a thin account well under its limit is not flagged', () => {
  const { flags } = screenPairing({
    playerA: player('rookie', { matchesPlayed: 1 }),
    playerB: player('veteran'),
    wagerAmountCents: 1000,
    now: NOW,
  });

  assert.deepEqual(flags, []);
});

test('an experienced account at its full limit is not a new-account risk', () => {
  const { flags } = screenPairing({
    playerA: player('veteran', { matchesPlayed: 40 }),
    playerB: player('other', { matchesPlayed: 40 }),
    wagerAmountCents: 50000,
    now: NOW,
  });

  assert.deepEqual(flags, []);
});

test('repeat pairings only count inside the 30-day window', () => {
  const stale = screenPairing({
    playerA: player('a'),
    playerB: player('b'),
    wagerAmountCents: 1000,
    priorMatches: [daysAgo(40), daysAgo(50), daysAgo(60)].map((d) => ({ createdAt: d })),
    now: NOW,
  });
  assert.deepEqual(stale.flags, []);

  const fresh = screenPairing({
    playerA: player('a'),
    playerB: player('b'),
    wagerAmountCents: 1000,
    priorMatches: [daysAgo(1), daysAgo(5), daysAgo(10)].map((d) => ({ createdAt: d })),
    now: NOW,
  });
  assert.equal(fresh.flags[0].reason, 'repeat_pairing');
  assert.equal(fresh.flags[0].counterpartyId, 'b');
});

test('results split evenly between the same two accounts look like win trading', () => {
  const flag = detectWinTrading('a', 'b', [
    decided('a', daysAgo(1)),
    decided('b', daysAgo(2)),
    decided('a', daysAgo(3)),
    decided('b', daysAgo(4)),
  ]);

  assert.equal(flag.reason, 'win_trading_pattern');
  assert.equal(flag.counterpartyId, 'b');
});

test('one player dominating a rivalry is competition, not win trading', () => {
  const flag = detectWinTrading('a', 'b', [
    decided('a', daysAgo(1)),
    decided('a', daysAgo(2)),
    decided('a', daysAgo(3)),
    decided('b', daysAgo(4)),
    decided('a', daysAgo(5)),
  ]);

  assert.equal(flag, null);
});

test('too few matches to call it a pattern', () => {
  assert.equal(detectWinTrading('a', 'b', [decided('a', daysAgo(1)), decided('b', daysAgo(2))]), null);
});

test('pushes are not evidence of win trading', () => {
  const pushes = Array.from({ length: 6 }, (_, i) => ({
    createdAt: daysAgo(i + 1),
    result: { outcome: 'push', winnerId: null },
  }));

  assert.equal(detectWinTrading('a', 'b', pushes), null);
});

test('a round far better than the rating predicts is flagged', () => {
  const course = { totalPar: 72, difficultyParam: 0, difficultyConfidence: MIN_ROUNDS_TO_APPLY };
  const match = {
    id: 'm1',
    playerAId: 'a',
    playerBId: 'b',
    result: { outcome: 'win', winnerId: 'a', grossScores: { a: 62, b: 74 } },
  };

  const { flags } = screenSettlement({
    match,
    course,
    players: [player('a'), player('b')],
  });

  const anomaly = flags.find((f) => f.reason === 'score_anomaly');
  assert.equal(anomaly.playerId, 'a');
  assert.equal(anomaly.matchId, 'm1');
  assert.match(anomaly.detail, /strokes better/);
});

test('scoring in line with the rating raises nothing', () => {
  const course = { totalPar: 72, difficultyParam: 0, difficultyConfidence: MIN_ROUNDS_TO_APPLY };
  const match = {
    id: 'm1',
    playerAId: 'a',
    playerBId: 'b',
    result: { outcome: 'win', winnerId: 'a', grossScores: { a: 71, b: 74 } },
  };

  const { flags } = screenSettlement({ match, course, players: [player('a'), player('b')] });
  assert.deepEqual(flags, []);
});

test('an uncalibrated course is judged at par, not its unproven difficulty', () => {
  // difficultyParam says +5 but confidence is too low to apply, so a 76 on a
  // par 72 reads as four over rather than one under.
  const course = { totalPar: 72, difficultyParam: 5, difficultyConfidence: 2 };
  const match = {
    id: 'm1',
    playerAId: 'a',
    playerBId: 'b',
    result: { outcome: 'win', winnerId: 'a', grossScores: { a: 66, b: 76 } },
  };

  const { flags } = screenSettlement({ match, course, players: [player('a'), player('b')] });
  assert.equal(flags.filter((f) => f.reason === 'score_anomaly').length, 1);
  assert.equal(flags[0].playerId, 'a');
});
