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

| API name | Authentication | Key name | Key value |
| --- | --- | --- | --- |
| `Vantage` | Private key in header | `x-api-key` | your `VANTAGE_API_KEY` |
| `Vantage Admin` | Private key in header | `x-api-key` | your `VANTAGE_ADMIN_KEY` |

> **Use "Private key in header", not "None or self-handled".** Bubble's manual
> is explicit that under *None or self-handled* the stored values are exposed
> to the client — "This includes values stored in headers, query strings, and
> body fields, even ones marked *Private*. This applies whether the call is
> used as *Data* or as an *Action*." A *Private* checkbox only protects a value
> in a collection that already uses a secure authentication method, and shared
> headers have no *Private* checkbox at all. *Private key in header* is the
> method that actually keeps the key server-side.

Set the authentication method on each API, then enter `x-api-key` as the key
name and the secret as the key value. Do not also add it under **Shared
headers** — the authentication method sends it for you.

### Add the calls

Each API has **Add another call**. Build each one from the tables below,
replacing `BASE` with your Railway domain.

Placeholder syntax differs by position, and Bubble creates the matching
parameter row the moment you type one:

| Where | Syntax | Example |
| --- | --- | --- |
| URL | `[square]` | `BASE/players/[player_id]` |
| JSON body | `<angle>` | `{"displayName": "<display_name>"}` |

Bubble labels the body field *"Body (JSON object, use <> for dynamic values)"*.

Three settings matter on every call:

- **Use as** — `Data` for anything read into a page (repeating groups, text
  elements); `Action` for anything a workflow triggers.
- **Private** — **untick it on every parameter.** A private parameter is pinned
  to the value stored in the connector and never appears as a workflow input,
  which is the opposite of what these calls need. The API key is not a
  parameter; it is handled by the *Private key in header* auth method.
- **Value** — a sample, used only for initialization.

Quoted tokens (`"<display_name>"`) send strings. Unquoted tokens
(`<total_par>`) send raw, so the value must be numeric — and must never be
left blank, or the body stops being valid JSON and the call 400s.

#### `Vantage` collection — player key

| Name | Use as | Method | Path | Body |
| --- | --- | --- | --- | --- |
| Wager Quote | Data | GET | `/wager/quote?amountCents=[amount_cents]` | — |
| Create Player | Action | POST | `/players` | `{"displayName": "<display_name>"}` |
| Get Player | Data | GET | `/players/[player_id]` | — |
| Verify Player | Action | POST | `/players/[player_id]/verify` | `{"stripeAccountId": "<stripe_account_id>"}` |
| List Courses | Data | GET | `/courses` | — |
| Create Course | Action | POST | `/courses` | `{"name": "<name>", "totalPar": <total_par>, "placeId": "<place_id>"}` |
| Preview Pairing | Data | POST | `/matchmaking/preview` | `{"playerAId": "<player_a_id>", "playerBId": "<player_b_id>", "format": "<format>"}` |
| Create Direct Challenge | Action | POST | `/challenges` | `{"creatorId": "<creator_id>", "type": "direct", "opponentId": "<opponent_id>", "courseId": "<course_id>", "wagerAmountCents": <wager_amount_cents>, "format": "<format>"}` |
| Create Open Challenge | Action | POST | `/challenges` | `{"creatorId": "<creator_id>", "type": "open", "courseId": "<course_id>", "wagerAmountCents": <wager_amount_cents>, "format": "<format>"}` |
| Challenge Feed | Data | GET | `/challenges?playerId=[player_id]` | — |
| Accept Challenge | Action | POST | `/challenges/[challenge_id]/accept` | `{"playerId": "<player_id>"}` |
| Cancel Challenge | Action | POST | `/challenges/[challenge_id]/cancel` | `{"playerId": "<player_id>"}` |
| Get Match | Data | GET | `/matches/[match_id]` | — |
| Fund Match | Action | POST | `/matches/[match_id]/fund` | `{"playerId": "<player_id>", "paymentIntentId": "<payment_intent_id>"}` |
| Submit Scorecard | Action | POST | `/matches/[match_id]/scorecard` | `{"playerId": "<player_id>", "grossTotal": <gross_total>, "opponentGrossTotal": <opponent_gross_total>, "photoUrl": "<photo_url>"}` |
| Dispute Match | Action | POST | `/matches/[match_id]/dispute` | `{"playerId": "<player_id>", "note": "<note>"}` |

Direct and open challenges are **two separate calls** on purpose. One call with
an optional `opponentId` would send `"opponentId": ""` on an open challenge,
and a blank unquoted token would break the JSON outright. Two calls avoids both.

`playByDate`, `lat`, `lng` and `email` are all optional on the service and are
left out above. Add them to a body only once you are actually capturing them,
for the same reason.

#### `Vantage Admin` collection — admin key

| Name | Use as | Method | Path | Body |
| --- | --- | --- | --- | --- |
| Open Flags | Data | GET | `/flags` | — |
| Audit Trail | Data | GET | `/audit/[subject_id]` | — |
| Resolve Dispute | Action | POST | `/matches/[match_id]/resolve` | `{"grossScores": {"<player_a_id>": <player_a_gross>, "<player_b_id>": <player_b_gross>}, "note": "<note>"}` |
| Void Match | Action | POST | `/matches/[match_id]/void` | `{"reason": "<reason>"}` |
| Suspend Player | Action | POST | `/players/[player_id]/suspend` | `{"reason": "<reason>"}` |
| Run Housekeeping | Action | POST | `/housekeeping` | `{}` |
| Release Payouts | Action | POST | `/payouts/release` | `{}` |
| Run Rating Period | Action | POST | `/rating-periods` | `{}` |

`Resolve Dispute` is the fiddliest: the player ids are object *keys*, not
values. Bubble substitutes placeholders as plain text, so this works, but
check the initialized body carefully.


### Initialising

Bubble learns each call's response shape by running it once (**Initialize
call**). It needs a real 2xx with representative data, so initialise in this
order against staging, carrying ids forward:

1. Create Player (twice — you need two) → Verify Player on both
2. Create Course
3. Wager Quote, Preview Pairing
4. Create Direct Challenge → Challenge Feed → Accept Challenge
5. Fund Match (both players, any string for `payment_intent_id`) → Get Match
6. Submit Scorecard (both players, agreeing totals)
7. Run Rating Period, Release Payouts, Open Flags, Audit Trail

Each step needs ids from the one before it, so keep the responses to hand.
Several calls cannot be initialised until a match exists, which is why the
order matters more than it looks.

Check the detected types afterwards. Set anything ending in `At` — `createdAt`,
`expiresAt`, `settledAt`, `holdExpiresAt`, `submittedAt` — to **date** rather
than text, so it can be sorted and formatted. Confirm `rating`, `rd`,
`volatility` and the `...Cents` fields came through as **number**.

A field that was `null` in the sample response shows as "no sample data" and
Bubble may not expose it later. If you need such a field, re-initialise with a
response where it has a real value.

### Flat fields: read these, not the keyed ones

Several fields on a match are objects keyed by player id — `scorecards`,
`escrow.legs`, `ratingsAtAcceptance`, `openingWinProbability`, and
`result.grossScores` / `result.netScores`. The API Connector addresses fields
by literal name and has no way to reach a key that is only known at runtime,
so from Bubble those are unreadable.

Every one of them is mirrored onto a flat `...A` / `...B` field, resolved
against `playerAId` and `playerBId`. Use the mirrors:

| Keyed (unreadable) | Use instead |
| --- | --- |
| `result.grossScores[id]` | `grossScoreA`, `grossScoreB` |
| `result.netScores[id]` | `netScoreA`, `netScoreB` |
| `result.outcome` / `winnerId` | `outcome`, `winnerId`, `loserId` (also hoisted to the top level) |
| `scorecards[id]` | `scorecardA`, `scorecardB` |
| `escrow.legs[id]` | `escrowLegA`, `escrowLegB`, plus `fundedA` / `fundedB` booleans |
| `ratingsAtAcceptance[id]` | `ratingAtAcceptanceA`, `ratingAtAcceptanceB` |
| `openingWinProbability[id]` | `openingWinProbabilityA`, `openingWinProbabilityB` |
| `dispute.*` (absent on most matches) | `disputeOpenedAt`, `disputeOpenedBy`, `disputeReason`, `disputeNote`, `disputeResolvedAt`, `disputeResolution`, `disputeDiscrepancies` |

`A` and `B` map to `playerAId` and `playerBId`, which are on every match, so a
workflow decides which side the current user is on by comparing against those.

`Preview Pairing` is mirrored the same way: `winProbabilityA` / `winProbabilityB`
and `maxWagerA` / `maxWagerB`, against the `player_a` and `player_b` you passed
in. Feed entries mirror against the **requesting** player, so `winProbabilityA`
is always the viewer's chance and `winProbabilityB` the challenge creator's.

Because the dispute fields are flat nulls rather than an absent object, one
`Get Match` definition covers both a clean match and a contested one — you do
not need a separate call for the operator queue.

### `reviewWindowOpen`

Every match carries a `reviewWindowOpen` boolean saying whether the service
will currently accept a dispute on it. Bind the Dispute button's visibility to
that rather than recomputing it from `status` and `holdExpiresAt` in Bubble —
the deadline rule then lives in one place and a button never offers an action
the service is about to refuse.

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

**Hourly — `housekeeping`**

Use **Run Housekeeping**, not **Release Payouts**. One call does four things
in order: expires challenges nobody answered, unsticks abandoned matches,
releases anything whose hold has lapsed, and hands back the plans for all of
it. Do not schedule both — see the gotcha below.

The response:

```json
{
  "ranAt": "2026-04-20T08:00:00.000Z",
  "expiredChallenges": ["chl_..."],
  "abandoned": { "cancelled": [], "voided": [], "disputed": [] },
  "payouts": { "released": [], "held": [] }
}
```

1. **Vantage Admin – Run Housekeeping**.
2. For each entry in `payouts.released`, for each entry in its
   `payout.transfers`:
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

3. `payouts.held` lists matches still inside the hold or waiting on a flag
   that holds funds — nothing to do with those. Each carries a `reason`.
4. For each entry in `abandoned.cancelled` and `abandoned.voided`, issue a
   Stripe **Refund** on each `payout.transfers` entry's original PaymentIntent
   rather than a Transfer. A match that was never funded has `payout: null` —
   skip it.
5. For each entry in `abandoned.disputed`, push both players and add the match
   to the operator queue. No money moves: the opponent went silent for seven
   days after a single card was submitted, and auto-awarding the pot to
   whoever filed first would be trivially gameable. A human decides.
6. For each id in `expiredChallenges`, mark the Bubble challenge record
   expired so the feed stops showing it.

A `push_refund` transfer means the match was a push; refund each stake with a
Stripe **Refund** on the original PaymentIntent instead of a Transfer.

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
- **Blank optional dates are safe now, but send them deliberately.** `play_by_date`
  may be left blank — the service stores a blank as "not set". Anything that is
  not an ISO date (`next Saturday`) is refused with a 400, so bind that field
  to a date picker, never a free-text input.
- **`opponentId` on an open challenge.** Bubble sends an empty string when a
  parameter is blank; the service treats a missing `opponentId` on `type:
  "open"` as expected, but for `type: "direct"` it must be a real id.
- **Error responses.** Non-2xx calls raise a Bubble workflow error. The body is
  `{ "error": "...", "code": "..." }`; surface `error` to the player for
  `NOT_ELIGIBLE`, `LIMIT_EXCEEDED`, `OUTSIDE_BAND`, `CHALLENGE_EXPIRED`, and
  treat the rest as bugs to log.
- **Rating in Bubble is a cache.** The number of record is the service's; if
  they disagree, the service is right.
- **Never put the admin key anywhere a player can reach.** Operator pages must
  be behind a role check, and the `Vantage Admin` collection should only be
  used from backend workflows and admin-only pages. Bubble also warns that the
  API *name* ends up in client-side code, so keep secrets out of names too.
- **Never schedule `Release Payouts` alongside `Run Housekeeping`.** Housekeeping
  already releases payouts, and releasing is what moves a match out of
  `settled`. Whichever runs second returns `released: []`, so if that one is
  the workflow carrying your Stripe transfer steps, the service records the
  money as paid out and nothing is ever sent. Pick one. `Release Payouts` is
  kept for manual operator use after clearing a flag.
- **Rate limiting.** 120 requests a minute per key, fixed window. Over it you
  get `429 RATE_LIMITED` with a `retry-after` header. A repeating group that
  calls a Data endpoint per row will hit this; fetch a list once and filter
  client-side instead. `/health` is exempt.
- **Rotate the keys if they were ever configured under *None or self-handled*.**
  Change `VANTAGE_API_KEY` / `VANTAGE_ADMIN_KEY` in Railway and update both
  collections; the old values should be treated as public.
- **Read the flat `...A` / `...B` fields, not the player-keyed objects.** Bubble
  cannot address a key that is only known at runtime. `grossScoreA`,
  `netScoreB`, `scorecardA`, `escrowLegB` and the rest exist for exactly this
  reason; the keyed originals are still in the response but are unreachable
  from the Connector.
- **Create Course is idempotent on `place_id`.** Submitting the same Google
  place twice returns the course that already exists rather than making a
  second one, so you can call it on every course pick without checking first.
  The *stored* name and par win, not the ones you just sent. Courses with no
  `place_id` are never merged — two hand-entered "Municipal Golf Course"
  records stay separate, because name matching would collide nationwide.
- **A settled match can still be disputed, but only during the 48h hold.** Bind
  the Dispute button to `reviewWindowOpen` rather than to `status`. Once the
  hold lapses the service answers `REVIEW_WINDOW_CLOSED`, and after payout the
  transition is refused outright.
