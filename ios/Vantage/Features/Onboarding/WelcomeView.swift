import SwiftUI

struct WelcomeView: View {
    @EnvironmentObject private var session: Session
    @State private var showRegister = false
    @State private var showServer = false

    var body: some View {
        VStack(spacing: 0) {
            Spacer()

            VStack(spacing: 14) {
                Wordmark(size: 40)
                Text("Head-to-head golf, for money,\nwith the handicap worked out for you.")
                    .font(Typo.body)
                    .foregroundStyle(Palette.muted)
                    .multilineTextAlignment(.center)
                    .lineSpacing(3)
            }

            Spacer()

            VStack(alignment: .leading, spacing: 16) {
                Pitch(symbol: "scalemass", title: "Strokes, not guesswork",
                      detail: "Your rating sets the strokes. 100 points is one shot.")
                Pitch(symbol: "lock.shield", title: "Both stakes held",
                      detail: "Nothing moves until two cards agree.")
                Pitch(symbol: "eye", title: "Two accounts of every round",
                      detail: "You post your score and theirs. Disagreement goes to review.")
            }
            .padding(.horizontal, 4)

            Spacer()

            VStack(spacing: 12) {
                ActionButton(title: "Create an account", busy: session.busy) { showRegister = true }

                Button {
                    showServer = true
                } label: {
                    Text(serverLabel)
                }
                .buttonStyle(SecondaryButtonStyle())
            }

            Text(PaymentSimulator.disclaimer)
                .font(Typo.caption)
                .foregroundStyle(Palette.muted)
                .multilineTextAlignment(.center)
                .padding(.top, 14)
        }
        .padding(.horizontal, Metrics.pagePadding)
        .padding(.bottom, 24)
        .sheet(isPresented: $showRegister) { RegisterView() }
        .sheet(isPresented: $showServer) { ServerView() }
        .overlay(alignment: .top) {
            if let banner = session.banner {
                ErrorBanner(message: banner.playerFacingMessage)
                    .padding(.horizontal, Metrics.pagePadding)
                    .onTapGesture { session.banner = nil }
            }
        }
    }

    private var serverLabel: String {
        guard let host = URL(string: session.baseURLString)?.host else { return "Choose a server" }
        return "Server: \(host)"
    }
}

private struct Pitch: View {
    let symbol: String
    let title: String
    let detail: String

    var body: some View {
        HStack(alignment: .top, spacing: 14) {
            Image(systemName: symbol)
                .font(.system(size: 16, weight: .medium))
                .foregroundStyle(Palette.accent)
                .frame(width: 24)
            VStack(alignment: .leading, spacing: 3) {
                Text(title).font(Typo.heading).foregroundStyle(Palette.text)
                Text(detail).font(Typo.body).foregroundStyle(Palette.muted)
            }
        }
    }
}

// MARK: - Register

struct RegisterView: View {
    @EnvironmentObject private var session: Session
    @Environment(\.dismiss) private var dismiss

    @State private var displayName = ""
    @State private var email = ""

    private var canSubmit: Bool {
        displayName.trimmingCharacters(in: .whitespaces).count >= 2 && !session.busy
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    Text("Your name is what opponents see on a challenge. Pick the one you would write on a card.")
                        .font(Typo.body)
                        .foregroundStyle(Palette.muted)

                    Field(label: "Display name", text: $displayName, placeholder: "Ada Whitfield")
                        .textInputAutocapitalization(.words)

                    Field(label: "Email (optional)", text: $email, placeholder: "you@example.com")
                        .keyboardType(.emailAddress)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()

                    /*
                     Said plainly up front rather than buried, because it is
                     genuinely unusual and genuinely consequential: this build
                     has no password and no recovery, so the credential on this
                     phone is the only way back into the account.
                     */
                    SectionCard("How sign-in works") {
                        Text("This build has no password. Your account lives in this phone's keychain. If you delete the app or lose the device, an operator has to restore access for you.")
                            .font(Typo.body)
                            .foregroundStyle(Palette.muted)
                    }

                    ActionButton(title: "Create account", busy: session.busy, enabled: canSubmit) {
                        Task {
                            if await session.register(
                                displayName: displayName.trimmingCharacters(in: .whitespaces),
                                email: email.trimmingCharacters(in: .whitespaces)
                            ) {
                                dismiss()
                            }
                        }
                    }
                }
                .padding(Metrics.pagePadding)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(Palette.ground)
            .navigationTitle("New account")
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

// MARK: - Server

struct ServerView: View {
    @EnvironmentObject private var session: Session
    @Environment(\.dismiss) private var dismiss

    @State private var value = ""
    @State private var invalid = false
    @State private var probe: String?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    Text("Which Vantage service this app talks to. Change it to point at a local run or a staging deploy.")
                        .font(Typo.body)
                        .foregroundStyle(Palette.muted)

                    Field(label: "Base URL", text: $value, placeholder: "https://example.up.railway.app")
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()

                    if invalid {
                        ErrorBanner(message: "That is not a URL this app can use. It needs a scheme and a host.")
                    }

                    if let probe {
                        Text(probe).font(Typo.callout).foregroundStyle(Palette.muted)
                    }

                    ActionButton(title: "Use this server") {
                        if session.applyServer(value) {
                            invalid = false
                            Task { await checkHealth() }
                        } else {
                            invalid = true
                        }
                    }

                    Button("Reset to the default") {
                        _ = session.applyServer(VantageAPI.defaultBaseURL.absoluteString)
                        value = session.baseURLString
                        invalid = false
                    }
                    .buttonStyle(SecondaryButtonStyle())
                }
                .padding(Metrics.pagePadding)
            }
            .background(Palette.ground)
            .navigationTitle("Server")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }.foregroundStyle(Palette.accent)
                }
            }
        }
        .preferredColorScheme(.dark)
        .onAppear { value = session.baseURLString }
    }

    private func checkHealth() async {
        probe = "Checking…"
        do {
            let health = try await session.api.health()
            let tiers = health.tiers.map { Fmt.money($0) }.joined(separator: " · ")
            probe = "Reachable. Stakes offered: \(tiers)"
        } catch {
            probe = "Could not reach that host."
        }
    }
}

// MARK: - Shared field

struct Field: View {
    let label: String
    @Binding var text: String
    var placeholder: String = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            Text(label).sectionLabel()
            TextField(placeholder, text: $text)
                .font(Typo.body)
                .foregroundStyle(Palette.text)
                .padding(.horizontal, 14)
                .padding(.vertical, 13)
                .background(Palette.surface, in: RoundedRectangle(cornerRadius: Metrics.controlRadius, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: Metrics.controlRadius, style: .continuous)
                        .strokeBorder(Palette.border, lineWidth: 1)
                )
        }
    }
}
