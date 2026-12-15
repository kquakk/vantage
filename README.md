# vantage

Rating, matchmaking, escrow and integrity service for Vantage — real-money,
skill-based head-to-head golf.

Bubble.io owns the UI, the user table and the Stripe/OneSignal/Places calls.
It cannot run Glicko-2 or a state machine, so everything that needs real
computation or a guaranteed transition order lives here and Bubble talks to it
over HTTP.

```
Bubble.io  ──► this service ──► players, courses, challenges, matches, audit log
   │                                      │
   │  Stripe Connect / Identity           │  rating periods (cron)
   │  Google Places, OneSignal            │  payout sweep (cron)
   ▼                                      ▼
 the app the player sees          the numbers that decide who gets paid
```

Zero runtime dependencies — Node 20+ built-ins only.

## Quick start

```bash
npm test
```

```bash
npm run seed
```

`seed` runs five weeks of simulated play through the real code path —
challenge, escrow, scorecards, settlement, payout, rating period — and prints
the ratings and course difficulties it learned. Every player starts at 1500, so
any separation in the final table came from results alone.

```bash
cp .env.example .env && npm start
```

## Connecting Bubble

Bubble's servers need a public URL, so the service has to be deployed first —
Railway with a volume mounted at `/data` is the least friction, and the
`Dockerfile` works anywhere else. Then every route is registered in Bubble's
API Connector, most easily by importing the ready-made cURL commands.

The full walkthrough — deploy, API Connector imports, Bubble data types, the
Stripe webhook and scheduled workflows — is in
[docs/bubble-integration.md](docs/bubble-integration.md).

## The match lifecycle

```
challenge ──accept──► pending_funding ──both stakes──► live
                            │                          │
                            │                     scorecards in
                            ▼                          ▼
                        cancelled            awaiting_review ──agree──► settled
                                                       │                   │
                                                  disagree             48h hold
                                                       ▼                   ▼
                                                   disputed ──────────► paid_out
                                                       │
                                                   unresolvable ──► voided (refund)
```

`src/wager.js` holds the only legal transitions; every move is checked against
that table, so no code path can skip funding or pay out twice.

**Terms freeze at acceptance.** Ratings keep moving afterwards, but the strokes
and odds a player agreed to do not.

**Settlement needs no referee.** Each player reports their own total *and* what
they saw their opponent shoot. Two corroborating cards settle the match; a
contradiction sends it to dispute for an operator to adjudicate.

## Ratings

Glicko-2, validated against the worked example in Glickman's paper
(`test/glicko2.test.js` asserts the published 1464.06 / 151.52 / 0.05999).

Glicko-2 is a **batch** algorithm — results are only correct when evaluated
against the ratings players held at the start of a period. So matches settle and
pay out immediately but stay unrated until `npm run rating-period` closes the
period. Weekly is the usual cadence; running it too often produces jumpier
ratings than running it too rarely.

100 rating points = 1 stroke. That is what converts a rating gap into the
strokes the favorite concedes, and whole-stroke rounding is what decides who
stays favored: a 250-point gap rounds to 3 strokes, which hands the underdog a
50-point edge.

### A caveat on course difficulty

Course difficulty is learned from the residual between what players shoot and
what their rating predicts, which means it depends on the rating→stroke scale
already being accurate. Early on it is not: Glicko-2 needs many rounds before
ratings spread to their true range, so residuals are biased and difficulty
converges slowly. The `MAX_STEP` clamp and confidence damping in
`src/course-difficulty.js` keep that drift safe rather than correct — and
`MIN_ROUNDS_TO_APPLY` stops an uncalibrated figure from affecting anything. The
seed output shows this plainly: after 5 weeks the learned difficulties are still
well short of the simulated truth. Expect it to need a few hundred rounds per
course, and treat a course's difficulty as advisory until then.

Note that course difficulty plays **no part in settling a match** — both players
walked the same course, so it cancels out. It matters only when the rating
engine compares rounds across different courses.

## Integrity

Screening runs twice: before escrow is collected, and again once a result is
final. Severity decides what happens:

| Severity | Effect |
| --- | --- |
| `info` | Recorded for monitoring. Never gates money. |
| `review` | Holds the payout until an operator clears it. |
| `block` | Refuses the match outright. |

| Flag | When | Severity |
| --- | --- | --- |
| `new_account_max_stake` | Under 5 rated matches, betting the full limit its ladder allows | `info` |
| `repeat_pairing` | 3+ matches with the same opponent in 30 days | `info` |
| `score_anomaly` | Shot 6+ strokes better than the rating predicted | `review` |
| `win_trading_pattern` | 4+ decided matches split evenly, no net money movement | `review` |
| `volatility_anomaly` | Glicko-2 volatility spike over a period | `review` |
| `rating_spike` | Rating moved 150+ in one period | `review` |

Stake ceilings ramp with verified history — 0 matches caps at $25, 5 at $100,
20 at $500 — which limits how much damage a sandbagger can do before the rating
engine has enough rounds to place them.

Every state change is appended to an audit log with actor and timestamp, which
is what a chargeback dispute is fought with.

## API

`x-api-key` on every route except `/health`. Player routes take
`VANTAGE_API_KEY`; operator routes take `VANTAGE_ADMIN_KEY`.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Liveness, offered tiers |
| `POST` | `/players` | Create a player at 1500 |
| `GET` | `/players/:id` | Player with their current stake ceiling |
| `POST` | `/players/:id/verify` | Mark KYC complete, attach Connect account |
| `GET` `POST` | `/courses` | List / create courses |
| `POST` | `/matchmaking/preview` | Strokes, odds and limits for a hypothetical pairing |
| `GET` | `/wager/quote?amountCents=` | Pot, rake and winner payout |
| `POST` | `/challenges` | Issue a direct or open challenge |
| `GET` | `/challenges?playerId=` | Direct invitations plus the open board, fairest first |
| `POST` | `/challenges/:id/accept` | Accept and freeze terms into a match |
| `POST` | `/challenges/:id/cancel` | Creator withdraws |
| `GET` | `/matches/:id` | Full match state |
| `POST` | `/matches/:id/fund` | Record one stake as held |
| `POST` | `/matches/:id/scorecard` | Submit a card; settles when both agree |
| `POST` | `/matches/:id/dispute` | Player contests |
| `POST` | `/matches/:id/resolve` | **Admin.** Adjudicate, or void with no scores |
| `POST` | `/matches/:id/void` | **Admin.** Abandon and refund |
| `POST` | `/payouts/release` | **Admin.** Sweep matches past the hold |
| `GET` `POST` | `/rating-periods` | **Admin.** Close a period / list history |
| `GET` | `/flags` | **Admin.** Operator queue |
| `GET` | `/audit/:subject` | **Admin.** Audit trail for a player or match |

Errors return `{ error, code }` with a meaningful status: `403 NOT_ELIGIBLE`,
`422 LIMIT_EXCEEDED`, `409 ILLEGAL_TRANSITION`, `404 NOT_FOUND`.

## Scheduled work

```bash
npm run rating-period    # weekly — close the period, update ratings
```

```bash
curl -X POST $HOST/payouts/release -H "x-api-key: $VANTAGE_ADMIN_KEY"
```

Run the payout sweep hourly. It releases every settled match whose 48-hour
chargeback hold has lapsed and which carries no `review` flag.

## Layout

| Path | Contents |
| --- | --- |
| `src/glicko2.js` | The rating algorithm |
| `src/course-difficulty.js` | Residual-based course calibration |
| `src/rating-period.js` | Batch period evaluation |
| `src/rating-run.js` | Bridges the store to the period engine |
| `src/matchmaking.js` | Strokes, odds, fairness gates, the open board |
| `src/wager.js` | Tiers, limits, rake, escrow state machine |
| `src/scoring.js` | Scorecard validation, cross-check, net result |
| `src/integrity.js` | Screening and flags |
| `src/service.js` | Use cases and the audit trail |
| `src/store.js` | JSON document store — swap this one file for Postgres |
| `api/server.js` | HTTP layer |

## Not in scope here

Live Stripe, OneSignal and Places calls stay in Bubble's backend workflows.
This service records a `paymentIntentId` and emits a payout *plan*; Bubble (or a
worker) turns that plan into Connect transfers. That split is deliberate — it
keeps card data and provider credentials out of this codebase entirely.

Persistence is a JSON file, which is fine at MVP volume and single-process only.
Concurrent writes from more than one instance would interleave; move `store.js`
to Postgres before scaling out.
