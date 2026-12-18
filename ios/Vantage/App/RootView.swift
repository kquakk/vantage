import SwiftUI

struct RootView: View {
    @EnvironmentObject private var session: Session

    var body: some View {
        ZStack {
            Palette.ground.ignoresSafeArea()

            switch session.phase {
            case .launching:
                LaunchView()
            case .signedOut:
                WelcomeView()
            case .signedIn:
                /*
                 Keyed on the player id so that signing out and back in as
                 somebody else tears down every store rather than leaving one
                 player's matches in another player's list. Stores are built
                 from the id, and SwiftUI will happily reuse a view whose
                 inputs changed unless told the identity changed too.
                 */
                SignedInView(playerId: session.playerId ?? "", api: session.api)
                    .id(session.playerId ?? "")
            }
        }
        .animation(.easeInOut(duration: 0.2), value: session.phase)
    }
}

private struct LaunchView: View {
    var body: some View {
        VStack(spacing: 18) {
            Wordmark(size: 34)
            ProgressView().tint(Palette.muted)
        }
    }
}

/// The app's name, set the way the design sets it: the V picked out in
/// fairway green against the rest in bone white.
struct Wordmark: View {
    var size: CGFloat = 28

    var body: some View {
        HStack(spacing: 0) {
            Text("V").foregroundStyle(Palette.accent)
            Text("ANTAGE").foregroundStyle(Palette.text)
        }
        .font(.system(size: size, weight: .bold, design: .rounded))
        .tracking(size * 0.06)
    }
}

// MARK: - Signed in

struct SignedInView: View {
    let playerId: String

    @EnvironmentObject private var session: Session
    @StateObject private var feed: FeedStore
    @StateObject private var matches: MatchStore
    @StateObject private var reference: ReferenceStore
    @StateObject private var directory: DirectoryStore
    @StateObject private var operatorStore: OperatorStore

    @State private var tab: Tab = .play

    enum Tab: Hashable { case play, matches, courses, profile }

    /*
     The client is injected rather than reached for, because a view cannot
     read its environment during init. Session owns the single instance; every
     store borrows it, so the token and the base URL are set in one place and
     changing either takes effect everywhere at once.
     */
    init(playerId: String, api: VantageAPI) {
        self.playerId = playerId
        _feed = StateObject(wrappedValue: FeedStore(api: api, playerId: playerId))
        _matches = StateObject(wrappedValue: MatchStore(api: api, playerId: playerId))
        _reference = StateObject(wrappedValue: ReferenceStore(api: api))
        _directory = StateObject(wrappedValue: DirectoryStore(api: api))
        _operatorStore = StateObject(wrappedValue: OperatorStore(api: api))
    }

    var body: some View {
        TabView(selection: $tab) {
            FeedView()
                .tabItem { Label("Play", systemImage: "flag.2.crossed") }
                .tag(Tab.play)

            MatchesView()
                .tabItem { Label("Matches", systemImage: "list.bullet.rectangle") }
                .tag(Tab.matches)
                .badge(matches.needingAction.count)

            CoursesView()
                .tabItem { Label("Courses", systemImage: "map") }
                .tag(Tab.courses)

            ProfileView()
                .tabItem { Label("You", systemImage: "person.crop.circle") }
                .tag(Tab.profile)
        }
        .environmentObject(feed)
        .environmentObject(matches)
        .environmentObject(reference)
        .environmentObject(directory)
        .environmentObject(operatorStore)
        .tint(Palette.accent)
        .task {
            await reference.load()
            await matches.load()
            operatorStore.restore()
        }
        .overlay(alignment: .top) { bannerOverlay }
    }

    @ViewBuilder
    private var bannerOverlay: some View {
        if let banner = session.banner {
            ErrorBanner(message: banner.playerFacingMessage)
                .padding(.horizontal, Metrics.pagePadding)
                .padding(.top, 8)
                .transition(.move(edge: .top).combined(with: .opacity))
                .onTapGesture { session.banner = nil }
                .task {
                    // Clears itself: a banner that needs dismissing is one
                    // more thing between the player and the match.
                    try? await Task.sleep(nanoseconds: 5_000_000_000)
                    session.banner = nil
                }
        }
    }
}
