import SwiftUI

// MARK: - Tone

/// The four things a piece of state can mean in this app. Every coloured
/// element derives from one of these rather than picking a palette entry, so
/// "amber means money is held" stays true everywhere.
enum Tone {
    case neutral
    case positive
    case warning
    case danger

    var foreground: Color {
        switch self {
        case .neutral: return Palette.muted
        case .positive: return Palette.accent
        case .warning: return Palette.amber
        case .danger: return Palette.danger
        }
    }

    var background: Color {
        switch self {
        case .neutral: return Palette.surfaceRaised
        case .positive: return Palette.accentSoft
        case .warning: return Palette.amberSoft
        case .danger: return Palette.dangerSoft
        }
    }
}

// MARK: - Pills and chips

struct StatusPill: View {
    let text: String
    var tone: Tone = .neutral

    var body: some View {
        Text(text.uppercased())
            .font(Typo.label)
            .tracking(0.8)
            .foregroundStyle(tone.foreground)
            .padding(.horizontal, 9)
            .padding(.vertical, 5)
            .background(tone.background, in: Capsule())
    }
}

struct StakeChip: View {
    let cents: Int
    var selected: Bool = false
    var enabled: Bool = true

    var body: some View {
        Text(Fmt.money(cents))
            .font(Typo.figure(15))
            .foregroundStyle(foreground)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 12)
            .background(background, in: RoundedRectangle(cornerRadius: Metrics.chipRadius, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: Metrics.chipRadius, style: .continuous)
                    .strokeBorder(selected ? Palette.accent : Palette.border, lineWidth: 1)
            )
            .opacity(enabled ? 1 : 0.35)
    }

    private var foreground: Color {
        if !enabled { return Palette.muted }
        return selected ? Palette.accent : Palette.text
    }

    private var background: Color {
        selected ? Palette.accentSoft : Palette.surfaceRaised
    }
}

// MARK: - Fairness

/*
 The signature element. Two win probabilities as one bar, with the 50% mark
 pinned so a player sees the skew rather than two numbers they have to compare
 in their head. The service has already credited the handicap strokes before
 computing these, so the bar describes the match as it will actually be played
 and not the raw rating gap.
 */
struct FairnessBar: View {
    let probabilityA: Double
    var labelA: String = "You"
    var labelB: String = "Them"
    var height: CGFloat = 10

    private var clamped: Double { min(max(probabilityA, 0.0), 1.0) }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(labelA).font(Typo.caption).foregroundStyle(Palette.muted)
                Spacer()
                Text(labelB).font(Typo.caption).foregroundStyle(Palette.muted)
            }

            GeometryReader { geometry in
                ZStack(alignment: .leading) {
                    Capsule().fill(Palette.surfaceRaised)
                    Capsule()
                        .fill(Palette.accent)
                        .frame(width: max(2, geometry.size.width * clamped))
                    // The even-money mark. Without it the bar shows a ratio
                    // but not whether that ratio is good.
                    Rectangle()
                        .fill(Palette.ground)
                        .frame(width: 2, height: height + 4)
                        .offset(x: geometry.size.width / 2 - 1)
                }
            }
            .frame(height: height)

            HStack {
                Text(Fmt.percent(clamped)).font(Typo.figure(15)).foregroundStyle(Palette.accent)
                Spacer()
                Text(Fmt.percent(1 - clamped)).font(Typo.figure(15)).foregroundStyle(Palette.muted)
            }
        }
    }
}

// MARK: - Layout

struct SectionCard<Content: View>: View {
    let title: String?
    let trailing: String?
    let content: Content

    init(_ title: String? = nil, trailing: String? = nil, @ViewBuilder content: () -> Content) {
        self.title = title
        self.trailing = trailing
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if title != nil || trailing != nil {
                HStack {
                    if let title { Text(title).sectionLabel() }
                    Spacer()
                    if let trailing { Text(trailing).font(Typo.caption).foregroundStyle(Palette.muted) }
                }
            }
            content
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .cardSurface()
    }
}

struct KeyValueRow: View {
    let label: String
    let value: String
    var tone: Tone = .neutral
    var emphasise: Bool = false

    var body: some View {
        HStack(alignment: .firstTextBaseline) {
            Text(label)
                .font(Typo.body)
                .foregroundStyle(Palette.muted)
            Spacer(minLength: 12)
            Text(value)
                .font(emphasise ? Typo.figure(17) : Typo.callout)
                .foregroundStyle(tone == .neutral ? Palette.text : tone.foreground)
                .multilineTextAlignment(.trailing)
        }
    }
}

struct StatTile: View {
    let label: String
    let value: String
    var caption: String? = nil
    var tone: Tone = .neutral

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label).sectionLabel()
            Text(value)
                .font(Typo.figure(24))
                .foregroundStyle(tone == .neutral ? Palette.text : tone.foreground)
            if let caption {
                Text(caption).font(Typo.caption).foregroundStyle(Palette.muted)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .background(Palette.surfaceRaised, in: RoundedRectangle(cornerRadius: Metrics.chipRadius, style: .continuous))
    }
}

/// A slot that is waiting to be filled — an unfunded stake, a card the
/// opponent has not posted. Dashed rather than empty so it reads as pending
/// rather than broken.
struct DashedSlot<Content: View>: View {
    let content: Content

    init(@ViewBuilder content: () -> Content) {
        self.content = content()
    }

    var body: some View {
        content
            .frame(maxWidth: .infinity)
            .padding(.vertical, 18)
            .background(
                RoundedRectangle(cornerRadius: Metrics.chipRadius, style: .continuous)
                    .strokeBorder(
                        Palette.dashed,
                        style: StrokeStyle(lineWidth: 1, dash: [5, 4])
                    )
            )
    }
}

// MARK: - Buttons

struct PrimaryButtonStyle: ButtonStyle {
    var tone: Tone = .positive
    var enabled: Bool = true

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(Typo.heading)
            .foregroundStyle(enabled ? Palette.ground : Palette.muted)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 15)
            .background(
                (enabled ? tone.foreground : Palette.surfaceRaised),
                in: RoundedRectangle(cornerRadius: Metrics.controlRadius, style: .continuous)
            )
            .opacity(configuration.isPressed ? 0.75 : 1)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

struct SecondaryButtonStyle: ButtonStyle {
    var tone: Tone = .neutral

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(Typo.callout)
            .foregroundStyle(tone == .neutral ? Palette.text : tone.foreground)
            .frame(maxWidth: .infinity)
            .padding(.vertical, 13)
            .background(Palette.surfaceRaised, in: RoundedRectangle(cornerRadius: Metrics.controlRadius, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: Metrics.controlRadius, style: .continuous)
                    .strokeBorder(Palette.border, lineWidth: 1)
            )
            .opacity(configuration.isPressed ? 0.75 : 1)
    }
}

/// A button that shows its own in-flight state. Every call in this app can
/// move money or change a match's status, so no action is allowed to be
/// double-tappable while its request is outstanding.
struct ActionButton: View {
    let title: String
    var tone: Tone = .positive
    var busy: Bool = false
    var enabled: Bool = true
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                if busy {
                    ProgressView()
                        .progressViewStyle(.circular)
                        .tint(Palette.ground)
                        .scaleEffect(0.8)
                }
                Text(busy ? "Working…" : title)
            }
        }
        .buttonStyle(PrimaryButtonStyle(tone: tone, enabled: enabled && !busy))
        .disabled(!enabled || busy)
    }
}

// MARK: - States

struct EmptyState: View {
    let symbol: String
    let title: String
    var message: String? = nil

    var body: some View {
        VStack(spacing: 10) {
            Image(systemName: symbol)
                .font(.system(size: 30, weight: .light))
                .foregroundStyle(Palette.dashed)
            Text(title)
                .font(Typo.heading)
                .foregroundStyle(Palette.text)
            if let message {
                Text(message)
                    .font(Typo.body)
                    .foregroundStyle(Palette.muted)
                    .multilineTextAlignment(.center)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 40)
        .padding(.horizontal, 24)
    }
}

struct ErrorBanner: View {
    let message: String
    var retry: (() -> Void)? = nil

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(Palette.danger)
                .font(.system(size: 14))
            Text(message)
                .font(Typo.body)
                .foregroundStyle(Palette.text)
                .frame(maxWidth: .infinity, alignment: .leading)
            if let retry {
                Button("Retry", action: retry)
                    .font(Typo.callout)
                    .foregroundStyle(Palette.accent)
            }
        }
        .padding(14)
        .background(Palette.dangerSoft, in: RoundedRectangle(cornerRadius: Metrics.chipRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Metrics.chipRadius, style: .continuous)
                .strokeBorder(Palette.danger.opacity(0.35), lineWidth: 1)
        )
    }
}

struct LoadingBlock: View {
    var label: String = "Loading"

    var body: some View {
        HStack(spacing: 10) {
            ProgressView().tint(Palette.muted)
            Text(label).font(Typo.body).foregroundStyle(Palette.muted)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 36)
    }
}

// MARK: - Timeline

struct TimelineStep: Identifiable {
    let id: String
    let title: String
    let detail: String?
    let state: State

    enum State { case done, current, upcoming, failed }

    init(id: String, title: String, detail: String? = nil, state: State) {
        self.id = id
        self.title = title
        self.detail = detail
        self.state = state
    }
}

/// The escrow state machine, drawn. A player's single most common question is
/// "where is my money right now", and the answer is a position on this line.
struct Timeline: View {
    let steps: [TimelineStep]

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(steps.enumerated()), id: \.element.id) { index, step in
                HStack(alignment: .top, spacing: 12) {
                    VStack(spacing: 0) {
                        marker(for: step)
                        if index < steps.count - 1 {
                            Rectangle()
                                .fill(step.state == .done ? Palette.accent.opacity(0.45) : Palette.border)
                                .frame(width: 1.5)
                                .frame(minHeight: 26)
                        }
                    }
                    .frame(width: 18)

                    VStack(alignment: .leading, spacing: 2) {
                        Text(step.title)
                            .font(Typo.callout)
                            .foregroundStyle(titleColour(step))
                        if let detail = step.detail {
                            Text(detail).font(Typo.caption).foregroundStyle(Palette.muted)
                        }
                    }
                    .padding(.bottom, index < steps.count - 1 ? 16 : 0)

                    Spacer(minLength: 0)
                }
            }
        }
    }

    @ViewBuilder
    private func marker(for step: TimelineStep) -> some View {
        switch step.state {
        case .done:
            Circle().fill(Palette.accent).frame(width: 10, height: 10)
        case .current:
            Circle()
                .fill(Palette.accent)
                .frame(width: 10, height: 10)
                .overlay(Circle().strokeBorder(Palette.accent.opacity(0.18), lineWidth: 3).frame(width: 16, height: 16))
        case .failed:
            Circle().fill(Palette.danger).frame(width: 10, height: 10)
        case .upcoming:
            Circle().strokeBorder(Palette.dashed, lineWidth: 1.5).frame(width: 10, height: 10)
        }
    }

    private func titleColour(_ step: TimelineStep) -> Color {
        switch step.state {
        case .done, .current: return Palette.text
        case .failed: return Palette.danger
        case .upcoming: return Palette.muted
        }
    }
}
