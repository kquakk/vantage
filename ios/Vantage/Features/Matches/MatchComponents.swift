import UIKit
import SwiftUI

// MARK: - Timeline

/*
 Translates the escrow state machine into the line a player reads.

 It mirrors `TRANSITIONS` in src/wager.js rather than inventing its own
 stages, and the mapping is one-way: this file never decides what a match can
 do next, only how to describe where it is. Anything that gates an action
 reads the status itself.
 */
enum MatchTimeline {
    static func steps(for view: MatchView) -> [TimelineStep] {
        let status = view.match.status

        switch status {
        case "cancelled":
            return [
                TimelineStep(id: "accepted", title: "Challenge accepted", detail: Fmt.dayTime(view.match.createdAt), state: .done),
                TimelineStep(id: "cancelled", title: "Cancelled before both stakes landed", detail: "Anything collected was returned", state: .failed),
            ]
        case "voided":
            var steps = [
                TimelineStep(id: "accepted", title: "Challenge accepted", detail: Fmt.dayTime(view.match.createdAt), state: .done),
                TimelineStep(id: "funded", title: "Stakes held", state: .done),
            ]
            /*
             * A match can only be voided out of `disputed` once somebody has
             * complained, so leaving the dispute off reads as though it was
             * quietly unwound. The resolution note is the whole record of why
             * the money went back.
             */
            if let openedAt = view.match.disputeOpenedAt {
                steps.append(TimelineStep(
                    id: "dispute",
                    title: "Contested",
                    detail: "\(Fmt.humanise(view.match.disputeReason)) · \(Fmt.dayTime(openedAt))",
                    state: .failed
                ))
            }
            steps.append(TimelineStep(
                id: "voided",
                title: "Voided",
                detail: "Both stakes returned in full",
                state: .failed
            ))
            return steps
        default:
            return standard(view, status: status)
        }
    }

    private static func standard(_ view: MatchView, status: String) -> [TimelineStep] {
        let order = ["pending_funding", "live", "awaiting_review", "settled", "paid_out"]
        let disputed = status == "disputed"
        let reached = order.firstIndex(of: disputed ? disputedOrigin(view) : status) ?? 0

        var steps: [TimelineStep] = []

        steps.append(TimelineStep(
            id: "accepted",
            title: "Challenge accepted",
            detail: Fmt.dayTime(view.match.createdAt),
            state: .done
        ))

        steps.append(TimelineStep(
            id: "funding",
            title: fundingTitle(view),
            detail: fundingDetail(view),
            state: reached > 0 ? .done : .current
        ))

        steps.append(TimelineStep(
            id: "play",
            title: "Play the round",
            detail: view.match.playByDate.map { "By \(Fmt.shortDay($0))" },
            state: state(for: 1, reached: reached)
        ))

        steps.append(TimelineStep(
            id: "cards",
            title: cardsTitle(view),
            detail: cardsDetail(view),
            state: state(for: 2, reached: reached)
        ))

        if disputed {
            steps.append(TimelineStep(
                id: "dispute",
                title: "Under review",
                detail: Fmt.humanise(view.match.disputeReason),
                state: .failed
            ))
        }

        steps.append(TimelineStep(
            id: "settled",
            title: "Result final",
            detail: view.match.settledAt.map { Fmt.dayTime($0) },
            state: disputed ? .upcoming : state(for: 3, reached: reached)
        ))

        steps.append(TimelineStep(
            id: "paid",
            title: "Winnings released",
            detail: payoutDetail(view),
            state: disputed ? .upcoming : state(for: 4, reached: reached)
        ))

        return steps
    }

    /*
     * Where a disputed match was when it was contested.
     *
     * `disputed` is reachable from three places — `live`, `awaiting_review`
     * and `settled` — and the status alone does not say which, so the step
     * before it has to be inferred from what was actually recorded. Getting
     * this wrong is not cosmetic: a dispute opened out of `live` is usually a
     * no-show, and drawing "Play the round" as complete tells a player the
     * round happened directly underneath their complaint that it did not.
     */
    private static func disputedOrigin(_ view: MatchView) -> String {
        if view.match.settledAt != nil { return "settled" }
        if view.myCard != nil || view.theirCard != nil { return "awaiting_review" }
        return "live"
    }

    private static func state(for index: Int, reached: Int) -> TimelineStep.State {
        if reached > index { return .done }
        if reached == index { return .current }
        return .upcoming
    }

    private static func fundingTitle(_ view: MatchView) -> String {
        if view.iFunded && view.theyFunded { return "Both stakes held" }
        if view.iFunded { return "Your stake held" }
        if view.theyFunded { return "Their stake held" }
        return "Stakes not yet held"
    }

    private static func fundingDetail(_ view: MatchView) -> String? {
        guard view.match.status == "pending_funding" else { return nil }
        return "Window closes \(Fmt.relative(expiry(view)))"
    }

    /// The funding window is 24 hours from acceptance. The service enforces
    /// it in `sweepAbandonedMatches`; this only says when.
    private static func expiry(_ view: MatchView) -> String? {
        guard let created = Fmt.date(view.match.createdAt) else { return nil }
        return Fmt.isoString(created.addingTimeInterval(24 * 3600))
    }

    private static func cardsTitle(_ view: MatchView) -> String {
        let mine = view.myCard != nil
        let theirs = view.theirCard != nil
        if mine && theirs { return "Both cards in" }
        if mine { return "Your card in, theirs outstanding" }
        if theirs { return "Their card in, yours outstanding" }
        return "Post both cards"
    }

    private static func cardsDetail(_ view: MatchView) -> String? {
        guard view.match.status == "awaiting_review", let first = view.myCard ?? view.theirCard else { return nil }
        guard let submitted = Fmt.date(first.submittedAt) else { return nil }
        // Seven days from the first card before the match goes to review.
        return "Second card due \(Fmt.relative(Fmt.isoString(submitted.addingTimeInterval(7 * 86_400))))"
    }

    private static func payoutDetail(_ view: MatchView) -> String? {
        if let executed = view.match.payout?.executedAt { return Fmt.dayTime(executed) }
        if view.match.status == "settled", let hold = view.match.holdExpiresAt {
            return "Held until \(Fmt.dayTime(hold))"
        }
        return nil
    }
}

// MARK: - Escrow

struct EscrowLegRow: View {
    let name: String
    let funded: Bool
    let amountCents: Int
    let heldAt: String?

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: funded ? "lock.fill" : "lock.open")
                .font(.system(size: 13))
                .foregroundStyle(funded ? Palette.amber : Palette.dashed)
                .frame(width: 18)

            VStack(alignment: .leading, spacing: 2) {
                Text(name).font(Typo.callout).foregroundStyle(Palette.text)
                Text(funded ? (heldAt.map { "Held \(Fmt.dayTime($0))" } ?? "Held") : "Not yet funded")
                    .font(Typo.caption)
                    .foregroundStyle(Palette.muted)
            }

            Spacer()

            Text(Fmt.money(amountCents))
                .font(Typo.figure(15))
                .foregroundStyle(funded ? Palette.amberText : Palette.muted)
        }
        .padding(.vertical, 10)
        .padding(.horizontal, 12)
        .background(
            funded ? Palette.amberSoft : Color.clear,
            in: RoundedRectangle(cornerRadius: Metrics.chipRadius, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: Metrics.chipRadius, style: .continuous)
                .strokeBorder(
                    funded ? Palette.amber.opacity(0.25) : Palette.dashed,
                    style: StrokeStyle(lineWidth: 1, dash: funded ? [] : [5, 4])
                )
        )
    }
}

// MARK: - Cards

struct CardRow: View {
    let name: String
    let card: Scorecard?
    let api: VantageAPI

    /// Par per hole on this course, when the caller knows it, so a hole can be
    /// coloured against par rather than shown as a bare number.
    var pars: [Int]? = nil

    @State private var showPhoto = false
    @State private var showHoles = false

    var body: some View {
        VStack(spacing: 0) {
            summary
            if showHoles, let holes = card?.holes, !holes.isEmpty {
                HoleGrid(holes: holes, pars: pars)
                    .padding(.top, 10)
            }
        }
        .padding(.vertical, 10)
        .padding(.horizontal, 12)
        .background(Palette.surfaceRaised, in: RoundedRectangle(cornerRadius: Metrics.chipRadius, style: .continuous))
        .sheet(isPresented: $showPhoto) {
            if let card { ScorecardPhotoView(path: card.photoUrl, api: api) }
        }
    }

    private var summary: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                Text(name).font(Typo.callout).foregroundStyle(Palette.text)
                if let card {
                    Text("Posted \(Fmt.dayTime(card.submittedAt))")
                        .font(Typo.caption).foregroundStyle(Palette.muted)
                } else {
                    Text("Nothing posted yet").font(Typo.caption).foregroundStyle(Palette.muted)
                }
            }

            Spacer()

            if let card {
                VStack(alignment: .trailing, spacing: 2) {
                    Text("\(card.grossTotal)").font(Typo.figure(18)).foregroundStyle(Palette.text)
                    Text("saw \(card.opponentGrossTotal)").font(Typo.caption).foregroundStyle(Palette.muted)
                }
                /*
                 * Hole-by-hole is submitted but was never shown back. It is
                 * the only thing that localises a disagreement to a hole
                 * rather than a total, which is exactly what both the player
                 * and whoever adjudicates the dispute need to see.
                 */
                if let holes = card.holes, !holes.isEmpty {
                    Button { withAnimation(.snappy(duration: 0.18)) { showHoles.toggle() } } label: {
                        Image(systemName: showHoles ? "chevron.up" : "list.number")
                            .font(.system(size: 14)).foregroundStyle(Palette.accent)
                    }
                    .accessibilityLabel(showHoles ? "Hide hole scores" : "Show hole scores")
                }
                Button { showPhoto = true } label: {
                    Image(systemName: "photo").font(.system(size: 14)).foregroundStyle(Palette.accent)
                }
            } else {
                Image(systemName: "hourglass").font(.system(size: 14)).foregroundStyle(Palette.dashed)
            }
        }
    }
}

/// The 18 (or 9) figures as submitted, coloured against par where the course
/// par is known. Read-only: a posted card cannot be edited.
struct HoleGrid: View {
    let holes: [Int]
    var pars: [Int]? = nil

    private let columns = Array(repeating: GridItem(.flexible(), spacing: 3), count: 9)

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            LazyVGrid(columns: columns, spacing: 3) {
                ForEach(Array(holes.enumerated()), id: \.offset) { index, strokes in
                    VStack(spacing: 1) {
                        Text("\(index + 1)")
                            .font(.system(size: 8, weight: .medium))
                            .foregroundStyle(Palette.muted)
                        Text("\(strokes)")
                            .font(.system(size: 12, weight: .semibold).monospacedDigit())
                            .foregroundStyle(tint(index, strokes))
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 3)
                    .background(
                        RoundedRectangle(cornerRadius: 4, style: .continuous)
                            .fill(tint(index, strokes).opacity(0.12))
                    )
                }
            }
            HStack(spacing: 10) {
                Text("Out \(holes.prefix(9).reduce(0, +))")
                if holes.count > 9 { Text("In \(holes.dropFirst(9).reduce(0, +))") }
                Text("Total \(holes.reduce(0, +))").foregroundStyle(Palette.text)
            }
            .font(Typo.caption)
            .foregroundStyle(Palette.muted)
        }
    }

    private func tint(_ index: Int, _ strokes: Int) -> Color {
        guard let pars, index < pars.count else { return Palette.text }
        let delta = strokes - pars[index]
        if delta <= -1 { return Palette.accent }
        if delta == 0 { return Palette.text }
        if delta == 1 { return Palette.amber }
        return Palette.danger
    }
}

/*
 Scorecard photos sit behind the same credential as everything else, so they
 cannot be handed to `AsyncImage` as a bare URL — the request needs the
 bearer on it. Fetched here and held only for as long as the sheet is open.
 */
struct ScorecardPhotoView: View {
    let path: String
    let api: VantageAPI

    @Environment(\.dismiss) private var dismiss
    @State private var image: UIImage?
    @State private var failed = false

    var body: some View {
        NavigationStack {
            ZStack {
                Palette.ground.ignoresSafeArea()
                if let image {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFit()
                        .padding(8)
                } else if failed {
                    EmptyState(
                        symbol: "photo.badge.exclamationmark",
                        title: "Photo unavailable",
                        message: "It may have been posted to a different server than the one this app is pointed at."
                    )
                } else {
                    LoadingBlock(label: "Loading the card")
                }
            }
            .navigationTitle("Scorecard")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }.foregroundStyle(Palette.accent)
                }
            }
        }
        .preferredColorScheme(.dark)
        .task {
            do {
                let data = try await api.loadPhoto(path: path)
                if let decoded = UIImage(data: data) { image = decoded } else { failed = true }
            } catch {
                failed = true
            }
        }
    }
}

// MARK: - Result

struct ScoreTile: View {
    let label: String
    let gross: Int?
    let net: Int?
    let strokes: Int

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(label).sectionLabel().lineLimit(1)
            Text(net.map { "\($0)" } ?? "—")
                .font(Typo.display(30))
                .foregroundStyle(Palette.text)
            HStack(spacing: 4) {
                Text("gross \(gross.map { "\($0)" } ?? "—")")
                    .font(Typo.caption).foregroundStyle(Palette.muted)
                if strokes > 0 {
                    Text("−\(strokes)").font(Typo.caption).foregroundStyle(Palette.accent)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .background(Palette.surfaceRaised, in: RoundedRectangle(cornerRadius: Metrics.chipRadius, style: .continuous))
    }
}

struct PayoutBreakdown: View {
    let view: MatchView

    var body: some View {
        VStack(spacing: 9) {
            KeyValueRow(label: "Pot", value: Fmt.moneyExact(view.match.pricing.potCents))

            if view.verdict == .pushed {
                KeyValueRow(label: "Returned to each", value: Fmt.moneyExact(view.match.pricing.pushRefundPerPlayerCents), tone: .positive)
                Text("A tie takes no rake. Both stakes go back untouched.")
                    .font(Typo.caption).foregroundStyle(Palette.muted)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                KeyValueRow(label: "Platform fee", value: "−" + Fmt.moneyExact(view.match.pricing.feeCents), tone: .warning)
                KeyValueRow(
                    label: view.verdict == .won ? "You receive" : "Winner receives",
                    value: Fmt.moneyExact(view.match.pricing.winnerPayoutCents),
                    tone: view.verdict == .won ? .positive : .neutral,
                    emphasise: true
                )
            }

            if let paid = view.payoutToMeCents, view.match.payout?.executedAt != nil {
                Divider().overlay(Palette.border)
                KeyValueRow(label: "Transferred to you", value: Fmt.moneyExact(paid), tone: .positive, emphasise: true)
            }
        }
    }
}

struct DiscrepancyRow: View {
    let gap: Discrepancy
    let who: String

    var body: some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(who).font(Typo.caption).foregroundStyle(Palette.muted)
                Text("reported \(gap.selfReported), attested \(gap.opponentReported)")
                    .font(Typo.callout)
                    .foregroundStyle(Palette.danger)
            }
            Spacer()
            Text("\(abs(gap.selfReported - gap.opponentReported))")
                .font(Typo.figure(16))
                .foregroundStyle(Palette.danger)
        }
        .padding(10)
        .background(Palette.dangerSoft, in: RoundedRectangle(cornerRadius: Metrics.chipRadius, style: .continuous))
    }
}
