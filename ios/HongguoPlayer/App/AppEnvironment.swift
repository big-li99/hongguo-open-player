// SPDX-License-Identifier: GPL-3.0-only

import AVFoundation
import Foundation
import HongguoCore
import SwiftUI

struct PlaybackLaunchRequest: Identifiable, Equatable {
    let id = UUID()
    let seriesId: String
    let seriesTitle: String
    let cover: String
    let startEpisodeIndex: Int?
    let startPositionSec: Double?

    static func == (lhs: PlaybackLaunchRequest, rhs: PlaybackLaunchRequest) -> Bool {
        lhs.id == rhs.id
    }
}

@MainActor
final class AppEnvironment: ObservableObject {
    let service: HongguoService

    @Published var preferences: PlayerPreferences = PlayerPreferences()
    @Published var history: [WatchProgressRecord] = []
    @Published var favorites: [FavoriteRecord] = []
    @Published var searchHistory: [String] = []
    @Published var activePlaybackRequest: PlaybackLaunchRequest?
    @Published var accountStatus: AccountStatus = AccountStatus(loggedIn: false, user: nil, expiresAtMs: 0, expired: false, notice: "")
    @Published var syncStatus: ProgressSyncStatus = ProgressSyncStatus()
    @Published var showLoginSheet: Bool = false

    private var didBootstrap = false

    init(service: HongguoService = HongguoService()) {
        self.service = service
    }

    var preferredColorScheme: ColorScheme? {
        preferences.themeMode == "system" ? nil : .dark
    }

    func bootstrap() async {
        guard !didBootstrap else { return }
        didBootstrap = true
        configureAudioSession()
        await refreshUserData()
        await refreshAccountAndSyncStatus()
        do {
            try await service.ensureMediaServerRunning()
        } catch {
            CoreLogger.shared.error("App", "启动本地媒体桥失败: \(error.localizedDescription)")
        }
        if accountStatus.loggedIn {
            Task {
                _ = await self.syncNow(mode: "auto")
            }
        }
    }

    func refreshAccountAndSyncStatus() async {
        accountStatus = await service.account.status()
        syncStatus = await service.progressSync.status()
    }

    @discardableResult
    func syncNow(mode: String = "auto") async -> ProgressSyncOutcome {
        syncStatus = await service.progressSync.status()
        let outcome = await service.progressSync.syncBidirectional(mode: mode)
        await refreshUserData()
        await refreshAccountAndSyncStatus()
        return outcome
    }

    func syncForHistoryView() async {
        guard accountStatus.loggedIn else { return }
        _ = await service.progressSync.syncForHistoryView()
        await refreshUserData()
        await refreshAccountAndSyncStatus()
    }

    func logoutAccount() async {
        await service.account.logout()
        await service.progressSync.onLogout()
        await refreshAccountAndSyncStatus()
    }

    func configureAudioSession() {
        #if os(iOS)
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .moviePlayback, options: [])
            try session.setActive(true)
        } catch {
            CoreLogger.shared.warn("AudioSession", "配置音频会话失败: \(error.localizedDescription)")
        }
        #endif
    }

    func refreshUserData() async {
        let snap = await service.userStore.snapshot()
        preferences = snap.preferences
        history = snap.history.values.sorted { $0.updated_at > $1.updated_at }
        favorites = snap.favorites.values.sorted { $0.updated_at > $1.updated_at }
        searchHistory = snap.searchHistory
    }

    func openDrama(
        seriesId: String,
        title: String,
        cover: String,
        episodeIndex: Int? = nil,
        positionSec: Double? = nil
    ) {
        activePlaybackRequest = PlaybackLaunchRequest(
            seriesId: seriesId,
            seriesTitle: title,
            cover: cover,
            startEpisodeIndex: episodeIndex,
            startPositionSec: positionSec
        )
    }

    func isFavorite(_ seriesId: String) -> Bool {
        favorites.contains { $0.series_id == seriesId }
    }

    func toggleFavorite(seriesId: String, title: String, cover: String) async {
        do {
            _ = try await service.userStore.toggleFavorite(seriesId: seriesId, seriesTitle: title, cover: cover)
            await refreshUserData()
        } catch {
            CoreLogger.shared.warn("UserStore", "切换收藏失败: \(error.localizedDescription)")
        }
    }

    func removeHistoryItem(_ seriesId: String) async {
        do {
            try await service.userStore.removeHistoryItem(seriesId)
            await refreshUserData()
        } catch {
            CoreLogger.shared.warn("UserStore", "删除历史记录失败: \(error.localizedDescription)")
        }
    }

    func clearHistory() async {
        do {
            try await service.userStore.clearHistory()
            await refreshUserData()
        } catch {
            CoreLogger.shared.warn("UserStore", "清空历史记录失败: \(error.localizedDescription)")
        }
    }

    func addSearchHistory(_ keyword: String) async {
        do {
            try await service.userStore.addSearchHistory(keyword)
            searchHistory = await service.userStore.searchHistory()
        } catch {
            CoreLogger.shared.warn("UserStore", "保存搜索历史失败: \(error.localizedDescription)")
        }
    }

    func removeSearchHistory(_ keyword: String) async {
        do {
            try await service.userStore.removeSearchHistory(keyword)
            searchHistory = await service.userStore.searchHistory()
        } catch {
            CoreLogger.shared.warn("UserStore", "删除搜索历史失败: \(error.localizedDescription)")
        }
    }

    func clearSearchHistory() async {
        do {
            try await service.userStore.clearSearchHistory()
            searchHistory = []
        } catch {
            CoreLogger.shared.warn("UserStore", "清空搜索历史失败: \(error.localizedDescription)")
        }
    }

    func updatePreferences(_ mutate: (inout PlayerPreferences) -> Void) {
        var next = preferences
        mutate(&next)
        preferences = next
        let snapshot = next
        Task {
            do {
                try await service.userStore.updatePreferences { prefs in
                    prefs = snapshot
                }
            } catch {
                CoreLogger.shared.warn("UserStore", "保存偏好设置失败: \(error.localizedDescription)")
            }
        }
    }
}
