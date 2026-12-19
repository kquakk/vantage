'use strict';

// Each module builds its own errors; the server maps `code` to a status.
function err(message, code, status) {
  const e = new Error(message);
  e.code = code;
  e.status = status;
  return e;
}
const badRequest = (m) => err(m, 'BAD_REQUEST', 400);
const conflict = (m) => err(m, 'CONFLICT', 409);

/*
 * Who is allowed to say that money moved.
 *
 * The service never touches card data — it records a Stripe PaymentIntent id
 * and a Connect account id, nothing else. That was safe while the only caller
 * was Bubble's backend, which had just created the intent itself. It stopped
 * being safe the moment a phone could call the same routes with its own
 * device token: a registered user could assert "my stake is held" and "I am
 * verified, pay me here", and the service believed both.
 *
 * Two controls, which apply in every mode:
 *
 *   - a PaymentIntent funds exactly one stake, ever, so an id cannot be
 *     replayed across matches;
 *   - a simulated deployment refuses anything shaped like a real Stripe id,
 *     and a live one refuses anything that is not, so the two can never be
 *     mixed in one store.
 *
 * `VANTAGE_SIMULATED_PAYMENTS=0` is the production switch. With it set, the
 * routes that record money move out of the device-token tier entirely (see
 * api/server.js) and only an operator or webhook credential can call them.
 * Until Stripe is actually wired, nothing here constitutes escrow.
 */

// Stripe's own ids: a fixed prefix then base62. Deliberately not pinned to an
// exact length, which Stripe has changed before.
const LIVE_INTENT = /^pi_[A-Za-z0-9]{16,}$/;
const LIVE_ACCOUNT = /^acct_[A-Za-z0-9]{10,}$/;

function simulationEnabledFromEnv(env = process.env) {
  return env.VANTAGE_SIMULATED_PAYMENTS !== '0';
}

/*
 * In simulation the id is an opaque token the client chose, so there is
 * nothing to validate it against — but it must not be a real Stripe id,
 * because recording one here would make a simulated stake indistinguishable
 * from a collected one later.
 */
function checkPaymentIntent({ simulated, supplied }) {
  if (typeof supplied !== 'string' || supplied.length === 0) {
    throw badRequest('paymentIntentId is required');
  }
  if (simulated) {
    if (LIVE_INTENT.test(supplied)) {
      throw badRequest(
        'This deployment runs simulated payments and will not record a live Stripe PaymentIntent'
      );
    }
    return supplied;
  }
  if (!LIVE_INTENT.test(supplied)) {
    throw badRequest(`paymentIntentId ${supplied} is not a Stripe PaymentIntent id`);
  }
  return supplied;
}

/*
 * The Connect account is the payout destination, and the verify route is
 * actor-bound, so a player can name their own. That is tolerable only while
 * the destination cannot receive real money: a simulated deployment refuses
 * a live `acct_`, and a live one is operator-only.
 */
function checkConnectAccount({ simulated, supplied }) {
  if (typeof supplied !== 'string' || supplied.length === 0) {
    throw badRequest('stripeAccountId is required to complete verification');
  }
  if (simulated) {
    if (LIVE_ACCOUNT.test(supplied)) {
      throw badRequest(
        'This deployment runs simulated payments and will not record a live Stripe Connect account'
      );
    }
    return supplied;
  }
  if (!LIVE_ACCOUNT.test(supplied)) {
    throw badRequest(`stripeAccountId ${supplied} is not a Stripe Connect account id`);
  }
  return supplied;
}

/*
 * One intent funds one stake, ever.
 *
 * Without this a single id could be presented against every match in the
 * system — which, once a payout worker exists, is the difference between one
 * stake collected and a pot paid out of the platform's own float.
 */
function assertIntentUnused(store, paymentIntentId, matchId) {
  const clash = store.find('matches', (m) => {
    if (m.id === matchId) return false;
    return Object.values(m.escrow?.legs ?? {}).some(
      (leg) => leg && leg.paymentIntentId === paymentIntentId
    );
  });
  if (clash.length > 0) {
    throw conflict(`Payment intent ${paymentIntentId} already funded match ${clash[0].id}`);
  }
}

module.exports = {
  LIVE_ACCOUNT,
  LIVE_INTENT,
  assertIntentUnused,
  checkConnectAccount,
  checkPaymentIntent,
  simulationEnabledFromEnv,
};
