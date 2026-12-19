import SwiftUI

// MARK: - Money

/// Payout release and the housekeeping sweep. Both hand back a plan the
/// caller is expected to execute, and this is the only time the service hands
/// it out — so the result is shown in full rather than reduced to "done".
struct MoneyPanel: View {
    @EnvironmentObject private var session: Session
    @EnvironmentObject private var operatorStore: OperatorStore
    @EnvironmentObject private var directory: DirectoryStore

    @State private var includeFlagged = false
    @State private var confirmRelease = false
    @State private var confirmHousekeeping = false
    @State private var lastRelease: PayoutRun?
    @State private var lastSweep: HousekeepingRun?

    var body: some View {
        VStack(alignment: .leading, spacing: Metrics.rowGap) {
            SectionCard("Awaiting release", trailing: "\(operatorStore.settledAwaitingRelease.count)") {
                VStack(alignment: .leading, spacing: 10) {
                    if operatorStore.settledAwaitingRelease.isEmpty {
                        Text("Nothing settled is waiting.").font(Typo.body).foregroundStyle(Palette.muted)
                    } else {
                        ForEach(operatorStore.settledAwaitingRelease) { match in
                            NavigationLink { OperatorMatchView(matchId: match.id) } label: {
                                HStack {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(payee(match))
                                            .font(Typo.callout).foregroundStyle(Palette.text)
                                        Text(holdLabel(match)).font(Typo.caption).foregroundStyle(Palette.muted)
                                    }
                                    Spacer()
                                    Text(Fmt.money(payoutFigure(match)))
                                        .font(Typo.figure(15)).foregroundStyle(Palette.amberText)
                                }
                                .padding(10)
                                .background(Palette.surfaceRaised, in: RoundedRectangle(cornerRadius: Metrics.chipRadius, style: .continuous))
                            }
                            .buttonStyle(.plain)
                        }
                    }

                    Toggle("Release flagged matches too", isOn: $includeFlagged)
                        .font(Typo.body).tint(Palette.danger)

                    if includeFlagged {
                        Text("This pays out matches an integrity check held back. Only do this once you have reviewed them.")
                            .font(Typo.caption).foregroundStyle(Palette.danger)
                    }

                    ActionButton(title: "Release payouts", tone: includeFlagged ? .danger : .positive, busy: operatorStore.loading) {
                        confirmRelease = true
                    }
                }
            }

            if let lastRelease { releaseResult(lastRelease) }

            SectionCard("Housekeeping") {
                VStack(alignment: .leading, spacing: 10) {
                    Bullet("Closes challenges past their 72 hours.")
                    Bullet("Cancels matches that never got both stakes, refunding what arrived.")
                    Bullet("Voids funded matches left unplayed for 14 days.")
                    Bullet("Sends a match with one card and a week of silence to review.")
                    Bullet("Releases anything whose hold has lapsed and carries no blocking flag.")

                    ActionButton(title: "Run housekeeping", busy: operatorStore.loading) {
                        confirmHousekeeping = true
                    }
                }
            }

            if let lastSweep { sweepResult(lastSweep) }
        }
        .confirmationDialog("Release payouts?", isPresented: $confirmRelease, titleVisibility: .visible) {
            Button(includeFlagged ? "Release, flagged included" : "Release", role: .destructive) { release() }
            Button("Cancel", role: .cancel) { }
        } message: {
            Text("Transfers go out and the matches move to paid out. This cannot be reversed from here.")
        }
        .confirmationDialog("Run housekeeping?", isPresented: $confirmHousekeeping, titleVisibility: .visible) {
            Button("Run it", role: .destructive) { housekeeping() }
            Button("Cancel", role: .cancel) { }
        } message: {
            Text("This cancels, voids and pays out in one pass. Each of those moves money.")
        }
    }

    /*
     * A push has no winner, so `name(for: match.winnerId)` renders an em
     * dash — which in a list headed "awaiting release" reads as missing
     * data rather than as the result. Both stakes go back on a push, so
     * both names belong here.
     */
    private func payee(_ match: Match) -> String {
        if match.outcome == "push" {
            return "\(directory.name(for: match.playerAId)) and \(directory.name(for: match.playerBId)) (push)"
        }
        return directory.name(for: match.winnerId)
    }

    /// On a push each player gets their own stake back, not the winner's payout.
    private func payoutFigure(_ match: Match) -> Int {
        match.outcome == "push" ? match.pricing.stakePerPlayerCents : match.pricing.winnerPayoutCents
    }

    private func holdLabel(_ match: Match) -> String {
        if match.flags.contains(where: { $0.holdsFunds }) { return "Held — flagged for review" }
        guard let until = match.holdExpiresAt else { return "Ready" }
        return match.reviewWindowOpen ? "Hold lapses \(Fmt.relative(until))" : "Hold lapsed"
    }

    private func releaseResult(_ run: PayoutRun) -> some View {
        SectionCard("Released", trailing: "\(run.released.count) out, \(run.held.count) held") {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(run.released) { match in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(match.id).font(Typo.caption).foregroundStyle(Palette.dashed)
                        ForEach(match.payout?.transfers ?? []) { transfer in
                            HStack {
                                Text(directory.name(for: transfer.playerId))
                                    .font(Typo.callout).foregroundStyle(Palette.text)
                                Text(Fmt.humanise(transfer.reason))
                                    .font(Typo.caption).foregroundStyle(Palette.muted)
                                Spacer()
                                Text(Fmt.moneyExact(transfer.amountCents))
                                    .font(Typo.figure(14)).foregroundStyle(Palette.accent)
                            }
                        }
                    }
                    .padding(10)
                    .background(Palette.accentSoft, in: RoundedRectangle(cornerRadius: Metrics.chipRadius, style: .continuous))
                }

                ForEach(run.held) { held in
                    KeyValueRow(label: held.matchId, value: Fmt.humanise(held.reason), tone: .warning)
                }

                Text("This is the only time the service hands out a transfer plan. Record it before leaving the screen.")
                    .font(Typo.caption).foregroundStyle(Palette.amberText)
            }
        }
    }

    private func sweepResult(_ run: HousekeepingRun) -> some View {
        SectionCard("Swept", trailing: Fmt.dayTime(run.ranAt)) {
            VStack(spacing: 9) {
                KeyValueRow(label: "Challenges expired", value: "\(run.expiredChallenges.count)")
                KeyValueRow(label: "Matches cancelled", value: "\(run.abandoned.cancelled.count)")
                KeyValueRow(label: "Matches voided", value: "\(run.abandoned.voided.count)")
                KeyValueRow(label: "Sent to review", value: "\(run.abandoned.disputed.count)", tone: .danger)
                Divider().overlay(Palette.border)
                KeyValueRow(label: "Payouts released", value: "\(run.payouts.released.count)", tone: .positive, emphasise: true)
                KeyValueRow(label: "Payouts held", value: "\(run.payouts.held.count)", tone: .warning)
            }
        }
    }

    private func release() {
        Task {
            await operatorStore.run {
                let run = try await session.api.releasePayouts(includeFlagged: includeFlagged)
                lastRelease = run
                return "Released \(run.released.count), held \(run.held.count)"
            }
            await operatorStore.refresh()
        }
    }

    private func housekeeping() {
        Task {
            await operatorStore.run {
                let run = try await session.api.housekeeping()
                lastSweep = run
                return "Swept at \(Fmt.dayTime(run.ranAt))"
            }
            await operatorStore.refresh()
        }
    }
}

// MARK: - Ratings

struct RatingsPanel: View {
    @EnvironmentObject private var session: Session
    @EnvironmentObject private var operatorStore: OperatorStore
    @EnvironmentObject private var directory: DirectoryStore

    @State private var confirmRun = false

    var body: some View {
        VStack(alignment: .leading, spacing: Metrics.rowGap) {
            SectionCard("Rating period") {
                VStack(alignment: .leading, spacing: 10) {
                    Text("Glicko-2 is a batch algorithm: nothing moves until a period runs, and every match inside one is scored against the ratings players held when it opened. Running two in quick succession is not the same as running one.")
                        .font(Typo.body)
                        .foregroundStyle(Palette.muted)

                    ActionButton(title: "Run a period now", tone: .warning, busy: operatorStore.loading) {
                        confirmRun = true
                    }
                }
            }

            SectionCard("History", trailing: "\(operatorStore.periods.count)") {
                VStack(alignment: .leading, spacing: 10) {
                    if operatorStore.periods.isEmpty {
                        Text("No period has run yet. Settled matches are waiting.")
                            .font(Typo.body).foregroundStyle(Palette.muted)
                    } else {
                        ForEach(operatorStore.periods) { period in
                            PeriodRow(period: period, directory: directory)
                        }
                    }
                }
            }
        }
        .confirmationDialog("Run a rating period?", isPresented: $confirmRun, titleVisibility: .visible) {
            Button("Run it", role: .destructive) { run() }
            Button("Cancel", role: .cancel) { }
        } message: {
            Text("Every settled match not yet rated is scored and every player's rating moves. There is no undo.")
        }
    }

    private func run() {
        Task {
            await operatorStore.run {
                let period = try await session.api.runRatingPeriod()
                return "Rated \(period.matchesRated) matches across \(period.deltas.count) players"
            }
            await operatorStore.refresh()
        }
    }
}

struct PeriodRow: View {
    let period: RatingPeriod
    let directory: DirectoryStore

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(Fmt.dayTime(period.ranAt)).font(Typo.callout).foregroundStyle(Palette.text)
                Spacer()
                Text("\(period.matchesRated) matches").font(Typo.caption).foregroundStyle(Palette.muted)
            }

            ForEach(movers) { delta in
                HStack {
                    Text(directory.name(for: delta.playerId))
                        .font(Typo.caption).foregroundStyle(Palette.muted)
                    Spacer()
                    Text(Fmt.rating(delta.before.rating))
                        .font(Typo.figure(13)).foregroundStyle(Palette.muted)
                    Image(systemName: "arrow.right").font(.system(size: 9)).foregroundStyle(Palette.dashed)
                    Text(Fmt.rating(delta.after.rating))
                        .font(Typo.figure(13))
                        .foregroundStyle(delta.change >= 0 ? Palette.accent : Palette.danger)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(Palette.surfaceRaised, in: RoundedRectangle(cornerRadius: Metrics.chipRadius, style: .continuous))
    }

    /// Only players whose rating actually moved. A period touches every
    /// player's RD even when they did not play, so listing all of them buries
    /// the ones that matter.
    private var movers: [RatingDelta] {
        period.deltas
            .filter { abs($0.change) >= 0.5 }
            .sorted { abs($0.change) > abs($1.change) }
            .prefix(6)
            .map { $0 }
    }
}

// MARK: - Audit

struct AuditPanel: View {
    @EnvironmentObject private var session: Session
    @EnvironmentObject private var operatorStore: OperatorStore

    @State private var subject = ""
    @State private var entries: [AuditEntry] = []
    @State private var searching = false
    @State private var searched = false
    @State private var suspendReason = ""
    @State private var confirmSuspend = false

    var body: some View {
        VStack(alignment: .leading, spacing: Metrics.rowGap) {
            SectionCard("Audit trail") {
                VStack(alignment: .leading, spacing: 10) {
                    Text("Every state change is recorded against the thing it happened to. Paste a player, challenge or match id.")
                        .font(Typo.caption).foregroundStyle(Palette.muted)

                    Field(label: "Subject id", text: $subject, placeholder: "mtc_… / plr_… / chl_…")
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()

                    ActionButton(title: "Look it up", busy: searching, enabled: !subject.isEmpty && !searching) {
                        lookUp()
                    }
                }
            }

            if searched {
                SectionCard("Trail", trailing: "\(entries.count)") {
                    VStack(alignment: .leading, spacing: 8) {
                        if entries.isEmpty {
                            Text("Nothing recorded against that id.").font(Typo.body).foregroundStyle(Palette.muted)
                        } else {
                            ForEach(entries) { entry in
                                HStack(alignment: .top, spacing: 10) {
                                    Circle().fill(Palette.accent.opacity(0.5))
                                        .frame(width: 5, height: 5).padding(.top, 7)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(Fmt.humanise(entry.action.replacingOccurrences(of: ".", with: "_")))
                                            .font(Typo.callout).foregroundStyle(Palette.text)
                                        Text(Fmt.dayTime(entry.at)).font(Typo.caption).foregroundStyle(Palette.muted)
                                    }
                                    Spacer()
                                }
                            }
                        }
                    }
                }
            }

            SectionCard("Suspend a player") {
                VStack(alignment: .leading, spacing: 10) {
                    Text("A suspended account keeps reading its own history but cannot act or wager. Their token is not revoked, so they can still see a dispute they are party to.")
                        .font(Typo.caption).foregroundStyle(Palette.muted)

                    Field(label: "Reason", text: $suspendReason, placeholder: "Colluding on open listings")

                    ActionButton(
                        title: "Suspend this id",
                        tone: .danger,
                        busy: operatorStore.loading,
                        enabled: subject.hasPrefix("plr_") && suspendReason.count >= 4
                    ) {
                        confirmSuspend = true
                    }

                    if !subject.hasPrefix("plr_") {
                        Text("Put the player id in the field above first.")
                            .font(Typo.caption).foregroundStyle(Palette.dashed)
                    }
                }
            }
        }
        .confirmationDialog("Suspend \(subject)?", isPresented: $confirmSuspend, titleVisibility: .visible) {
            Button("Suspend", role: .destructive) { suspend() }
            Button("Cancel", role: .cancel) { }
        } message: {
            Text("Their stake ceiling drops to zero immediately and they cannot accept, fund or post a card.")
        }
    }

    private func lookUp() {
        searching = true
        Task {
            defer { searching = false }
            entries = (try? await session.api.audit(subject: subject.trimmingCharacters(in: .whitespaces))) ?? []
            searched = true
        }
    }

    private func suspend() {
        Task {
            await operatorStore.run {
                let player = try await session.api.suspend(
                    playerId: subject.trimmingCharacters(in: .whitespaces),
                    reason: suspendReason
                )
                return "\(player.displayName) is now \(player.status)"
            }
            await operatorStore.refresh()
        }
    }
}

// MARK: - Matches

/*
 Every match the service knows about, filterable by state.

 The console used to surface only `disputed` and `settled`, which left no way
 to look at a match that was merely stuck — one sitting in `pending_funding`
 because a stake never arrived, or in `live` because nobody reported. Those
 are the ones an operator is asked about, because they are the ones holding
 somebody's money with nothing visibly happening.
 */
struct MatchesPanel: View {
    @EnvironmentObject private var operatorStore: OperatorStore
    @EnvironmentObject private var directory: DirectoryStore
    @EnvironmentObject private var reference: ReferenceStore

    @State private var filter: String = "all"

    private struct Filter: Identifiable {
        let id: String
        let label: String
    }

    private static let filters: [Filter] = [
        Filter(id: "all", label: "All"),
        Filter(id: "pending_funding", label: "Funding"),
        Filter(id: "live", label: "Live"),
        Filter(id: "awaiting_review", label: "Review"),
        Filter(id: "disputed", label: "Disputed"),
        Filter(id: "settled", label: "Settled"),
        Filter(id: "paid_out", label: "Paid"),
    ]

    private var shown: [Match] {
        let all = operatorStore.matches.sorted { $0.createdAt > $1.createdAt }
        return filter == "all" ? all : all.filter { $0.status == filter }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Metrics.rowGap) {
            SectionCard("Filter") {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 7) {
                        ForEach(Self.filters) { option in
                            Button { filter = option.id } label: {
                                Text("\(option.label) \(count(option.id))")
                                    .font(Typo.caption)
                                    .foregroundStyle(filter == option.id ? Palette.ground : Palette.muted)
                                    .padding(.horizontal, 11)
                                    .padding(.vertical, 7)
                                    .background(
                                        Capsule().fill(filter == option.id ? Palette.accent : Palette.surfaceRaised)
                                    )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 1)
                }
            }

            SectionCard("Matches", trailing: "\(shown.count)") {
                VStack(alignment: .leading, spacing: 9) {
                    if shown.isEmpty {
                        Text("Nothing in this state.").font(Typo.body).foregroundStyle(Palette.muted)
                    } else {
                        ForEach(shown) { match in
                            NavigationLink { OperatorMatchView(matchId: match.id) } label: {
                                row(match)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
        }
    }

    private func count(_ value: String) -> Int {
        value == "all" ? operatorStore.matches.count : operatorStore.matches.filter { $0.status == value }.count
    }

    private func row(_ match: Match) -> some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                Text("\(directory.name(for: match.playerAId)) vs \(directory.name(for: match.playerBId))")
                    .font(Typo.callout).foregroundStyle(Palette.text)
                    .lineLimit(1)
                Text("\(reference.courseName(match.courseId)) · \(Fmt.relative(match.createdAt))")
                    .font(Typo.caption).foregroundStyle(Palette.muted)
                    .lineLimit(1)
            }
            Spacer(minLength: 8)
            VStack(alignment: .trailing, spacing: 4) {
                StatusPill(text: MatchStatus.label(match.status), tone: MatchStatus.tone(match.status))
                if match.flags.contains(where: { $0.holdsFunds }) {
                    Text("held").font(Typo.caption).foregroundStyle(Palette.danger)
                }
            }
        }
        .padding(10)
        .background(Palette.surfaceRaised, in: RoundedRectangle(cornerRadius: Metrics.chipRadius, style: .continuous))
    }
}
