import SwiftUI

/*
 The operator console.

 Everything here runs on the admin key, which is a different credential from
 the player's and is never attached to an ordinary request. A device token
 cannot reach any of these routes however valid it is, which is deliberate:
 this console exists on the phone for convenience, and convenience should not
 be able to escalate.

 The destructive actions — void, adjudicate, release, suspend — all confirm
 first and all name the money involved, because none of them can be undone
 once the transfers go out.
 */
struct OperatorView: View {
    @EnvironmentObject private var session: Session
    @EnvironmentObject private var operatorStore: OperatorStore
    @EnvironmentObject private var directory: DirectoryStore
    @EnvironmentObject private var reference: ReferenceStore
    @Environment(\.dismiss) private var dismiss

    @State private var includeInfo = false
    @State private var tab: Panel = .queue

    enum Panel: String, CaseIterable, Identifiable {
        case queue = "Queue"
        case matches = "Matches"
        case money = "Money"
        case ratings = "Ratings"
        case audit = "Audit"
        var id: String { rawValue }
    }

    var body: some View {
        NavigationStack {
            Group {
                if operatorStore.unlocked { console } else { UnlockView() }
            }
            .background(Palette.ground)
            .navigationTitle("Operator")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }.foregroundStyle(Palette.muted)
                }
                if operatorStore.unlocked {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Lock") { operatorStore.lock() }.foregroundStyle(Palette.danger)
                    }
                }
            }
        }
        .preferredColorScheme(.dark)
    }

    private var console: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Metrics.rowGap) {
                if let error = operatorStore.error {
                    ErrorBanner(message: error.playerFacingMessage) {
                        Task { await operatorStore.refresh() }
                    }
                }
                if let last = operatorStore.lastRun {
                    SectionCard("Last run") {
                        Text(last).font(Typo.body).foregroundStyle(Palette.accent)
                    }
                }

                Picker("", selection: $tab) {
                    ForEach(Panel.allCases) { Text($0.rawValue).tag($0) }
                }
                .pickerStyle(.segmented)

                switch tab {
                case .queue: queuePanel
                case .matches: MatchesPanel()
                case .money: MoneyPanel()
                case .ratings: RatingsPanel()
                case .audit: AuditPanel()
                }
            }
            .padding(.horizontal, Metrics.pagePadding)
            .padding(.vertical, 12)
        }
        .refreshable {
            await operatorStore.refresh()
            await resolveNames()
        }
        .task {
            await operatorStore.refresh()
            await directory.load()
            await reference.load()
            await resolveNames()
        }
        .onChange(of: operatorStore.matches.count) { _, _ in
            Task { await resolveNames() }
        }
    }

    /*
     * An operator reads names more than anybody, and reads them about the
     * accounts least likely to be in the directory — a suspended player is
     * excluded from it by design, and a suspended player is usually the
     * reason the console is open.
     */
    private func resolveNames() async {
        var ids: [String?] = []
        for match in operatorStore.matches {
            ids.append(match.playerAId)
            ids.append(match.playerBId)
            ids.append(match.disputeOpenedBy)
        }
        for flag in operatorStore.flags {
            ids.append(flag.playerId)
            ids.append(flag.counterpartyId)
        }
        await directory.ensure(ids)
    }

    // MARK: - Queue

    @ViewBuilder
    private var queuePanel: some View {
        SectionCard("Flags", trailing: "\(operatorStore.flags.count)") {
            VStack(alignment: .leading, spacing: 10) {
                // Bound through the store, not a local @State, so an action
                // that refreshes afterwards does not reset the filter.
                Toggle("Include informational flags", isOn: Binding(
                    get: { operatorStore.includeInfo },
                    set: { value in Task { await operatorStore.setIncludeInfo(value) } }
                ))
                .font(Typo.body)
                .tint(Palette.accent)

                if operatorStore.flags.isEmpty {
                    Text(operatorStore.includeInfo ? "Nothing flagged at all." : "Nothing is holding funds.")
                        .font(Typo.body)
                        .foregroundStyle(Palette.muted)
                } else {
                    /*
                     * A flag names a match, and the first thing an operator
                     * wants is to open it. It goes to the inspector rather
                     * than straight to the resolve screen because a flag can
                     * sit on a match in any state, and only a disputed one
                     * can be adjudicated.
                     */
                    ForEach(operatorStore.flags) { flag in
                        NavigationLink {
                            OperatorMatchView(matchId: flag.matchId ?? "")
                        } label: {
                            FlagRow(flag: flag)
                        }
                        .buttonStyle(.plain)
                        .disabled(flag.matchId == nil)
                    }
                }

                Text("Only review and block hold money. Informational flags exist to give the real ones context.")
                    .font(Typo.caption)
                    .foregroundStyle(Palette.muted)
            }
        }

        SectionCard("Disputes", trailing: "\(operatorStore.disputed.count)") {
            VStack(alignment: .leading, spacing: 10) {
                if operatorStore.disputed.isEmpty {
                    Text("No open disputes.").font(Typo.body).foregroundStyle(Palette.muted)
                } else {
                    ForEach(operatorStore.disputed) { match in
                        NavigationLink {
                            ResolveDisputeView(match: match)
                        } label: {
                            DisputeQueueRow(
                                match: match,
                                courseName: reference.courseName(match.courseId),
                                nameA: directory.name(for: match.playerAId),
                                nameB: directory.name(for: match.playerBId)
                            )
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
    }
}

// MARK: - Unlock

struct UnlockView: View {
    @EnvironmentObject private var operatorStore: OperatorStore
    @State private var key = ""
    @State private var working = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                if let error = operatorStore.error {
                    ErrorBanner(message: error.status == 401 ? "That key was refused." : error.playerFacingMessage)
                }

                SectionCard("Operator access") {
                    Text("This console runs on the service's admin key, not your player credential. Entering it here stores it in this phone's keychain until you lock the console again.")
                        .font(Typo.body)
                        .foregroundStyle(Palette.muted)
                }

                VStack(alignment: .leading, spacing: 7) {
                    Text("Admin key").sectionLabel()
                    SecureField("", text: $key)
                        .font(Typo.body)
                        .foregroundStyle(Palette.text)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .padding(.horizontal, 14)
                        .padding(.vertical, 13)
                        .background(Palette.surface, in: RoundedRectangle(cornerRadius: Metrics.controlRadius, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: Metrics.controlRadius, style: .continuous)
                                .strokeBorder(Palette.border, lineWidth: 1)
                        )
                }

                ActionButton(title: "Unlock", busy: working, enabled: !key.isEmpty && !working) {
                    working = true
                    Task {
                        _ = await operatorStore.unlock(key)
                        working = false
                        key = ""
                    }
                }

                Text("The key is checked against the service before it is stored, so a typo fails here rather than on the first action you try.")
                    .font(Typo.caption)
                    .foregroundStyle(Palette.muted)
            }
            .padding(Metrics.pagePadding)
        }
    }
}

// MARK: - Rows

struct FlagRow: View {
    let flag: Flag

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            StatusPill(text: flag.severity, tone: flag.holdsFunds ? .warning : .neutral)
            VStack(alignment: .leading, spacing: 3) {
                Text(Fmt.humanise(flag.reason)).font(Typo.callout).foregroundStyle(Palette.text)
                Text(flag.detail).font(Typo.caption).foregroundStyle(Palette.muted)
                if let matchId = flag.matchId {
                    Text("\(matchId) · \(MatchStatus.label(flag.matchStatus ?? ""))")
                        .font(Typo.caption)
                        .foregroundStyle(Palette.dashed)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(10)
        .background(
            flag.holdsFunds ? Palette.amberSoft : Palette.surfaceRaised,
            in: RoundedRectangle(cornerRadius: Metrics.chipRadius, style: .continuous)
        )
    }
}

struct DisputeQueueRow: View {
    let match: Match
    let courseName: String
    let nameA: String
    let nameB: String

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("\(nameA) vs \(nameB)").font(Typo.callout).foregroundStyle(Palette.text)
                Spacer()
                Text(Fmt.money(match.wagerAmountCents)).font(Typo.figure(15)).foregroundStyle(Palette.amberText)
            }
            Text("\(Fmt.humanise(match.disputeReason)) · \(courseName) · opened \(Fmt.relative(match.disputeOpenedAt))")
                .font(Typo.caption)
                .foregroundStyle(Palette.muted)

            if !match.disputeDiscrepancies.isEmpty {
                Text(match.disputeDiscrepancies
                        .map { "\($0.selfReported) vs \($0.opponentReported)" }
                        .joined(separator: ", "))
                    .font(Typo.caption)
                    .foregroundStyle(Palette.danger)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background(Palette.surfaceRaised, in: RoundedRectangle(cornerRadius: Metrics.chipRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Metrics.chipRadius, style: .continuous)
                .strokeBorder(Palette.danger.opacity(0.3), lineWidth: 1)
        )
    }
}
