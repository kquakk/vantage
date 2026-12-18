import Foundation

/*
 The wire types.

 Two rules hold throughout, and both exist because a Codable failure in this
 app is a blank screen rather than a missing label:

 1. Anything the service can write as null, or can omit on some records, is
    Optional here. That includes every field that only appears late in a
    match's life.
 2. Player-keyed objects — win probability, escrow legs, scorecards, scores —
    are read from the flat `...A` / `...B` mirrors the service adds on the way
    out, never from the keyed originals. The keyed form is correct to store
    and awkward to decode; the mirrors exist precisely so a typed client does
    not have to know a runtime id to find a field.

 `test/ios-contract.test.js` drives the real service through a full lifecycle
 and asserts that every property below is present in the payload with a
 matching type. That test is what stands in for a compiler on this file.
 */

// MARK: - Player

struct Player: Codable, Identifiable, Hashable {
    let id: String
    let displayName: String
    let rating: Double
    let rd: Double
    let matchesPlayed: Int
    let kycStatus: String
    let status: String
    let createdAt: String

    /// Present on your own record, absent on anybody else's — the directory
    /// shape deliberately withholds these.
    let email: String?
    let volatility: Double?
    let stripeAccountId: String?

    /// Computed by the service from the stake ladder. Never derived here: the
    /// ladder's thresholds are a server rule and a client copy would go stale
    /// the moment they moved.
    let maxWagerCents: Int?

    var isVerified: Bool { kycStatus == "verified" }
    var isActive: Bool { status == "active" }
    var canWager: Bool { (maxWagerCents ?? 0) > 0 }

    /// Initials for the avatar placeholder.
    var monogram: String {
        let parts = displayName.split(separator: " ").prefix(2)
        let letters = parts.compactMap { $0.first.map(String.init) }
        return letters.isEmpty ? "?" : letters.joined().uppercased()
    }
}

// MARK: - Course

struct Course: Codable, Identifiable, Hashable {
    let id: String
    let name: String
    let totalPar: Int
    let placeId: String?
    let lat: Double?
    let lng: Double?
    let difficultyParam: Double
    let difficultyConfidence: Double
    let createdAt: String

    /// Both of these are written onto the course by a rating period, so they
    /// are absent until one has run over it.
    let effectiveDifficulty: Double?
    let isCalibrated: Bool?

    /// The service needs ten rounds on a course before its difficulty
    /// adjustment counts for anything, and it records that verdict itself
    /// once a rating period has looked at the course. Before that, fall back
    /// to the confidence figure, which ramps 0 to 1 over those ten rounds.
    var calibrated: Bool { isCalibrated ?? (difficultyConfidence >= 1.0) }

    /// Strokes this course plays above or below a neutral one, for display.
    var difficultyStrokes: Double { effectiveDifficulty ?? (difficultyParam * difficultyConfidence) }
}

// MARK: - Challenge

struct Challenge: Codable, Identifiable, Hashable {
    let id: String
    let type: String
    let creatorId: String
    let creatorRating: Double
    let opponentId: String?
    let courseId: String
    let playByDate: String?
    let wagerAmountCents: Int
    let format: String
    let status: String
    let createdAt: String
    let expiresAt: String
    let ratingBandMin: Double?
    let ratingBandMax: Double?
    /// Written when the challenge is accepted, absent before that.
    let matchId: String?

    var isDirect: Bool { type == "direct" }
    var isOpen: Bool { status == "open" }
}

// MARK: - Assessment

/// What the service says about a pairing. `winProbabilityA` is always the
/// viewer's side: the feed mirrors against the requesting player, and
/// `/matchmaking/preview` mirrors against `playerAId`.
struct Assessment: Codable, Hashable {
    let format: String
    let ratingGap: Double
    let favoredPlayerId: String?
    let strokesGiven: Int
    let strokeReceiverId: String?
    let fairness: Double
    let allowed: Bool
    let reasons: [String]
    let warnings: [String]

    let winProbabilityA: Double?
    let winProbabilityB: Double?
    let maxWagerA: Int?
    let maxWagerB: Int?

    var isLopsided: Bool { warnings.contains("lopsided_odds") }
    var viewerProbability: Double { winProbabilityA ?? 0.5 }
}

struct FeedEntry: Codable, Identifiable, Hashable {
    let challenge: Challenge
    let assessment: Assessment

    var id: String { challenge.id }
}

struct ChallengeFeed: Codable {
    let direct: [FeedEntry]
    let open: [FeedEntry]

    static let empty = ChallengeFeed(direct: [], open: [])
    var isEmpty: Bool { direct.isEmpty && open.isEmpty }
}

// MARK: - Money

struct Pricing: Codable, Hashable {
    let stakePerPlayerCents: Int
    let potCents: Int
    let feeCents: Int
    let winnerPayoutCents: Int
    let pushRefundPerPlayerCents: Int
}

struct EscrowLeg: Codable, Hashable {
    let paymentIntentId: String
    let amountCents: Int
    let heldAt: String
}

struct PayoutTransfer: Codable, Hashable, Identifiable {
    let playerId: String
    let amountCents: Int
    let reason: String

    var id: String { "\(playerId)-\(reason)-\(amountCents)" }
}

struct Payout: Codable, Hashable {
    let kind: String
    let feeCents: Int
    let transfers: [PayoutTransfer]
    let executedAt: String?
}

// MARK: - Scoring

struct Scorecard: Codable, Hashable {
    let playerId: String
    let grossTotal: Int
    let opponentGrossTotal: Int
    let holes: [Int]?
    let photoUrl: String
    let submittedAt: String
}

struct Discrepancy: Codable, Hashable, Identifiable {
    let playerId: String
    let selfReported: Int
    let opponentReported: Int

    var id: String { playerId }
}

struct Dispute: Codable, Hashable {
    let openedAt: String?
    let openedBy: String?
    let reason: String?
    let note: String?
    let resolvedAt: String?
    let resolution: String?
    let discrepancies: [Discrepancy]?
    let waitingOn: String?
}

// MARK: - Integrity

struct Flag: Codable, Hashable, Identifiable {
    let reason: String
    let detail: String
    let severity: String
    let playerId: String?
    let counterpartyId: String?
    /// Added by `/flags`, which flattens a match's flags into a queue.
    let matchId: String?
    let matchStatus: String?
    let at: String?

    var id: String { "\(matchId ?? "")-\(playerId ?? "")-\(reason)" }

    /// Only `review` and `block` hold money. `info` flags exist to give an
    /// operator context next to a real one and must never gate a payout.
    var holdsFunds: Bool { severity == "review" || severity == "block" }
}

// MARK: - Match

struct Match: Codable, Identifiable, Hashable {
    let id: String
    let challengeId: String
    let playerAId: String
    let playerBId: String
    let courseId: String
    let format: String
    let playByDate: String?
    let status: String
    let wagerAmountCents: Int
    let pricing: Pricing
    let createdAt: String
    let settledAt: String?
    let holdExpiresAt: String?
    let ratedInPeriodId: String?
    let flags: [Flag]
    let payout: Payout?

    // Frozen terms.
    let strokesGiven: Int
    let strokeReceiverId: String?
    let favoredPlayerId: String?

    // Flat mirrors — see the note at the top of this file.
    let openingWinProbabilityA: Double?
    let openingWinProbabilityB: Double?
    let ratingAtAcceptanceA: Double?
    let ratingAtAcceptanceB: Double?
    let fundedA: Bool
    let fundedB: Bool
    let escrowLegA: EscrowLeg?
    let escrowLegB: EscrowLeg?
    let scorecardA: Scorecard?
    let scorecardB: Scorecard?
    let grossScoreA: Int?
    let grossScoreB: Int?
    let netScoreA: Int?
    let netScoreB: Int?
    let outcome: String?
    let winnerId: String?
    let loserId: String?

    let disputeOpenedAt: String?
    let disputeOpenedBy: String?
    let disputeReason: String?
    let disputeNote: String?
    let disputeResolvedAt: String?
    let disputeResolution: String?
    let disputeDiscrepancies: [Discrepancy]
    let priorDisputes: [Dispute]

    /// The service's own answer to "can this still be contested". Derived
    /// there rather than here so the button and the rule cannot disagree.
    let reviewWindowOpen: Bool
}

// MARK: - Per-viewer reading of a match

/*
 A match is stored as A versus B, but a player experiences it as me versus
 them. Rather than scatter `isA ? x : y` through every view, this wrapper
 resolves the sides once and exposes only the player's own frame of reference.
 */
struct MatchView {
    let match: Match
    let viewerId: String

    var isA: Bool { match.playerAId == viewerId }
    var opponentId: String { isA ? match.playerBId : match.playerAId }

    var myWinProbability: Double? { isA ? match.openingWinProbabilityA : match.openingWinProbabilityB }
    var theirWinProbability: Double? { isA ? match.openingWinProbabilityB : match.openingWinProbabilityA }
    var myRatingAtAcceptance: Double? { isA ? match.ratingAtAcceptanceA : match.ratingAtAcceptanceB }
    var theirRatingAtAcceptance: Double? { isA ? match.ratingAtAcceptanceB : match.ratingAtAcceptanceA }

    var iFunded: Bool { isA ? match.fundedA : match.fundedB }
    var theyFunded: Bool { isA ? match.fundedB : match.fundedA }
    var myEscrowLeg: EscrowLeg? { isA ? match.escrowLegA : match.escrowLegB }

    var myCard: Scorecard? { isA ? match.scorecardA : match.scorecardB }
    var theirCard: Scorecard? { isA ? match.scorecardB : match.scorecardA }

    var myGross: Int? { isA ? match.grossScoreA : match.grossScoreB }
    var theirGross: Int? { isA ? match.grossScoreB : match.grossScoreA }
    var myNet: Int? { isA ? match.netScoreA : match.netScoreB }
    var theirNet: Int? { isA ? match.netScoreB : match.netScoreA }

    /// Strokes this player receives on the card. Zero unless they are the
    /// underdog in a net match.
    var myStrokesReceived: Int { match.strokeReceiverId == viewerId ? match.strokesGiven : 0 }
    var theirStrokesReceived: Int { match.strokeReceiverId == opponentId ? match.strokesGiven : 0 }

    var iAmFavored: Bool { match.favoredPlayerId == viewerId }

    enum Verdict { case won, lost, pushed, undecided }

    var verdict: Verdict {
        guard let outcome = match.outcome else { return .undecided }
        if outcome == "push" { return .pushed }
        guard let winner = match.winnerId else { return .undecided }
        return winner == viewerId ? .won : .lost
    }

    /// What this result is worth to the player, net of the stake they already
    /// put in. A win returns the pot less the rake, so the gain is that minus
    /// their own stake; a loss is the stake, gone.
    var netProceedsCents: Int {
        switch verdict {
        case .won: return match.pricing.winnerPayoutCents - match.pricing.stakePerPlayerCents
        case .lost: return -match.pricing.stakePerPlayerCents
        case .pushed, .undecided: return 0
        }
    }

    var payoutToMeCents: Int? {
        guard let payout = match.payout else { return nil }
        return payout.transfers.filter { $0.playerId == viewerId }.reduce(0) { $0 + $1.amountCents }
    }

    /// Whether this player still has something to do.
    var needsMyAction: Bool {
        switch match.status {
        case "pending_funding": return !iFunded
        case "live": return true
        case "awaiting_review": return myCard == nil
        default: return false
        }
    }
}

// MARK: - Status presentation

/// One place that turns a match status into words and a colour. Scattering
/// this would let two screens describe the same match differently.
enum MatchStatus {
    static func label(_ status: String) -> String {
        switch status {
        case "pending_funding": return "Awaiting stakes"
        case "live": return "Live"
        case "awaiting_review": return "Awaiting cards"
        case "disputed": return "Disputed"
        case "settled": return "Settled"
        case "paid_out": return "Paid out"
        case "cancelled": return "Cancelled"
        case "voided": return "Voided"
        default: return Fmt.humanise(status)
        }
    }

    static func tone(_ status: String) -> Tone {
        switch status {
        case "live", "settled", "paid_out": return .positive
        case "pending_funding", "awaiting_review": return .warning
        case "disputed": return .danger
        case "cancelled", "voided": return .neutral
        default: return .neutral
        }
    }

    /// Terminal states have no further transitions and should not offer
    /// actions, however the rest of a screen is feeling.
    static func isTerminal(_ status: String) -> Bool {
        status == "paid_out" || status == "cancelled" || status == "voided"
    }
}

// MARK: - Auth and admin payloads

struct RegistrationResponse: Codable {
    let player: Player
    let token: String
    let device: Device?
}

struct Device: Codable, Identifiable, Hashable {
    let id: String
    let playerId: String
    let deviceName: String?
    let createdAt: String
    let lastSeenAt: String
    let revokedAt: String?
}

struct MeResponse: Codable {
    let player: Player
    let device: Device?
}

struct UploadResponse: Codable {
    let id: String
    let url: String
    let bytes: Int
}

struct HeldPayout: Codable, Hashable, Identifiable {
    let matchId: String
    let reason: String
    let until: String?
    let flags: [String]?

    var id: String { matchId }
}

struct PayoutRun: Codable {
    let released: [Match]
    let held: [HeldPayout]
}

struct AbandonedSweep: Codable {
    let cancelled: [Match]
    let voided: [Match]
    let disputed: [Match]
}

struct HousekeepingRun: Codable {
    let ranAt: String
    let expiredChallenges: [String]
    let abandoned: AbandonedSweep
    let payouts: PayoutRun
}

struct AuditEntry: Codable, Identifiable, Hashable {
    let id: String
    let at: String
    let actorId: String?
    let action: String
    let subject: String

    // `detail` is a free-form object whose shape depends on the action, so it
    // is deliberately not decoded. An operator reading a trail wants the verb
    // and the time; the payload belongs in the server logs.
    enum CodingKeys: String, CodingKey {
        case id, at, actorId, action, subject
    }
}

struct RatingDelta: Codable, Hashable, Identifiable {
    struct Snapshot: Codable, Hashable {
        let rating: Double
        let rd: Double
        let volatility: Double
    }

    let playerId: String
    let before: Snapshot
    let after: Snapshot
    let matchesInPeriod: Int

    var id: String { playerId }
    var change: Double { after.rating - before.rating }
}

struct RatingPeriod: Codable, Identifiable, Hashable {
    let id: String
    let periodEnd: String
    let tau: Double
    let ranAt: String
    let matchesRated: Int
    let matchIds: [String]
    let deltas: [RatingDelta]

    // The record also carries the engine's per-course notes and its own
    // flags. Neither is something an operator acts on from a phone, so they
    // are deliberately left undecoded.
    enum CodingKeys: String, CodingKey {
        case id, periodEnd, tau, ranAt, matchesRated, matchIds, deltas
    }
}


struct HealthResponse: Codable {
    let ok: Bool
    let tiers: [Int]
}
