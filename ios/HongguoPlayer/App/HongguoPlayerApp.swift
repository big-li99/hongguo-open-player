// SPDX-License-Identifier: GPL-3.0-only

import HongguoCore
import SwiftUI
#if os(iOS)
import UIKit

final class AppDelegate: NSObject, UIApplicationDelegate {
    func application(
        _ application: UIApplication,
        supportedInterfaceOrientationsFor window: UIWindow?
    ) -> UIInterfaceOrientationMask {
        OrientationManager.shared.supportedInterfaceOrientations
    }
}
#endif

@main
struct HongguoPlayerApp: App {
    #if os(iOS)
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    #endif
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
