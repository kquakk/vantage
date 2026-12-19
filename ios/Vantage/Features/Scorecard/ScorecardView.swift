import SwiftUI
import UIKit
import PhotosUI

/*
 Posting a card.

 Two numbers and a photograph, and all three are load-bearing. The player's
 own total is the number of record; the figure they attest for their opponent
 is what corroborates it, and a contradiction between the two accounts sends
 the match to review rather than settling it. The photo is the evidence an
 operator reviews when that happens, which is why the service refuses a
 submission without one.

 The hole grid is optional. When it is filled, the service checks that it sums
 to the stated total — so it is a second chance to catch a transcription slip
 before the number becomes final, not a different way of reporting.
 */
struct ScorecardView: View {
    let match: Match
    var onSubmitted: (Match) -> Void

    @EnvironmentObject private var session: Session
    @EnvironmentObject private var reference: ReferenceStore
    @EnvironmentObject private var directory: DirectoryStore
    @Environment(\.dismiss) private var dismiss

    @State private var mode: Mode = .total
    @State private var holes: [Int] = Array(repeating: 0, count: 18)
    @State private var grossText = ""
    @State private var opponentText = ""

    @State private var photoItem: PhotosPickerItem?
    @State private var photoPreview: UIImage?
    @State private var uploadedPath: String?
    @State private var uploading = false

    @State private var submitting = false
    @State private var failure: APIError?
    @State private var confirming = false

    enum Mode: String, CaseIterable, Identifiable {
        case total = "Totals only"
        case holes = "Hole by hole"
        var id: String { rawValue }
    }

    private var viewer: MatchView { MatchView(match: match, viewerId: session.playerId ?? "") }
    private var opponentName: String { directory.name(for: viewer.opponentId) }
    private var par: Int { reference.course(match.courseId)?.totalPar ?? 72 }

    private var holeSum: Int { holes.reduce(0, +) }
    private var gross: Int? { mode == .holes ? holeSum : Int(grossText) }
    private var opponentGross: Int? { Int(opponentText) }

    /// Mirrors `validateSubmission` in src/scoring.js. Checked here so a
    /// player sees the problem before the request, not as a 400 afterwards.
    private var problem: String? {
        guard let gross else { return "Enter your total." }
        guard (50...200).contains(gross) else { return "A total of \(gross) is outside the range the service accepts (50–200)." }
        guard let opponentGross else { return "Enter what \(opponentName) shot." }
        guard (50...200).contains(opponentGross) else { return "Their total of \(opponentGross) is outside the accepted range." }
        if mode == .holes && holes.contains(where: { $0 < 1 }) { return "Every hole needs a score." }
        if uploadedPath == nil { return "Attach a photo of the signed card." }
        return nil
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: Metrics.rowGap) {
                    if let failure { ErrorBanner(message: failure.playerFacingMessage) }

                    modeSection
                    if mode == .holes { holeSection } else { totalSection }
                    attestSection
                    photoSection
                    summarySection
                    submitSection
                }
                .padding(Metrics.pagePadding)
                .padding(.bottom, 24)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(Palette.ground)
            .navigationTitle("Post your card")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }.foregroundStyle(Palette.muted)
                }
            }
            .confirmationDialog(
                "Post this card?",
                isPresented: $confirming,
                titleVisibility: .visible
            ) {
                Button(confirmTitle) { submit() }
                Button("Go back", role: .cancel) { }
            } message: {
                Text("If \(opponentName) posts the same two numbers the match settles immediately and the result is final. You cannot edit a card once it is in.")
            }
        }
        .preferredColorScheme(.dark)
        .onChange(of: photoItem) { _, item in Task { await attach(item) } }
    }

    // MARK: - Sections

    private var modeSection: some View {
        Picker("", selection: $mode) {
            ForEach(Mode.allCases) { Text($0.rawValue).tag($0) }
        }
        .pickerStyle(.segmented)
    }

    private var totalSection: some View {
        SectionCard("Your gross total", trailing: "Par \(par)") {
            VStack(alignment: .leading, spacing: 8) {
                TextField("82", text: $grossText)
                    .keyboardType(.numberPad)
                    .font(Typo.display(32))
                    .foregroundStyle(Palette.text)
                if let gross, (50...200).contains(gross) {
                    Text("\(Fmt.signed(gross - par)) to par")
                        .font(Typo.caption).foregroundStyle(Palette.muted)
                }
            }
        }
    }

    private var holeSection: some View {
        SectionCard("Hole by hole", trailing: holeSum > 0 ? "Total \(holeSum)" : nil) {
            VStack(spacing: 10) {
                LazyVGrid(columns: Self.holeColumns, spacing: 8) {
                    ForEach(0..<18, id: \.self) { index in
                        HoleCell(number: index + 1, score: $holes[index])
                    }
                }
                if holeSum > 0 {
                    HStack {
                        Text("Sum").font(Typo.callout).foregroundStyle(Palette.muted)
                        Spacer()
                        Text("\(holeSum)").font(Typo.figure(18)).foregroundStyle(Palette.text)
                        Text("(\(Fmt.signed(holeSum - par)))").font(Typo.caption).foregroundStyle(Palette.muted)
                    }
                }
            }
        }
    }

    private var attestSection: some View {
        SectionCard("What \(opponentName) shot") {
            VStack(alignment: .leading, spacing: 8) {
                TextField("85", text: $opponentText)
                    .keyboardType(.numberPad)
                    .font(Typo.display(32))
                    .foregroundStyle(Palette.text)
                Text("Their gross, as you saw it. This is the check on their own report — if the two disagree the match goes to review instead of settling.")
                    .font(Typo.caption).foregroundStyle(Palette.muted)
            }
        }
    }

    private var photoSection: some View {
        SectionCard("Signed card") {
            VStack(spacing: 10) {
                if let photoPreview {
                    Image(uiImage: photoPreview)
                        .resizable()
                        .scaledToFill()
                        .frame(height: 160)
                        .clipShape(RoundedRectangle(cornerRadius: Metrics.chipRadius, style: .continuous))
                        .overlay(alignment: .topTrailing) {
                            if uploadedPath != nil {
                                Image(systemName: "checkmark.circle.fill")
                                    .foregroundStyle(Palette.accent)
                                    .padding(8)
                            }
                        }
                }

                PhotosPicker(selection: $photoItem, matching: .images, photoLibrary: .shared()) {
                    DashedSlot {
                        HStack(spacing: 8) {
                            if uploading {
                                ProgressView().tint(Palette.muted)
                                Text("Uploading…").font(Typo.callout).foregroundStyle(Palette.muted)
                            } else {
                                Image(systemName: photoPreview == nil ? "camera" : "arrow.triangle.2.circlepath")
                                Text(photoPreview == nil ? "Attach a photo" : "Choose a different photo")
                                    .font(Typo.callout)
                            }
                        }
                        .foregroundStyle(Palette.accent)
                    }
                }
                .disabled(uploading)

                Text("Photograph the card both of you signed. It is what an operator looks at if the two reports disagree.")
                    .font(Typo.caption).foregroundStyle(Palette.muted)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    private var summarySection: some View {
        SectionCard("How it would score") {
            VStack(spacing: 9) {
                KeyValueRow(label: "Your gross", value: gross.map { "\($0)" } ?? "—")
                if viewer.myStrokesReceived > 0 {
                    KeyValueRow(label: "Strokes you receive", value: "−\(viewer.myStrokesReceived)", tone: .positive)
                }
                KeyValueRow(label: "Your net", value: netMine.map { "\($0)" } ?? "—", emphasise: true)
                Divider().overlay(Palette.border)
                KeyValueRow(label: "Their gross (attested)", value: opponentGross.map { "\($0)" } ?? "—")
                if viewer.theirStrokesReceived > 0 {
                    KeyValueRow(label: "Strokes they receive", value: "−\(viewer.theirStrokesReceived)")
                }
                KeyValueRow(label: "Their net", value: netTheirs.map { "\($0)" } ?? "—", emphasise: true)

                if let outcome = projected {
                    Divider().overlay(Palette.border)
                    KeyValueRow(label: "On these numbers", value: outcome.text, tone: outcome.tone, emphasise: true)
                }
            }
        }
    }

    private var submitSection: some View {
        VStack(spacing: 8) {
            if let problem {
                Text(problem)
                    .font(Typo.caption)
                    .foregroundStyle(Palette.amberText)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            ActionButton(title: "Post card", busy: submitting, enabled: problem == nil) {
                confirming = true
            }
        }
    }

    // MARK: - Derived

    private var netMine: Int? { gross.map { $0 - viewer.myStrokesReceived } }
    private var netTheirs: Int? { opponentGross.map { $0 - viewer.theirStrokesReceived } }

    /// Net decides the match, and net is gross minus the strokes frozen at
    /// acceptance — the same arithmetic `computeResult` does server-side.
    private var projected: (text: String, tone: Tone)? {
        guard let mine = netMine, let theirs = netTheirs else { return nil }
        if mine == theirs { return ("A push — stakes returned", .neutral) }
        return mine < theirs
            ? ("You win \(Fmt.money(match.pricing.winnerPayoutCents))", .positive)
            : ("You lose your stake", .danger)
    }

    private static let holeColumns = Array(repeating: GridItem(.flexible(), spacing: 8), count: 6)

    // MARK: - Behaviour

    /*
     Re-encoded rather than sent as picked. A modern phone photo is several
     megabytes and the service caps a scorecard upload at 700 KB, so an
     untouched original would simply be refused. Stepping the quality down
     keeps a legible card without needing the player to know any of that.
     */
    private func attach(_ item: PhotosPickerItem?) async {
        guard let item else { return }
        uploading = true
        uploadedPath = nil
        failure = nil
        defer { uploading = false }

        guard let data = try? await item.loadTransferable(type: Data.self),
              let image = UIImage(data: data) else {
            failure = APIError.transport("That image could not be read.")
            return
        }

        photoPreview = image
        guard let jpeg = Self.compress(image) else {
            failure = APIError.transport("That image could not be prepared for upload.")
            return
        }

        do {
            uploadedPath = try await session.api.uploadScorecardPhoto(jpeg).url
        } catch let error as APIError {
            failure = error
        } catch {
            failure = APIError.transport(error.localizedDescription)
        }
    }

    private static func compress(_ image: UIImage) -> Data? {
        let maxEdge: CGFloat = 1600
        let scale = min(1, maxEdge / max(image.size.width, image.size.height))
        let target = CGSize(width: image.size.width * scale, height: image.size.height * scale)

        let renderer = UIGraphicsImageRenderer(size: target)
        let resized = renderer.image { _ in image.draw(in: CGRect(origin: .zero, size: target)) }

        let qualities: [CGFloat] = [0.7, 0.5, 0.35, 0.22]
        for quality in qualities {
            if let data = resized.jpegData(compressionQuality: quality), data.count <= 650_000 {
                return data
            }
        }
        return resized.jpegData(compressionQuality: 0.15)
    }

    /// Hoisted out of the dialog: two optional-map closures inside a
    /// LocalizedStringKey interpolation inside a result builder is the
    /// shape that blows up the type-checker.
    private var confirmTitle: String {
        let mine = gross.map { "\($0)" } ?? "—"
        let theirs = opponentGross.map { "\($0)" } ?? "—"
        return "Post \(mine) and attest \(theirs)"
    }

    private func submit() {
        guard let playerId = session.playerId,
              let gross,
              let opponentGross,
              let photoUrl = uploadedPath
        else { return }

        submitting = true
        Task {
            defer { submitting = false }
            do {
                let updated = try await session.api.submitScorecard(
                    matchId: match.id,
                    playerId: playerId,
                    grossTotal: gross,
                    opponentGrossTotal: opponentGross,
                    holes: mode == .holes ? holes : nil,
                    photoUrl: photoUrl
                )
                onSubmitted(updated)
                dismiss()
            } catch let error as APIError {
                failure = error
            } catch {
                failure = APIError.transport(error.localizedDescription)
            }
        }
    }
}

// MARK: - Hole cell

struct HoleCell: View {
    let number: Int
    @Binding var score: Int

    var body: some View {
        VStack(spacing: 3) {
            Text("\(number)")
                .font(.system(size: 9, weight: .semibold))
                .foregroundStyle(Palette.muted)
            TextField("–", text: binding)
                .keyboardType(.numberPad)
                .multilineTextAlignment(.center)
                .font(Typo.figure(16))
                .foregroundStyle(Palette.text)
                .frame(height: 30)
        }
        .padding(.vertical, 5)
        .background(Palette.surfaceRaised, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .strokeBorder(score > 0 ? Palette.border : Palette.dashed, lineWidth: 1)
        )
    }

    /// Kept as text so an empty cell stays empty instead of showing a zero
    /// the player then has to clear. Anything above 15 on one hole is a typo
    /// rather than a round, so it is refused at the keystroke.
    private var binding: Binding<String> {
        Binding(
            get: { score == 0 ? "" : "\(score)" },
            set: { raw in
                let digits = raw.filter { $0.isNumber }
                score = min(Int(digits) ?? 0, 15)
            }
        )
    }
}
