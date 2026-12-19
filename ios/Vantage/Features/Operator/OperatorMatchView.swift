import SwiftUI

/*
 One match, as an operator sees it.

 The player's match screen answers "where is my money"; this one answers "what
 happened and what can I do about it". The difference that matters is the
 action set: it is derived from the status against the same `TRANSITIONS`
 table the service enforces, so the console never offers a move the service
 will refuse, and never hides one it would allow.

 In particular, voiding is offered for every state the service permits it
 from — not only `disputed`. A match stuck in `live` because one player
 vanished would otherwise sit there until the fourteen-day sweep catches it,
 with both stakes held the whole time.
 */
struct OperatorMatchView: View {
    let matchId: String

    @EnvironmentObject private var session: Session
    @EnvironmentObject private var operatorStore: OperatorStore
    @EnvironmentObject private var directory: DirectoryStore
    @EnvironmentObject private var reference: ReferenceStore

    @State private var trail: [AuditEntry] = []
    @State private var reason = ""
    @State private var confirmVoid = false
    @State private var working = false
    @State private var failure: APIError?

    private var match: Match? { operatorStore.matches.first { $0.id == matchId } }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Metrics.rowGap) {
                if let failure { ErrorBanner(message: failure.playerFacingMessage) }

                if let match {
                    summary(match)
                    cards(match)
                    if !match.flags.isEmpty { flags(match) }
                    if match.disputeOpenedAt != nil { dispute(match) }
                    actions(match)
                    audit
                } else {
                    EmptyState(
                        symbol: "questionmark.folder",
                        title: "Not in the current queue",
                        message: "Pull to refresh the console, or the match may have been paid out since."
                    )
                }
            }
            .padding(Metrics.pagePadding)
            .padding(.bottom, 28)
        }
        .scrollDismissesKeyboard(.interactively)
        .background(Palette.ground)
        .navigationTitle("Match")
        .navigationBarTitleDisplayMode(.inline)
        .task {
            if let match {
                await directory.ensure([match.playerAId, match.playerBId, match.disputeOpenedBy])
            }
            trail = (try? await session.api.audit(subject: matchId)) ?? []
        }
        .confirmationDialog(voidTitle, isPresented: $confirmVoid, titleVisibility: .visible) {
            Button(voidVerb, role: .destructive) { voidIt() }
            Button("Cancel", role: .cancel) { }
        } message: {
            Text(voidMessage)
        }
    }

    // MARK: - Sections

    private func summary(_ match: Match) -> some View {
        SectionCard("Match", trailing: MatchStatus.label(match.status)) {
            VStack(spacing: 9) {
                KeyValueRow(label: "Id", value: match.id)
                KeyValueRow(label: "Players", value: "\(nameA(match)) vs \(nameB(match))")
                KeyValueRow(label: "Course", value: reference.courseName(match.courseId))
                KeyValueRow(label: "Format", value: match.format)
                KeyValueRow(label: "Stake each", value: Fmt.money(match.pricing.stakePerPlayerCents))
                KeyValueRow(label: "Pot", value: Fmt.money(match.pricing.potCents), tone: .warning, emphasise: true)
                KeyValueRow(label: "Strokes", value: strokesLabel(match))
                KeyValueRow(label: "Escrow", value: escrowLabel(match), tone: match.fundedA && match.fundedB ? .warning : .neutral)
                KeyValueRow(label: "Created", value: Fmt.dayTime(match.createdAt))
                if let settled = match.settledAt {
                    KeyValueRow(label: "Settled", value: Fmt.dayTime(settled))
                }
            }
        }
    }

    private func cards(_ match: Match) -> some View {
        SectionCard("Cards") {
            VStack(spacing: 10) {
                CardRow(name: nameA(match), card: match.scorecardA, api: session.api)
                CardRow(name: nameB(match), card: match.scorecardB, api: session.api)
                if let outcome = match.outcome {
                    Divider().overlay(Palette.border)
                    KeyValueRow(label: "Outcome", value: Fmt.humanise(outcome))
                    KeyValueRow(label: "Net", value: "\(netLabel(match.netScoreA)) – \(netLabel(match.netScoreB))")
                    if let winner = match.winnerId {
                        KeyValueRow(label: "Winner", value: directory.name(for: winner), tone: .positive)
                    }
                }
            }
        }
    }

    private func flags(_ match: Match) -> some View {
        SectionCard("Flags", trailing: match.flags.contains(where: { $0.holdsFunds }) ? "holding funds" : "informational") {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(match.flags) { flag in FlagRow(flag: flag) }
            }
        }
    }

    private func dispute(_ match: Match) -> some View {
        SectionCard("Dispute") {
            VStack(alignment: .leading, spacing: 9) {
                KeyValueRow(label: "Reason", value: Fmt.humanise(match.disputeReason), tone: .danger)
                KeyValueRow(label: "Opened", value: Fmt.dayTime(match.disputeOpenedAt))
                KeyValueRow(label: "By", value: directory.name(for: match.disputeOpenedBy))
                if let resolution = match.disputeResolution {
                    KeyValueRow(label: "Resolved", value: Fmt.humanise(resolution), tone: .positive)
                }
                if let note = match.disputeNote, !note.isEmpty {
                    Divider().overlay(Palette.border)
                    Text(note).font(Typo.body).foregroundStyle(Palette.text)
                }
                ForEach(match.disputeDiscrepancies) { gap in
                    DiscrepancyRow(
                        gap: gap,
                        who: gap.playerId == match.playerAId ? "\(nameA(match))'s total" : "\(nameB(match))'s total"
                    )
                }
                if !match.priorDisputes.isEmpty {
                    Text("\(match.priorDisputes.count) earlier dispute(s) on this match")
                        .font(Typo.caption).foregroundStyle(Palette.muted)
                }
            }
        }
    }

    @ViewBuilder
    private func actions(_ match: Match) -> some View {
        SectionCard("What can be done from here") {
            VStack(alignment: .leading, spacing: 12) {
                Text(explanation(match))
                    .font(Typo.caption)
                    .foregroundStyle(Palette.muted)

                if match.status == "disputed" {
                    NavigationLink { ResolveDisputeView(match: match) } label: {
                        Text("Resolve the dispute")
                            .font(Typo.heading)
                            .foregroundStyle(Palette.ground)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 15)
                            .background(Palette.accent, in: RoundedRectangle(cornerRadius: Metrics.controlRadius, style: .continuous))
                    }
                    .buttonStyle(.plain)
                }

                if canVoid(match) {
                    Field(label: "Reason", text: $reason, placeholder: "Course closed, one player unreachable…")
                    ActionButton(
                        title: voidVerb,
                        tone: .danger,
                        busy: working,
                        enabled: reason.trimmingCharacters(in: .whitespaces).count >= 4 && !working
                    ) {
                        confirmVoid = true
                    }
                }
            }
        }
    }

    private var audit: some View {
        SectionCard("Trail", trailing: "\(trail.count)") {
            VStack(alignment: .leading, spacing: 8) {
                if trail.isEmpty {
                    Text("Nothing recorded yet.").font(Typo.body).foregroundStyle(Palette.muted)
                } else {
                    ForEach(trail) { entry in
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

    // MARK: - Derived

    private func nameA(_ match: Match) -> String { directory.name(for: match.playerAId) }
    private func nameB(_ match: Match) -> String { directory.name(for: match.playerBId) }

    private func netLabel(_ value: Int?) -> String { value.map { "\($0)" } ?? "—" }

    private func strokesLabel(_ match: Match) -> String {
        guard match.strokesGiven > 0, let receiver = match.strokeReceiverId else { return "Scratch" }
        return "\(Fmt.strokes(match.strokesGiven)) to \(directory.name(for: receiver))"
    }

    private func escrowLabel(_ match: Match) -> String {
        switch (match.fundedA, match.fundedB) {
        case (true, true): return "Both held"
        case (true, false): return "\(nameA(match)) only"
        case (false, true): return "\(nameB(match)) only"
        case (false, false): return "Nothing collected"
        }
    }

    /*
     * Mirrors `TRANSITIONS` in src/wager.js. `voidMatch` maps
     * `pending_funding` to `cancelled` and everything else to `voided`, and
     * neither is reachable from a terminal state or from `settled` — an
     * operator has to go through a dispute to unwind a settled match, so
     * that the reversal leaves a record of who asked and why.
     */
    private func canVoid(_ match: Match) -> Bool {
        ["pending_funding", "live", "awaiting_review", "disputed"].contains(match.status)
    }

    private var voidVerb: String {
        match?.status == "pending_funding" ? "Cancel and refund" : "Void and refund"
    }

    private var voidTitle: String {
        match?.status == "pending_funding" ? "Cancel this match?" : "Void this match?"
    }

    private var voidMessage: String {
        guard let match else { return "" }
        let collected = [match.fundedA, match.fundedB].filter { $0 }.count
        if collected == 0 { return "Nothing has been collected, so nothing is returned." }
        return "\(collected) stake(s) of \(Fmt.money(match.pricing.stakePerPlayerCents)) go back. No rake is taken and the match counts toward nobody's rating."
    }

    private func explanation(_ match: Match) -> String {
        switch match.status {
        case "pending_funding":
            return "Awaiting stakes. Cancelling now returns whichever stake arrived. The service does this by itself 24 hours after acceptance."
        case "live":
            return "Both stakes are held and the round has not been reported. Voiding returns both. The service does this by itself 14 days after the play-by date."
        case "awaiting_review":
            return "One card is in. Voiding returns both stakes. Left alone, the service sends this to review 7 days after the first card."
        case "disputed":
            return "Resolve it by reinstating a card, or void it to return both stakes. Either way the ruling is recorded against the dispute."
        case "settled":
            return "The result is final and the hold is running. To unwind it, a player has to contest it first — that path exists so the reversal has a reason attached to it."
        case "paid_out":
            return "Transfers have gone out. Nothing here can be reversed from the console."
        default:
            return "This match is closed."
        }
    }

    // MARK: - Behaviour

    private func voidIt() {
        guard let match else { return }
        working = true
        Task {
            defer { working = false }
            do {
                _ = try await session.api.voidMatch(
                    matchId: match.id,
                    reason: reason.trimmingCharacters(in: .whitespaces)
                )
                await operatorStore.refresh()
                trail = (try? await session.api.audit(subject: matchId)) ?? []
                reason = ""
            } catch let error as APIError {
                failure = error
            } catch {
                failure = APIError.transport(error.localizedDescription)
            }
        }
    }
}
