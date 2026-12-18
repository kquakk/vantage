import SwiftUI

struct ProfileView: View {
    @EnvironmentObject private var session: Session
    @EnvironmentObject private var matches: MatchStore
    @EnvironmentObject private var operatorStore: OperatorStore

    @State private var showServer = false
    @State private var showDevices = false
    @State private var showOperator = false
    @State private var confirmSignOut = false

    private var player: Player { session.currentPlayer }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: Metrics.rowGap) {
                    identity
                    ratingCard
                    standingCard
                    recordCard
                    settings
                }
                .padding(.horizontal, Metrics.pagePadding)
                .padding(.bottom, 28)
            }
            .refreshable { await session.refresh() }
            .background(Palette.ground)
            .navigationTitle("You")
            .sheet(isPresented: $showServer) { ServerView() }
            .sheet(isPresented: $showDevices) { DevicesView() }
            .sheet(isPresented: $showOperator) { OperatorView() }
            .confirmationDialog("Sign out of this device?", isPresented: $confirmSignOut, titleVisibility: .visible) {
                Button("Sign out", role: .destructive) { Task { await session.signOut() } }
                Button("Stay signed in", role: .cancel) { }
            } message: {
                Text("This build has no password. Signing out on your only device means an operator has to restore access.")
            }
        }
    }

    // MARK: - Sections

    private var identity: some View {
        HStack(spacing: 14) {
            Avatar(name: player.displayName, size: 54)
            VStack(alignment: .leading, spacing: 4) {
                Text(player.displayName).font(Typo.title).foregroundStyle(Palette.text)
                HStack(spacing: 8) {
                    StatusPill(
                        text: player.isVerified ? "verified" : "unverified",
                        tone: player.isVerified ? .positive : .warning
                    )
                    if !player.isActive {
                        StatusPill(text: player.status, tone: .danger)
                    }
                }
            }
            Spacer()
        }
        .padding(.top, 4)
    }

    private var ratingCard: some View {
        SectionCard("Rating") {
            VStack(alignment: .leading, spacing: 12) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(Fmt.rating(player.rating))
                        .font(Typo.display(42))
                        .foregroundStyle(Palette.text)
                    Text("± \(Fmt.rating(player.rd))")
                        .font(Typo.callout)
                        .foregroundStyle(Palette.muted)
                }

                /*
                 RD is the part players misread, so it is spelled out rather
                 than shown as a number alone. A provisional rating is not a
                 bad rating — it is one the engine does not trust yet, and it
                 widens the odds it quotes accordingly.
                 */
                Text(confidenceSentence)
                    .font(Typo.body)
                    .foregroundStyle(Palette.muted)

                Text("Ratings move once a week, when a rating period runs — not after each match.")
                    .font(Typo.caption)
                    .foregroundStyle(Palette.muted)
            }
        }
    }

    private var standingCard: some View {
        SectionCard("What you can stake") {
            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 12) {
                    StatTile(
                        label: "Ceiling",
                        value: Fmt.money(player.maxWagerCents ?? 0),
                        caption: ladderCaption,
                        tone: player.canWager ? .positive : .warning
                    )
                    StatTile(label: "Rated matches", value: "\(player.matchesPlayed)", caption: nextRung)
                }

                if !player.isVerified { VerificationNudge() }
            }
        }
    }

    private var recordCard: some View {
        SectionCard("Record on this device") {
            HStack(spacing: 12) {
                StatTile(label: "Won", value: "\(tally.won)", tone: .positive)
                StatTile(label: "Lost", value: "\(tally.lost)", tone: .danger)
                StatTile(label: "Pushed", value: "\(tally.pushed)")
            }
        }
    }

    private var settings: some View {
        SectionCard("Settings") {
            VStack(spacing: 0) {
                Row(icon: "server.rack", title: "Server", value: URL(string: session.baseURLString)?.host ?? "—") {
                    showServer = true
                }
                Divider().overlay(Palette.border)
                Row(icon: "iphone", title: "Devices", value: nil) { showDevices = true }
                Divider().overlay(Palette.border)
                Row(
                    icon: "shield.lefthalf.filled",
                    title: "Operator console",
                    value: operatorStore.unlocked ? "unlocked" : nil
                ) { showOperator = true }
                Divider().overlay(Palette.border)
                Row(icon: "rectangle.portrait.and.arrow.right", title: "Sign out", value: nil, tone: .danger) {
                    confirmSignOut = true
                }
            }
        }
    }

    // MARK: - Derived

    private var confidenceSentence: String {
        if player.rd > 150 {
            return "Provisional. The engine has not seen enough of your golf to be confident, so it quotes flatter odds and gives you the benefit of the doubt."
        }
        if player.rd > 80 {
            return "Settling. A few more rated rounds and this number stops moving much."
        }
        return "Established. Your rating now moves in small steps rather than jumps."
    }

    /// Mirrors LIMIT_LADDER in src/wager.js. Phrased as the reason rather
    /// than the rule, because the rule is the service's and this is only an
    /// explanation of what it decided.
    private var ladderCaption: String {
        guard player.isVerified else { return "Verify to unlock" }
        guard player.isActive else { return "Account \(player.status)" }
        if player.matchesPlayed >= 20 { return "Top rung" }
        if player.matchesPlayed >= 5 { return "Middle rung" }
        return "Starting rung"
    }

    private var nextRung: String? {
        if player.matchesPlayed >= 20 { return nil }
        if player.matchesPlayed >= 5 { return "\(20 - player.matchesPlayed) to $500" }
        return "\(5 - player.matchesPlayed) to $100"
    }

    private var tally: (won: Int, lost: Int, pushed: Int) {
        var won = 0, lost = 0, pushed = 0
        for match in matches.matches {
            switch matches.view(match).verdict {
            case .won: won += 1
            case .lost: lost += 1
            case .pushed: pushed += 1
            case .undecided: break
            }
        }
        return (won, lost, pushed)
    }
}

// MARK: - Row

struct Row: View {
    let icon: String
    let title: String
    let value: String?
    var tone: Tone = .neutral
    let action: () -> Void

    init(icon: String, title: String, value: String?, tone: Tone = .neutral, action: @escaping () -> Void) {
        self.icon = icon
        self.title = title
        self.value = value
        self.tone = tone
        self.action = action
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                Image(systemName: icon)
                    .font(.system(size: 14))
                    .foregroundStyle(tone == .neutral ? Palette.muted : tone.foreground)
                    .frame(width: 22)
                Text(title)
                    .font(Typo.body)
                    .foregroundStyle(tone == .neutral ? Palette.text : tone.foreground)
                Spacer()
                if let value {
                    Text(value).font(Typo.caption).foregroundStyle(Palette.muted)
                }
                Image(systemName: "chevron.right").font(.system(size: 11)).foregroundStyle(Palette.dashed)
            }
            .padding(.vertical, 13)
        }
        .buttonStyle(.plain)
    }
}

// MARK: - Devices

struct DevicesView: View {
    @EnvironmentObject private var session: Session
    @Environment(\.dismiss) private var dismiss

    @State private var devices: [Device] = []
    @State private var loading = true

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: Metrics.rowGap) {
                    SectionCard("Why this matters") {
                        Text("Each device holds its own credential. There is no password behind them, so this list is the complete set of things that can act as you.")
                            .font(Typo.body)
                            .foregroundStyle(Palette.muted)
                    }

                    if loading {
                        LoadingBlock()
                    } else if devices.isEmpty {
                        EmptyState(symbol: "iphone.slash", title: "No devices listed")
                    } else {
                        ForEach(devices) { device in
                            SectionCard(device.deviceName ?? "Unnamed device") {
                                VStack(spacing: 8) {
                                    KeyValueRow(label: "Added", value: Fmt.dayTime(device.createdAt))
                                    KeyValueRow(label: "Last seen", value: Fmt.relative(device.lastSeenAt))
                                    KeyValueRow(
                                        label: "Status",
                                        value: device.revokedAt == nil ? "Active" : "Revoked",
                                        tone: device.revokedAt == nil ? .positive : .neutral
                                    )
                                    if device.id == session.device?.id {
                                        KeyValueRow(label: "This phone", value: "Yes", tone: .positive)
                                    }
                                }
                            }
                        }
                    }
                }
                .padding(Metrics.pagePadding)
            }
            .background(Palette.ground)
            .navigationTitle("Devices")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }.foregroundStyle(Palette.accent)
                }
            }
            .task {
                devices = (try? await session.api.devices()) ?? []
                loading = false
            }
        }
        .preferredColorScheme(.dark)
    }
}
