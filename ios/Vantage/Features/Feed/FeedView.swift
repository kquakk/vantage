import SwiftUI

struct FeedView: View {
    @EnvironmentObject private var session: Session
    @EnvironmentObject private var feed: FeedStore
    @EnvironmentObject private var matches: MatchStore
    @EnvironmentObject private var reference: ReferenceStore
    @EnvironmentObject private var directory: DirectoryStore

    @State private var tab: Lane = .invitations
    @State private var composing = false
    @State private var accepted: Match?
    @State private var working: String?

    enum Lane: String, CaseIterable, Identifiable {
        case invitations = "Invitations"
        case open = "Open games"
        case mine = "Your listings"
        var id: String { rawValue }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: Metrics.rowGap) {
                    if !session.currentPlayer.canWager { VerificationNudge() }
                    if let error = feed.error { ErrorBanner(message: error.playerFacingMessage) { Task { await feed.refresh() } } }

                    laneControl

                    switch tab {
                    case .invitations: invitations
                    case .open: openGames
                    case .mine: listings
                    }
                }
                .padding(.horizontal, Metrics.pagePadding)
                .padding(.bottom, 28)
            }
            .refreshable { await feed.refresh() }
            .background(Palette.ground)
            .navigationTitle("Play")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { composing = true } label: {
                        Image(systemName: "plus.circle.fill").font(.system(size: 19))
                    }
                    .tint(Palette.accent)
                    .disabled(!session.currentPlayer.canWager)
                }
            }
            .task {
                await feed.load()
                await directory.load()
            }
            .sheet(isPresented: $composing) { CreateChallengeView() }
            .navigationDestination(item: $accepted) { match in
                MatchDetailView(matchId: match.id)
            }
        }
    }

    private var laneControl: some View {
        Picker("", selection: $tab) {
            ForEach(Lane.allCases) { lane in Text(lane.rawValue).tag(lane) }
        }
        .pickerStyle(.segmented)
        .padding(.vertical, 2)
    }

    // MARK: - Lanes

    @ViewBuilder
    private var invitations: some View {
        if feed.loading && feed.feed.direct.isEmpty {
            LoadingBlock(label: "Looking for invitations")
        } else if feed.feed.direct.isEmpty {
            EmptyState(
                symbol: "envelope",
                title: "No invitations",
                message: "When someone challenges you directly, it lands here with the strokes already worked out."
            )
        } else {
            ForEach(feed.feed.direct) { entry in
                ChallengeCard(
                    entry: entry,
                    courseName: reference.courseName(entry.challenge.courseId),
                    opponentName: directory.name(for: entry.challenge.creatorId),
                    busy: working == entry.challenge.id,
                    canAct: session.currentPlayer.canWager
                ) { accept(entry) }
            }
        }
    }

    @ViewBuilder
    private var openGames: some View {
        if feed.loading && feed.feed.open.isEmpty {
            LoadingBlock(label: "Finding games")
        } else if feed.feed.open.isEmpty {
            EmptyState(
                symbol: "binoculars",
                title: "Nothing open near your rating",
                message: "Open listings only show when your rating sits inside the band the poster set."
            )
        } else {
            /*
             Already ordered by the service, fairest first. The client does
             not re-sort: the ranking folds in the handicap and the rating
             bands, and a client-side sort would quietly disagree with it.
             */
            ForEach(feed.feed.open) { entry in
                ChallengeCard(
                    entry: entry,
                    courseName: reference.courseName(entry.challenge.courseId),
                    opponentName: directory.name(for: entry.challenge.creatorId),
                    busy: working == entry.challenge.id,
                    canAct: session.currentPlayer.canWager
                ) { accept(entry) }
            }
        }
    }

    @ViewBuilder
    private var listings: some View {
        if feed.openOutbox.isEmpty {
            EmptyState(
                symbol: "paperplane",
                title: "You have no live listings",
                message: "Challenges you post stay open for 72 hours or until someone takes them."
            )
        } else {
            ForEach(feed.openOutbox) { challenge in
                OutboxCard(
                    challenge: challenge,
                    courseName: reference.courseName(challenge.courseId),
                    opponentName: challenge.opponentId.map { directory.name(for: $0) },
                    busy: working == challenge.id
                ) { cancel(challenge) }
            }
        }
    }

    // MARK: - Actions

    private func accept(_ entry: FeedEntry) {
        working = entry.challenge.id
        Task {
            defer { working = nil }
            do {
                let match = try await feed.accept(entry.challenge.id)
                matches.merge(match)
                accepted = match
            } catch {
                session.report(error)
            }
        }
    }

    private func cancel(_ challenge: Challenge) {
        working = challenge.id
        Task {
            defer { working = nil }
            do { try await feed.cancel(challenge.id) } catch { session.report(error) }
        }
    }
}

// MARK: - Verification nudge

struct VerificationNudge: View {
    @EnvironmentObject private var session: Session
    @State private var working = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Image(systemName: "person.badge.shield.checkmark")
                    .foregroundStyle(Palette.amber)
                Text("Verify to play for money").font(Typo.heading).foregroundStyle(Palette.text)
            }
            Text("Identity checks are what keep one person from holding several accounts. Until you verify, your stake ceiling is zero.")
                .font(Typo.body)
                .foregroundStyle(Palette.muted)

            ActionButton(title: "Verify identity", tone: .warning, busy: working || session.busy) {
                working = true
                Task {
                    _ = await session.simulateVerification()
                    working = false
                }
            }

            Text(PaymentSimulator.disclaimer)
                .font(Typo.caption)
                .foregroundStyle(Palette.muted)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(Metrics.cardPadding)
        .background(Palette.amberSoft, in: RoundedRectangle(cornerRadius: Metrics.cardRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Metrics.cardRadius, style: .continuous)
                .strokeBorder(Palette.amber.opacity(0.3), lineWidth: 1)
        )
    }
}
