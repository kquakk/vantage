import SwiftUI

/*
 One match, in full.

 Ordered the way a player reads it: what state it is in, where the money is,
 what was agreed, what was reported, and what it paid. Every action is gated
 on the service's own view of the state rather than on a guess made here —
 `reviewWindowOpen` in particular is sent by the service precisely so this
 screen never offers a dispute the service will refuse.
 */
struct MatchDetailView: View {
    let matchId: String

    @EnvironmentObject private var session: Session
    @EnvironmentObject private var matches: MatchStore
    @EnvironmentObject private var reference: ReferenceStore
    @EnvironmentObject private var directory: DirectoryStore

    @State private var loaded: Match?
    @State private var loading = false
    @State private var failure: APIError?
    @State private var funding = false
    @State private var scoring = false
    @State private var disputing = false

    private var match: Match? { loaded ?? matches.match(matchId) }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Metrics.rowGap) {
                if let failure { ErrorBanner(message: failure.playerFacingMessage) { Task { await reload() } } }

                if let match {
                    content(for: MatchView(match: match, viewerId: session.playerId ?? ""))
                } else if loading {
                    LoadingBlock(label: "Loading the match")
                } else {
                    EmptyState(symbol: "questionmark.folder", title: "Match not found")
                }
            }
            .padding(.horizontal, Metrics.pagePadding)
            .padding(.bottom, 32)
        }
        .refreshable { await reload() }
        .background(Palette.ground)
        .navigationTitle("Match")
        .navigationBarTitleDisplayMode(.inline)
        .task { await reload() }
        .sheet(isPresented: $scoring) {
            if let match {
                ScorecardView(match: match) { updated in apply(updated) }
            }
        }
        .sheet(isPresented: $disputing) {
            if let match {
                DisputeView(match: match) { updated in apply(updated) }
            }
        }
    }

    // MARK: - Content

    @ViewBuilder
    private func content(for view: MatchView) -> some View {
        header(view)
        statusCard(view)
        escrowCard(view)
        termsCard(view)
        cardsSection(view)
        outcome(view)
        actions(view)
    }

    /// The cards that only some matches have. Grouped rather than listed
    /// inline because a ViewBuilder block takes at most ten children, and
    /// `content` was sitting on exactly ten.
    @ViewBuilder
    private func outcome(_ view: MatchView) -> some View {
        if view.verdict != .undecided { resultCard(view) }
        /*
         * A cancelled or voided match has no result, so it never reaches the
         * result card — but it does carry a refund plan, and "your money came
         * back, here is how much" is the only thing a player wants from this
         * screen once a match has been unwound.
         */
        if view.verdict == .undecided, view.match.payout != nil { refundCard(view) }
        if view.match.disputeOpenedAt != nil { disputeCard(view) }
        if !view.match.flags.isEmpty { flagsCard(view) }
    }

    private func header(_ view: MatchView) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 12) {
                Avatar(name: opponentName(view), size: 42)
                VStack(alignment: .leading, spacing: 2) {
                    Text("vs \(opponentName(view))").font(Typo.title).foregroundStyle(Palette.text)
                    Text(reference.courseName(view.match.courseId))
                        .font(Typo.caption).foregroundStyle(Palette.muted)
                }
                Spacer()
            }

            HStack(spacing: 10) {
                StatusPill(text: MatchStatus.label(view.match.status), tone: MatchStatus.tone(view.match.status))
                StatusPill(text: view.match.format)
                Spacer()
                Text(Fmt.money(view.match.wagerAmountCents))
                    .font(Typo.figure(24))
                    .foregroundStyle(Palette.text)
            }
        }
        .padding(.top, 4)
    }

    private func statusCard(_ view: MatchView) -> some View {
        SectionCard("Where it stands") {
            Timeline(steps: MatchTimeline.steps(for: view))
        }
    }

    private func escrowCard(_ view: MatchView) -> some View {
        SectionCard("Escrow", trailing: Fmt.money(view.match.pricing.potCents) + " pot") {
            VStack(spacing: 10) {
                EscrowLegRow(
                    name: "You",
                    funded: view.iFunded,
                    amountCents: view.match.pricing.stakePerPlayerCents,
                    heldAt: view.myEscrowLeg?.heldAt
                )
                EscrowLegRow(
                    name: opponentName(view),
                    funded: view.theyFunded,
                    amountCents: view.match.pricing.stakePerPlayerCents,
                    heldAt: nil
                )

                if view.match.status == "pending_funding" {
                    Text("Both stakes must land within 24 hours of acceptance or the match is cancelled and anything collected goes back.")
                        .font(Typo.caption)
                        .foregroundStyle(Palette.muted)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
    }

    private func termsCard(_ view: MatchView) -> some View {
        SectionCard("Terms, frozen at acceptance") {
            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 16) {
                    Metric(
                        label: "Strokes",
                        value: view.match.strokesGiven == 0 ? "Scratch" : Fmt.strokes(view.match.strokesGiven),
                        tone: view.myStrokesReceived > 0 ? .positive : .neutral
                    )
                    Metric(label: "Your rating", value: view.myRatingAtAcceptance.map { Fmt.rating($0) } ?? "—")
                    Metric(label: "Theirs", value: view.theirRatingAtAcceptance.map { Fmt.rating($0) } ?? "—")
                }

                if view.match.strokesGiven > 0 {
                    Text(view.myStrokesReceived > 0
                         ? "You take \(Fmt.strokes(view.myStrokesReceived)) off your gross."
                         : "\(opponentName(view)) takes \(Fmt.strokes(view.theirStrokesReceived)) off their gross.")
                        .font(Typo.caption)
                        .foregroundStyle(Palette.muted)
                }

                if let mine = view.myWinProbability {
                    FairnessBar(probabilityA: mine, labelA: "You", labelB: opponentName(view))
                }

                Text("Ratings keep moving after a match is accepted. These do not — the strokes and the odds you agreed to are the ones that count.")
                    .font(Typo.caption)
                    .foregroundStyle(Palette.muted)
            }
        }
    }

    private func cardsSection(_ view: MatchView) -> some View {
        SectionCard("Cards") {
            VStack(spacing: 10) {
                CardRow(name: "You", card: view.myCard, api: session.api)
                CardRow(name: opponentName(view), card: view.theirCard, api: session.api)

                if view.match.status == "live" || view.match.status == "awaiting_review" {
                    Text("Each of you posts your own total and what you saw the other shoot. Agreement settles the match on the spot; a contradiction sends it to review.")
                        .font(Typo.caption)
                        .foregroundStyle(Palette.muted)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
    }

    private func resultCard(_ view: MatchView) -> some View {
        SectionCard("Result") {
            VStack(alignment: .leading, spacing: 14) {
                HStack {
                    Text(verdictHeadline(view))
                        .font(Typo.display(26))
                        .foregroundStyle(verdictTone(view).foreground)
                    Spacer()
                    Text(Fmt.signedMoney(view.netProceedsCents))
                        .font(Typo.figure(20))
                        .foregroundStyle(verdictTone(view).foreground)
                }

                HStack(spacing: 12) {
                    ScoreTile(label: "You", gross: view.myGross, net: view.myNet, strokes: view.myStrokesReceived)
                    ScoreTile(label: opponentName(view), gross: view.theirGross, net: view.theirNet, strokes: view.theirStrokesReceived)
                }

                PayoutBreakdown(view: view)
            }
        }
    }

    private func refundCard(_ view: MatchView) -> some View {
        SectionCard("Refund") {
            VStack(alignment: .leading, spacing: 10) {
                Text(view.match.status == "cancelled"
                     ? "This match never got both stakes, so whichever one arrived went back."
                     : "This match was unwound. No rake was taken and it counts toward nobody's rating.")
                    .font(Typo.body)
                    .foregroundStyle(Palette.muted)

                ForEach(view.match.payout?.transfers ?? []) { transfer in
                    KeyValueRow(
                        label: transfer.playerId == session.playerId ? "Back to you" : "Back to \(directory.name(for: transfer.playerId))",
                        value: Fmt.moneyExact(transfer.amountCents),
                        tone: transfer.playerId == session.playerId ? .positive : .neutral,
                        emphasise: transfer.playerId == session.playerId
                    )
                }

                if (view.match.payout?.transfers ?? []).isEmpty {
                    Text("Nothing had been collected yet, so there was nothing to return.")
                        .font(Typo.caption)
                        .foregroundStyle(Palette.muted)
                }

                if let executed = view.match.payout?.executedAt {
                    KeyValueRow(label: "Returned", value: Fmt.dayTime(executed))
                }
            }
        }
    }

    private func disputeCard(_ view: MatchView) -> some View {
        SectionCard("Dispute") {
            VStack(alignment: .leading, spacing: 10) {
                KeyValueRow(label: "Reason", value: Fmt.humanise(view.match.disputeReason), tone: .danger)
                KeyValueRow(label: "Opened", value: Fmt.dayTime(view.match.disputeOpenedAt))
                KeyValueRow(label: "Opened by", value: openedByLabel(view))
                if let note = view.match.disputeNote, !note.isEmpty {
                    KeyValueRow(label: "Note", value: note)
                }
                if let resolution = view.match.disputeResolution {
                    KeyValueRow(label: "Resolution", value: Fmt.humanise(resolution), tone: .positive)
                }

                ForEach(view.match.disputeDiscrepancies) { gap in
                    DiscrepancyRow(
                        gap: gap,
                        who: gap.playerId == session.playerId ? "Your total" : "\(opponentName(view))'s total"
                    )
                }

                if !view.match.priorDisputes.isEmpty {
                    Text("\(view.match.priorDisputes.count) earlier dispute\(view.match.priorDisputes.count == 1 ? "" : "s") on this match")
                        .font(Typo.caption)
                        .foregroundStyle(Palette.muted)
                }
            }
        }
    }

    private func flagsCard(_ view: MatchView) -> some View {
        SectionCard("Integrity", trailing: holdsFunds(view) ? "holding funds" : "informational") {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(view.match.flags) { flag in
                    HStack(alignment: .top, spacing: 8) {
                        Circle()
                            .fill(flag.holdsFunds ? Palette.amber : Palette.muted)
                            .frame(width: 6, height: 6)
                            .padding(.top, 6)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(Fmt.humanise(flag.reason)).font(Typo.callout).foregroundStyle(Palette.text)
                            Text(flag.detail).font(Typo.caption).foregroundStyle(Palette.muted)
                        }
                        Spacer()
                    }
                }
            }
        }
    }

    // MARK: - Actions

    @ViewBuilder
    private func actions(_ view: MatchView) -> some View {
        VStack(spacing: 10) {
            if view.match.status == "pending_funding" && !view.iFunded {
                ActionButton(title: "Fund \(Fmt.money(view.match.pricing.stakePerPlayerCents))", busy: funding) {
                    fund(view)
                }
                Text(PaymentSimulator.disclaimer)
                    .font(Typo.caption).foregroundStyle(Palette.muted)
                    .multilineTextAlignment(.center).frame(maxWidth: .infinity)
            }

            if (view.match.status == "live" || view.match.status == "awaiting_review") && view.myCard == nil {
                ActionButton(title: "Post your card") { scoring = true }
            }

            /*
             The contest button appears exactly while the service says it
             will accept one. On a settled match that is the 48-hour hold,
             which is the whole reason the hold exists: nothing has left
             escrow yet, so unwinding costs an operator's time rather than a
             clawback from somebody already paid.
             */
            if view.match.reviewWindowOpen && !MatchStatus.isTerminal(view.match.status) && view.match.status != "disputed" {
                Button("Something is wrong with this match") { disputing = true }
                    .buttonStyle(SecondaryButtonStyle(tone: .danger))
            }

            if view.match.status == "settled", let until = view.match.holdExpiresAt {
                HStack(spacing: 6) {
                    Image(systemName: "lock.fill").font(.system(size: 11)).foregroundStyle(Palette.amber)
                    Text("Winnings release \(Fmt.relative(until))")
                        .font(Typo.caption).foregroundStyle(Palette.amberText)
                }
            }
        }
        .padding(.top, 4)
    }

    // MARK: - Behaviour

    private func reload() async {
        loading = true
        defer { loading = false }
        do {
            let fresh = try await session.api.match(id: matchId)
            loaded = fresh
            matches.merge(fresh)
            failure = nil

            /*
             * Resolve the two people this screen names. The browsable
             * directory leaves out suspended accounts, and a suspended
             * opponent is exactly the case where a player most wants to read
             * a name rather than an id.
             */
            let viewer = MatchView(match: fresh, viewerId: session.playerId ?? "")
            await directory.ensure([viewer.opponentId, fresh.disputeOpenedBy, fresh.winnerId])
        } catch let error as APIError {
            failure = error
            if error.requiresSignOut { session.report(error) }
        } catch {
            failure = APIError.transport(error.localizedDescription)
        }
    }

    private func apply(_ updated: Match) {
        loaded = updated
        matches.merge(updated)
    }

    private func fund(_ view: MatchView) {
        guard let playerId = session.playerId else { return }
        funding = true
        Task {
            defer { funding = false }
            do {
                let updated = try await session.api.fund(
                    matchId: view.match.id,
                    playerId: playerId,
                    paymentIntentId: PaymentSimulator.paymentIntentId()
                )
                apply(updated)
            } catch let error as APIError {
                failure = error
            } catch {
                failure = APIError.transport(error.localizedDescription)
            }
        }
    }

    // MARK: - Helpers

    private func opponentName(_ view: MatchView) -> String { directory.name(for: view.opponentId) }

    private func holdsFunds(_ view: MatchView) -> Bool { view.match.flags.contains { $0.holdsFunds } }

    private func openedByLabel(_ view: MatchView) -> String {
        guard let by = view.match.disputeOpenedBy else { return "—" }
        if by == "system" { return "Automatically" }
        if by == session.playerId { return "You" }
        return directory.name(for: by)
    }

    private func verdictHeadline(_ view: MatchView) -> String {
        switch view.verdict {
        case .won: return "You won"
        case .lost: return "You lost"
        case .pushed: return "Pushed"
        case .undecided: return ""
        }
    }

    private func verdictTone(_ view: MatchView) -> Tone {
        switch view.verdict {
        case .won: return .positive
        case .lost: return .danger
        default: return .neutral
        }
    }
}
