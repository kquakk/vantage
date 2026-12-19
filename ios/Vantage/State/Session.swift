import Foundation
import SwiftUI
import UIKit

/*
 Who is signed in, where the app is pointed, and the single API client every
 other store borrows.

 The device token is the account: there is no password, so losing it is losing
 access. That makes two things load-bearing — it lives in the Keychain and
 nowhere else, and a 401 anywhere in the app routes back here to end the
 session rather than leaving a screen stuck on an error it cannot clear.
 */
@MainActor
final class Session: ObservableObject {
    enum Phase: Equatable {
        /// Reading the Keychain and confirming the token still works.
        case launching
        case signedOut
        case signedIn
    }

    @Published private(set) var phase: Phase = .launching
    @Published private(set) var player: Player?
    @Published private(set) var device: Device?
    @Published var baseURLString: String
    @Published var banner: APIError?
    @Published private(set) var busy = false

    let api: VantageAPI

    private static let baseURLKey = "vantage.baseURL"

    init() {
        let stored = UserDefaults.standard.string(forKey: Session.baseURLKey)
        let url = stored.flatMap { URL(string: $0) } ?? VantageAPI.defaultBaseURL
        self.baseURLString = url.absoluteString
        self.api = VantageAPI(baseURL: url)
    }

    var playerId: String? { player?.id }

    /// Convenience for the many views that need the signed-in player and have
    /// nothing sensible to draw without one.
    var currentPlayer: Player {
        player ?? Player(
            id: "", displayName: "", rating: 1500, rd: 350, matchesPlayed: 0,
            kycStatus: "unverified", status: "active", createdAt: "",
            email: nil, volatility: nil, stripeAccountId: nil, maxWagerCents: 0
        )
    }

    // MARK: - Lifecycle

    func bootstrap() async {
        guard let token = Keychain.get(Keychain.Account.deviceToken) else {
            phase = .signedOut
            return
        }
        api.setToken(token)

        do {
            let me = try await api.me()
            player = me.player
            device = me.device
            phase = .signedIn
        } catch let error as APIError {
            /*
             A revoked or unknown token is terminal — clear it so the next
             launch does not retry a credential that will never work again.
             Anything else (the server is down, the plane is in the air) must
             NOT sign the player out: their token is still good and their
             matches are still running.
             */
            if error.requiresSignOut {
                await signOut(local: true)
            } else {
                banner = error
                phase = .signedIn
            }
        } catch {
            banner = APIError.transport(error.localizedDescription)
            phase = .signedIn
        }
    }

    func register(displayName: String, email: String?) async -> Bool {
        busy = true
        defer { busy = false }

        do {
            let response = try await api.register(
                displayName: displayName,
                email: email?.isEmpty == true ? nil : email,
                deviceName: UIDevice.current.name
            )
            guard Keychain.set(response.token, for: Keychain.Account.deviceToken) else {
                banner = APIError.transport("Could not store the sign-in token on this device.")
                return false
            }
            Keychain.set(response.player.id, for: Keychain.Account.playerId)
            api.setToken(response.token)
            player = response.player
            device = response.device
            phase = .signedIn
            return true
        } catch let error as APIError {
            banner = error
            return false
        } catch {
            banner = APIError.transport(error.localizedDescription)
            return false
        }
    }

    /// `local` skips the server round trip, for the case where the token is
    /// already known to be dead.
    func signOut(local: Bool = false) async {
        if !local {
            // A failure here is not worth surfacing: the local credential is
            // going away regardless, which is what the player asked for.
            try? await api.logout()
        }
        Keychain.delete(Keychain.Account.deviceToken)
        Keychain.delete(Keychain.Account.playerId)
        api.setToken(nil)
        player = nil
        device = nil
        phase = .signedOut
    }

    func refresh() async {
        guard phase == .signedIn else { return }
        do {
            let me = try await api.me()
            player = me.player
            device = me.device
        } catch let error as APIError where error.requiresSignOut {
            await signOut(local: true)
        } catch {
            // A failed refresh leaves the previous player on screen, which is
            // strictly better than blanking it.
        }
    }

    /*
     Stands in for Stripe Identity.

     The real flow hands off to Stripe, which calls the service's webhook,
     which calls `markVerified` with a Connect account id. None of that is
     built yet, so the app calls the same endpoint directly with a clearly
     fake account id. It is confined to this one method, and the id carries a
     `sim_` marker so a real payout run can refuse it on sight.
     */
    func simulateVerification() async -> Bool {
        guard let id = playerId else { return false }
        busy = true
        defer { busy = false }

        do {
            player = try await api.verify(playerId: id, stripeAccountId: PaymentSimulator.accountId())
            return true
        } catch let error as APIError {
            banner = error
            return false
        } catch {
            banner = APIError.transport(error.localizedDescription)
            return false
        }
    }

    // MARK: - Server selection

    /*
     * Points the app at a different server.
     *
     * Credentials do NOT follow. `bootstrap()` and `refresh()` fire
     * `GET /auth/me` on their own, so leaving the device token in place
     * would send it to the new host the moment the screen closed — "point
     * the app here to fix your sync problem" is then a one-step account
     * takeover. The admin key is worse: `OperatorStore.unlock` validates it
     * by calling `/flags` against whatever host is configured, so a hostile
     * one answers `[]` and keeps full control of payouts and disputes.
     *
     * Both are cleared here, and the session drops to signed-out. Plain
     * `http` is allowed only for loopback, where ATS would block it anyway
     * and where it is genuinely useful.
     */
    func applyServer(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed), let scheme = url.scheme?.lowercased(), let host = url.host else { return false }

        let loopback = ["localhost", "127.0.0.1", "::1"].contains(host.lowercased())
        guard scheme == "https" || (scheme == "http" && loopback) else { return false }

        let changed = url.absoluteString != baseURLString
        api.setBaseURL(url)
        baseURLString = url.absoluteString
        UserDefaults.standard.set(url.absoluteString, forKey: Session.baseURLKey)

        if changed {
            Keychain.delete(Keychain.Account.adminKey)
            api.setAdminKey(nil)
            Task { await signOut(local: true) }
        }
        return true
    }

    /// Routes an error from anywhere in the app. Views call this instead of
    /// deciding for themselves what a 401 means.
    func report(_ error: Error) {
        if let apiError = error as? APIError {
            if apiError.requiresSignOut {
                Task { await signOut(local: true) }
                return
            }
            banner = apiError
        } else {
            banner = APIError.transport(error.localizedDescription)
        }
    }
}

/*
 Stripe is not wired up yet, so escrow and KYC are simulated end to end. Every
 fake identifier is minted here and every one carries `sim_` in its body, so
 there is exactly one place to delete when the real integration lands and no
 way for a simulated id to be mistaken for a live one in the data.
 */
enum PaymentSimulator {
    static func paymentIntentId() -> String { "pi_sim_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(24))" }
    static func accountId() -> String { "acct_sim_\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(16))" }

    static let disclaimer = "Payments are simulated in this build. No card is charged and no money moves."
}
