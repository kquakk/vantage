import SwiftUI

/*
 The composer.

 Everything consequential about a challenge is decided here and frozen when
 somebody accepts it, so the screen's job is to show the consequences before
 the commitment: the strokes that will be on the card, the odds the service
 computes from them, and the exact money — stake, pot, rake, payout — rather
 than only the stake.

 Both figures come from the service as the form changes. Recomputing them
 locally would be faster and would eventually be wrong, which on this screen
 means quoting a player a payout they do not get.
 */
struct CreateChallengeView: View {
    @EnvironmentObject private var session: Session
    @EnvironmentObject private var feed: FeedStore
    @EnvironmentObject private var reference: ReferenceStore
    @EnvironmentObject private var directory: DirectoryStore
    @Environment(\.dismiss) private var dismiss

    @State private var kind: Kind = .open
    @State private var opponent: Player?
    @State private var courseId: String?
    @State private var stake: Int = 2500
    @State private var format: String = "net"
    @State private var hasDeadline = false
    @State private var playBy = Date().addingTimeInterval(7 * 86_400)
    @State private var bandWidth: Double = 200

    @State private var preview: Assessment?
    @State private var pricing: Pricing?
    @State private var previewing = false
    @State private var submitting = false
    @State private var failure: APIError?

    enum Kind: String, CaseIterable, Identifiable {
        case direct = "Someone specific"
        case open = "Anyone in band"
        var id: String { rawValue }
    }

    private static let tierColumns = [GridItem(.adaptive(minimum: 76), spacing: 8)]

    private var ceiling: Int { session.currentPlayer.maxWagerCents ?? 0 }

    private var canSubmit: Bool {
        guard courseId != nil, stake <= ceiling, ceiling > 0, !submitting else { return false }
        if kind == .direct { return opponent != nil && (preview?.allowed ?? false) }
        return true
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: Metrics.rowGap) {
                    if let failure { ErrorBanner(message: failure.playerFacingMessage) }

                    kindSection
                    if kind == .direct { opponentSection } else { bandSection }
                    terms
                    if kind == .direct { previewSection }
                    moneySection
                    submit
                }
                .padding(Metrics.pagePadding)
                .padding(.bottom, 24)
            }
            .background(Palette.ground)
            .navigationTitle("New challenge")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }.foregroundStyle(Palette.muted)
                }
            }
            .task {
                await reference.load()
                await directory.load()
                if courseId == nil { courseId = reference.courses.first?.id }
                stake = min(stake, max(ceiling, reference.tiers.first ?? 1000))
                await refreshQuote()
            }
        }
        .preferredColorScheme(.dark)
        .onChange(of: stake) { _, _ in Task { await refreshQuote(); await refreshPreview() } }
        .onChange(of: format) { _, _ in Task { await refreshPreview() } }
        .onChange(of: opponent) { _, _ in Task { await refreshPreview() } }
        .onChange(of: kind) { _, _ in Task { await refreshPreview() } }
    }

    // MARK: - Sections

    /// The four fixed rows, grouped so the body stays clear of the
    /// ten-child ViewBuilder ceiling.
    @ViewBuilder
    private var terms: some View {
        courseSection
        stakeSection
        formatSection
        deadlineSection
    }

    private var kindSection: some View {
        SectionCard("Who can take it") {
            Picker("", selection: $kind) {
                ForEach(Kind.allCases) { Text($0.rawValue).tag($0) }
            }
            .pickerStyle(.segmented)
        }
    }

    private var opponentSection: some View {
        SectionCard("Opponent") {
            NavigationLink {
                OpponentPicker(selection: $opponent)
            } label: {
                HStack {
                    if let opponent {
                        Avatar(name: opponent.displayName, size: 32)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(opponent.displayName).font(Typo.callout).foregroundStyle(Palette.text)
                            Text("Rating \(Fmt.rating(opponent.rating))")
                                .font(Typo.caption).foregroundStyle(Palette.muted)
                        }
                    } else {
                        Text("Choose a player").font(Typo.body).foregroundStyle(Palette.muted)
                    }
                    Spacer()
                    Image(systemName: "chevron.right").font(.system(size: 12)).foregroundStyle(Palette.muted)
                }
            }
        }
    }

    private var bandSection: some View {
        SectionCard("Rating band", trailing: "±\(Int(bandWidth))") {
            VStack(alignment: .leading, spacing: 8) {
                Slider(value: $bandWidth, in: 50...400, step: 25).tint(Palette.accent)
                Text("Only players rated \(Fmt.rating(session.currentPlayer.rating - bandWidth)) to \(Fmt.rating(session.currentPlayer.rating + bandWidth)) can take this. A wider band fills faster and matches worse.")
                    .font(Typo.caption)
                    .foregroundStyle(Palette.muted)
            }
        }
    }

    private var courseSection: some View {
        SectionCard("Course") {
            NavigationLink {
                CoursePicker(selection: $courseId)
            } label: {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(courseId.map { reference.courseName($0) } ?? "Choose a course")
                            .font(Typo.callout)
                            .foregroundStyle(courseId == nil ? Palette.muted : Palette.text)
                        if let course = courseId.flatMap({ reference.course($0) }) {
                            Text("Par \(course.totalPar)\(course.calibrated ? " · difficulty calibrated" : "")")
                                .font(Typo.caption).foregroundStyle(Palette.muted)
                        }
                    }
                    Spacer()
                    Image(systemName: "chevron.right").font(.system(size: 12)).foregroundStyle(Palette.muted)
                }
            }
        }
    }

    private var stakeSection: some View {
        SectionCard("Stake", trailing: ceiling > 0 ? "Your ceiling \(Fmt.money(ceiling))" : "Not verified") {
            VStack(alignment: .leading, spacing: 10) {
                LazyVGrid(columns: Self.tierColumns, spacing: 8) {
                    ForEach(reference.tiers, id: \.self) { tier in
                        Button {
                            stake = tier
                        } label: {
                            StakeChip(cents: tier, selected: stake == tier, enabled: tier <= ceiling)
                        }
                        .buttonStyle(.plain)
                        .disabled(tier > ceiling)
                    }
                }
                if ceiling > 0 && stake > ceiling {
                    Text("Above your ceiling. Play more rated matches to raise it.")
                        .font(Typo.caption).foregroundStyle(Palette.danger)
                }
            }
        }
    }

    private var formatSection: some View {
        SectionCard("Format") {
            VStack(alignment: .leading, spacing: 8) {
                Picker("", selection: $format) {
                    Text("Net").tag("net")
                    Text("Gross").tag("gross")
                }
                .pickerStyle(.segmented)

                Text(format == "net"
                     ? "Strokes are given to the lower-rated player, one for every 100 points of gap."
                     : "No strokes. Scratch golf, and the service will only pair ratings within 150 points.")
                    .font(Typo.caption)
                    .foregroundStyle(Palette.muted)
            }
        }
    }

    private var deadlineSection: some View {
        SectionCard("Play by") {
            VStack(alignment: .leading, spacing: 8) {
                Toggle("Set a deadline", isOn: $hasDeadline)
                    .font(Typo.body)
                    .tint(Palette.accent)
                if hasDeadline {
                    DatePicker("", selection: $playBy, in: Date()..., displayedComponents: .date)
                        .datePickerStyle(.compact)
                        .labelsHidden()
                }
                Text("Funded matches that go unplayed for 14 days are voided and both stakes go back.")
                    .font(Typo.caption).foregroundStyle(Palette.muted)
            }
        }
    }

    @ViewBuilder
    private var previewSection: some View {
        if let preview {
            SectionCard("How it would play", trailing: previewing ? "updating" : nil) {
                VStack(alignment: .leading, spacing: 14) {
                    HStack(spacing: 16) {
                        Metric(
                            label: "Strokes",
                            value: preview.strokesGiven == 0 ? "Scratch" : Fmt.strokes(preview.strokesGiven),
                            tone: preview.strokesGiven == 0 ? .neutral : .positive
                        )
                        Metric(label: "Gap", value: Fmt.rating(preview.ratingGap))
                        Metric(label: "Fairness", value: Fmt.percent(preview.fairness))
                    }
                    FairnessBar(
                        probabilityA: preview.viewerProbability,
                        labelA: "You",
                        labelB: opponent?.displayName ?? "Them"
                    )
                    if preview.strokesGiven > 0 {
                        Text(strokeSentence(preview))
                            .font(Typo.caption).foregroundStyle(Palette.muted)
                    }
                    if !preview.allowed {
                        Text(preview.reasons.map { Fmt.humanise($0) }.joined(separator: ", "))
                            .font(Typo.caption).foregroundStyle(Palette.danger)
                    }
                }
            }
        } else if previewing {
            SectionCard("How it would play") { LoadingBlock(label: "Working out the strokes") }
        }
    }

    @ViewBuilder
    private var moneySection: some View {
        if let pricing {
            SectionCard("The money") {
                VStack(spacing: 9) {
                    KeyValueRow(label: "Your stake", value: Fmt.moneyExact(pricing.stakePerPlayerCents))
                    KeyValueRow(label: "Pot", value: Fmt.moneyExact(pricing.potCents))
                    KeyValueRow(label: "Platform fee", value: "−" + Fmt.moneyExact(pricing.feeCents), tone: .warning)
                    Divider().overlay(Palette.border)
                    KeyValueRow(label: "Winner receives", value: Fmt.moneyExact(pricing.winnerPayoutCents), tone: .positive, emphasise: true)
                    KeyValueRow(label: "If you tie", value: Fmt.moneyExact(pricing.pushRefundPerPlayerCents) + " back each")
                }
            }
        }
    }

    private var submit: some View {
        VStack(spacing: 8) {
            ActionButton(
                title: kind == .direct ? "Send challenge" : "Post listing",
                busy: submitting,
                enabled: canSubmit
            ) { send() }

            Text("Open for 72 hours. Nothing is charged until both players fund the match.")
                .font(Typo.caption)
                .foregroundStyle(Palette.muted)
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity)
        }
    }

    // MARK: - Behaviour

    private func strokeSentence(_ assessment: Assessment) -> String {
        let receiver = assessment.strokeReceiverId
        let mine = receiver == session.playerId
        let who = mine ? "You receive" : "\(opponent?.displayName ?? "They") receive"
        return "\(who) \(Fmt.strokes(assessment.strokesGiven)) off the card."
    }

    private func refreshQuote() async {
        pricing = try? await session.api.quote(amountCents: stake)
    }

    private func refreshPreview() async {
        guard kind == .direct, let me = session.playerId, let them = opponent?.id else {
            preview = nil
            return
        }
        previewing = true
        defer { previewing = false }
        preview = try? await session.api.preview(playerAId: me, playerBId: them, format: format)
    }

    private func send() {
        guard let creatorId = session.playerId, let courseId else { return }
        submitting = true
        failure = nil

        Task {
            defer { submitting = false }
            do {
                _ = try await session.api.createChallenge(
                    creatorId: creatorId,
                    type: kind == .direct ? "direct" : "open",
                    opponentId: kind == .direct ? opponent?.id : nil,
                    courseId: courseId,
                    wagerAmountCents: stake,
                    format: format,
                    playByDate: hasDeadline ? Fmt.isoString(playBy) : nil,
                    bandWidth: kind == .open ? Int(bandWidth) : nil
                )
                await feed.refresh()
                dismiss()
            } catch let error as APIError {
                failure = error
            } catch {
                failure = APIError.transport(error.localizedDescription)
            }
        }
    }
}
