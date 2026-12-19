import Foundation

/*
 One method per endpoint, and no endpoint reachable any other way.

 Credentials: the device token goes on as `Authorization: Bearer`, and every
 route that acts on a player's behalf is checked server-side against the token
 holder — so the client never has to be trusted about who it is. The operator
 key goes on as `x-api-key` and is attached only to the admin calls, never to
 an ordinary one, so a player-facing screen cannot leak it by accident even if
 the operator console was opened earlier in the session.
 */
final class VantageAPI {
    /// Where a fresh install points. Overridable in Settings because this one
    /// app binary has to reach a local service, a staging deploy and
    /// production without a rebuild.
    static let defaultBaseURL = URL(string: "https://vantage-production-8e562e97.up.railway.app")!

    private(set) var baseURL: URL
    private let session: URLSession

    private var token: String?
    private var adminKey: String?

    init(baseURL: URL = VantageAPI.defaultBaseURL, session: URLSession? = nil) {
        self.baseURL = baseURL
        if let session {
            self.session = session
        } else {
            let configuration = URLSessionConfiguration.ephemeral
            configuration.timeoutIntervalForRequest = 20
            configuration.timeoutIntervalForResource = 40
            configuration.waitsForConnectivity = false
            // Nothing from this API should ever be served from a cache: a
            // stale match status is worse than no match status.
            configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
            self.session = URLSession(configuration: configuration)
        }
    }

    // MARK: - Credential plumbing

    func setToken(_ value: String?) { token = value }
    func setAdminKey(_ value: String?) { adminKey = value }
    func setBaseURL(_ value: URL) { baseURL = value }
    var hasToken: Bool { token != nil }
    var hasAdminKey: Bool { (adminKey?.isEmpty == false) }

    // MARK: - Auth

    func register(displayName: String, email: String?, deviceName: String?) async throws -> RegistrationResponse {
        try await post("/auth/register", body: [
            "displayName": displayName,
            "email": email as Any,
            "deviceName": deviceName as Any,
        ])
    }

    func me() async throws -> MeResponse { try await get("/auth/me") }

    func devices() async throws -> [Device] { try await get("/auth/devices") }

    func logout() async throws { _ = try await postRaw("/auth/logout", body: [:]) }

    func health() async throws -> HealthResponse { try await get("/health") }

    // MARK: - Players

    func player(id: String) async throws -> Player { try await get("/players/\(id)") }

    func directory(query: String?) async throws -> [Player] {
        var items: [URLQueryItem] = []
        if let query, !query.isEmpty { items.append(URLQueryItem(name: "q", value: query)) }
        return try await get("/players", query: items)
    }

    func verify(playerId: String, stripeAccountId: String) async throws -> Player {
        try await post("/players/\(playerId)/verify", body: ["stripeAccountId": stripeAccountId])
    }

    func matches(playerId: String) async throws -> [Match] {
        try await get("/players/\(playerId)/matches")
    }

    func outbox(playerId: String) async throws -> [Challenge] {
        try await get("/players/\(playerId)/challenges")
    }

    // MARK: - Courses

    func courses() async throws -> [Course] { try await get("/courses") }

    func createCourse(name: String, totalPar: Int, placeId: String?, lat: Double?, lng: Double?) async throws -> Course {
        try await post("/courses", body: [
            "name": name,
            "totalPar": totalPar,
            "placeId": placeId as Any,
            "lat": lat as Any,
            "lng": lng as Any,
        ])
    }

    // MARK: - Challenges

    func feed(playerId: String) async throws -> ChallengeFeed {
        try await get("/challenges", query: [URLQueryItem(name: "playerId", value: playerId)])
    }

    func createChallenge(
        creatorId: String,
        type: String,
        opponentId: String?,
        courseId: String,
        wagerAmountCents: Int,
        format: String,
        playByDate: String?,
        bandWidth: Int?
    ) async throws -> Challenge {
        try await post("/challenges", body: [
            "creatorId": creatorId,
            "type": type,
            "opponentId": opponentId as Any,
            "courseId": courseId,
            "wagerAmountCents": wagerAmountCents,
            "format": format,
            "playByDate": playByDate as Any,
            "bandWidth": bandWidth as Any,
        ])
    }

    func acceptChallenge(id: String, playerId: String) async throws -> Match {
        try await post("/challenges/\(id)/accept", body: ["playerId": playerId])
    }

    func cancelChallenge(id: String, playerId: String) async throws -> Challenge {
        try await post("/challenges/\(id)/cancel", body: ["playerId": playerId])
    }

    // MARK: - Matches

    func match(id: String) async throws -> Match { try await get("/matches/\(id)") }

    func fund(matchId: String, playerId: String, paymentIntentId: String) async throws -> Match {
        try await post("/matches/\(matchId)/fund", body: [
            "playerId": playerId,
            "paymentIntentId": paymentIntentId,
        ])
    }

    func submitScorecard(
        matchId: String,
        playerId: String,
        grossTotal: Int,
        opponentGrossTotal: Int,
        holes: [Int]?,
        photoUrl: String
    ) async throws -> Match {
        try await post("/matches/\(matchId)/scorecard", body: [
            "playerId": playerId,
            "grossTotal": grossTotal,
            "opponentGrossTotal": opponentGrossTotal,
            "holes": holes as Any,
            "photoUrl": photoUrl,
        ])
    }

    func dispute(matchId: String, playerId: String, note: String?) async throws -> Match {
        try await post("/matches/\(matchId)/dispute", body: [
            "playerId": playerId,
            "note": note as Any,
        ])
    }

    // MARK: - Matchmaking and pricing

    func preview(playerAId: String, playerBId: String, format: String) async throws -> Assessment {
        try await post("/matchmaking/preview", body: [
            "playerAId": playerAId,
            "playerBId": playerBId,
            "format": format,
        ])
    }

    func quote(amountCents: Int) async throws -> Pricing {
        try await get("/wager/quote", query: [URLQueryItem(name: "amountCents", value: String(amountCents))])
    }

    // MARK: - Uploads

    /// Posts a JPEG and returns the service-relative path to store on the
    /// scorecard. The service checks the magic number rather than trusting
    /// the caller, so anything that is not really a JPEG is refused there.
    func uploadScorecardPhoto(_ jpeg: Data) async throws -> UploadResponse {
        try await post("/uploads/scorecard", body: ["data": jpeg.base64EncodedString()])
    }

    /*
     * Scorecard photos are credential-gated, so they cannot be handed to
     * `AsyncImage` as a bare URL — the request needs the bearer on it.
     *
     * Which is exactly why the path is pinned to our own host first.
     * `photoUrl` is a free-form string the OPPONENT supplies on their
     * scorecard, stored verbatim and handed back to us. Resolving it
     * wherever it points and then attaching `Authorization: Bearer` would
     * hand the device token — the whole account — to any host they name,
     * on the single most ordinary action in the app: tapping the photo
     * icon to look at your opponent's card.
     *
     * So: same scheme, same host, same port as `baseURL`, or no request at
     * all. A protocol-relative "//evil.example/x.jpg" resolves to a foreign
     * host under RFC 3986 without ever matching a "http" prefix test, and is
     * refused here along with everything else that is not ours.
     */
    func loadPhoto(path: String) async throws -> Data {
        guard let url = sameOriginURL(for: path) else {
            throw APIError.transport("That photo is hosted somewhere other than the Vantage server, so it was not loaded.")
        }
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        applyCredentials(to: &request, admin: false)

        let (data, response) = try await perform(request)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            throw decodeError(data: data, response: response)
        }
        return data
    }

    /*
     * Resolves a stored `photoUrl` against the configured host and returns
     * it only if it stayed there. Returns nil for anything that resolves
     * elsewhere, so the caller cannot accidentally put a credential on it.
     */
    func sameOriginURL(for path: String) -> URL? {
        guard let resolved = URL(string: path, relativeTo: baseURL)?.absoluteURL,
              var mine = URLComponents(url: baseURL, resolvingAgainstBaseURL: false),
              let theirs = URLComponents(url: resolved, resolvingAgainstBaseURL: false)
        else { return nil }

        // Compare on the normalised origin. A nil port means the scheme
        // default, so fill both in before comparing rather than treating
        // "https://h" and "https://h:443" as different hosts.
        mine.path = ""
        let defaultPort = (mine.scheme == "https") ? 443 : 80
        guard theirs.scheme?.lowercased() == mine.scheme?.lowercased(),
              theirs.host?.lowercased() == mine.host?.lowercased(),
              (theirs.port ?? defaultPort) == (mine.port ?? defaultPort)
        else { return nil }

        return resolved
    }

    // MARK: - Operator

    func flags(includeInfo: Bool) async throws -> [Flag] {
        try await get(
            "/flags",
            query: [URLQueryItem(name: "includeInfo", value: includeInfo ? "true" : "false")],
            admin: true
        )
    }

    func allMatches() async throws -> [Match] { try await get("/matches", admin: true) }

    func resolveDispute(matchId: String, grossScores: [String: Int]?, note: String?) async throws -> Match {
        try await post("/matches/\(matchId)/resolve", body: [
            "grossScores": grossScores as Any,
            "note": note as Any,
            "actorId": "operator",
        ], admin: true)
    }

    func voidMatch(matchId: String, reason: String) async throws -> Match {
        try await post("/matches/\(matchId)/void", body: ["reason": reason], admin: true)
    }

    func releasePayouts(includeFlagged: Bool) async throws -> PayoutRun {
        try await post("/payouts/release", body: ["includeFlagged": includeFlagged], admin: true)
    }

    func housekeeping() async throws -> HousekeepingRun {
        try await post("/housekeeping", body: [:], admin: true)
    }

    func runRatingPeriod() async throws -> RatingPeriod {
        try await post("/rating-periods", body: [:], admin: true)
    }

    func ratingPeriods() async throws -> [RatingPeriod] { try await get("/rating-periods", admin: true) }

    func suspend(playerId: String, reason: String) async throws -> Player {
        try await post("/players/\(playerId)/suspend", body: ["reason": reason], admin: true)
    }

    func audit(subject: String) async throws -> [AuditEntry] {
        try await get("/audit/\(subject)", admin: true)
    }

    // MARK: - Transport

    private func get<T: Decodable>(_ path: String, query: [URLQueryItem] = [], admin: Bool = false) async throws -> T {
        let endpoint = try url(path, query: query)
        var request = URLRequest(url: endpoint)
        request.httpMethod = "GET"
        applyCredentials(to: &request, admin: admin)
        return try decode(try await send(request))
    }

    private func post<T: Decodable>(_ path: String, body: [String: Any], admin: Bool = false) async throws -> T {
        try decode(try await postRaw(path, body: body, admin: admin))
    }

    @discardableResult
    private func postRaw(_ path: String, body: [String: Any], admin: Bool = false) async throws -> Data {
        let endpoint = try url(path)
        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        applyCredentials(to: &request, admin: admin)
        request.httpBody = try encode(body)
        return try await send(request)
    }

    private func url(_ path: String, query: [URLQueryItem] = []) throws -> URL {
        guard var components = URLComponents(
            url: baseURL.appendingPathComponent(path.hasPrefix("/") ? String(path.dropFirst()) : path),
            resolvingAgainstBaseURL: false
        ) else {
            throw APIError.transport("Could not build a URL for \(path)")
        }
        if !query.isEmpty { components.queryItems = query }
        guard let built = components.url else { throw APIError.transport("Could not build a URL for \(path)") }
        return built
    }

    private func applyCredentials(to request: inout URLRequest, admin: Bool) {
        if admin {
            if let adminKey, !adminKey.isEmpty {
                request.setValue(adminKey, forHTTPHeaderField: "x-api-key")
            }
            // Deliberately no bearer on an admin call: a device token can
            // never satisfy an admin route, and sending one only widens what
            // a compromised operator session reveals.
            return
        }
        if let token, !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "authorization")
        }
    }

    /*
     Nil-valued keys are dropped rather than sent as JSON null. The service
     treats an absent optional and an explicit null the same way for most
     fields, but `JSONSerialization` cannot encode a Swift nil at all — the
     `as Any` at each call site turns it into an `Optional<T>.none` box that
     has to be unwrapped here or the encode throws at runtime.
     */
    private func encode(_ body: [String: Any]) throws -> Data {
        var cleaned: [String: Any] = [:]
        for (key, value) in body {
            if let unwrapped = Self.unwrap(value) { cleaned[key] = unwrapped }
        }
        guard JSONSerialization.isValidJSONObject(cleaned) else {
            throw APIError.transport("Request body is not encodable")
        }
        return try JSONSerialization.data(withJSONObject: cleaned)
    }

    private static func unwrap(_ value: Any) -> Any? {
        let mirror = Mirror(reflecting: value)
        guard mirror.displayStyle == .optional else { return value }
        guard let child = mirror.children.first else { return nil }
        return unwrap(child.value)
    }

    private func send(_ request: URLRequest) async throws -> Data {
        let (data, response) = try await perform(request)
        guard let http = response as? HTTPURLResponse else {
            throw APIError.transport("No HTTP response")
        }
        guard (200..<300).contains(http.statusCode) else {
            throw decodeError(data: data, response: response)
        }
        return data
    }

    private func perform(_ request: URLRequest) async throws -> (Data, URLResponse) {
        do {
            return try await session.data(for: request)
        } catch let error as URLError {
            switch error.code {
            case .notConnectedToInternet, .networkConnectionLost, .dataNotAllowed, .cannotConnectToHost,
                 .cannotFindHost, .timedOut:
                throw APIError.offline()
            default:
                throw APIError.transport(error.localizedDescription)
            }
        } catch {
            throw APIError.transport(error.localizedDescription)
        }
    }

    private func decode<T: Decodable>(_ data: Data) throws -> T {
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch let error as DecodingError {
            throw APIError.decoding(Self.describe(error))
        } catch {
            throw APIError.decoding(error.localizedDescription)
        }
    }

    private func decodeError(data: Data, response: URLResponse) -> APIError {
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if let body = try? JSONDecoder().decode(APIErrorBody.self, from: data) {
            return APIError(status: status, code: body.code ?? "ERROR", message: body.error)
        }
        return APIError(status: status, code: status >= 500 ? "SERVER" : "ERROR", message: "Request failed (\(status))")
    }

    /// Decoding failures are the one error class a user can do nothing about
    /// and a developer needs everything about, so the message names the field
    /// rather than saying "the data couldn't be read".
    private static func describe(_ error: DecodingError) -> String {
        switch error {
        case .keyNotFound(let key, let context):
            return "Missing field '\(key.stringValue)' at \(path(context))"
        case .typeMismatch(let type, let context):
            return "Expected \(type) at \(path(context))"
        case .valueNotFound(let type, let context):
            return "Null where \(type) was required at \(path(context))"
        case .dataCorrupted(let context):
            return "Malformed response at \(path(context))"
        @unknown default:
            return "Could not read the response"
        }
    }

    private static func path(_ context: DecodingError.Context) -> String {
        let joined = context.codingPath.map { $0.stringValue }.joined(separator: ".")
        return joined.isEmpty ? "the top level" : joined
    }
}
