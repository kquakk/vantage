import SwiftUI

/*
 Vantage's visual language, in one place.

 The palette is a dark course at dusk: deep greens for everything structural,
 a single bright fairway green for the one action a screen wants, and amber
 reserved for money that is sitting in escrow. The restraint is the point —
 this is an app where a mis-tapped button moves real money, so exactly one
 thing on a screen is allowed to look tappable.

 Colours are literals rather than asset-catalog entries so the whole system is
 readable in one file and cannot drift from the design without a diff showing
 it.
 */

extension Color {
    init(hex: UInt32) {
        self.init(
            .sRGB,
            red: Double((hex >> 16) & 0xFF) / 255.0,
            green: Double((hex >> 8) & 0xFF) / 255.0,
            blue: Double(hex & 0xFF) / 255.0,
            opacity: 1.0
        )
    }
}

enum Palette {
    /// Page background. Everything else sits on this.
    static let ground = Color(hex: 0x0C1410)
    /// Cards and sheets.
    static let surface = Color(hex: 0x15201A)
    /// A raised surface inside a card — score cells, inset rows.
    static let surfaceRaised = Color(hex: 0x1C2A22)
    /// Hairlines and card edges.
    static let border = Color(hex: 0x243029)
    /// Dashed outlines: a slot waiting to be filled.
    static let dashed = Color(hex: 0x3A4A40)

    static let text = Color(hex: 0xF2F5F0)
    static let muted = Color(hex: 0x8FA396)

    /// The one bright colour. Primary actions, the live step of a timeline.
    static let accent = Color(hex: 0xA8E05F)
    static let accentHover = Color(hex: 0xC2EC8C)

    /// Money in escrow, and anything waiting on a person.
    static let amber = Color(hex: 0xE8A33D)
    static let amberText = Color(hex: 0xD9C9A8)

    /// Losses, disputes, destructive actions.
    static let danger = Color(hex: 0xF08C7C)

    static let accentSoft = Color(hex: 0xA8E05F).opacity(0.14)
    static let amberSoft = Color(hex: 0xE8A33D).opacity(0.14)
    static let dangerSoft = Color(hex: 0xF08C7C).opacity(0.14)
}

enum Metrics {
    static let pagePadding: CGFloat = 20
    static let cardPadding: CGFloat = 16
    static let cardRadius: CGFloat = 14
    static let chipRadius: CGFloat = 8
    static let controlRadius: CGFloat = 12
    static let hairline: CGFloat = 1
    static let rowGap: CGFloat = 12
    static let sectionGap: CGFloat = 24
}

/*
 Two type scales. Prose uses the system face; every number that a player might
 compare against another number — stakes, scores, ratings, odds — is set with
 monospaced digits so columns line up and a changing value does not make the
 row jitter.
 */
enum Typo {
    static func display(_ size: CGFloat = 34) -> Font {
        .system(size: size, weight: .semibold, design: .rounded).monospacedDigit()
    }
    static func figure(_ size: CGFloat = 22) -> Font {
        .system(size: size, weight: .semibold, design: .rounded).monospacedDigit()
    }
    static let title = Font.system(size: 20, weight: .semibold)
    static let heading = Font.system(size: 16, weight: .semibold)
    static let body = Font.system(size: 15, weight: .regular)
    static let callout = Font.system(size: 14, weight: .medium)
    static let caption = Font.system(size: 12, weight: .medium)
    /// Section headers and chip text: small, wide, uppercase.
    static let label = Font.system(size: 11, weight: .semibold)
}

extension View {
    /// Section header styling: uppercase, tracked out, muted.
    func sectionLabel() -> some View {
        self.font(Typo.label)
            .tracking(1.2)
            .textCase(.uppercase)
            .foregroundStyle(Palette.muted)
    }

    /// The standard card: surface fill, hairline border, rounded.
    func cardSurface(padding: CGFloat = Metrics.cardPadding) -> some View {
        self.padding(padding)
            .background(Palette.surface, in: RoundedRectangle(cornerRadius: Metrics.cardRadius, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: Metrics.cardRadius, style: .continuous)
                    .strokeBorder(Palette.border, lineWidth: Metrics.hairline)
            )
    }

    /// Applies the app background and forces dark chrome above it.
    func vantageBackground() -> some View {
        self.background(Palette.ground.ignoresSafeArea())
            .preferredColorScheme(.dark)
            .tint(Palette.accent)
    }
}
