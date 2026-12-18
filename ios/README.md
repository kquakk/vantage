# Vantage for iOS

A native SwiftUI client for the Vantage rating, escrow and integrity service.
Every capability the service exposes is reachable from this app, including the
operator console.

- **Target:** iOS 17.0, iPhone (iPad builds and runs, portrait-locked on phone)
- **Language:** Swift 5, SwiftUI, zero third-party dependencies
- **Tooling:** Xcode 16 or later

---

## Build and run

```
open ios/Vantage.xcodeproj
```

Then pick a simulator and hit run. There is nothing to install and no
`pod install` step.

`project.pbxproj` uses a *file-system synchronised group*, so the target picks
up every `.swift` file under `ios/Vantage/` automatically — adding a file never
requires touching the project. That feature needs Xcode 16. On anything older,
or after a merge conflict in the project file, regenerate it instead:

```
brew install xcodegen
cd ios && xcodegen generate
```

`project.yml` describes the same target and is kept in step by hand.

### Signing

`DEVELOPMENT_TEAM` is deliberately empty so the project opens on any machine.
Set your team in *Signing & Capabilities* before running on a device. The
simulator needs nothing.

---

## Pointing it at a service

The app ships pointed at the Railway deployment. Change it without rebuilding:

- **Before signing in** — *Choose a server* on the welcome screen
- **After signing in** — *You → Settings → Server*

Both screens probe `/health` and report the stake tiers the service offers,
which is the quickest way to tell whether a host is reachable and what build it
is running.

Running the service locally:

```
npm start
```

…then set the server to `http://localhost:3000` on the simulator. The
simulator shares the Mac's network stack, so `localhost` resolves. A physical
device needs the Mac's LAN address instead.

> The app accepts an `http://` base URL because local development needs it.
> That is a development affordance; see *Known limits* below.

---

## How sign-in works

There is no password.

`POST /auth/register` mints the account and a device token in one call. The
token is the credential — it is stored in the keychain
(`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`) and nowhere else, and the
service stores only its SHA-256. Routes that act on a player's behalf check the
acting id against the token's owner, so a client cannot act as anybody else
even if it asks to.

The consequence is stated plainly on the registration screen: **delete the app
and the account is unreachable without an operator.** A password store and a
mail flow were judged more risk than they were worth before launch. Replacing
this is the first thing to do before a real release.

A player may hold several tokens, one per device; *You → Devices* lists them
and signing out revokes only the one on that phone.

---

## What is simulated

Stripe is not integrated. Two flows stand in for it, and both are confined to
`PaymentSimulator` in `State/Session.swift`:

| Real flow | Stand-in | Identifier |
|---|---|---|
| Stripe Identity → webhook → `markVerified` | *Verify identity* button calls `POST /players/:id/verify` directly | `acct_sim_…` |
| Stripe PaymentIntent capture → `fundMatch` | *Fund* button mints an intent id locally | `pi_sim_…` |

Every simulated identifier carries `sim_` in its body, so a real payout run can
refuse one on sight and there is exactly one file to delete when Stripe lands.
Screens that use them say so.

---

## Layout

```
Vantage/
  App/          entry point, root routing, tab shell
  Design/       palette, type scale, reusable components, formatters
  Models/       the wire types — every Codable struct
  Networking/   API client, typed errors, keychain
  State/        session and one store per feature area
  Features/
    Onboarding/ welcome, registration, server selection
    Feed/       challenge feed, challenge cards, verification nudge
    Create/     the composer, opponent and course pickers
    Matches/    list, detail, timeline, dispute
    Scorecard/  hole-by-hole entry and photo upload
    Courses/    course list and difficulty
    Profile/    rating, stake ceiling, devices, settings
    Operator/   unlock, flags, dispute resolution, payouts, ratings, audit
```

### Two conventions worth knowing before editing

**Flat mirrors.** Several fields on a match are objects keyed by player id.
The app never reads those — it reads the flat `...A` / `...B` mirrors the
service adds on the way out (`src/present.js`), and resolves "me versus them"
once through `MatchView` in `Models/Models.swift`. No view contains
`isA ? x : y`.

**The service decides, the app displays.** Stroke counts, win probabilities,
stake ceilings, pricing and `reviewWindowOpen` all come from the service on
every change rather than being recomputed locally. A client copy of the stake
ladder or the dispute deadline would eventually disagree with the server, and
on this screen disagreement means quoting a player a payout they do not get.

---

## Tests

The app has no Swift tests, because it was written on a machine with no Swift
toolchain. What it has instead is a contract test on the service side:

```
node --test test/ios-contract.test.js
```

It boots the real service, drives a complete match — registration, escrow, two
cards, a player dispute, adjudication, a payout release, a rating period, a
scorecard contradiction and a void — and checks every response against the
Codable structs in `Models/Models.swift` by parsing them. A property the app
declares non-optional must never arrive null; an `Int` must never arrive as a
fraction; any field the service sends that no Swift property reads has to be on
an explicit list of deliberate omissions.

That catches the class of bug that would otherwise show up as a blank screen on
a device. It does **not** catch a compile error. The first thing to do on a Mac
is `xcodebuild -project ios/Vantage.xcodeproj -scheme Vantage -destination 'platform=iOS Simulator,name=iPhone 16' build`.

---

## Known limits

Listed because they are decisions, not oversights.

1. **No password, no recovery.** See above. Fix before launch.
2. **`http://` base URLs are accepted** so the simulator can reach a local
   service. A hostile host entered here would receive the bearer token on the
   first request. Restrict to `https` for anything shipped.
3. **Registration is open**, rate-limited to 10 per hour per address. That
   limits flooding, not a determined attacker with addresses.
4. **Push is not wired up.** The app learns about a new challenge or a settled
   match on pull-to-refresh. OneSignal is in the stack but not in this build.
5. **No Google Places.** Courses are typed in by hand; the service dedupes on
   `placeId`, which this client never sends, so two spellings of one club make
   two courses.
6. **Ratings move weekly, not per match.** That is the service's design
   (Glicko-2 is a batch algorithm) and the profile screen says so, but it will
   still surprise players.
7. **App Store review.** A real-money skill-contest app generally needs a
   licensed entity and geo-restriction before Apple will take it. Nothing in
   this build addresses that.
