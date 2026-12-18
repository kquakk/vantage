import SwiftUI

struct MatchesView: View {
    @EnvironmentObject private var session: Session
    @EnvironmentObject private var matches: MatchStore
    @EnvironmentObject private var reference: ReferenceStore
    @EnvironmentObject private var directory: DirectoryStore

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: Metrics.rowGap) {
                    if let error = matches.error {
                        ErrorBanner(message: error.playerFacingMessage) { Task { await matches.refresh() } }
                    }

                    if matches.loading && matches.matches.isEmpty {
                        LoadingBlock(label: "Loading your matches")
                    } else if matches.matches.isEmpty {
                        EmptyState(
                            symbol: "figure.golf",
                            title: "No matches yet",
                            message: "Accept a challenge or post one of your own and it shows up here."
                        )
                    }

                    group("Needs you", matches.needingAction, tone: .warning)
                    group("In play", matches.active, tone: .positive)
                    group("Finished", matches.finished, tone: .neutral)
                }
                .padding(.horizontal, Metrics.pagePadding)
                .padding(.bottom, 28)
            }
            .refreshable {
                await matches.refresh()
                await resolveNames()
            }
            .background(Palette.ground)
            .navigationTitle("Matches")
            .task {
                await matches.load()
                await directory.load()
                await reference.load()
                await resolveNames()
            }
            .onChange(of: matches.matches.count) { _, _ in
                Task { await resolveNames() }
            }
            .navigationDestination(for: String.self) { id in
                MatchDetailView(matchId: id)
            }
        }
    }

    /// Looks up anybody in this list the directory does not already know.
    /// Without it a match against a player outside the first 50 alphabetically,
    /// or against one who has since been suspended, renders as a stub id.
    private func resolveNames() async {
        await directory.ensure(matches.matches.map { matches.view($0).opponentId })
    }

    @ViewBuilder
    private func group(_ title: String, _ items: [Match], tone: Tone) -> some View {
        if !items.isEmpty {
            HStack {
                Text(title).sectionLabel()
                Text("\(items.count)")
                    .font(Typo.label)
                    .foregroundStyle(tone.foreground)
                Spacer()
            }
            .padding(.top, 6)

            ForEach(items) { match in
                NavigationLink(value: match.id) {
                    MatchRow(
                        view: matches.view(match),
                        courseName: reference.courseName(match.courseId),
                        opponentName: directory.name(for: matches.view(match).opponentId)
                    )
                }
                .buttonStyle(.plain)
            }
        }
    }
}

// MARK: - Row

struct MatchRow: View {
    let view: MatchView
    let courseName: String
    let opponentName: String

    private var match: Match { view.match }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 12) {
                Avatar(name: opponentName, size: 34)

                VStack(alignment: .leading, spacing: 2) {
                    Text(opponentName).font(Typo.heading).foregroundStyle(Palette.text).lineLimit(1)
                    Text(courseName).font(Typo.caption).foregroundStyle(Palette.muted).lineLimit(1)
                }

                Spacer(minLength: 8)

                VStack(alignment: .trailing, spacing: 4) {
                    Text(Fmt.money(match.wagerAmountCents))
                        .font(Typo.figure(18))
                        .foregroundStyle(Palette.text)
                    StatusPill(text: MatchStatus.label(match.status), tone: MatchStatus.tone(match.status))
                }
            }

            if let line = callToAction {
                HStack(spacing: 6) {
                    Image(systemName: line.symbol).font(.system(size: 11)).foregroundStyle(line.tone.foreground)
                    Text(line.text).font(Typo.caption).foregroundStyle(line.tone.foreground)
                    Spacer()
                }
            }

            if view.verdict != .undecided { resultLine }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .cardSurface(padding: 14)
    }

    private var resultLine: some View {
        HStack(spacing: 10) {
            Text(verdictWord)
                .font(Typo.label)
                .foregroundStyle(verdictTone.foreground)
            if let mine = view.myNet, let theirs = view.theirNet {
                Text("net \(mine) – \(theirs)")
                    .font(Typo.caption)
                    .foregroundStyle(Palette.muted)
            }
            Spacer()
            if view.netProceedsCents != 0 {
                Text(Fmt.signedMoney(view.netProceedsCents))
                    .font(Typo.figure(14))
                    .foregroundStyle(verdictTone.foreground)
            }
        }
    }

    private var verdictWord: String {
        switch view.verdict {
        case .won: return "Won"
        case .lost: return "Lost"
        case .pushed: return "Pushed"
        case .undecided: return ""
        }
    }

    private var verdictTone: Tone {
        switch view.verdict {
        case .won: return .positive
        case .lost: return .danger
        default: return .neutral
        }
    }

    /// The single next thing, phrased as the thing rather than the status.
    /// "Awaiting stakes" is the status; "Fund your $25 stake" is the task.
    private var callToAction: (text: String, symbol: String, tone: Tone)? {
        switch match.status {
        case "pending_funding":
            if !view.iFunded {
                return ("Fund your \(Fmt.money(match.pricing.stakePerPlayerCents)) stake", "creditcard", .warning)
            }
            return ("Waiting on their stake", "hourglass", .neutral)
        case "live":
            return ("Play it, then post your card", "flag.checkered", .positive)
        case "awaiting_review":
            if view.myCard == nil { return ("Post your card", "square.and.pencil", .warning) }
            return ("Waiting on their card", "hourglass", .neutral)
        case "disputed":
            return (Fmt.humanise(match.disputeReason), "exclamationmark.bubble", .danger)
        case "settled":
            return match.reviewWindowOpen
                ? ("Winnings held until \(Fmt.relative(match.holdExpiresAt))", "lock", .warning)
                : ("Clearing", "lock", .neutral)
        default:
            return nil
        }
    }
}
