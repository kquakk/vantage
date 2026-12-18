import SwiftUI

struct CoursesView: View {
    @EnvironmentObject private var reference: ReferenceStore
    @State private var adding = false

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: Metrics.rowGap) {
                    if let error = reference.error {
                        ErrorBanner(message: error.playerFacingMessage) { Task { await reference.refresh() } }
                    }

                    SectionCard("How difficulty works") {
                        Text("Nobody rates a course here. The service learns how a course plays from the rounds posted on it, and only applies the adjustment once ten rounds are in. Until then a course counts as neutral.")
                            .font(Typo.body)
                            .foregroundStyle(Palette.muted)
                    }

                    if reference.loading && reference.courses.isEmpty {
                        LoadingBlock(label: "Loading courses")
                    } else if reference.courses.isEmpty {
                        EmptyState(
                            symbol: "map",
                            title: "No courses yet",
                            message: "Add the one you play and it becomes available to everybody."
                        )
                    } else {
                        ForEach(reference.courses) { course in
                            CourseDetailCard(course: course)
                        }
                    }
                }
                .padding(.horizontal, Metrics.pagePadding)
                .padding(.bottom, 28)
            }
            .refreshable { await reference.refresh() }
            .background(Palette.ground)
            .navigationTitle("Courses")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { adding = true } label: {
                        Image(systemName: "plus.circle.fill").font(.system(size: 19))
                    }
                    .tint(Palette.accent)
                }
            }
            .task { await reference.load() }
            .sheet(isPresented: $adding) { AddCourseView { _ in } }
        }
    }
}

struct CourseDetailCard: View {
    let course: Course

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(course.name).font(Typo.heading).foregroundStyle(Palette.text)
                    Text("Par \(course.totalPar)").font(Typo.caption).foregroundStyle(Palette.muted)
                }
                Spacer()
                StatusPill(
                    text: course.calibrated ? "calibrated" : "settling",
                    tone: course.calibrated ? .positive : .neutral
                )
            }

            HStack(spacing: 16) {
                Metric(label: "Plays", value: playsLabel, tone: course.calibrated ? .positive : .neutral)
                Metric(label: "Confidence", value: Fmt.percent(min(course.difficultyConfidence, 1)))
                Metric(label: "Added", value: Fmt.shortDay(course.createdAt))
            }

            ProgressView(value: min(course.difficultyConfidence, 1))
                .tint(Palette.accent)
                .background(Palette.surfaceRaised)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .cardSurface()
    }

    private var playsLabel: String {
        guard course.calibrated else { return "Neutral" }
        let rounded = (course.difficultyStrokes * 10).rounded() / 10
        if rounded == 0 { return "Neutral" }
        return rounded > 0 ? "+\(rounded)" : "\(rounded)"
    }
}
