# Connecting Vantage to Bubble.io

Bubble is the app the player sees. This service is what Bubble calls whenever
something needs computing or a state transition has to be guaranteed. Bubble
talks to it through the **API Connector** plugin, server-to-server, so the API
keys never reach a browser and no CORS setup is needed.

Order of work:

1. Deploy the service — Bubble's servers need a public URL.
2. Register the calls in the API Connector.
3. Mirror the data types in Bubble.
4. Wire the workflows, including the Stripe webhooks and two scheduled jobs.

---

## 1. Deploy

Railway is the least friction: it detects Node, runs `npm start`, and supports
persistent volumes, which you need (see the warning below).

1. Push the repo to GitHub and create a new Railway project from it.
2. **Variables** — set:
   - `VANTAGE_API_KEY` — a long random string. Generate one with
     `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
   - `VANTAGE_ADMIN_KEY` — a different long random string.
   - `VANTAGE_DATA_FILE` = `/data/vantage.json`
3. **Volume** — add one and mount it at `/data`. This is the only thing that
   makes data survive a deploy. The `Dockerfile` intentionally contains no
   `VOLUME` instruction — Railway fails the build at validation if it finds
   one — so the mount must be attached here in the service settings.
4. **Settings → Networking** — generate a public domain. Note it; it is the
   base URL for every call below.
5. Check it: open `https://YOUR-DOMAIN/health` in a browser. You should see
   `{"ok": true, ...}`.

Render and Fly work the same way using the `Dockerfile`; mount their
persistent disk / volume at `/data`.

> **The store is a file.** Without a volume mounted at `/data`, every deploy
> wipes every player, match and rating. Do not skip step 3, and do not go live
> on a plan without persistent storage.

**Staging vs live.** Bubble's API Connector hardcodes URLs, so it cannot switch
per Bubble environment. Deploy two Railway services (`vantage-staging`,
`vantage-live`), build against staging, and find-and-replace the base URL in
the API Connector when you cut over. Initialising Action calls in Bubble
*executes* them, so staging will accumulate test records — that is fine; live
stays clean.

---

## 2. API Connector

Install the **API Connector** plugin. Create **two** APIs so the two keys stay
separate:

| API name | Shared header | Used by |
| --- | --- | --- |
| `Vantage` | `x-api-key: <VANTAGE_API_KEY>` | Player-facing workflows |
| `Vantage Admin` | `x-api-key: <VANTAGE_ADMIN_KEY>` | Operator pages and scheduled jobs |

On each API, set **Authentication: None or self-handled**, add the header
under **Shared headers**, and tick **Private** so the key is stripped from
anything sent to the browser.

### Import the calls

Each API has **Add another call → Import another call from cURL**. Paste one
block at a time. Replace `BASE` with your Railway domain first — do it once
with find-and-replace in a text editor, then paste each block.

`<angle_bracket>` tokens become Bubble parameters automatically. If one is
missed, add it by hand under the call's parameters.

Two settings matter on every call:

- **Use as** — `Data` for anything you read into a page (repeating groups,
  text elements); `Action` for anything triggered by a workflow step.
- **Data type** — `JSON`.

Quoted tokens (`"<display_name>"`) are sent as strings. Unquoted tokens
(`<total_par>`) are sent raw, so pass a number.

#### `Vantage` API — player key

```bash
# Create Player  ·  Use as: Action
curl -X POST "BASE/players" -H "Content-Type: application/json" \
  -d '{"displayName":"<display_name>","email":"<email>"}'
```

```bash
# Get Player  ·  Use as: Data
curl "BASE/players/<player_id>"
```

```bash
# Verify Player  ·  Use as: Action   (called from the Stripe Identity webhook)
curl -X POST "BASE/players/<player_id>/verify" -H "Content-Type: application/json" \
  -d '{"stripeAccountId":"<stripe_account_id>"}'
```

```bash
# List Courses  ·  Use as: Data
curl "BASE/courses"
```

```bash
# Create Course  ·  Use as: Action   (after a Google Places pick)
curl -X POST "BASE/courses" -H "Content-Type: application/json" \
  -d '{"name":"<name>","totalPar":<total_par>,"placeId":"<place_id>","lat":<lat>,"lng":<lng>}'
```

```bash
# Preview Pairing  ·  Use as: Data   (strokes + odds shown before accepting)
curl -X POST "BASE/matchmaking/preview" -H "Content-Type: application/json" \
  -d '{"playerAId":"<player_a_id>","playerBId":"<player_b_id>","format":"<format>"}'
```

```bash
# Wager Quote  ·  Use as: Data
curl "BASE/wager/quote?amountCents=<amount_cents>"
```

```bash
# Create Challenge  ·  Use as: Action
curl -X POST "BASE/challenges" -H "Content-Type: application/json" \
  -d '{"creatorId":"<creator_id>","type":"<type>","opponentId":"<opponent_id>","courseId":"<course_id>","playByDate":"<play_by_date>","wagerAmountCents":<wager_amount_cents>,"format":"<format>"}'
```

```bash
# Challenge Feed  ·  Use as: Data   (direct invitations + open board, fairest first)
curl "BASE/challenges?playerId=<player_id>"
```

```bash
# Accept Challenge  ·  Use as: Action
curl -X POST "BASE/challenges/<challenge_id>/accept" -H "Content-Type: application/json" \
  -d '{"playerId":"<player_id>"}'
```

```bash
# Cancel Challenge  ·  Use as: Action
curl -X POST "BASE/challenges/<challenge_id>/cancel" -H "Content-Type: application/json" \
  -d '{"playerId":"<player_id>"}'
```

```bash
# Get Match  ·  Use as: Data
curl "BASE/matches/<match_id>"
```

```bash
# Fund Match  ·  Use as: Action   (called from the Stripe payment webhook)
curl -X POST "BASE/matches/<match_id>/fund" -H "Content-Type: application/json" \
  -d '{"playerId":"<player_id>","paymentIntentId":"<payment_intent_id>"}'
```

```bash
# Submit Scorecard  ·  Use as: Action
curl -X POST "BASE/matches/<match_id>/scorecard" -H "Content-Type: application/json" \
  -d '{"playerId":"<player_id>","grossTotal":<gross_total>,"opponentGrossTotal":<opponent_gross_total>,"photoUrl":"<photo_url>"}'
```

```bash
# Dispute Match  ·  Use as: Action
curl -X POST "BASE/matches/<match_id>/dispute" -H "Content-Type: application/json" \
  -d '{"playerId":"<player_id>","note":"<note>"}'
```

#### `Vantage Admin` API — admin key

```bash
# Open Flags  ·  Use as: Data   (operator queue)
curl "BASE/flags"
```

```bash
# Audit Trail  ·  Use as: Data
curl "BASE/audit/<subject_id>"
```

```bash
# Resolve Dispute  ·  Use as: Action   (grossScores keyed by player id; omit to void + refund)
curl -X POST "BASE/matches/<match_id>/resolve" -H "Content-Type: application/json" \
  -d '{"grossScores":{"<player_a_id>":<player_a_gross>,"<player_b_id>":<player_b_gross>},"note":"<note>"}'
```

```bash
# Void Match  ·  Use as: Action
curl -X POST "BASE/matches/<match_id>/void" -H "Content-Type: application/json" \
  -d '{"reason":"<reason>"}'
```

```bash
# Suspend Player  ·  Use as: Action
curl -X POST "BASE/players/<player_id>/suspend" -H "Content-Type: application/json" \
  -d '{"reason":"<reason>"}'
```

```bash
# Release Payouts  ·  Use as: Action   (hourly scheduled job)
curl -X POST "BASE/payouts/release" -H "Content-Type: application/json" -d '{}'
```

```bash
# Run Rating Period  ·  Use as: Action   (weekly scheduled job)
curl -X POST "BASE/rating-periods" -H "Content-Type: application/json" -d '{}'
```

### Initialising

Bubble learns each call's response shape by running it once (**Initialize
call**). It needs a real 2xx with representative data, so initialise in this
order against staging, carrying ids forward:

1. Create Player (twice — you need two) → Verify Player on both
2. Create Course
3. Wager Quote, Preview Pairing
4. Create Challenge → Challenge Feed → Accept Challenge
5. Fund Match (both players, any string for `payment_intent_id`) → Get Match
6. Submit Scorecard (both players, agreeing totals)
7. Run Rating Period, Release Payouts, Open Flags, Audit Trail

After initialising, check the detected types — Bubble sometimes types
`rating` as text. Correct it to number in the call's response mapping.

---

## 3. Data types in Bubble

Keep Bubble's tables as a **display cache** and treat the service as the source
of truth for match state. Store the service ids and refresh from `Get Match` /
`Get Player` rather than trying to keep every field in sync.

| Bubble type | Fields |
| --- | --- |
| `User` (built in) | `vantage_id` (text), `display_name`, `kyc_status`, `stripe_account_id`, `stripe_customer_id`, `rating` (number), `rd` (number), `max_wager_cents` (number) |
| `Course` | `vantage_id`, `name`, `total_par`, `place_id`, `lat`, `lng` |
| `Challenge` | `vantage_id`, `creator` (User), `opponent` (User, optional), `course`, `type`, `format`, `wager_cents`, `status`, `expires_at` |
| `Match` | `vantage_id`, `player_a` (User), `player_b` (User), `course`, `status`, `strokes_given`, `stroke_receiver` (User), `wager_cents`, `winner` (User, optional), `hold_expires_at`, `scorecard_photo_a`, `scorecard_photo_b` |

Option sets for `status`, `type` and `format` keep the conditionals readable.

---

## 4. Workflows

### Sign-up

`User is signed up` → **Vantage – Create Player** with the user's display name
and email → save `result's id` to `Current User's vantage_id`.

### Identity verification (Stripe Identity)

1. Player taps Verify → create a Stripe Identity VerificationSession with the
   Stripe plugin, `metadata.vantage_id = Current User's vantage_id` → redirect
   to the session URL.
2. Player also needs a **Stripe Connect Express** account for payouts. Create
   it at the same time and store `stripe_account_id` on the user.
3. Backend workflow `stripe_identity_webhook`, exposed as a public API
   endpoint, receives `identity.verification_session.verified` from Stripe →
   look up the user by `metadata.vantage_id` → **Vantage – Verify Player** with
   their `stripe_account_id` → set `kyc_status = verified`.

Point the Stripe webhook at
`https://APP.bubbleapps.io/api/1.1/wf/stripe_identity_webhook` (add
`/version-test` before `/api` for the dev version).

### Issuing a challenge

Page: course search (Google Places) → opponent pick or "Open" → stake tier.

Before the confirm button, show **Preview Pairing** (strokes, odds, whether
allowed) and **Wager Quote** (pot, rake, winner payout). On confirm →
**Create Challenge** → save the returned id → send an OneSignal push to the
opponent (direct) or nothing (open, it appears in feeds).

### The feed

Repeating group with data source **Challenge Feed** for `Current User's
vantage_id`. The response has two lists: `direct` (invitations) and `open`
(the board, already ordered fairest first). Each entry carries an
`assessment` — display `strokesGiven`, `winProbability`, and grey out entries
where `allowed` is false with `reasons` as the tooltip.

### Accepting and funding

1. Accept → **Accept Challenge** → save the match id. The match is
   `pending_funding`.
2. Immediately create a Stripe **PaymentIntent** for `wager_cents` on the
   platform account, with `metadata.match_id` and `metadata.player_id`.
   Confirm it with the Stripe plugin's card element. Do the same for the
   creator when they open the match.
3. Backend workflow `stripe_payment_webhook` receives
   `payment_intent.succeeded` → **Fund Match** with the ids from metadata →
   the response's `status` is `live` once both stakes are in. Push both
   players.

This is Stripe Connect's "separate charges and transfers" pattern: stakes
land in the platform balance and winnings go out as a Transfer. Nothing about
a card ever touches this service — it stores only the PaymentIntent id.

### Scorecards

Player uploads a photo (Bubble image uploader), enters their total and their
opponent's → **Submit Scorecard**.

> Bubble file URLs are **protocol-relative** (`//s3.amazonaws.com/...`). Prepend
> `https:` before passing `photo_url`, or the service will accept it and the
> operator's link will not open.

The response's `status` tells you what to show:

| `status` | Meaning |
| --- | --- |
| `awaiting_review` | Waiting for the other card |
| `settled` | Cards agreed; `result.winnerId` decides the screen. Winnings arrive after the 48-hour hold |
| `disputed` | Cards disagreed; `dispute.discrepancies` says on whose total. Push both players and show it in the operator queue |

### Scheduled jobs (Backend workflows → Schedule API workflow, recurring)

**Hourly — `release_payouts`**

1. **Vantage Admin – Release Payouts**.
2. For each entry in `released`, for each entry in its `payout.transfers`:
   look up the user by `playerId`, then create a Stripe **Transfer** to their
   `stripe_account_id` for `amountCents` (USD, cents). The official Stripe
   plugin does not cover Connect transfers well; the reliable route is an API
   Connector call to Stripe directly:

   ```bash
   # Stripe – Create Transfer  ·  Use as: Action
   # Shared header: Authorization: Bearer sk_live_...   (Private)
   curl -X POST "https://api.stripe.com/v1/transfers" \
     -d "amount=<amount_cents>" -d "currency=usd" \
     -d "destination=<stripe_account_id>" -d "transfer_group=<match_id>"
   ```

3. `held` lists matches still inside the hold or awaiting a `review` flag —
   nothing to do with those.

A `push_refund` transfer means the match was a push; refund each stake with a
Stripe **Refund** on the original PaymentIntent instead of a Transfer. The
same applies to any `refund` plan from a voided match.

**Weekly — `close_rating_period`**

**Vantage Admin – Run Rating Period**, then for each `deltas` entry update the
user's `rating` and `rd` in Bubble so profile pages stay current. `flags` is
worth piping into the operator queue.

### Operator page

An admin-only page with:

- A repeating group on **Open Flags** — each row links to the match, and the
  match page shows **Audit Trail** for its id.
- **Resolve Dispute** with two number inputs for the adjudicated totals, or
  left blank to void and refund.
- **Suspend Player** for the chargeback-abuse case.

---

## Gotchas collected

- **Initialising an Action executes it.** Do it against staging.
- **Numbers vs strings.** Unquoted `<tokens>` in the JSON bodies must be
  given numbers. If Bubble sends `"2500"` the service will reject the tier.
- **Blank unquoted tokens break the JSON.** An empty `<lat>` produces
  `"lat":,` which is a 400. If you are not capturing a field like `lat`/`lng`
  or `play_by_date`, delete it from the call's body rather than leaving it
  blank — every field except the obvious ids and amounts is optional.
- **Bubble file URLs need `https:` prepended.**
- **`opponentId` on an open challenge.** Bubble sends an empty string when a
  parameter is blank; the service treats a missing `opponentId` on `type:
  "open"` as expected, but for `type: "direct"` it must be a real id.
- **Error responses.** Non-2xx calls raise a Bubble workflow error. The body is
  `{ "error": "...", "code": "..." }`; surface `error` to the player for
  `NOT_ELIGIBLE`, `LIMIT_EXCEEDED`, `OUTSIDE_BAND`, `CHALLENGE_EXPIRED`, and
  treat the rest as bugs to log.
- **Rating in Bubble is a cache.** The number of record is the service's; if
  they disagree, the service is right.
