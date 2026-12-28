// SPDX-License-Identifier: GPL-3.0-only

import HongguoCore
import SwiftUI

@main
struct HongguoPlayerApp: App {
    @StateObject private var env = AppEnvironment()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootTabView()
                .environmentObject(env)
                .preferredColorScheme(env.preferredColorScheme)
                .tint(Theme.accent)
                .task {
                    await env.bootstrap()
                }
                .onChange(of: scenePhase) { newPhase in
                    if newPhase == .active {
                        env.configureAudioSession()
                        Task {
                            await env.service.handleEnterForeground()
                        }
                    } else if newPhase == .background {
                        Task {
                            await env.service.progressSync.flushPending()
                        }
                    }
                }
                .sheet(isPresented: $env.showLoginSheet) {
                    AccountLoginSheet()
                        .environmentObject(env)
                }
                .fullScreenCover(item: $env.activePlaybackRequest) { request in
                    ImmersivePlayerView(request: request)
                        .environmentObject(env)
                        .preferredColorScheme(.dark)
                }
        }
    }
}
