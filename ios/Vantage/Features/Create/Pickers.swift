import SwiftUI

// MARK: - Opponent

struct OpponentPicker: View {
    @Binding var selection: Player?

    @EnvironmentObject private var directory: DirectoryStore
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 8) {
                if let error = directory.error {
                    ErrorBanner(message: error.playerFacingMessage) { Task { await directory.load() } }
                }

                if directory.loading && directory.players.isEmpty {
                    LoadingBlock(label: "Loading players")
                } else if directory.players.isEmpty {
                    EmptyState(
                        symbol: "person.2.slash",
                        title: query.isEmpty ? "Nobody else here yet" : "No match for that name",
                        message: query.isEmpty ? "Players appear once they have an account on this service." : nil
                    )
                } else {
                    ForEach(directory.players) { player in
                        Button {
                            selection = player
                            dismiss()
                        } label: {
                            PlayerRow(player: player, chosen: player.id == selection?.id)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .padding(.horizontal, Metrics.pagePadding)
            .padding(.vertical, 12)
        }
        .background(Palette.ground)
        .navigationTitle("Opponent")
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $query, prompt: "Search by name")
        .onChange(of: query) { _, value in directory.search(value) }
        .task { await directory.load() }
    }
}

struct PlayerRow: View {
    let player: Player
    var chosen: Bool = false

    var body: some View {
        HStack(spacing: 12) {
            Avatar(name: player.displayName, size: 36)

            VStack(alignment: .leading, spacing: 2) {
                Text(player.displayName).font(Typo.callout).foregroundStyle(Palette.text)
                Text("\(Fmt.rating(player.rating)) · \(player.matchesPlayed) rated")
                    .font(Typo.caption).foregroundStyle(Palette.muted)
            }

            Spacer()

            if !player.isVerified {
                StatusPill(text: "unverified", tone: .warning)
            } else if chosen {
                Image(systemName: "checkmark.circle.fill").foregroundStyle(Palette.accent)
            }
        }
        .padding(.vertical, 10)
        .padding(.horizontal, 14)
        .background(Palette.surface, in: RoundedRectangle(cornerRadius: Metrics.chipRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Metrics.chipRadius, style: .continuous)
                .strokeBorder(chosen ? Palette.accent : Palette.border, lineWidth: 1)
        )
    }
}

// MARK: - Course

struct CoursePicker: View {
    @Binding var selection: String?

    @EnvironmentObject private var reference: ReferenceStore
    @Environment(\.dismiss) private var dismiss
    @State private var adding = false

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 8) {
                if let error = reference.error {
                    ErrorBanner(message: error.playerFacingMessage) { Task { await reference.refresh() } }
                }

                if reference.courses.isEmpty {
                    EmptyState(
                        symbol: "map",
                        title: "No courses yet",
                        message: "Add the course you are playing and everyone else can use it too."
                    )
                }

                ForEach(reference.courses) { course in
                    Button {
                        selection = course.id
                        dismiss()
                    } label: {
                        CourseRow(course: course, chosen: course.id == selection)
                    }
                    .buttonStyle(.plain)
                }

                Button { adding = true } label: {
                    DashedSlot {
                        Label("Add a course", systemImage: "plus")
                            .font(Typo.callout)
                            .foregroundStyle(Palette.accent)
                    }
                }
                .buttonStyle(.plain)
                .padding(.top, 4)
            }
            .padding(.horizontal, Metrics.pagePadding)
            .padding(.vertical, 12)
        }
        .background(Palette.ground)
        .navigationTitle("Course")
        .navigationBarTitleDisplayMode(.inline)
        .task { await reference.load() }
        .sheet(isPresented: $adding) {
            AddCourseView { created in selection = created.id }
        }
    }
}

struct CourseRow: View {
    let course: Course
    var chosen: Bool = false

    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(course.name).font(Typo.callout).foregroundStyle(Palette.text)
                Text(caption).font(Typo.caption).foregroundStyle(Palette.muted)
            }
            Spacer()
            if chosen { Image(systemName: "checkmark.circle.fill").foregroundStyle(Palette.accent) }
        }
        .padding(.vertical, 12)
        .padding(.horizontal, 14)
        .background(Palette.surface, in: RoundedRectangle(cornerRadius: Metrics.chipRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: Metrics.chipRadius, style: .continuous)
                .strokeBorder(chosen ? Palette.accent : Palette.border, lineWidth: 1)
        )
    }

    /*
     Difficulty is deliberately phrased as a state rather than a number until
     it is calibrated. The service needs ten rounds on a course before the
     adjustment applies at all, and showing "+0.3 strokes" from four rounds
     would read as a fact when it is still noise.
     */
    private var caption: String {
        let par = "Par \(course.totalPar)"
        guard course.calibrated else { return par + " · difficulty still settling" }
        let strokes = course.difficultyStrokes
        let rounded = (strokes * 10).rounded() / 10
        if rounded == 0 { return par + " · plays neutral" }
        return par + (rounded > 0 ? " · plays \(rounded) harder" : " · plays \(abs(rounded)) easier")
    }
}

// MARK: - Add course

struct AddCourseView: View {
    var onCreated: (Course) -> Void

    @EnvironmentObject private var reference: ReferenceStore
    @Environment(\.dismiss) private var dismiss

    @State private var name = ""
    @State private var par = 72
    @State private var working = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    if let error = reference.error { ErrorBanner(message: error.playerFacingMessage) }

                    Field(label: "Course name", text: $name, placeholder: "Ridgeline National")
                        .textInputAutocapitalization(.words)

                    SectionCard("Total par", trailing: "\(par)") {
                        Stepper(value: $par, in: 54...80) {
                            Text("\(par)").font(Typo.figure(18)).foregroundStyle(Palette.text)
                        }
                        .tint(Palette.accent)
                    }

                    Text("Difficulty is learned from the rounds played here, not entered. It takes ten before it counts toward anybody's rating.")
                        .font(Typo.caption)
                        .foregroundStyle(Palette.muted)

                    ActionButton(
                        title: "Add course",
                        busy: working,
                        enabled: name.trimmingCharacters(in: .whitespaces).count >= 3 && !working
                    ) {
                        working = true
                        Task {
                            defer { working = false }
                            if let created = await reference.addCourse(
                                name: name.trimmingCharacters(in: .whitespaces),
                                totalPar: par
                            ) {
                                onCreated(created)
                                dismiss()
                            }
                        }
                    }
                }
                .padding(Metrics.pagePadding)
            }
            .background(Palette.ground)
            .navigationTitle("New course")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }.foregroundStyle(Palette.muted)
                }
            }
        }
        .preferredColorScheme(.dark)
    }
}
