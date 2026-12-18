import Foundation
import SwiftUI

/*
 One store per screen family. Each owns its own loading state, its own error
 and nothing else, so a failure on the feed cannot blank the match list and a
 refresh on one tab does not invalidate another.

 All of them share a shape: `load()` is idempotent and safe to call from
 `.task`, `refresh()` is what pull-to-refresh calls, and `error` is set only
 for failures the player can see and act on.
 */

// MARK: - Reference data

/// Courses and the stake ladder change rarely and are needed on several
/// screens, so they are fetched once and shared rather than re-fetched per
/// view. A stale course name is harmless; a stale stake tier would not be,
/// which is why the ladder comes from `/health` rather than being hardcoded.
@MainActor
final class ReferenceStore: ObservableObject {
    @Published private(set) var courses: [Course] = []
    @Published private(set) var tiers: [Int] = [1000, 2500, 5000, 10000, 25000, 50000]
    @Published private(set) var loading = false
    @Published var error: APIError?

    private let api: VantageAPI
    private var loaded = false

    init(api: VantageAPI) { self.api = api }

    func load() async {
        guard !loaded else { return }
        await refresh()
    }

    func refresh() async {
        loading = true
        defer { loading = false }

        // The ladder is advisory here — the server refuses an off-ladder
        // stake regardless — so a failure to read it is not worth a banner.
        if let health = try? await api.health(), !health.tiers.isEmpty {
            tiers = health.tiers.sorted()
        }

        do {
            courses = try await api.courses().sorted { $0.name < $1.name }
            error = nil
            loaded = true
        } catch let apiError as APIError {
            error = apiError
        } catch {
            self.error = APIError.transport(error.localizedDescription)
        }
    }

    func course(_ id: String) -> Course? { courses.first { $0.id == id } }

    func courseName(_ id: String) -> String { course(id)?.name ?? "Unknown course" }

    func addCourse(name: String, totalPar: Int) async -> Course? {
        do {
            let created = try await api.createCourse(name: name, totalPar: totalPar, placeId: nil, lat: nil, lng: nil)
            if !courses.contains(where: { $0.id == created.id }) {
                courses.append(created)
                courses.sort { $0.name < $1.name }
            }
            error = nil
            return created
        } catch let apiError as APIError {
            error = apiError
            return nil
        } catch {
            self.error = APIError.transport(error.localizedDescription)
            return nil
        }
    }
}

/// The opponent picker's data. Kept separate from `ReferenceStore` because it
/// is searched rather than browsed, and a search is a request per keystroke
/// group rather than a cached list.
@MainActor
final class DirectoryStore: ObservableObject {
    @Published private(set) var players: [Player] = []
    @Published private(set) var loading = false
    @Published var error: APIError?

    /*
     * Players resolved one at a time, by id.
     *
     * The browsable directory is not a complete index: the service caps it at
     * 50, orders it alphabetically, and leaves out anyone who is not active.
     * So an opponent further down the alphabet, or one suspended in the
     * middle of a dispute, is simply not in `players` — and every screen that
     * renders a name would fall back to a stub for the person whose match it
     * is describing. `GET /players/:id` answers precisely that question, and
     * what it returns is cached here for the rest of the session.
     */
    @Published private(set) var resolved: [String: Player] = [:]

    private let api: VantageAPI
    private var inFlight: Task<Void, Never>?
    /// Ids already being fetched, so a list of twenty rows naming the same
    /// opponent produces one request rather than twenty.
    private var pending: Set<String> = []

    init(api: VantageAPI) { self.api = api }

    func search(_ query: String) {
        inFlight?.cancel()
        inFlight = Task { [weak self] in
            // Debounce: a directory lookup per character would hit the rate
            // limiter long before it helped anyone find an opponent.
            try? await Task.sleep(nanoseconds: 250_000_000)
            guard !Task.isCancelled else { return }
            await self?.run(query)
        }
    }

    func load() async { await run("") }

    private func run(_ query: String) async {
        loading = true
        defer { loading = false }
        do {
            players = try await api.directory(query: query.isEmpty ? nil : query)
            error = nil
        } catch is CancellationError {
            return
        } catch let apiError as APIError {
            error = apiError
        } catch {
            self.error = APIError.transport(error.localizedDescription)
        }
    }

    /*
     * Fetches any of these ids that is not already known. Views call this
     * from `.task` because `name(for:)` is read from a body and cannot
     * itself await. Safe to call repeatedly and with nils mixed in.
     */
    func ensure(_ ids: [String?]) async {
        let wanted = ids
            .compactMap { $0 }
            .filter { !$0.isEmpty && $0 != "system" }
            .filter { resolved[$0] == nil && !players.contains(where: { known in known.id == $0 }) }
            .filter { !pending.contains($0) }

        guard !wanted.isEmpty else { return }
        for id in wanted { pending.insert(id) }
        defer { for id in wanted { pending.remove(id) } }

        for id in wanted {
            /*
             * A failure here is deliberately silent. The worst case is the
             * stub name below, and a red banner over somebody's match list
             * because one label could not be looked up would be a worse
             * outcome than a slightly uglier label.
             */
            if let player = try? await api.player(id: id) {
                resolved[id] = player
            }
        }
    }

    func player(for id: String?) -> Player? {
        guard let id else { return nil }
        return resolved[id] ?? players.first { $0.id == id }
    }

    func name(for id: String?) -> String {
        guard let id else { return "—" }
        if id == "system" { return "Vantage" }
        return player(for: id)?.displayName ?? shortId(id)
    }

    /// A readable stand-in while a lookup is in flight, or if it failed —
    /// better than an empty label and better than a 26-character id.
    func shortId(_ id: String) -> String {
        let body = id.split(separator: "_").last.map(String.init) ?? id
        return "Player " + String(body.prefix(6)).uppercased()
    }
}

// MARK: - Feed

@MainActor
final class FeedStore: ObservableObject {
    @Published private(set) var feed: ChallengeFeed = .empty
    @Published private(set) var outbox: [Challenge] = []
    @Published private(set) var loading = false
    @Published var error: APIError?

    private let api: VantageAPI
    private let playerId: String

    init(api: VantageAPI, playerId: String) {
        self.api = api
        self.playerId = playerId
    }

    func load() async {
        guard feed.isEmpty && outbox.isEmpty else { return }
        await refresh()
    }

    func refresh() async {
        loading = true
        defer { loading = false }
        do {
            // Two independent reads; run them together so the feed is not
            // waiting on the outbox to paint.
            async let incoming = api.feed(playerId: playerId)
            async let mine = api.outbox(playerId: playerId)
            feed = try await incoming
            outbox = try await mine
            error = nil
        } catch let apiError as APIError {
            error = apiError
        } catch {
            self.error = APIError.transport(error.localizedDescription)
        }
    }

    var openOutbox: [Challenge] { outbox.filter { $0.status == "open" } }

    func accept(_ challengeId: String) async throws -> Match {
        let match = try await api.acceptChallenge(id: challengeId, playerId: playerId)
        await refresh()
        return match
    }

    func cancel(_ challengeId: String) async throws {
        _ = try await api.cancelChallenge(id: challengeId, playerId: playerId)
        await refresh()
    }
}

// MARK: - Matches

@MainActor
final class MatchStore: ObservableObject {
    @Published private(set) var matches: [Match] = []
    @Published private(set) var loading = false
    @Published var error: APIError?

    private let api: VantageAPI
    private let playerId: String

    init(api: VantageAPI, playerId: String) {
        self.api = api
        self.playerId = playerId
    }

    func load() async {
        guard matches.isEmpty else { return }
        await refresh()
    }

    func refresh() async {
        loading = true
        defer { loading = false }
        do {
            matches = try await api.matches(playerId: playerId)
            error = nil
        } catch let apiError as APIError {
            error = apiError
        } catch {
            self.error = APIError.transport(error.localizedDescription)
        }
    }

    /// Replaces one match in place. Every mutating call returns the whole
    /// updated match, so the list never has to be re-fetched to stay honest
    /// after an action.
    func merge(_ match: Match) {
        if let index = matches.firstIndex(where: { $0.id == match.id }) {
            matches[index] = match
        } else {
            matches.insert(match, at: 0)
        }
    }

    func match(_ id: String) -> Match? { matches.first { $0.id == id } }

    /*
     Three buckets, in the order a player cares about them: things waiting on
     me, things in flight, and things that are over. Sorting purely by date
     would bury an unfunded match that expires in four hours underneath a
     settled one from this morning.
     */
    var needingAction: [Match] {
        matches.filter { MatchView(match: $0, viewerId: playerId).needsMyAction }
    }

    var active: [Match] {
        matches.filter {
            !MatchStatus.isTerminal($0.status)
                && !MatchView(match: $0, viewerId: playerId).needsMyAction
        }
    }

    var finished: [Match] {
        matches.filter { MatchStatus.isTerminal($0.status) }
    }

    func view(_ match: Match) -> MatchView { MatchView(match: match, viewerId: playerId) }
}

// MARK: - Operator

/*
 The operator console.

 Its credential is separate from the player's and is never attached to an
 ordinary request — see `VantageAPI.applyCredentials`. It is held here rather
 than in `Session` so that nothing a player-facing screen can reach has a
 reference to it, and it is read from the Keychain lazily so an install that
 never opens the console never has it in memory at all.
 */
@MainActor
final class OperatorStore: ObservableObject {
    @Published private(set) var unlocked = false
    /*
     * Lives on the store rather than on the view, because every destructive
     * action refreshes afterwards and a view-local toggle would be silently
     * reset by each of them — turning the operator's filter off underneath
     * them at exactly the moment they are watching a flagged match.
     */
    @Published private(set) var includeInfo = false
    @Published private(set) var flags: [Flag] = []
    @Published private(set) var matches: [Match] = []
    @Published private(set) var periods: [RatingPeriod] = []
    @Published private(set) var loading = false
    @Published var error: APIError?
    @Published var lastRun: String?

    private let api: VantageAPI

    init(api: VantageAPI) { self.api = api }

    /// Restores a key stored on a previous run, without validating it. The
    /// first admin call will say soon enough whether it is still good.
    func restore() {
        guard let key = Keychain.get(Keychain.Account.adminKey), !key.isEmpty else { return }
        api.setAdminKey(key)
        unlocked = true
    }

    func unlock(_ key: String) async -> Bool {
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        api.setAdminKey(trimmed)

        // Prove the key before storing it, so a typo is caught here rather
        // than on whichever destructive action the operator tries first.
        do {
            _ = try await api.flags(includeInfo: false)
            Keychain.set(trimmed, for: Keychain.Account.adminKey)
            unlocked = true
            error = nil
            return true
        } catch let apiError as APIError {
            api.setAdminKey(nil)
            error = apiError
            return false
        } catch {
            api.setAdminKey(nil)
            self.error = APIError.transport(error.localizedDescription)
            return false
        }
    }

    func lock() {
        Keychain.delete(Keychain.Account.adminKey)
        api.setAdminKey(nil)
        unlocked = false
        flags = []
        matches = []
        periods = []
    }

    func setIncludeInfo(_ value: Bool) async {
        includeInfo = value
        await refresh()
    }

    func refresh() async {
        guard unlocked else { return }
        loading = true
        defer { loading = false }
        do {
            async let f = api.flags(includeInfo: includeInfo)
            async let m = api.allMatches()
            async let p = api.ratingPeriods()
            flags = try await f
            matches = try await m
            let fetched = try await p
            periods = fetched.sorted { $0.ranAt > $1.ranAt }
            error = nil
        } catch let apiError as APIError {
            error = apiError
        } catch {
            self.error = APIError.transport(error.localizedDescription)
        }
    }

    var disputed: [Match] { matches.filter { $0.status == "disputed" } }
    var settledAwaitingRelease: [Match] { matches.filter { $0.status == "settled" } }

    func run(_ work: () async throws -> String) async {
        loading = true
        defer { loading = false }
        do {
            lastRun = try await work()
            error = nil
        } catch let apiError as APIError {
            error = apiError
        } catch {
            self.error = APIError.transport(error.localizedDescription)
        }
    }
}
