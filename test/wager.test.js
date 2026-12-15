const test = require('node:test');
const assert = require('node:assert/strict');

const {
  quote,
  maxWagerFor,
  assertWagerAllowed,
  assertTransition,
  holdExpiresAt,
  payoutPlan,
  refundPlan,
  PAYOUT_HOLD_HOURS,
} = require('../src/wager');

const verified = (overrides = {}) => ({
  id: 'p1',
  kycStatus: 'verified',
  status: 'active',
  matchesPlayed: 0,
  ...overrides,
});

test('the rake comes out of the pot, not the stake', () => {
  const q = quote(10000);

  assert.equal(q.stakePerPlayerCents, 10000);
  assert.equal(q.potCents, 20000);
  assert.equal(q.feeCents, 1000);
  assert.equal(q.winnerPayoutCents, 19000);
});

test('off-tier wagers are rejected', () => {
  assert.throws(() => quote(1337), { code: 'INVALID_TIER' });
  assert.throws(() => quote(0), { code: 'INVALID_TIER' });
  assert.throws(() => quote(100000), { code: 'INVALID_TIER' });
});

test('unverified and suspended players cannot wager at all', () => {
  assert.equal(maxWagerFor(verified({ kycStatus: 'unverified' })), 0);
  assert.equal(maxWagerFor(verified({ kycStatus: 'pending' })), 0);
  assert.equal(maxWagerFor(verified({ status: 'suspended' })), 0);
});

test('stake ceilings ramp with match history', () => {
  assert.equal(maxWagerFor(verified({ matchesPlayed: 0 })), 2500);
  assert.equal(maxWagerFor(verified({ matchesPlayed: 4 })), 2500);
  assert.equal(maxWagerFor(verified({ matchesPlayed: 5 })), 10000);
  assert.equal(maxWagerFor(verified({ matchesPlayed: 19 })), 10000);
  assert.equal(maxWagerFor(verified({ matchesPlayed: 20 })), 50000);
});

test('the wager gate names the reason it refused', () => {
  assert.throws(() => assertWagerAllowed(verified({ kycStatus: 'unverified' }), 1000), {
    code: 'NOT_ELIGIBLE',
    message: /identity verification/,
  });
  assert.throws(() => assertWagerAllowed(verified({ status: 'suspended' }), 1000), {
    code: 'NOT_ELIGIBLE',
    message: /suspended/,
  });
  assert.throws(() => assertWagerAllowed(verified({ matchesPlayed: 0 }), 50000), {
    code: 'LIMIT_EXCEEDED',
  });
  assert.doesNotThrow(() => assertWagerAllowed(verified({ matchesPlayed: 0 }), 2500));
});

test('the escrow state machine refuses illegal jumps', () => {
  assert.doesNotThrow(() => assertTransition('pending_funding', 'live'));
  assert.doesNotThrow(() => assertTransition('awaiting_review', 'disputed'));
  assert.doesNotThrow(() => assertTransition('settled', 'paid_out'));

  assert.throws(() => assertTransition('pending_funding', 'settled'), { code: 'ILLEGAL_TRANSITION' });
  assert.throws(() => assertTransition('live', 'paid_out'), { code: 'ILLEGAL_TRANSITION' });
  assert.throws(() => assertTransition('paid_out', 'settled'), { code: 'ILLEGAL_TRANSITION' });
  assert.throws(() => assertTransition('voided', 'live'), { code: 'ILLEGAL_TRANSITION' });
});

test('the chargeback hold runs 48 hours from settlement', () => {
  const settledAt = '2026-05-01T12:00:00.000Z';
  const expires = new Date(holdExpiresAt(settledAt));

  assert.equal((expires - new Date(settledAt)) / 3600000, PAYOUT_HOLD_HOURS);
});

test('a win pays the winner the pot less the rake', () => {
  const plan = payoutPlan({
    playerAId: 'a',
    playerBId: 'b',
    wagerAmountCents: 5000,
    result: { outcome: 'win', winnerId: 'a' },
  });

  assert.equal(plan.kind, 'winner_payout');
  assert.equal(plan.feeCents, 500);
  assert.deepEqual(plan.transfers, [{ playerId: 'a', amountCents: 9500, reason: 'winner_payout' }]);
});

test('a push returns both stakes and takes no rake', () => {
  const plan = payoutPlan({
    playerAId: 'a',
    playerBId: 'b',
    wagerAmountCents: 5000,
    result: { outcome: 'push', winnerId: null },
  });

  assert.equal(plan.kind, 'push_refund');
  assert.equal(plan.feeCents, 0);
  assert.equal(plan.transfers.length, 2);
  assert.ok(plan.transfers.every((t) => t.amountCents === 5000));
});

test('a refund only returns stakes that were actually collected', () => {
  const plan = refundPlan(
    { wagerAmountCents: 2500, escrow: { funded: ['a'] } },
    'opponent_never_funded'
  );

  assert.equal(plan.transfers.length, 1);
  assert.deepEqual(plan.transfers[0], {
    playerId: 'a',
    amountCents: 2500,
    reason: 'opponent_never_funded',
  });
});
