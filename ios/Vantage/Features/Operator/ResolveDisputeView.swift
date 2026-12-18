import SwiftUI

/*
 Adjudication.

 Two outcomes, and the screen keeps them visually apart because they are not
 variations on each other. Reinstating a card settles the match on numbers the
 operator chose, which produces a winner and a payout. Voiding returns both
 stakes and the match never happened. The service treats an omitted card as
 the second of those, so the distinction here is which call is made, not a
 flag passed to one.
 */
struct ResolveDisputeView: View {
    let match: Match

    @EnvironmentObject private var session: Session
    @EnvironmentObject private var operatorStore: OperatorStore
    @EnvironmentObject private var directory: DirectoryStore
    @EnvironmentObject private var reference: ReferenceStore
    @Environment(\.dismiss) private var dismiss

    @State private var grossA = ""
    @State private var grossB = ""
    @State private var note = ""
    @State private var working = false
    @State private var failure: APIError?
    @State private var confirmAdjudicate = false
    @State private var confirmVoid = false

    private var nameA: String { directory.name(for: match.playerAId) }
    private var nameB: String { directory.name(for: match.playerBId) }

    private var scoreA: Int? { Int(grossA) }
    private var scoreB: Int? { Int(grossB) }

    private var canAdjudicate: Bool {
        guard let a = scoreA, let b = scoreB, !working else { return false }
        return (50...200).contains(a) && (50...200).contains(b)
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Metrics.rowGap) {
                if let failure { ErrorBanner(message: failure.playerFacingMessage) }

                evidence
                reportedCards
                correction
                outcomePreview
                noteSection
                actions
            }
            .padding(Metrics.pagePadding)
            .padding(.bottom, 28)
        }
        .scrollDismissesKeyboard(.interactively)
        .background(Palette.ground)
        .navigationTitle("Resolve")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear {
            // Pre-fill with what was reported so an operator who agrees with
            // one side only has to change the other.
            if grossA.isEmpty, let a = match.scorecardA?.grossTotal { grossA = "\(a)" }
            if grossB.isEmpty, let b = match.scorecardB?.grossTotal { grossB = "\(b)" }
        }
        .confirmationDialog("Reinstate this card?", isPresented: $confirmAdjudicate, titleVisibility: .visible) {
            Button(adjudicateVerb, role: .destructive) { adjudicate() }
            Button("Cancel", role: .cancel) { }
        } message: {
            Text("The match settles on these numbers and the 48-hour hold restarts from now. The players see the corrected card.")
        }
        .confirmationDialog("Void and refund?", isPresented: $confirmVoid, titleVisibility: .visible) {
            Button("Void, returning \(Fmt.money(match.pricing.stakePerPlayerCents)) each", role: .destructive) { voidIt() }
            Button("Cancel", role: .cancel) { }
        } message: {
            Text("Both stakes go back, no rake is taken, and the match counts for nobody's rating.")
        }
    }

    // MARK: - Sections

    private var evidence: some View {
        SectionCard("The complaint") {
            VStack(alignment: .leading, spacing: 9) {
                KeyValueRow(label: "Match", value: match.id)
                KeyValueRow(label: "Course", value: reference.courseName(match.courseId))
                KeyValueRow(label: "At stake", value: Fmt.money(match.pricing.potCents) + " pot", tone: .warning)
                KeyValueRow(label: "Reason", value: Fmt.humanise(match.disputeReason), tone: .danger)
                KeyValueRow(label: "Opened", value: Fmt.dayTime(match.disputeOpenedAt))
                KeyValueRow(label: "By", value: openedBy)
                if let note = match.disputeNote, !note.isEmpty {
                    Divider().overlay(Palette.border)
                    Text(note).font(Typo.body).foregroundStyle(Palette.text)
                }
            }
        }
    }

    private var reportedCards: some View {
        SectionCard("What each of them posted") {
            VStack(spacing: 10) {
                CardRow(name: nameA, card: match.scorecardA, api: session.api)
                CardRow(name: nameB, card: match.scorecardB, api: session.api)

                ForEach(match.disputeDiscrepancies) { gap in
                    DiscrepancyRow(
                        gap: gap,
                        who: gap.playerId == match.playerAId ? "\(nameA)'s total" : "\(nameB)'s total"
                    )
                }

                if match.scorecardA == nil || match.scorecardB == nil {
                    Text("One card is missing, so there is nothing to cross-check. Voiding is usually the honest answer unless the photo settles it.")
                        .font(Typo.caption)
                        .foregroundStyle(Palette.amberText)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
    }

    private var correction: some View {
        SectionCard("The card of record") {
            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 12) {
                    GrossField(name: nameA, text: $grossA)
                    GrossField(name: nameB, text: $grossB)
                }
                Text("Gross totals. The service applies the \(Fmt.strokes(match.strokesGiven)) frozen at acceptance itself — do not take them off here.")
                    .font(Typo.caption)
                    .foregroundStyle(Palette.muted)
            }
        }
    }

    @ViewBuilder
    private var outcomePreview: some View {
        if let a = scoreA, let b = scoreB {
            SectionCard("What that settles to") {
                VStack(spacing: 9) {
                    KeyValueRow(label: "\(nameA) net", value: "\(a - strokesFor(match.playerAId))")
                    KeyValueRow(label: "\(nameB) net", value: "\(b - strokesFor(match.playerBId))")
                    Divider().overlay(Palette.border)
                    KeyValueRow(label: "Outcome", value: outcomeText(a, b), tone: .positive, emphasise: true)
                }
            }
        }
    }

    private var noteSection: some View {
        SectionCard("Ruling note") {
            TextEditor(text: $note)
                .font(Typo.body)
                .foregroundStyle(Palette.text)
                .scrollContentBackground(.hidden)
                .frame(minHeight: 90)
                .padding(10)
                .background(Palette.surfaceRaised, in: RoundedRectangle(cornerRadius: Metrics.chipRadius, style: .continuous))
        }
    }

    private var actions: some View {
        VStack(spacing: 10) {
            ActionButton(title: "Reinstate this card", busy: working, enabled: canAdjudicate) {
                confirmAdjudicate = true
            }
            Button("Void the match and refund both") { confirmVoid = true }
                .buttonStyle(SecondaryButtonStyle(tone: .danger))
                .disabled(working)
        }
    }

    // MARK: - Derived

    private var openedBy: String {
        guard let by = match.disputeOpenedBy else { return "—" }
        return by == "system" ? "Automatically" : directory.name(for: by)
    }

    private func strokesFor(_ playerId: String) -> Int {
        match.strokeReceiverId == playerId ? match.strokesGiven : 0
    }

    private func outcomeText(_ a: Int, _ b: Int) -> String {
        let netA = a - strokesFor(match.playerAId)
        let netB = b - strokesFor(match.playerBId)
        if netA == netB { return "Push — \(Fmt.money(match.pricing.pushRefundPerPlayerCents)) back each" }
        let winner = netA < netB ? nameA : nameB
        return "\(winner) takes \(Fmt.money(match.pricing.winnerPayoutCents))"
    }

    private var adjudicateVerb: String {
        guard let a = scoreA, let b = scoreB else { return "Settle" }
        return "Settle: " + outcomeText(a, b)
    }

    // MARK: - Behaviour

    private func adjudicate() {
        guard let a = scoreA, let b = scoreB else { return }
        working = true
        Task {
            defer { working = false }
            do {
                _ = try await session.api.resolveDispute(
                    matchId: match.id,
                    grossScores: [match.playerAId: a, match.playerBId: b],
                    note: note.isEmpty ? nil : note
                )
                await operatorStore.refresh()
                dismiss()
            } catch let error as APIError {
                failure = error
            } catch {
                failure = APIError.transport(error.localizedDescription)
            }
        }
    }

    /*
     Routed through `resolveDispute` with no card rather than through
     `voidMatch` directly. Both end in the same state, but only this path
     records a resolution against the dispute — so the trail shows that an
     operator looked at a complaint and decided it could not be settled,
     rather than that a match was quietly unwound.
     */
    private func voidIt() {
        working = true
        Task {
            defer { working = false }
            do {
                _ = try await session.api.resolveDispute(
                    matchId: match.id,
                    grossScores: nil,
                    note: note.isEmpty ? "Unresolvable" : note
                )
                await operatorStore.refresh()
                dismiss()
            } catch let error as APIError {
                failure = error
            } catch {
                failure = APIError.transport(error.localizedDescription)
            }
        }
    }
}

struct GrossField: View {
    let name: String
    @Binding var text: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(name).sectionLabel().lineLimit(1)
            TextField("—", text: binding)
                .keyboardType(.numberPad)
                .font(Typo.display(28))
                .foregroundStyle(Palette.text)
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .background(Palette.surfaceRaised, in: RoundedRectangle(cornerRadius: Metrics.chipRadius, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: Metrics.chipRadius, style: .continuous)
                        .strokeBorder(Palette.border, lineWidth: 1)
                )
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var binding: Binding<String> {
        Binding(
            get: { text },
            set: { text = String($0.filter { $0.isNumber }.prefix(3)) }
        )
    }
}
