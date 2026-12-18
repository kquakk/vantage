import SwiftUI

/*
 One challenge, as a card.

 The hierarchy is deliberate: the stake is the largest thing on it, the
 strokes line is second, and the odds bar sits underneath both. That ordering
 came from asking what a player decides with — how much, how many shots, and
 only then how even the service thinks the match is.
 */
struct ChallengeCard: View {
    let entry: FeedEntry
    let courseName: String
    let opponentName: String
    var busy: Bool = false
    var canAct: Bool = true
    let onAccept: () -> Void

    private var challenge: Challenge { entry.challenge }
    private var assessment: Assessment { entry.assessment }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            header
            Divider().overlay(Palette.border)
            strokesLine

            FairnessBar(
                probabilityA: assessment.viewerProbability,
                labelA: "You",
                labelB: opponentName
            )

            if assessment.isLopsided { lopsidedNote }
            if !assessment.allowed { blockedNote } else { acceptButton }

            footer
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .cardSurface()
    }

    // MARK: - Pieces

    private var header: some View {
        HStack(alignment: .top, spacing: 12) {
            Avatar(name: opponentName)

            VStack(alignment: .leading, spacing: 3) {
                Text(opponentName)
                    .font(Typo.heading)
                    .foregroundStyle(Palette.text)
                    .lineLimit(1)
                Text(courseName)
                    .font(Typo.caption)
                    .foregroundStyle(Palette.muted)
                    .lineLimit(1)
            }

            Spacer(minLength: 8)

            VStack(alignment: .trailing, spacing: 3) {
                Text(Fmt.money(challenge.wagerAmountCents))
                    .font(Typo.figure(22))
                    .foregroundStyle(Palette.text)
                StatusPill(text: challenge.format, tone: challenge.format == "gross" ? .neutral : .positive)
            }
        }
    }

    private var strokesLine: some View {
        HStack(spacing: 16) {
            Metric(
                label: "Strokes",
                value: assessment.strokesGiven == 0 ? "Scratch" : Fmt.strokes(assessment.strokesGiven),
                tone: assessment.strokesGiven == 0 ? .neutral : .positive
            )
            Metric(label: "Rating gap", value: Fmt.rating(assessment.ratingGap))
            Metric(label: "Their rating", value: Fmt.rating(challenge.creatorRating))
        }
    }

    private var acceptButton: some View {
        ActionButton(
            title: canAct ? "Accept for \(Fmt.money(challenge.wagerAmountCents))" : "Verify to accept",
            busy: busy,
            enabled: canAct,
            action: onAccept
        )
    }

    private var lopsidedNote: some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.circle").font(.system(size: 13)).foregroundStyle(Palette.amber)
            Text("Even with the strokes, this one still leans. Worth a look before you take it.")
                .font(Typo.caption)
                .foregroundStyle(Palette.amberText)
        }
    }

    private var blockedNote: some View {
        /*
         The service refuses this pairing, so there is no Accept button to
         show — but saying why is worth more than hiding the card, because
         the reason ("the ratings are too far apart") is the one thing that
         tells a player what sort of game to look for instead.
         */
        HStack(spacing: 8) {
            Image(systemName: "nosign").font(.system(size: 13)).foregroundStyle(Palette.danger)
            Text(assessment.reasons.map { Fmt.humanise($0) }.joined(separator: ", "))
                .font(Typo.caption)
                .foregroundStyle(Palette.danger)
        }
    }

    private var footer: some View {
        HStack(spacing: 14) {
            Label(Fmt.relative(challenge.expiresAt), systemImage: "clock")
                .font(Typo.caption)
                .foregroundStyle(Palette.muted)
            if let playBy = challenge.playByDate {
                Label("play by \(Fmt.shortDay(playBy))", systemImage: "calendar")
                    .font(Typo.caption)
                    .foregroundStyle(Palette.muted)
            }
            Spacer()
        }
    }
}

// MARK: - Outbox

struct OutboxCard: View {
    let challenge: Challenge
    let courseName: String
    let opponentName: String?
    var busy: Bool = false
    let onCancel: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(opponentName ?? "Open to anyone in band")
                        .font(Typo.heading)
                        .foregroundStyle(Palette.text)
                    Text(courseName).font(Typo.caption).foregroundStyle(Palette.muted)
                }
                Spacer()
                Text(Fmt.money(challenge.wagerAmountCents))
                    .font(Typo.figure(20))
                    .foregroundStyle(Palette.text)
            }

            if let min = challenge.ratingBandMin, let max = challenge.ratingBandMax {
                KeyValueRow(label: "Rating band", value: "\(Fmt.rating(min)) – \(Fmt.rating(max))")
            }
            KeyValueRow(label: "Expires", value: Fmt.relative(challenge.expiresAt))

            Button(action: onCancel) {
                Text(busy ? "Cancelling…" : "Cancel listing")
            }
            .buttonStyle(SecondaryButtonStyle(tone: .danger))
            .disabled(busy)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .cardSurface()
    }
}

// MARK: - Small pieces

struct Avatar: View {
    let name: String
    var size: CGFloat = 38

    var body: some View {
        Text(monogram)
            .font(.system(size: size * 0.38, weight: .semibold, design: .rounded))
            .foregroundStyle(Palette.accent)
            .frame(width: size, height: size)
            .background(Palette.accentSoft, in: Circle())
            .overlay(Circle().strokeBorder(Palette.accent.opacity(0.25), lineWidth: 1))
    }

    private var monogram: String {
        let parts = name.split(separator: " ").prefix(2)
        let letters = parts.compactMap { $0.first.map(String.init) }
        return letters.isEmpty ? "?" : letters.joined().uppercased()
    }
}

struct Metric: View {
    let label: String
    let value: String
    var tone: Tone = .neutral

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(label).sectionLabel()
            Text(value)
                .font(Typo.figure(15))
                .foregroundStyle(tone == .neutral ? Palette.text : tone.foreground)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
