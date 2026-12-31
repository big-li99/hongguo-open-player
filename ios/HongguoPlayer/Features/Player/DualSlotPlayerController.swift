// SPDX-License-Identifier: GPL-3.0-only

import AVFoundation
import Combine
import Foundation
import HongguoCore
import SwiftUI

@MainActor
final class DualSlotPlayerController: ObservableObject {
    let slotA = AVPlayer()
    let slotB = AVPlayer()

    @Published var activeSlot: Int = 0
    @Published var seriesDetail: SeriesDetail?
    @Published var relatedSeasons: [RelatedSeason] = []
    @Published var currentEpisodeIndex: Int = 0
    @Published var currentStream: PreparedStream?

    @Published var isLoadingDetail: Bool = false
    @Published var isLoadingEpisode: Bool = false
    @Published var errorMessage: String?
    @Published var isByteVC2Error: Bool = false

    @Published var isPlaying: Bool = false
    @Published var isBuffering: Bool = false
    @Published var currentTime: Double = 0
    @Published var duration: Double = 0

    @Published var playbackRate: Float = 1.0
    @Published var isLongPressBoostActive: Bool = false
    @Published var fitMode: String = "cover"
    @Published var landscapeFitModeOverride: String?
    @Published var videoAspectMetrics: VideoAspectMetrics?
    @Published var isLandscapeVideo: Bool = false
    @Published var autoNextEpisode: Bool = true

    @Published var danmakuItems: [DanmakuItem] = []
    @Published var danmakuRevision: Int = 0
    @Published var watchedIndexes: Set<Int> = []
    @Published var toastMessage: String?

    var activePlayer: AVPlayer { activeSlot == 0 ? slotA : slotB }
    var standbyPlayer: AVPlayer { activeSlot == 0 ? slotB : slotA }

    var effectiveFitMode: String {
        if isLandscapeVideo {
            return landscapeFitModeOverride ?? "contain"
        }
        return fitMode
    }

    var videoAspectRatio: Double {
        videoAspectMetrics?.aspectRatio ?? (16.0 / 9.0)
    }

    var currentEpisode: EpisodeItem? {
        guard let detail = seriesDetail,
              currentEpisodeIndex >= 0,
              currentEpisodeIndex < detail.episodes.count else { return nil }
        return detail.episodes[currentEpisodeIndex]
    }

    var effectiveRate: Float {
        isLongPressBoostActive ? 2.0 : playbackRate
    }

    private weak var env: AppEnvironment?
    private var loadTask: Task<Void, Never>?
    private var episodeTask: Task<Void, Never>?
    private var standbyPreloadTask: Task<Void, Never>?
    private var foregroundRecoveryTask: Task<Void, Never>?
    private var autoRetryTask: Task<Void, Never>?
    private var danmakuTask: Task<Void, Never>?
    private var seasonsTask: Task<Void, Never>?
    private var toastTask: Task<Void, Never>?

    private var standbyPreparedVid: String?
    private var standbyPreparedStream: PreparedStream?

    private var timeObserverToken: Any?
    private weak var timeObserverPlayer: AVPlayer?
    private var endObserver: NSObjectProtocol?
    private var failedToEndObserver: NSObjectProtocol?
    private var statusObservation: NSKeyValueObservation?
    private var timeControlObservation: NSKeyValueObservation?
    private var presentationSizeObservation: NSKeyValueObservation?

    private var backgroundedAt: Date?
    private var autoRetryState = PlaybackAutoRetryState()
    private var handledFailedItemId: ObjectIdentifier?
    private var isSilentForegroundRebuilding: Bool = false
    private var shouldResumeAfterSilentRebuild: Bool = false

    private var lastSavedPositionSec: Double = -10
    private var lastSavedAt: Date = .distantPast
    private var isTornDown: Bool = false

    init() {
        slotA.automaticallyWaitsToMinimizeStalling = true
        slotB.automaticallyWaitsToMinimizeStalling = true
    }

    // MARK: - Lifecycle

    func start(request: PlaybackLaunchRequest, env: AppEnvironment) {
        self.env = env
        syncPreferences(from: env.preferences)
        loadSeries(
            seriesId: request.seriesId,
            fallbackTitle: request.seriesTitle,
            fallbackCover: request.cover,
            requestedEpisodeIndex: request.startEpisodeIndex,
            requestedPositionSec: request.startPositionSec
        )
    }

    func syncPreferences(from prefs: PlayerPreferences) {
        if let rateStr = prefs.playbackRate, let r = Float(rateStr), r >= 0.5 && r <= 3.0 {
            playbackRate = r
        }
        fitMode = prefs.fitMode ?? "cover"
        autoNextEpisode = prefs.autoNextEpisode ?? true
        if isPlaying {
            activePlayer.rate = effectiveRate
        }
    }

    func teardown() {
        isTornDown = true
        persistProgressNow(force: true)
        if let env {
            Task {
                await env.service.progressSync.flushPending()
            }
        }
        loadTask?.cancel()
        episodeTask?.cancel()
        standbyPreloadTask?.cancel()
        foregroundRecoveryTask?.cancel()
        autoRetryTask?.cancel()
        danmakuTask?.cancel()
        seasonsTask?.cancel()
        toastTask?.cancel()
        backgroundedAt = nil
        isSilentForegroundRebuilding = false
        shouldResumeAfterSilentRebuild = false
        handledFailedItemId = nil
        autoRetryState.reset()
        detachActiveObservers()
        slotA.pause()
        slotB.pause()
        slotA.replaceCurrentItem(with: nil)
        slotB.replaceCurrentItem(with: nil)
        standbyPreparedVid = nil
        standbyPreparedStream = nil
    }

    func handleEnterBackground() {
        guard !isTornDown else { return }
        if backgroundedAt == nil {
            backgroundedAt = Date()
        }
        foregroundRecoveryTask?.cancel()
        autoRetryTask?.cancel()
        isSilentForegroundRebuilding = false
        shouldResumeAfterSilentRebuild = false
        activePlayer.pause()
        standbyPlayer.pause()
        isPlaying = false
        persistProgressNow(force: true)
    }

    func handleEnterForeground() {
        guard !isTornDown, let env else { return }
        guard let bgAt = backgroundedAt else { return }
        backgroundedAt = nil
        let backgroundDuration = max(0, Date().timeIntervalSince(bgAt))

        foregroundRecoveryTask?.cancel()
        foregroundRecoveryTask = Task {
            let serverResult = await env.service.handleEnterForeground()
            guard !Task.isCancelled, !self.isTornDown else { return }

            let decision = ForegroundRecoveryPolicy.decide(
                ForegroundRecoveryContext(
                    backgroundDuration: backgroundDuration,
                    serverRestarted: serverResult.restarted,
                    portChanged: serverResult.portChanged,
                    currentServerPort: serverResult.port,
                    activeStreamPort: self.currentStream?.localURL.port,
                    activeItemFailed: self.activePlayer.currentItem?.status == .failed || self.activePlayer.error != nil,
                    hasVisibleError: self.errorMessage != nil && !self.isByteVC2Error,
                    standbyStreamPort: self.standbyPreparedStream?.localURL.port,
                    standbyItemFailed: self.standbyPlayer.currentItem?.status == .failed,
                    hasActiveEpisode: self.currentEpisode != nil && self.seriesDetail != nil
                )
            )

            if decision.rebuildActiveItem {
                await self.silentlyRebuildActiveEpisodeForForeground(forceRefresh: decision.forceRefreshSource)
            } else if decision.refreshStandbyPreload {
                self.clearStandby()
                self.preloadNextEpisode()
            }
        }
    }

    /// Rebuilds the active episode channel silently after returning from background,
    /// seeking back to the saved frame while staying paused (unless the user taps Play in the meantime).
    private func silentlyRebuildActiveEpisodeForForeground(forceRefresh: Bool) async {
        guard let env, let detail = seriesDetail, let ep = currentEpisode else { return }
        let targetIndex = currentEpisodeIndex
        let targetVid = ep.vid
        let nextVids = collectFollowingVids(from: targetIndex, in: detail.episodes)

        episodeTask?.cancel()
        autoRetryTask?.cancel()
        clearStandby()

        isSilentForegroundRebuilding = true
        shouldResumeAfterSilentRebuild = false
        errorMessage = nil
        isByteVC2Error = false
        autoRetryState.reset()
        activePlayer.pause()
        isPlaying = false

        do {
            let stream = try await env.service.prepareStream(
                vid: targetVid,
                nextVids: nextVids,
                refresh: forceRefresh
            )
            guard !Task.isCancelled, !isTornDown, currentEpisodeIndex == targetIndex else {
                isSilentForegroundRebuilding = false
                shouldResumeAfterSilentRebuild = false
                return
            }

            let targetSeekPos = currentTime
            let item = AVPlayerItem(url: stream.localURL)
            item.preferredForwardBufferDuration = 12

            detachActiveObservers()
            activePlayer.isMuted = false
            activePlayer.pause()
            activePlayer.replaceCurrentItem(with: item)
            currentStream = stream
            updateVideoDimensions(stream: stream, presentationSize: item.presentationSize)
            if stream.duration > 0 {
                duration = stream.duration
            }

            if targetSeekPos > 0.5 {
                let target = CMTime(seconds: targetSeekPos, preferredTimescale: 600)
                _ = await activePlayer.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero)
                guard !Task.isCancelled, !isTornDown, currentEpisodeIndex == targetIndex else {
                    isSilentForegroundRebuilding = false
                    shouldResumeAfterSilentRebuild = false
                    return
                }
                currentTime = targetSeekPos
            }

            attachActiveObservers(to: activePlayer, item: item)

            let shouldPlayNow = shouldResumeAfterSilentRebuild
            isSilentForegroundRebuilding = false
            shouldResumeAfterSilentRebuild = false

            if item.status == .failed {
                if shouldPlayNow {
                    handlePlaybackFailure(error: item.error, for: item)
                }
                return
            }

            if shouldPlayNow {
                activePlayer.playImmediately(atRate: effectiveRate)
                isPlaying = true
            } else {
                activePlayer.pause()
                isPlaying = false
                isBuffering = false
            }
            preloadNextEpisode()
        } catch {
            let shouldPlayNow = shouldResumeAfterSilentRebuild
            isSilentForegroundRebuilding = false
            shouldResumeAfterSilentRebuild = false
            guard !Task.isCancelled, !isTornDown, currentEpisodeIndex == targetIndex else { return }

            CoreLogger.shared.warn("Player", "前台静默重建通道失败: \(error.localizedDescription)")
            if shouldPlayNow {
                if let delayNs = autoRetryState.nextRetryDelayNanoseconds(for: error) {
                    runSilentAutoRecovery(delayNanoseconds: delayNs, lastErrorDescription: error.localizedDescription)
                } else {
                    isBuffering = false
                    isPlaying = false
                    if let appErr = error as? AppSourceError, case .unsupportedByteVC2 = appErr {
                        isByteVC2Error = true
                    }
                    errorMessage = error.localizedDescription
                }
            }
        }
    }

    // MARK: - Series & Season Loading

    func loadSeries(
        seriesId: String,
        fallbackTitle: String = "",
        fallbackCover: String = "",
        requestedEpisodeIndex: Int? = nil,
        requestedPositionSec: Double? = nil
    ) {
        guard let env else { return }
        persistProgressNow()
        loadTask?.cancel()
        episodeTask?.cancel()
        standbyPreloadTask?.cancel()
        foregroundRecoveryTask?.cancel()
        autoRetryTask?.cancel()
        danmakuTask?.cancel()
        seasonsTask?.cancel()
        isSilentForegroundRebuilding = false
        shouldResumeAfterSilentRebuild = false
        autoRetryState.reset()
        clearStandby()

        let isSwitchingSeries = (seriesDetail?.seriesId != nil && seriesDetail?.seriesId != seriesId)
        if isSwitchingSeries {
            landscapeFitModeOverride = nil
        }

        isLoadingDetail = true
        isLoadingEpisode = false
        errorMessage = nil
        isByteVC2Error = false

        loadTask = Task {
            do {
                async let detailFetch = env.service.appSource.fetchSeriesDetail(seriesId: seriesId)
                // Fast cloud progress check (capped at 600ms) in parallel with detail fetch
                async let cloudSyncCheck: Void = {
                    await withTaskGroup(of: Void.self) { group in
                        group.addTask {
                            await env.service.progressSync.syncForSeriesOpen(seriesId: seriesId)
                        }
                        group.addTask {
                            try? await Task.sleep(nanoseconds: 600_000_000)
                        }
                        await group.next()
                        group.cancelAll()
                    }
                }()

                let detail = try await detailFetch
                await cloudSyncCheck
                let saved = await env.service.userStore.progress(for: seriesId)
                guard !Task.isCancelled else { return }

                self.seriesDetail = detail
                self.watchedIndexes = Set(saved?.watched_indexes ?? [])
                self.isLoadingDetail = false

                guard !detail.episodes.isEmpty else {
                    self.errorMessage = "该剧集暂无可播放的分集"
                    return
                }

                // Determine initial episode & resume position
                let targetEpNumber = requestedEpisodeIndex ?? saved?.episode_index ?? detail.episodes[0].vidIndex
                let arrayIdx = detail.episodes.firstIndex { $0.vidIndex == targetEpNumber }
                    ?? max(0, min(detail.episodes.count - 1, targetEpNumber - 1))

                let resumePos: Double?
                if let explicitPos = requestedPositionSec {
                    resumePos = explicitPos
                } else if requestedEpisodeIndex == nil,
                          let saved,
                          saved.episode_index == detail.episodes[arrayIdx].vidIndex,
                          saved.position_sec > 2,
                          (saved.duration_sec <= 0 || saved.position_sec < saved.duration_sec - 4) {
                    resumePos = saved.position_sec
                } else {
                    resumePos = nil
                }

                self.playEpisode(at: arrayIdx, startPosition: resumePos, forceRefresh: false)

                // Fetch multi-season siblings in background
                self.seasonsTask = Task {
                    let seasons = await env.service.fetchRelatedSeasons(for: detail)
                    guard !Task.isCancelled else { return }
                    self.relatedSeasons = seasons
                }
            } catch {
                guard !Task.isCancelled else { return }
                self.isLoadingDetail = false
                self.errorMessage = error.localizedDescription
            }
        }
    }

    func switchSeason(_ season: RelatedSeason) {
        guard season.seriesId != seriesDetail?.seriesId else { return }
        showToast("切换到 \(season.seasonLabel)")
        loadSeries(seriesId: season.seriesId, fallbackTitle: season.seriesTitle, fallbackCover: season.cover)
    }

    // MARK: - Episode Playback & Standby Dual-Slot Swap

    func playEpisode(at index: Int, startPosition: Double? = nil, forceRefresh: Bool = false) {
        guard let env, let detail = seriesDetail,
              index >= 0, index < detail.episodes.count else { return }

        if currentEpisode != nil {
            persistProgressNow()
        }

        episodeTask?.cancel()
        standbyPreloadTask?.cancel()
        foregroundRecoveryTask?.cancel()
        autoRetryTask?.cancel()
        danmakuTask?.cancel()
        isSilentForegroundRebuilding = false
        shouldResumeAfterSilentRebuild = false
        autoRetryState.reset()

        let ep = detail.episodes[index]
        currentEpisodeIndex = index
        watchedIndexes.insert(ep.vidIndex)
        errorMessage = nil
        isByteVC2Error = false
        currentTime = startPosition ?? 0
        danmakuItems = []
        danmakuRevision += 1
        lastSavedPositionSec = -10

        // Fetch danmaku in background
        loadDanmaku(seriesId: detail.seriesId, vid: ep.vid)

        // Fast-path: instant dual-slot swap if standby slot already buffered this episode on the active loopback port!
        if !forceRefresh,
           startPosition == nil,
           standbyPreparedVid == ep.vid,
           let readyStream = standbyPreparedStream,
           let standbyItem = standbyPlayer.currentItem,
           standbyItem.status != .failed,
           env.service.loopbackServer.isURLMatchingCurrentPort(readyStream.localURL) {
            CoreLogger.shared.info("Player", "双槽秒切命中第 \(ep.vidIndex) 集 (\(ep.vid))")
            performStandbySwap(stream: readyStream)
            preloadNextEpisode()
            return
        }

        // Standard path: prepare stream via HongguoService and play on active slot
        clearStandby()
        isLoadingEpisode = true
        isBuffering = true
        activePlayer.pause()

        let nextVids = collectFollowingVids(from: index, in: detail.episodes)

        episodeTask = Task {
            do {
                let stream = try await env.service.prepareStream(
                    vid: ep.vid,
                    nextVids: nextVids,
                    refresh: forceRefresh
                )
                guard !Task.isCancelled else { return }

                let item = AVPlayerItem(url: stream.localURL)
                item.preferredForwardBufferDuration = 12

                self.detachActiveObservers()
                self.activePlayer.isMuted = false
                self.activePlayer.replaceCurrentItem(with: item)
                self.currentStream = stream
                self.updateVideoDimensions(stream: stream, presentationSize: item.presentationSize)
                if stream.duration > 0 {
                    self.duration = stream.duration
                }
                self.attachActiveObservers(to: self.activePlayer, item: item)

                if let seekSec = startPosition, seekSec > 1 {
                    let target = CMTime(seconds: seekSec, preferredTimescale: 600)
                    _ = await self.activePlayer.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero)
                    self.currentTime = seekSec
                }

                self.isLoadingEpisode = false
                self.activePlayer.playImmediately(atRate: self.effectiveRate)
                self.isPlaying = true
                self.persistProgressNow(force: true)
                self.preloadNextEpisode()
            } catch let appErr as AppSourceError {
                guard !Task.isCancelled else { return }
                self.isLoadingEpisode = false
                self.isBuffering = false
                self.isPlaying = false
                if case .unsupportedByteVC2 = appErr {
                    self.isByteVC2Error = true
                }
                self.errorMessage = appErr.localizedDescription
            } catch {
                guard !Task.isCancelled else { return }
                self.isLoadingEpisode = false
                self.isBuffering = false
                self.isPlaying = false
                self.errorMessage = error.localizedDescription
            }
        }
    }

    private func performStandbySwap(stream: PreparedStream) {
        let oldPlayer = activePlayer
        detachActiveObservers()
        oldPlayer.pause()
        oldPlayer.replaceCurrentItem(with: nil)

        activeSlot = activeSlot == 0 ? 1 : 0
        standbyPreparedVid = nil
        standbyPreparedStream = nil

        let newActive = activePlayer
        newActive.isMuted = false
        currentStream = stream
        updateVideoDimensions(stream: stream, presentationSize: newActive.currentItem?.presentationSize ?? .zero)
        if stream.duration > 0 {
            duration = stream.duration
        }
        isLoadingEpisode = false
        isBuffering = false

        if let item = newActive.currentItem {
            attachActiveObservers(to: newActive, item: item)
        }
        newActive.playImmediately(atRate: effectiveRate)
        isPlaying = true
        persistProgressNow(force: true)
    }

    private func preloadNextEpisode() {
        guard let env, let detail = seriesDetail else { return }
        let nextIndex = currentEpisodeIndex + 1
        guard nextIndex < detail.episodes.count else { return }

        let nextEp = detail.episodes[nextIndex]
        if standbyPreparedVid == nextEp.vid { return }

        let followingVids = collectFollowingVids(from: nextIndex, in: detail.episodes)
        standbyPreloadTask?.cancel()
        standbyPreloadTask = Task {
            // Brief yield so current episode's initial media ranges get top bandwidth priority
            try? await Task.sleep(nanoseconds: 1_200_000_000)
            guard !Task.isCancelled else { return }

            do {
                let stream = try await env.service.prepareStream(
                    vid: nextEp.vid,
                    nextVids: followingVids,
                    refresh: false
                )
                guard !Task.isCancelled else { return }
                let item = AVPlayerItem(url: stream.localURL)
                item.preferredForwardBufferDuration = 8
                self.standbyPlayer.isMuted = true
                self.standbyPlayer.pause()
                self.standbyPlayer.replaceCurrentItem(with: item)
                self.standbyPreparedVid = nextEp.vid
                self.standbyPreparedStream = stream
                CoreLogger.shared.debug("Player", "Standby 槽已静默缓冲第 \(nextEp.vidIndex) 集")
            } catch {
                CoreLogger.shared.debug("Player", "下一集预加载跳过: \(error.localizedDescription)")
            }
        }
    }

    private func clearStandby() {
        standbyPreloadTask?.cancel()
        standbyPlayer.pause()
        standbyPlayer.replaceCurrentItem(with: nil)
        standbyPreparedVid = nil
        standbyPreparedStream = nil
    }

    private func collectFollowingVids(from index: Int, in episodes: [EpisodeItem]) -> [String] {
        var result: [String] = []
        let upper = min(episodes.count, index + 4)
        if index + 1 < upper {
            for i in (index + 1)..<upper {
                result.append(episodes[i].vid)
            }
        }
        return result
    }

    // MARK: - Playback Controls

    func togglePlayPause() {
        if isPlaying {
            shouldResumeAfterSilentRebuild = false
            activePlayer.pause()
            isPlaying = false
            persistProgressNow(force: true)
        } else {
            if isSilentForegroundRebuilding {
                shouldResumeAfterSilentRebuild = true
                isBuffering = true
                return
            }
            if activePlayer.currentItem == nil || activePlayer.currentItem?.status == .failed || activePlayer.error != nil {
                autoRetryState.reset()
                errorMessage = nil
                isByteVC2Error = false
                playEpisode(at: currentEpisodeIndex, startPosition: currentTime > 1 ? currentTime : nil, forceRefresh: true)
                return
            }
            if duration > 0 && currentTime >= duration - 0.5 {
                seek(to: 0)
            }
            activePlayer.playImmediately(atRate: effectiveRate)
            isPlaying = true
        }
    }

    func seek(to seconds: Double) {
        let clamped = max(0, min(duration > 0 ? duration : seconds, seconds))
        currentTime = clamped
        danmakuRevision += 1
        let target = CMTime(seconds: clamped, preferredTimescale: 600)
        activePlayer.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
            Task { @MainActor in
                self?.persistProgressNow(force: true)
            }
        }
    }

    func nextEpisode() -> Bool {
        guard let detail = seriesDetail, currentEpisodeIndex + 1 < detail.episodes.count else {
            showToast("已是最后一集")
            return false
        }
        playEpisode(at: currentEpisodeIndex + 1)
        return true
    }

    func previousEpisode() -> Bool {
        guard currentEpisodeIndex > 0 else {
            showToast("已是第一集")
            return false
        }
        playEpisode(at: currentEpisodeIndex - 1)
        return true
    }

    func setPlaybackRate(_ rate: Float) {
        playbackRate = rate
        if isPlaying {
            activePlayer.rate = effectiveRate
        }
        let formatted = rate == floor(rate) ? String(format: "%.1f", rate) : String(format: "%g", rate)
        env?.updatePreferences { $0.playbackRate = formatted }
        showToast("倍速 \(formatted)x")
    }

    func setLongPressBoost(_ active: Bool) {
        guard isLongPressBoostActive != active else { return }
        isLongPressBoostActive = active
        if isPlaying {
            activePlayer.rate = effectiveRate
        }
    }

    func toggleFitMode() {
        if isLandscapeVideo {
            let next = (effectiveFitMode == "cover") ? "contain" : "cover"
            landscapeFitModeOverride = next
            showToast(next == "cover" ? "铺满屏幕" : "完整适应")
        } else {
            fitMode = (fitMode == "cover") ? "contain" : "cover"
            env?.updatePreferences { $0.fitMode = self.fitMode }
            showToast(fitMode == "cover" ? "铺满屏幕" : "完整适应")
        }
    }

    func resetLandscapeFitOverride() {
        landscapeFitModeOverride = nil
    }

    private func updateVideoDimensions(stream: PreparedStream?, presentationSize: CGSize) {
        guard let metrics = VideoAspectMetrics.resolve(
            streamWidth: stream?.width ?? 0,
            streamHeight: stream?.height ?? 0,
            presentationWidth: Double(presentationSize.width),
            presentationHeight: Double(presentationSize.height)
        ) else {
            return
        }
        let wasLandscape = isLandscapeVideo
        videoAspectMetrics = metrics
        isLandscapeVideo = metrics.isLandscape
        if wasLandscape != metrics.isLandscape {
            landscapeFitModeOverride = nil
        }
    }

    func toggleAutoNext() {
        autoNextEpisode.toggle()
        env?.updatePreferences { $0.autoNextEpisode = self.autoNextEpisode }
        showToast(autoNextEpisode ? "已开启自动连播" : "已关闭自动连播")
    }

    func retryCurrentEpisode() {
        if seriesDetail == nil { return }
        playEpisode(at: currentEpisodeIndex, startPosition: currentTime > 2 ? currentTime : nil, forceRefresh: true)
    }

    // MARK: - Danmaku

    private func loadDanmaku(seriesId: String, vid: String) {
        guard let env else { return }
        danmakuTask?.cancel()
        danmakuTask = Task {
            let res = await env.service.danmaku.fetchDanmaku(seriesId: seriesId, vid: vid)
            guard !Task.isCancelled else { return }
            self.danmakuItems = res.items
            self.danmakuRevision += 1
        }
    }

    // MARK: - Observers & Progress Persistence

    private func attachActiveObservers(to player: AVPlayer, item: AVPlayerItem) {
        detachActiveObservers()
        handledFailedItemId = nil

        let interval = CMTime(seconds: 0.25, preferredTimescale: 600)
        timeObserverPlayer = player
        timeObserverToken = player.addPeriodicTimeObserver(forInterval: interval, queue: .main) { [weak self] time in
            Task { @MainActor in
                guard let self else { return }
                let secs = time.seconds
                if secs.isFinite && secs >= 0 {
                    self.currentTime = secs
                }
                let itemDur = player.currentItem?.duration.seconds ?? 0
                if itemDur.isFinite && itemDur > 0 {
                    self.duration = itemDur
                }
                if self.isPlaying {
                    self.autoRetryState.markPlaybackHealthy()
                }
                self.persistProgressIfNeeded()
            }
        }

        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                self.isPlaying = false
                self.persistProgressNow(force: true)
                if self.autoNextEpisode,
                   let detail = self.seriesDetail,
                   self.currentEpisodeIndex + 1 < detail.episodes.count {
                    self.playEpisode(at: self.currentEpisodeIndex + 1)
                }
            }
        }

        failedToEndObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemFailedToPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self, weak item] notification in
            let err = notification.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? Error
            Task { @MainActor in
                guard let self, let item else { return }
                self.handlePlaybackFailure(error: err ?? item.error, for: item)
            }
        }

        statusObservation = item.observe(\.status, options: [.new]) { [weak self] observed, _ in
            let status = observed.status
            let err = observed.error
            Task { @MainActor in
                guard let self else { return }
                if status == .failed {
                    self.handlePlaybackFailure(error: err, for: observed)
                }
            }
        }

        presentationSizeObservation = item.observe(\.presentationSize, options: [.initial, .new]) { [weak self] observed, _ in
            let size = observed.presentationSize
            Task { @MainActor in
                guard let self else { return }
                self.updateVideoDimensions(stream: self.currentStream, presentationSize: size)
            }
        }

        timeControlObservation = player.observe(\.timeControlStatus, options: [.new]) { [weak self] observed, _ in
            Task { @MainActor in
                guard let self else { return }
                switch observed.timeControlStatus {
                case .waitingToPlayAtSpecifiedRate:
                    self.isBuffering = true
                case .playing:
                    self.isBuffering = false
                    self.isPlaying = true
                    self.autoRetryState.markPlaybackHealthy()
                case .paused:
                    self.isBuffering = false
                    self.isPlaying = false
                @unknown default:
                    break
                }
            }
        }
    }

    private func handlePlaybackFailure(error: Error?, for failedItem: AVPlayerItem) {
        guard !isTornDown else { return }
        guard failedItem === activePlayer.currentItem else { return }
        // Ignore transient failures caused while entering/staying in background; foreground return handles recovery.
        guard backgroundedAt == nil else { return }

        let itemId = ObjectIdentifier(failedItem)
        guard handledFailedItemId != itemId else { return }
        handledFailedItemId = itemId

        let errDescription = error?.localizedDescription ?? "视频解码或播放失败"
        if let delayNs = autoRetryState.nextRetryDelayNanoseconds(for: error) {
            let attempt = autoRetryState.attemptCount
            CoreLogger.shared.warn("Player", "播中异常触发静默自动恢复 (第 \(attempt)/\(PlaybackAutoRetryState.maxAutoRetries) 次): \(errDescription)")
            runSilentAutoRecovery(delayNanoseconds: delayNs, lastErrorDescription: errDescription)
            return
        }

        autoRetryTask?.cancel()
        isBuffering = false
        isPlaying = false
        errorMessage = errDescription
    }

    private func runSilentAutoRecovery(delayNanoseconds: UInt64, lastErrorDescription: String) {
        guard let env, let detail = seriesDetail, let ep = currentEpisode else {
            isBuffering = false
            isPlaying = false
            errorMessage = lastErrorDescription
            return
        }

        let targetIndex = currentEpisodeIndex
        let targetVid = ep.vid
        let resumePos = currentTime
        let nextVids = collectFollowingVids(from: targetIndex, in: detail.episodes)

        foregroundRecoveryTask?.cancel()
        episodeTask?.cancel()
        autoRetryTask?.cancel()
        clearStandby()

        detachActiveObservers()
        errorMessage = nil
        isByteVC2Error = false
        isBuffering = true
        isPlaying = false
        activePlayer.pause()

        autoRetryTask = Task {
            if delayNanoseconds > 0 {
                try? await Task.sleep(nanoseconds: delayNanoseconds)
                guard !Task.isCancelled, !self.isTornDown, self.currentEpisodeIndex == targetIndex else { return }
            }

            do {
                _ = await env.service.handleEnterForeground()
                guard !Task.isCancelled, !self.isTornDown, self.currentEpisodeIndex == targetIndex else { return }

                let stream = try await env.service.prepareStream(
                    vid: targetVid,
                    nextVids: nextVids,
                    refresh: true
                )
                guard !Task.isCancelled, !self.isTornDown, self.currentEpisodeIndex == targetIndex else { return }

                let item = AVPlayerItem(url: stream.localURL)
                item.preferredForwardBufferDuration = 12

                self.detachActiveObservers()
                self.activePlayer.isMuted = false
                self.activePlayer.pause()
                self.activePlayer.replaceCurrentItem(with: item)
                self.currentStream = stream
                self.updateVideoDimensions(stream: stream, presentationSize: item.presentationSize)
                if stream.duration > 0 {
                    self.duration = stream.duration
                }

                if resumePos > 1 {
                    let target = CMTime(seconds: resumePos, preferredTimescale: 600)
                    _ = await self.activePlayer.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero)
                    guard !Task.isCancelled, !self.isTornDown, self.currentEpisodeIndex == targetIndex else { return }
                    self.currentTime = resumePos
                }

                self.attachActiveObservers(to: self.activePlayer, item: item)

                if item.status == .failed {
                    self.handlePlaybackFailure(error: item.error, for: item)
                    return
                }

                self.activePlayer.playImmediately(atRate: self.effectiveRate)
                self.isPlaying = true
                self.persistProgressNow(force: true)
                self.preloadNextEpisode()
            } catch let appErr as AppSourceError {
                guard !Task.isCancelled, !self.isTornDown, self.currentEpisodeIndex == targetIndex else { return }
                if let nextDelay = self.autoRetryState.nextRetryDelayNanoseconds(for: appErr) {
                    CoreLogger.shared.warn("Player", "静默自动恢复准备失败，继续重试: \(appErr.localizedDescription)")
                    self.runSilentAutoRecovery(delayNanoseconds: nextDelay, lastErrorDescription: appErr.localizedDescription)
                    return
                }
                self.isBuffering = false
                self.isPlaying = false
                if case .unsupportedByteVC2 = appErr {
                    self.isByteVC2Error = true
                }
                self.errorMessage = appErr.localizedDescription
            } catch {
                guard !Task.isCancelled, !self.isTornDown, self.currentEpisodeIndex == targetIndex else { return }
                if let nextDelay = self.autoRetryState.nextRetryDelayNanoseconds(for: error) {
                    CoreLogger.shared.warn("Player", "静默自动恢复准备失败，继续重试: \(error.localizedDescription)")
                    self.runSilentAutoRecovery(delayNanoseconds: nextDelay, lastErrorDescription: error.localizedDescription)
                    return
                }
                self.isBuffering = false
                self.isPlaying = false
                self.errorMessage = error.localizedDescription
            }
        }
    }

    private func detachActiveObservers() {
        if let token = timeObserverToken, let player = timeObserverPlayer {
            player.removeTimeObserver(token)
        }
        timeObserverToken = nil
        timeObserverPlayer = nil
        if let endObserver {
            NotificationCenter.default.removeObserver(endObserver)
        }
        endObserver = nil
        if let failedToEndObserver {
            NotificationCenter.default.removeObserver(failedToEndObserver)
        }
        failedToEndObserver = nil
        statusObservation?.invalidate()
        statusObservation = nil
        presentationSizeObservation?.invalidate()
        presentationSizeObservation = nil
        timeControlObservation?.invalidate()
        timeControlObservation = nil
    }

    private func persistProgressIfNeeded() {
        let now = Date()
        if now.timeIntervalSince(lastSavedAt) >= 5.0 && abs(currentTime - lastSavedPositionSec) >= 1.0 {
            persistProgressNow(force: false)
        }
    }

    func persistProgressNow(force: Bool = true) {
        guard let env, let detail = seriesDetail, let ep = currentEpisode else { return }
        if !force && currentTime <= 0 { return }
        lastSavedAt = Date()
        lastSavedPositionSec = currentTime

        let sid = detail.seriesId
        let title = detail.seriesTitle
        let cover = detail.cover
        let epIdx = ep.vidIndex
        let total = max(detail.total, detail.episodes.count)
        let vid = ep.vid
        let pos = currentTime
        let dur = duration

        Task {
            if let saved = try? await env.service.userStore.updateProgress(
                seriesId: sid,
                seriesTitle: title,
                cover: cover,
                episodeIndex: epIdx,
                episodeCount: total,
                vid: vid,
                positionSec: pos,
                durationSec: dur
            ) {
                await env.service.progressSync.onLocalProgressSaved(saved, immediate: force)
            }
            await env.refreshUserData()
        }
    }

    func showToast(_ message: String) {
        toastTask?.cancel()
        toastMessage = message
        toastTask = Task {
            try? await Task.sleep(nanoseconds: 1_800_000_000)
            guard !Task.isCancelled else { return }
            self.toastMessage = nil
        }
    }
}
