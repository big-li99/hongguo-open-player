// SPDX-License-Identifier: GPL-3.0-only
// High-level HongguoService facade coordinating discovery, playback resolution,
// CENC Range streaming, dual-slot standby preloading, danmaku, device management, and user persistence.

import Foundation

public struct PreparedStream: Sendable, Equatable {
    public let vid: String
    public let localURL: URL
    public let duration: Double
    public let codec: String
    public let quality: String
    public let width: Int
    public let height: Int

    public init(vid: String, localURL: URL, duration: Double, codec: String, quality: String, width: Int, height: Int) {
        self.vid = vid
        self.localURL = localURL
        self.duration = duration
        self.codec = codec
        self.quality = quality
        self.width = width
        self.height = height
    }
}

public actor HongguoService {
    public let deviceManager: PlaybackDeviceManager
    public let appSource: AppSourceClient
    public let catalog: CatalogClient
    public let recommend: RecommendClient
    public let searchClient: SearchClient
    public let danmaku: DanmakuClient
    nonisolated public let loopbackServer: LoopbackMediaServer
    public let userStore: UserStore
    public let hostMetrics: HostMetricsTracker
    public let account: AccountClient
    public let progressSync: ProgressSyncService

    private var preparedCache: [String: (stream: PreparedStream, expiresAtMs: Int64)] = [:]
    private var inFlightPrepare: [String: Task<PreparedStream, Error>] = [:]
    private var seasonsCache: [String: [RelatedSeason]] = [:]

    public init(
        deviceStore: any DeviceCredentialStore = KeychainDeviceStore(),
        accountStore: any AccountCredentialStore = KeychainAccountStore(),
        userDataDirectory: URL = UserStore.defaultAppDirectory()
    ) {
        let dm = PlaybackDeviceManager(store: deviceStore)
        let app = AppSourceClient(deviceManager: dm)
        let store = UserStore(directory: userDataDirectory)
        let acc = AccountClient(deviceManager: dm, store: accountStore)
        self.deviceManager = dm
        self.appSource = app
        self.catalog = CatalogClient(appSource: app)
        self.recommend = RecommendClient(appSource: app)
        self.searchClient = SearchClient(appSource: app)
        self.danmaku = DanmakuClient(deviceManager: dm)
        self.loopbackServer = LoopbackMediaServer()
        self.userStore = store
        self.hostMetrics = HostMetricsTracker()
        self.account = acc
        self.progressSync = ProgressSyncService(account: acc, userStore: store)
    }

    // MARK: - Lifecycle

    public func ensureMediaServerRunning() async throws {
        _ = try await loopbackServer.ensureRunning()
    }

    @discardableResult
    public func handleEnterForeground() async -> LoopbackRecoveryResult {
        do {
            let result = try await loopbackServer.ensureHealthy()
            if result.portChanged {
                invalidateStalePortCache(activePort: result.port)
            }
            return result
        } catch {
            CoreLogger.shared.warn("HongguoService", "前台恢复本地媒体桥失败: \(error.localizedDescription)")
            return LoopbackRecoveryResult(port: loopbackServer.port, restarted: false, portChanged: false)
        }
    }

    private func invalidateStalePortCache(activePort: UInt16) {
        let expectedPort = Int(activePort)
        preparedCache = preparedCache.filter { _, entry in
            entry.stream.localURL.port == expectedPort
        }
    }

    public func shutdown() {
        for task in inFlightPrepare.values { task.cancel() }
        inFlightPrepare.removeAll()
        preparedCache.removeAll()
        loopbackServer.stop()
    }

    // MARK: - Playback & Preload (for Dual-Slot Standby Player)

    public func prepareStream(
        vid: String,
        nextVids: [String] = [],
        refresh: Bool = false
    ) async throws -> PreparedStream {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        if !refresh,
           let hit = preparedCache[vid],
           hit.expiresAtMs > nowMs,
           loopbackServer.isURLMatchingCurrentPort(hit.stream.localURL) {
            return hit.stream
        }
        if !refresh, let hit = preparedCache[vid], !loopbackServer.isURLMatchingCurrentPort(hit.stream.localURL) {
            preparedCache.removeValue(forKey: vid)
        }
        if refresh {
            preparedCache.removeValue(forKey: vid)
            inFlightPrepare[vid]?.cancel()
            inFlightPrepare.removeValue(forKey: vid)
        }
        if let existing = inFlightPrepare[vid] {
            return try await existing.value
        }

        let task = Task<PreparedStream, Error> {
            if refresh {
                let recovery = try await self.loopbackServer.ensureHealthy()
                if recovery.portChanged {
                    self.invalidateStalePortCache(activePort: recovery.port)
                }
            }
            let playInfo = try await self.appSource.fetchPlayInfo(vid: vid, nextVids: nextVids, refresh: refresh)
            let ranked = await self.rankVariants(playInfo.variants)
            guard let primary = ranked.first else {
                throw AppSourceError.missingModel("未找到可用片源")
            }
            let alternates = Array(ranked.dropFirst())

            let source: any MediaByteSource
            do {
                source = try await RangeMediaSource.prepare(
                    variant: primary,
                    alternates: alternates,
                    metrics: self.hostMetrics
                )
            } catch {
                if Task.isCancelled { throw error }
                CoreLogger.shared.warn("HongguoService", "Range 流式初始化失败，回退至并发分片整集解密: \(error.localizedDescription)")
                source = try await RangeMediaSource.downloadAndDecryptFull(
                    variant: primary,
                    metrics: self.hostMetrics
                )
            }

            let streamId = "\(vid)-\(UUID().uuidString.prefix(8))"
            let localURL = try await self.loopbackServer.register(streamId: streamId, source: source)
            return PreparedStream(
                vid: vid,
                localURL: localURL,
                duration: playInfo.duration,
                codec: primary.codec,
                quality: primary.quality,
                width: primary.width,
                height: primary.height
            )
        }

        inFlightPrepare[vid] = task
        do {
            let stream = try await task.value
            inFlightPrepare.removeValue(forKey: vid)
            preparedCache[vid] = (stream, Int64(Date().timeIntervalSince1970 * 1000) + 180_000)
            if preparedCache.count > 8, let oldest = preparedCache.min(by: { $0.value.expiresAtMs < $1.value.expiresAtMs })?.key {
                preparedCache.removeValue(forKey: oldest)
            }
            return stream
        } catch {
            inFlightPrepare.removeValue(forKey: vid)
            throw error
        }
    }

    /// Silently prepares the next episode in the background so standby AVPlayer slot switches seamlessly.
    public func preloadEpisode(vid: String, followingVids: [String] = []) {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        if let hit = preparedCache[vid],
           hit.expiresAtMs > nowMs,
           loopbackServer.isURLMatchingCurrentPort(hit.stream.localURL) {
            return
        }
        if inFlightPrepare[vid] != nil { return }
        Task {
            _ = try? await self.prepareStream(vid: vid, nextVids: followingVids, refresh: false)
        }
    }

    private func rankVariants(_ variants: [MediaVariant]) async -> [MediaVariant] {
        var scored: [(MediaVariant, Double, Int)] = []
        for (idx, v) in variants.enumerated() {
            let s = await hostMetrics.score(urlString: v.url)
            scored.append((v, s, idx))
        }
        return scored.sorted { a, b in
            if a.1 != b.1 { return a.1 > b.1 }
            return a.2 < b.2
        }.map(\.0)
    }

    // MARK: - Multi-Season Aggregation

    public func fetchRelatedSeasons(for detail: SeriesDetail) async -> [RelatedSeason] {
        let parsed = SeriesSeasonAggregator.parseSeasonInfo(detail.seriesTitle)
        if let cached = seasonsCache[parsed.baseTitle], !cached.isEmpty {
            return cached
        }
        var candidates: [DramaCard] = []
        if let page1 = try? await searchClient.search(keyword: parsed.baseTitle, page: 1) {
            candidates.append(contentsOf: page1.results)
            if page1.hasMore && page1.results.count >= 5,
               let page2 = try? await searchClient.search(keyword: parsed.baseTitle, page: 2) {
                candidates.append(contentsOf: page2.results)
            }
        }
        let seasons = SeriesSeasonAggregator.aggregate(current: detail, candidates: candidates)
        seasonsCache[parsed.baseTitle] = seasons
        return seasons
    }

    // MARK: - Device Rotation & Cache Reset

    public func rotateDevice() async throws -> PlaybackDeviceIdentity {
        let newDevice = try await deviceManager.rotateDevice()
        await appSource.clearCache()
        await danmaku.clearCache()
        await recommend.clearSessions()
        await catalog.clearCache()
        preparedCache.removeAll()
        return newDevice
    }

    public func clearAllCaches() async {
        await appSource.clearCache()
        await danmaku.clearCache()
        await recommend.clearSessions()
        await catalog.clearCache()
        preparedCache.removeAll()
        seasonsCache.removeAll()
        loopbackServer.clearAllSources()
    }
}
