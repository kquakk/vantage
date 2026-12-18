import SwiftUI

/*
 Contesting a match.

 Deliberately plain, and deliberately a little slow. Opening a dispute freezes
 a match and pulls an operator in, so the screen says what that costs before
 it offers the button: when the window closes, that the money stays put until
 somebody rules, and that a dispute cannot be withdrawn.
 */
struct DisputeView: View {
    let match: Match
    var onOpened: (Match) -> Void

    @EnvironmentObject private var session: Session
    @EnvironmentObject private var directory: DirectoryStore
    @Environment(\.dismiss) private var dismiss

    @State private var reason: Reason = .scoreWrong
    @State private var note = ""
    @State private var submitting = false
    @State private var failure: APIError?
    @State private var confirming = false

    enum Reason: String, CaseIterable, Identifiable {
        case scoreWrong = "The score is wrong"
        case neverPlayed = "We never played"
        case noShow = "They did not show"
        case conduct = "Something happened during play"
        var id: String { rawValue }

        var prompt: String {
            switch self {
            case .scoreWrong: return "What should the card read, and how do you know?"
            case .neverPlayed: return "What happened instead?"
            case .noShow: return "When and where were you meant to play?"
            case .conduct: return "Describe it as plainly as you can."
            }
        }
    }

    private var viewer: MatchView { MatchView(match: match, viewerId: session.playerId ?? "") }
    private var opponentName: String { directory.name(for: viewer.opponentId) }

    private var canSubmit: Bool {
        note.trimmingCharacters(in: .whitespacesAndNewlines).count >= 10 && !submitting
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: Metrics.rowGap) {
                    if let failure { ErrorBanner(message: failure.playerFacingMessage) }

                    consequences
                    reasonSection
                    noteSection
                    submitSection
                }
                .padding(Metrics.pagePadding)
                .padding(.bottom, 24)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(Palette.ground)
            .navigationTitle("Contest this match")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }.foregroundStyle(Palette.muted)
                }
            }
            .confirmationDialog("Open a dispute?", isPresented: $confirming, titleVisibility: .visible) {
                Button("Open the dispute", role: .destructive) { submit() }
                Button("Not yet", role: .cancel) { }
            } message: {
                Text("The match freezes and an operator reviews it. You cannot withdraw a dispute once it is open.")
            }
        }
        .preferredColorScheme(.dark)
    }

    // MARK: - Sections

    private var consequences: some View {
        SectionCard("What this does") {
            VStack(alignment: .leading, spacing: 10) {
                Bullet("Both stakes stay in escrow until an operator rules.")
                Bullet("An operator can reinstate a corrected card, or void the match and return both stakes.")
                Bullet("\(opponentName) sees that the match is disputed, and why.")
                if match.status == "settled", let until = match.holdExpiresAt {
                    Bullet("You have until \(Fmt.dayTime(until)) — after that the winnings go out and this is no longer possible.", tone: .warning)
                }
            }
        }
    }

    private var reasonSection: some View {
        SectionCard("What went wrong") {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Reason.allCases) { option in
                    Button {
                        reason = option
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: reason == option ? "largecircle.fill.circle" : "circle")
                                .foregroundStyle(reason == option ? Palette.accent : Palette.dashed)
                            Text(option.rawValue).font(Typo.body).foregroundStyle(Palette.text)
                            Spacer()
                        }
                        .padding(.vertical, 7)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    private var noteSection: some View {
        SectionCard("Your account") {
            VStack(alignment: .leading, spacing: 8) {
                Text(reason.prompt).font(Typo.caption).foregroundStyle(Palette.muted)

                TextEditor(text: $note)
                    .font(Typo.body)
                    .foregroundStyle(Palette.text)
                    .scrollContentBackground(.hidden)
                    .frame(minHeight: 120)
                    .padding(10)
                    .background(Palette.surfaceRaised, in: RoundedRectangle(cornerRadius: Metrics.chipRadius, style: .continuous))

                Text("\(note.count) characters. An operator reads this — the more specific, the faster it resolves.")
                    .font(Typo.caption)
                    .foregroundStyle(Palette.muted)
            }
        }
    }

    private var submitSection: some View {
        ActionButton(title: "Open dispute", tone: .danger, busy: submitting, enabled: canSubmit) {
            confirming = true
        }
    }

    // MARK: - Behaviour

    private func submit() {
        guard let playerId = session.playerId else { return }
        submitting = true

        Task {
            defer { submitting = false }
            do {
                // The reason category rides in the note: the service records
                // every player-opened dispute as `player_contested` and keeps
                // the free text alongside it, so the category has to be part
                // of the text to survive.
                let body = "[\(reason.rawValue)] " + note.trimmingCharacters(in: .whitespacesAndNewlines)
                let updated = try await session.api.dispute(
                    matchId: match.id,
                    playerId: playerId,
                    note: body
                )
                onOpened(updated)
                dismiss()
            } catch let error as APIError {
                failure = error
            } catch {
                failure = APIError.transport(error.localizedDescription)
            }
        }
    }
}

struct Bullet: View {
    let text: String
    var tone: Tone = .neutral

    init(_ text: String, tone: Tone = .neutral) {
        self.text = text
        self.tone = tone
    }

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Circle()
                .fill(tone == .neutral ? Palette.dashed : tone.foreground)
                .frame(width: 5, height: 5)
                .padding(.top, 7)
            Text(text)
                .font(Typo.body)
                .foregroundStyle(tone == .neutral ? Palette.muted : tone.foreground)
            Spacer(minLength: 0)
        }
    }
}
