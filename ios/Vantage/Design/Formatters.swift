import Foundation

/*
 Every number the service sends is an integer in its smallest unit — cents for
 money, whole strokes for scores, a 0–1 fraction for odds. Formatting lives
 here rather than at each call site so a stake reads identically on the feed,
 in the confirmation sheet and on the receipt, and so no view is ever tempted
 to do arithmetic on money in a Double.
 */
enum Fmt {
    /// `2500` -> `"$25"`, `2550` -> `"$25.50"`. Whole dollars lose the cents,
    /// because a stake ladder of $25 / $50 / $100 reads better without them.
    static func money(_ cents: Int) -> String {
        let negative = cents < 0
        let magnitude = abs(cents)
        let dollars = magnitude / 100
        let remainder = magnitude % 100
        let body = remainder == 0
            ? "$\(grouped(dollars))"
            : String(format: "$%@.%02d", grouped(dollars), remainder)
        return negative ? "-" + body : body
    }

    /// Always shows cents. For receipts and fee lines, where a missing
    /// decimal looks like a rounding error rather than a round number.
    static func moneyExact(_ cents: Int) -> String {
        let negative = cents < 0
        let magnitude = abs(cents)
        let body = String(format: "$%@.%02d", grouped(magnitude / 100), magnitude % 100)
        return negative ? "-" + body : body
    }

    /// Money with its direction shown: a result screen has to distinguish
    /// "you are up $23.75" from "you are down $25" at a glance, and a bare
    /// minus sign in front of a dollar amount is easy to miss.
    static func signedMoney(_ cents: Int) -> String {
        if cents == 0 { return moneyExact(0) }
        return (cents > 0 ? "+" : "\u{2212}") + moneyExact(abs(cents))
    }

    private static func grouped(_ value: Int) -> String {
        let digits = String(value)
        guard digits.count > 3 else { return digits }
        var out = ""
        for (offset, character) in digits.reversed().enumerated() {
            if offset > 0 && offset % 3 == 0 { out.append(",") }
            out.append(character)
        }
        return String(out.reversed())
    }

    /// `0.5` -> `"50%"`. The service sends a fraction; nothing in the UI ever
    /// shows one.
    static func percent(_ fraction: Double) -> String {
        "\(Int((fraction * 100).rounded()))%"
    }

    /// Glicko ratings are fractional internally and meaningless to a player
    /// past the decimal point.
    static func rating(_ value: Double) -> String {
        "\(Int(value.rounded()))"
    }

    /// `+3` / `-2` / `E`. Used for a score relative to par.
    static func signed(_ value: Int, zero: String = "E") -> String {
        if value == 0 { return zero }
        return value > 0 ? "+\(value)" : "\(value)"
    }

    static func strokes(_ count: Int) -> String {
        count == 1 ? "1 stroke" : "\(count) strokes"
    }

    private static let iso: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()

    private static let isoNoFraction: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter
    }()

    /// The service writes `toISOString()`, which always carries milliseconds,
    /// but dates that arrive from a form may not. Try both rather than drop
    /// a timestamp on the floor.
    static func date(_ value: String?) -> Date? {
        guard let value, !value.isEmpty else { return nil }
        return iso.date(from: value) ?? isoNoFraction.date(from: value)
    }

    static func isoString(_ date: Date) -> String {
        iso.string(from: date)
    }

    private static let shortDate: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateFormat = "d MMM"
        return formatter
    }()

    private static let dayAndTime: DateFormatter = {
        let formatter = DateFormatter()
        formatter.dateFormat = "d MMM, HH:mm"
        return formatter
    }()

    static func shortDay(_ value: String?) -> String {
        guard let date = date(value) else { return "—" }
        return shortDate.string(from: date)
    }

    static func dayTime(_ value: String?) -> String {
        guard let date = date(value) else { return "—" }
        return dayAndTime.string(from: date)
    }

    /// "in 4h", "in 3d", "12m ago". Deadlines are the main thing this app
    /// asks a player to react to, so they are always phrased as a distance
    /// from now rather than a wall-clock time they would have to subtract.
    static func relative(_ value: String?, now: Date = Date()) -> String {
        guard let date = date(value) else { return "—" }
        let seconds = date.timeIntervalSince(now)
        let future = seconds >= 0
        let magnitude = abs(seconds)

        let phrase: String
        switch magnitude {
        case ..<60:
            phrase = "under a minute"
        case ..<3600:
            phrase = "\(Int(magnitude / 60))m"
        case ..<86_400:
            phrase = "\(Int(magnitude / 3600))h"
        default:
            phrase = "\(Int(magnitude / 86_400))d"
        }
        return future ? "in \(phrase)" : "\(phrase) ago"
    }

    /// Turns `scorecard_mismatch` into `Scorecard mismatch`. The service's
    /// reason codes are stable identifiers, not copy, but they are close
    /// enough to readable that inventing a lookup table for every one of them
    /// would only guarantee the table falls behind.
    static func humanise(_ code: String?) -> String {
        guard let code, !code.isEmpty else { return "—" }
        let spaced = code.replacingOccurrences(of: "_", with: " ")
        return spaced.prefix(1).uppercased() + spaced.dropFirst()
    }
}
