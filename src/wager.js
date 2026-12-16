const TIERS_CENTS = [1000, 2500, 5000, 10000, 25000, 50000];

const PLATFORM_FEE_BPS = 500;

// Chargeback window: winnings stay in escrow this long after the result is final.
const PAYOUT_HOLD_HOURS = 48;

/*
 * Stake ceilings ramp with verified history. A brand-new verified account can
 * only play the bottom tiers, which limits the damage a sandbagger can do
 * before the rating engine has enough rounds to place them.
 */
const LIMIT_LADDER = [
  { minMatches: 20, maxWagerCents: 50000 },
  { minMatches: 5, maxWagerCents: 10000 },
  { minMatches: 0, maxWagerCents: 2500 },
];

const MATCH_STATUSES = [
  'pending_funding',
  'live',
  'awaiting_review',
  'disputed',
  'settled',
  'paid_out',
  'cancelled',
  'voided',
];

const TRANSITIONS = {
  pending_funding: ['live', 'cancelled'],
  // A player can contest a live match before any card is in — a no-show or
  // cheating during play needs somewhere to go.
  live: ['awaiting_review', 'disputed', 'voided'],
  awaiting_review: ['settled', 'disputed', 'voided'],
  disputed: ['settled', 'voided'],
  /*
   * Settlement happens automatically as soon as two cards agree, with no
   * human in the loop, so agreement on a wrong number settles just as
   * readily as agreement on a right one. The chargeback hold is the window
   * in which that is still correctable, because nothing has been transferred
   * yet — so a contest is permitted back out of `settled` while it lasts.
   * `disputeMatch` enforces the deadline; this table only says the edge
   * exists. Note that `voided` is deliberately NOT reachable from here: an
   * operator still has to go through a dispute to unwind a settled match, so
   * the reversal leaves a record of who asked and why.
   */
  settled: ['paid_out', 'disputed'],
  paid_out: [],
  cancelled: [],
  voided: [],
};

function maxWagerFor(player) {
  if (player.kycStatus !== 'verified') return 0;
  if (player.status !== 'active') return 0;
  const rung = LIMIT_LADDER.find((r) => player.matchesPlayed >= r.minMatches);
  return rung.maxWagerCents;
}

function isValidTier(amountCents) {
  return TIERS_CENTS.includes(amountCents);
}

/*
 * The rake is only charged when there is a winner. A push returns both stakes
 * untouched — we have not provided a settled outcome to take a cut of.
 */
function quote(amountCents) {
  if (!isValidTier(amountCents)) {
    const err = new Error(
      `Wager ${amountCents} is not an offered tier (${TIERS_CENTS.join(', ')})`
    );
    err.code = 'INVALID_TIER';
    throw err;
  }
  const potCents = amountCents * 2;
  const feeCents = Math.round((potCents * PLATFORM_FEE_BPS) / 10000);
  return {
    stakePerPlayerCents: amountCents,
    potCents,
    feeCents,
    winnerPayoutCents: potCents - feeCents,
    pushRefundPerPlayerCents: amountCents,
  };
}

function assertWagerAllowed(player, amountCents) {
  const ceiling = maxWagerFor(player);
  if (ceiling === 0) {
    const err = new Error(
      player.kycStatus !== 'verified'
        ? `Player ${player.id} must complete identity verification before wagering`
        : `Player ${player.id} is ${player.status} and cannot wager`
    );
    err.code = 'NOT_ELIGIBLE';
    throw err;
  }
  if (amountCents > ceiling) {
    const err = new Error(
      `Wager ${amountCents} exceeds the ${ceiling} limit for ${player.id} (${player.matchesPlayed} rated matches)`
    );
    err.code = 'LIMIT_EXCEEDED';
    throw err;
  }
}

function assertTransition(from, to) {
  if (!MATCH_STATUSES.includes(to)) {
    throw new Error(`Unknown match status "${to}"`);
  }
  if (!TRANSITIONS[from].includes(to)) {
    const err = new Error(`Illegal match transition ${from} -> ${to}`);
    err.code = 'ILLEGAL_TRANSITION';
    throw err;
  }
}

function holdExpiresAt(settledAt) {
  return new Date(new Date(settledAt).getTime() + PAYOUT_HOLD_HOURS * 3600 * 1000).toISOString();
}

/*
 * Who gets paid what, once the result is known. Returns Stripe-shaped intents
 * the payout worker turns into Connect transfers.
 */
function payoutPlan(match) {
  const q = quote(match.wagerAmountCents);
  if (match.result.outcome === 'push') {
    return {
      kind: 'push_refund',
      feeCents: 0,
      transfers: [match.playerAId, match.playerBId].map((playerId) => ({
        playerId,
        amountCents: q.pushRefundPerPlayerCents,
        reason: 'push_refund',
      })),
    };
  }
  return {
    kind: 'winner_payout',
    feeCents: q.feeCents,
    transfers: [
      { playerId: match.result.winnerId, amountCents: q.winnerPayoutCents, reason: 'winner_payout' },
    ],
  };
}

function refundPlan(match, reason) {
  const q = quote(match.wagerAmountCents);
  return {
    kind: 'refund',
    feeCents: 0,
    transfers: match.escrow.funded.map((playerId) => ({
      playerId,
      amountCents: q.stakePerPlayerCents,
      reason,
    })),
  };
}

module.exports = {
  maxWagerFor,
  isValidTier,
  quote,
  assertWagerAllowed,
  assertTransition,
  holdExpiresAt,
  payoutPlan,
  refundPlan,
  TIERS_CENTS,
  PLATFORM_FEE_BPS,
  PAYOUT_HOLD_HOURS,
  LIMIT_LADDER,
  MATCH_STATUSES,
  TRANSITIONS,
};
