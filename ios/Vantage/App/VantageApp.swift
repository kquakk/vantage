import SwiftUI

@main
struct VantageApp: App {
    @StateObject private var session = Session()

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(session)
                .vantageBackground()
                .task { await session.bootstrap() }
        }
    }
}
