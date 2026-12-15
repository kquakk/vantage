const test = require('node:test');
const assert = require('node:assert/strict');

const {
  assessPairing,
  strokesGiven,
  withinBand,
  defaultBand,
  rankOpenChallenges,
  MAX_STROKES_GIVEN,
} = require('../src/matchmaking');

const player = (id, rating, rd = 80) => ({ id, rating, rd, volatility: 0.06 });

test('evenly matched players give no strokes and split the odds', () => {
  const a = assessPairing({ playerA: player('a', 1500), playerB: player('b', 1500) });

  assert.equal(a.strokesGiven, 0);
  assert.equal(a.favoredPlayerId, null);
  assert.equal(a.strokeReceiverId, null);
  assert.equal(a.winProbability.a, 0.5);
  assert.ok(a.allowed);
});

test('strokes convert a rating gap at 100 points per stroke', () => {
  assert.equal(strokesGiven(1800, 1500), 3);
  assert.equal(strokesGiven(1640, 1500), 1);
  assert.equal(strokesGiven(1500, 1500), 0);
});

test('strokes are capped at one per hole', () => {
  assert.equal(strokesGiven(4000, 1500), MAX_STROKES_GIVEN);
});

test('the underdog receives the strokes and the match comes back near even', () => {
  const a = assessPairing({ playerA: player('strong', 1800), playerB: player('weak', 1500) });

  assert.equal(a.favoredPlayerId, 'strong');
  assert.equal(a.strokeReceiverId, 'weak');
  assert.equal(a.strokesGiven, 3);
  // Three strokes fully covers a 300-point gap, so the odds land back at even.
  assert.ok(Math.abs(a.winProbability.strong - 0.5) < 0.01);
  assert.ok(a.fairness > 0.97);
});

test('rounding strokes up can tip the favorite to the other player', () => {
  // 250 points rounds to 3 strokes, which is 50 points more than the real gap.
  const a = assessPairing({ playerA: player('strong', 1750), playerB: player('weak', 1500) });

  assert.equal(a.strokesGiven, 3);
  assert.ok(a.winProbability.strong < 0.5, 'over-rounded strokes should favor the underdog');
});

test('scratch matches reject a gap that handicapped play would allow', () => {
  const gross = assessPairing({ playerA: player('a', 1500), playerB: player('b', 1750), format: 'gross' });
  const net = assessPairing({ playerA: player('a', 1500), playerB: player('b', 1750), format: 'net' });

  assert.equal(gross.allowed, false);
  assert.deepEqual(gross.reasons, ['rating_gap_exceeds_scratch_limit']);
  assert.equal(gross.strokesGiven, 0, 'gross play never applies strokes');
  assert.ok(net.allowed);
});

test('a gap too wide to handicap is rejected outright', () => {
  const a = assessPairing({ playerA: player('a', 1500), playerB: player('b', 2200) });

  assert.equal(a.allowed, false);
  assert.deepEqual(a.reasons, ['rating_gap_exceeds_handicap_limit']);
});

test('uncertain ratings produce less confident predictions', () => {
  const settled = assessPairing({ playerA: player('a', 1700, 30), playerB: player('b', 1500, 30), format: 'gross', maxRatingGap: 500 });
  const provisional = assessPairing({ playerA: player('a', 1700, 350), playerB: player('b', 1500, 350), format: 'gross', maxRatingGap: 500 });

  assert.ok(settled.winProbability.a > provisional.winProbability.a);
});

test('lopsided odds are surfaced as a warning without blocking', () => {
  const a = assessPairing({ playerA: player('a', 1640), playerB: player('b', 1500), format: 'gross', maxRatingGap: 500 });

  assert.ok(a.allowed);
  assert.deepEqual(a.warnings, ['lopsided_odds']);
});

test('a challenge band admits only players inside it', () => {
  const challenge = { creatorRating: 1500, ...defaultBand(1500, 200) };

  assert.ok(withinBand(challenge, player('x', 1650)));
  assert.ok(withinBand(challenge, player('x', 1300)));
  assert.equal(withinBand(challenge, player('x', 1750)), false);
});

test('the open feed hides out-of-band and own challenges, fairest first', () => {
  const me = player('me', 1500);
  const playersById = {
    near: player('near', 1520),
    far: player('far', 1660),
    sharp: player('sharp', 1900),
    me,
  };

  const challenges = [
    { id: 'c_far', status: 'open', creatorId: 'far', creatorRating: 1660, format: 'net', wagerAmountCents: 1000, ...defaultBand(1660) },
    { id: 'c_near', status: 'open', creatorId: 'near', creatorRating: 1520, format: 'net', wagerAmountCents: 1000, ...defaultBand(1520) },
    { id: 'c_sharp', status: 'open', creatorId: 'sharp', creatorRating: 1900, format: 'net', wagerAmountCents: 1000, ...defaultBand(1900) },
    { id: 'c_mine', status: 'open', creatorId: 'me', creatorRating: 1500, format: 'net', wagerAmountCents: 1000, ...defaultBand(1500) },
  ];

  const ranked = rankOpenChallenges({ player: me, challenges, playersById });
  const ids = ranked.map((r) => r.challenge.id);

  assert.deepEqual(ids, ['c_near', 'c_far']);
  assert.ok(!ids.includes('c_mine'), 'own challenge must not appear');
  assert.ok(!ids.includes('c_sharp'), 'a 400-point gap is outside the creator band');
});

test('an unknown format is rejected', () => {
  assert.throws(
    () => assessPairing({ playerA: player('a', 1500), playerB: player('b', 1500), format: 'skins' }),
    /Unknown format/
  );
});
