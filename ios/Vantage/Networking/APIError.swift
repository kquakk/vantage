import Foundation

/*
 The service answers every failure the same way: an HTTP status plus a body of
 `{ error, code }`. The codes are a closed set and each one means something
 specific the UI should say differently — "your stake is above your ceiling"
 is not the same conversation as "the other player already funded this".

 So the code is preserved all the way to the view rather than being flattened
 into a string at the boundary.
 */
struct APIError: LocalizedError, Equatable {
    let status: Int
    let code: String
    let message: String

    var errorDescription: String? { message }

    /// Copy worth showing a player, where the service's own wording is aimed
    /// at whoever is integrating rather than whoever is playing.
    var playerFacingMessage: String {
        switch code {
        case "UNAUTHORISED":
            return "This device is no longer signed in. Sign in again to continue."
        case "FORBIDDEN":
            return "You are not allowed to do that."
        case "NOT_ELIGIBLE":
            return "Finish identity verification before you can play for money."
        case "LIMIT_EXCEEDED":
            return message
        case "INVALID_TIER":
            return "That stake is not one of the offered amounts."
        case "ILLEGAL_TRANSITION":
            return "This match has already moved on. Pull to refresh."
        case "CHALLENGE_EXPIRED":
            return "That challenge expired before it was accepted."
        case "OUTSIDE_BAND":
            return "Your rating is outside the band this challenge accepts."
        case "PAIRING_REJECTED":
            return "The ratings are too far apart for a fair match."
        case "INTEGRITY_BLOCK":
            return "This match was held for review and cannot start."
        case "REVIEW_WINDOW_CLOSED":
            return "The window to contest this result has closed."
        case "ALREADY_SUBMITTED":
            return "You have already posted a card for this match."
        case "RATE_LIMITED":
            return "Too many requests. Give it a minute."
        case "OFFLINE":
            return "No connection. Check your network and try again."
        case "DECODE":
            return "The server sent something this version of the app does not understand."
        default:
            return message
        }
    }

    /// Whether retrying the identical request could plausibly succeed. A 409
    /// never can — the state has moved — so the UI refreshes instead.
    var isRetryable: Bool {
        switch code {
        case "OFFLINE", "RATE_LIMITED", "SERVER", "TIMEOUT": return true
        default: return status >= 500
        }
    }

    /// The credential is gone or revoked and the session has to end.
    var requiresSignOut: Bool { status == 401 }

    static func offline() -> APIError {
        APIError(status: 0, code: "OFFLINE", message: "No connection.")
    }

    static func decoding(_ detail: String) -> APIError {
        APIError(status: 0, code: "DECODE", message: detail)
    }

    static func transport(_ detail: String) -> APIError {
        APIError(status: 0, code: "TRANSPORT", message: detail)
    }
}

/// The `{ error, code }` body the service sends on every failure.
struct APIErrorBody: Decodable {
    let error: String
    let code: String?
}
