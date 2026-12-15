const test = require('node:test');
const assert = require('node:assert/strict');

const {
  updatePlayer,
  toGlicko2Scale,
  fromGlicko2Scale,
  DEFAULT_RATING,
  DEFAULT_RD,
  DEFAULT_VOLATILITY,
} = require('../src/glicko2');

/*
 * Glickman's worked example from "Example calculation" in the Glicko-2 paper.
 * A 1500/200/0.06 player beats 1400, then loses to 1550 and 1700. The published
 * answers are rating 1464.06, RD 151.52, volatility 0.05999.
 */
test('reproduces the published Glicko-2 worked example', () => {
  const player = { rating: 1500, rd: 200, volatility: 0.06 };
  const matches = [
    { opponentRating: 1400, opponentRd: 30, score: 1 },
    { opponentRating: 1550, opponentRd: 100, score: 0 },
    { opponentRating: 1700, opponentRd: 300, score: 0 },
  ];

  const result = updatePlayer(player, matches, 0.5);

  assert.ok(Math.abs(result.rating - 1464.06) < 0.01, `rating was ${result.rating}`);
  assert.ok(Math.abs(result.rd - 151.52) < 0.01, `rd was ${result.rd}`);
  assert.ok(Math.abs(result.volatility - 0.05999) < 0.00001, `volatility was ${result.volatility}`);
});

test('an idle player keeps their rating but grows less certain', () => {
  const player = { rating: 1600, rd: 80, volatility: 0.06 };
  const result = updatePlayer(player, [], 0.5);

  assert.equal(result.rating, 1600);
  assert.ok(result.rd > 80, 'rd should inflate while idle');
  assert.equal(result.volatility, 0.06);
});

test('rd never exceeds the default ceiling', () => {
  let player = { rating: 1500, rd: DEFAULT_RD, volatility: DEFAULT_VOLATILITY };
  for (let i = 0; i < 50; i += 1) player = updatePlayer(player, [], 0.5);

  assert.equal(player.rd, DEFAULT_RD);
});

test('scale conversion round-trips', () => {
  const { mu, phi } = toGlicko2Scale(1673.4, 128.2);
  const back = fromGlicko2Scale(mu, phi);

  assert.ok(Math.abs(back.rating - 1673.4) < 1e-9);
  assert.ok(Math.abs(back.rd - 128.2) < 1e-9);
});

test('the default player sits at the anchor rating', () => {
  const { mu, phi } = toGlicko2Scale(DEFAULT_RATING, DEFAULT_RD);
  assert.equal(mu, 0);
  assert.ok(phi > 0);
});

test('beating a stronger opponent raises the rating', () => {
  const player = { rating: 1500, rd: 120, volatility: 0.06 };
  const up = updatePlayer(player, [{ opponentRating: 1700, opponentRd: 80, score: 1 }], 0.5);
  const down = updatePlayer(player, [{ opponentRating: 1700, opponentRd: 80, score: 0 }], 0.5);

  assert.ok(up.rating > 1500, 'a win should raise the rating');
  assert.ok(down.rating < 1500, 'a loss should lower it');
  // Losing to a heavy favorite costs less than beating them earns.
  assert.ok(up.rating - 1500 > 1500 - down.rating);
});

test('a decisive result against a well-established opponent sharpens rd', () => {
  const player = { rating: 1500, rd: 200, volatility: 0.06 };
  const result = updatePlayer(player, [{ opponentRating: 1500, opponentRd: 30, score: 1 }], 0.5);

  assert.ok(result.rd < 200, 'playing a match should reduce uncertainty');
});
