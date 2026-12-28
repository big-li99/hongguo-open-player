// SPDX-License-Identifier: GPL-3.0-only
// Bidirectional watch progress sync engine matching src/server/services/progressSyncService.js.

import Foundation

public enum ConflictWinner: String, Sendable, Equatable {
    case local
    case cloud
    case equal
}

public struct ConflictResolution: Sendable, Equatable {
    public let winner: ConflictWinner
    public let merged: WatchProgressRecord?

    public init(winner: ConflictWinner, merged: WatchProgressRecord?) {
        self.winner = winner
        self.merged = merged
    }
}

public enum ProgressConflictResolver {
    public static let timestampTieWindowMs: Int64 = 2000
    public static let equalPositionToleranceSec: Double = 1.5
    public static let tiePositionToleranceSec: Double = 0.5

    public static func mergeWatchedIndexes(
        local: WatchProgressRecord?,
        cloud: CloudHistoryItem?,
        winnerEpisode: Int
    ) -> [Int] {
        var set = Set<Int>()
        for idx in local?.watched_indexes ?? [] where idx > 0 { set.insert(idx) }
        if let le = local?.episode_index, le > 0 { set.insert(le) }
        if let ce = cloud?.episodeIndex, ce > 0 { set.insert(ce) }
        if winnerEpisode > 0 { set.insert(winnerEpisode) }
        return Array(set).sorted().prefix(10_000).map { $0 }
    }

    public static func resolve(
        local: WatchProgressRecord?,
        cloud: CloudHistoryItem?,
        nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) -> ConflictResolution {
        if local == nil && cloud == nil {
            return ConflictResolution(winner: .equal, merged: nil)
        }
        if let cloud, local == nil {
            let ep = max(1, cloud.episodeIndex)
            let watchedAt = cloud.watchedAtMs > 0 ? cloud.watchedAtMs : nowMs
            let rec = WatchProgressRecord(
                series_id: cloud.seriesId,
                series_title: cloud.title,
                cover: cloud.cover,
                episode_index: ep,
                episode_count: cloud.episodeCount,
                vid: cloud.vid,
                position_sec: Double(cloud.positionMs) / 1000.0,
                duration_sec: Double(cloud.durationMs) / 1000.0,
                watched_indexes: mergeWatchedIndexes(local: nil, cloud: cloud, winnerEpisode: ep),
                updated_at: watchedAt,
                sync_pending: false,
                synced_at: watchedAt
            )
            return ConflictResolution(winner: .cloud, merged: rec)
        }
        if let local, cloud == nil {
            let ep = max(1, local.episode_index)
            var copy = local
            copy.episode_index = ep
            copy.watched_indexes = mergeWatchedIndexes(local: local, cloud: nil, winnerEpisode: ep)
            return ConflictResolution(winner: .local, merged: copy)
        }

        let loc = local!
        let cld = cloud!
        let localEp = max(1, loc.episode_index)
        let cloudEp = max(1, cld.episodeIndex)
        let localPos = max(0, loc.position_sec)
        let cloudPos = max(0, Double(cld.positionMs) / 1000.0)
        let cloudDur = max(0, Double(cld.durationMs) / 1000.0)
        let localTs = loc.updated_at
        let cloudTs = cld.watchedAtMs

        let winner: ConflictWinner
        if localEp == cloudEp && abs(localPos - cloudPos) <= equalPositionToleranceSec {
            winner = .equal
        } else if localTs > 0 && cloudTs > 0 && abs(localTs - cloudTs) > timestampTieWindowMs {
            winner = cloudTs > localTs ? .cloud : .local
        } else if cloudEp != localEp {
            winner = cloudEp > localEp ? .cloud : .local
        } else if abs(cloudPos - localPos) <= tiePositionToleranceSec {
            winner = .equal
        } else {
            winner = cloudPos > localPos ? .cloud : .local
        }

        let watched = mergeWatchedIndexes(local: loc, cloud: cld, winnerEpisode: winner == .cloud ? cloudEp : localEp)
        let title = (winner == .cloud ? (cld.title.isEmpty ? loc.series_title : cld.title) : (loc.series_title.isEmpty ? cld.title : loc.series_title))
        let cover = (winner == .cloud ? (cld.cover.isEmpty ? loc.cover : cld.cover) : (loc.cover.isEmpty ? cld.cover : loc.cover))
        let epCount = max(loc.episode_count, cld.episodeCount)

        switch winner {
        case .cloud:
            let nextTs = max(localTs, cloudTs) > 0 ? max(localTs, cloudTs) : nowMs
            let vid = !cld.vid.isEmpty ? cld.vid : (localEp == cloudEp ? loc.vid : "")
            return ConflictResolution(
                winner: .cloud,
                merged: WatchProgressRecord(
                    series_id: loc.series_id.isEmpty ? cld.seriesId : loc.series_id,
                    series_title: title,
                    cover: cover,
                    episode_index: cloudEp,
                    episode_count: epCount,
                    vid: vid,
                    position_sec: cloudPos,
                    duration_sec: cloudDur > 0 ? cloudDur : loc.duration_sec,
                    watched_indexes: watched,
                    updated_at: nextTs,
                    sync_pending: false,
                    synced_at: nextTs
                )
            )
        case .equal:
            let syncedTs = max(max(localTs, cloudTs), loc.synced_at ?? 0) > 0 ? max(max(localTs, cloudTs), loc.synced_at ?? 0) : nowMs
            return ConflictResolution(
                winner: .equal,
                merged: WatchProgressRecord(
                    series_id: loc.series_id.isEmpty ? cld.seriesId : loc.series_id,
                    series_title: title,
                    cover: cover,
                    episode_index: localEp,
                    episode_count: epCount,
                    vid: loc.vid.isEmpty ? cld.vid : loc.vid,
                    position_sec: localPos,
                    duration_sec: loc.duration_sec > 0 ? loc.duration_sec : cloudDur,
                    watched_indexes: watched,
                    updated_at: localTs > 0 ? localTs : (cloudTs > 0 ? cloudTs : syncedTs),
                    sync_pending: false,
                    synced_at: syncedTs
                )
            )
        case .local:
            return ConflictResolution(
                winner: .local,
                merged: WatchProgressRecord(
                    series_id: loc.series_id.isEmpty ? cld.seriesId : loc.series_id,
                    series_title: title,
                    cover: cover,
                    episode_index: localEp,
                    episode_count: epCount,
                    vid: loc.vid,
                    position_sec: localPos,
                    duration_sec: loc.duration_sec,
                    watched_indexes: watched,
                    updated_at: localTs > 0 ? localTs : nowMs,
                    sync_pending: loc.sync_pending != false,
                    synced_at: loc.synced_at ?? 0
                )
            )
        }
    }
}

public struct ProgressSyncSummary: Sendable, Equatable {
    public let mode: String
    public let pulledMerged: Int
    public let pushed: Int
    public let failed: Int
    public let skippedNoVid: Int
    public let atMs: Int64

    public init(mode: String, pulledMerged: Int, pushed: Int, failed: Int, skippedNoVid: Int, atMs: Int64) {
        self.mode = mode
        self.pulledMerged = pulledMerged
        self.pushed = pushed
        self.failed = failed
        self.skippedNoVid = skippedNoVid
        self.atMs = atMs
    }
}

public struct ProgressSyncStatus: Sendable, Equatable {
    public let syncing: Bool
    public let lastSyncAtMs: Int64
    public let lastPullAtMs: Int64
    public let lastError: String
    public let lastNotice: String
    public let needRelogin: Bool
    public let pendingCount: Int
    public let lastSummary: ProgressSyncSummary?

    public init(
        syncing: Bool = false,
        lastSyncAtMs: Int64 = 0,
        lastPullAtMs: Int64 = 0,
        lastError: String = "",
        lastNotice: String = "",
        needRelogin: Bool = false,
        pendingCount: Int = 0,
        lastSummary: ProgressSyncSummary? = nil
    ) {
        self.syncing = syncing
        self.lastSyncAtMs = lastSyncAtMs
        self.lastPullAtMs = lastPullAtMs
        self.lastError = lastError
        self.lastNotice = lastNotice
        self.needRelogin = needRelogin
        self.pendingCount = pendingCount
        self.lastSummary = lastSummary
    }
}

public struct ProgressSyncOutcome: Sendable, Equatable {
    public let success: Bool
    public let skipped: Bool
    public let needRelogin: Bool
    public let notice: String
    public let summary: ProgressSyncSummary?

    public init(success: Bool, skipped: Bool = false, needRelogin: Bool = false, notice: String = "", summary: ProgressSyncSummary? = nil) {
        self.success = success
        self.skipped = skipped
        self.needRelogin = needRelogin
        self.notice = notice
        self.summary = summary
    }
}

public actor ProgressSyncService {
    private static let playbackThrottleMs: Int64 = 20_000
    private static let playbackMinDeltaSec: Double = 2.0
    private static let immediateDedupeMs: Int64 = 2_000

    private struct LastUploadMemo {
        let atMs: Int64
        let episodeIndex: Int
        let positionSec: Double
    }

    private struct PullOutcome {
        let success: Bool
        let needRelogin: Bool
        let notice: String
        let toPush: [(record: WatchProgressRecord, alreadySyncedOnlyLocal: Bool)]
        let mergedCount: Int
        let skippedNoVid: Int
    }

    private let account: AccountClient
    private let userStore: UserStore

    private var syncing = false
    private var lastSyncAtMs: Int64 = 0
    private var lastPullAtMs: Int64 = 0
    private var lastError = ""
    private var lastNotice = ""
    private var needRelogin = false
    private var lastSummary: ProgressSyncSummary?
    private var inFlightSync: Task<ProgressSyncOutcome, Never>?
    private var lastUploadedBySeries: [String: LastUploadMemo] = [:]
    private var pendingUploadBySeries: [String: WatchProgressRecord] = [:]
    private var activeSeriesUploadTasks: [String: Task<Void, Never>] = [:]

    public init(account: AccountClient, userStore: UserStore) {
        self.account = account
        self.userStore = userStore
    }

    public func status() async -> ProgressSyncStatus {
        let pending = await userStore.pendingSyncCount()
        return ProgressSyncStatus(
            syncing: syncing,
            lastSyncAtMs: lastSyncAtMs,
            lastPullAtMs: lastPullAtMs,
            lastError: lastError,
            lastNotice: lastNotice,
            needRelogin: needRelogin,
            pendingCount: pending,
            lastSummary: lastSummary
        )
    }

    public func syncBidirectional(mode: String = "auto", pushLimit: Int = 20) async -> ProgressSyncOutcome {
        guard await account.isLoggedIn() else {
            return ProgressSyncOutcome(success: false, skipped: true, notice: "未登录红果账号")
        }
        if let existing = inFlightSync {
            if mode == "auto" {
                return await existing.value
            }
            _ = await existing.value
        }

        let task = Task<ProgressSyncOutcome, Never> {
            await self.runSync(mode: mode, pushLimit: pushLimit)
        }
        inFlightSync = task
        let outcome = await task.value
        inFlightSync = nil
        return outcome
    }

    public func syncForSeriesOpen(seriesId: String, cacheTtlMs: Int64 = 15_000) async {
        guard await account.isLoggedIn(), !needRelogin else { return }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        if lastPullAtMs > 0 && nowMs - lastPullAtMs < cacheTtlMs { return }
        let result = await pullAndMergeLocal(enrich: false)
        if result.success && !needRelogin && lastSyncAtMs == 0 {
            lastSyncAtMs = Int64(Date().timeIntervalSince1970 * 1000)
        }
    }

    public func syncForHistoryView(cooldownMs: Int64 = 30_000) async -> ProgressSyncOutcome {
        guard await account.isLoggedIn(), !needRelogin else {
            return ProgressSyncOutcome(success: false, skipped: true)
        }
        let pending = await userStore.pendingSyncCount()
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        if pending == 0 && lastPullAtMs > 0 && nowMs - lastPullAtMs < cooldownMs {
            return ProgressSyncOutcome(success: true, skipped: true)
        }
        return await syncBidirectional(mode: "auto", pushLimit: 20)
    }

    public func onLocalProgressSaved(_ progress: WatchProgressRecord, immediate: Bool = false) async {
        guard await account.isLoggedIn(), !needRelogin else { return }
        guard shouldUploadProgress(progress, immediate: immediate) else { return }

        let sid = progress.series_id
        pendingUploadBySeries[sid] = progress
        if activeSeriesUploadTasks[sid] != nil {
            return
        }

        let task = Task {
            await self.drainSeriesUploads(seriesId: sid)
        }
        activeSeriesUploadTasks[sid] = task
    }

    public func flushPending() async {
        guard await account.isLoggedIn(), !needRelogin else { return }
        for task in activeSeriesUploadTasks.values {
            await task.value
        }
        let history = await userStore.historyList()
        let pending = history.filter { $0.sync_pending == true && Self.isValidUploadTarget($0) }.prefix(10)
        guard !pending.isEmpty else { return }
        let res = await account.reportProgressBatch(Array(pending))
        if !res.uploaded.isEmpty {
            _ = try? await userStore.markProgressSynced(res.uploaded)
        }
    }

    public func onLogout() {
        syncing = false
        lastSyncAtMs = 0
        lastPullAtMs = 0
        lastError = ""
        lastNotice = ""
        needRelogin = false
        lastSummary = nil
        inFlightSync?.cancel()
        inFlightSync = nil
        lastUploadedBySeries.removeAll()
        pendingUploadBySeries.removeAll()
        for task in activeSeriesUploadTasks.values { task.cancel() }
        activeSeriesUploadTasks.removeAll()
    }

    // MARK: - Internal Implementation

    private func drainSeriesUploads(seriesId: String) async {
        while let nextItem = pendingUploadBySeries.removeValue(forKey: seriesId) {
            if !(await account.isLoggedIn()) || needRelogin { break }
            let res = await account.reportProgress(nextItem)
            if res.success {
                let syncedAt = Int64(Date().timeIntervalSince1970 * 1000)
                needRelogin = false
                lastError = ""
                lastSyncAtMs = syncedAt
                lastUploadedBySeries[seriesId] = LastUploadMemo(
                    atMs: syncedAt,
                    episodeIndex: nextItem.episode_index,
                    positionSec: nextItem.position_sec
                )
                _ = try? await userStore.markProgressSynced([nextItem], syncedAtMs: syncedAt)
            } else if res.needLogin || res.authFailed {
                needRelogin = true
                lastError = "登录态已失效，请重新登录"
                break
            }
        }
        activeSeriesUploadTasks.removeValue(forKey: seriesId)
    }

    private func runSync(mode: String, pushLimit: Int) async -> ProgressSyncOutcome {
        syncing = true
        defer { syncing = false }

        // Wait for any in-flight single uploads so cloud fetch sees up-to-date server state
        for task in activeSeriesUploadTasks.values {
            await task.value
        }

        let pull = await pullAndMergeLocal(enrich: true)
        if !pull.success {
            return ProgressSyncOutcome(success: false, needRelogin: pull.needRelogin, notice: pull.notice)
        }

        let candidates: [WatchProgressRecord]
        if mode == "full_push" {
            candidates = pull.toPush.map(\.record)
        } else {
            let pending = pull.toPush.filter { !$0.alreadySyncedOnlyLocal && $0.record.sync_pending == true }.map(\.record)
            let regular = pull.toPush.filter { !$0.alreadySyncedOnlyLocal && $0.record.sync_pending != true }.map(\.record)
            candidates = pending + Array(regular.prefix(max(0, pushLimit)))
        }

        var uploadedCount = 0
        var failedCount = 0
        if !candidates.isEmpty {
            let uploadRes = await account.reportProgressBatch(candidates)
            if !uploadRes.uploaded.isEmpty {
                let syncedAt = Int64(Date().timeIntervalSince1970 * 1000)
                _ = try? await userStore.markProgressSynced(uploadRes.uploaded, syncedAtMs: syncedAt)
                for item in uploadRes.uploaded {
                    lastUploadedBySeries[item.series_id] = LastUploadMemo(
                        atMs: syncedAt,
                        episodeIndex: item.episode_index,
                        positionSec: item.position_sec
                    )
                }
            }
            uploadedCount = uploadRes.uploaded.count
            failedCount = uploadRes.failed.count
            if uploadRes.authFailed {
                needRelogin = true
                lastError = "登录态已失效，请重新登录"
            }
        }

        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        if !needRelogin {
            lastError = failedCount > 0 ? "有 \(failedCount) 条进度暂未上传成功，稍后自动重试" : ""
            lastSyncAtMs = nowMs
        }
        let summary = ProgressSyncSummary(
            mode: mode,
            pulledMerged: pull.mergedCount,
            pushed: uploadedCount,
            failed: failedCount,
            skippedNoVid: pull.skippedNoVid,
            atMs: nowMs
        )
        lastSummary = summary
        lastNotice = "已合并 \(pull.mergedCount) 部云端记录，上传 \(uploadedCount) 部本地进度"
        CoreLogger.shared.info("ProgressSync", "双向同步完成: mode=\(mode), pulled=\(pull.mergedCount), pushed=\(uploadedCount), failed=\(failedCount)")
        return ProgressSyncOutcome(
            success: !needRelogin && failedCount == 0,
            needRelogin: needRelogin,
            notice: lastError.isEmpty ? lastNotice : lastError,
            summary: summary
        )
    }

    private func pullAndMergeLocal(enrich: Bool) async -> PullOutcome {
        let cloudRes = await account.fetchHistory(limit: 50, enrich: enrich)
        guard cloudRes.success else {
            let authInvalid = cloudRes.needLogin || cloudRes.authFailed
            if authInvalid {
                needRelogin = true
                lastError = cloudRes.notice.isEmpty ? "登录态已失效，请重新登录" : cloudRes.notice
            } else {
                lastError = cloudRes.notice.isEmpty ? "云端记录拉取失败" : cloudRes.notice
            }
            return PullOutcome(success: false, needRelogin: authInvalid, notice: lastError, toPush: [], mergedCount: 0, skippedNoVid: 0)
        }

        needRelogin = false
        lastPullAtMs = Int64(Date().timeIntervalSince1970 * 1000)

        let localList = await userStore.historyList()
        let deletedMap = await userStore.deletedHistoryMap()
        let localMap = Dictionary(uniqueKeysWithValues: localList.map { ($0.series_id, $0) })
        let cloudMap = Dictionary(uniqueKeysWithValues: cloudRes.items.map { ($0.seriesId, $0) })
        let allIds = Set(localMap.keys).union(cloudMap.keys)

        var toMerge: [CloudMergeEntry] = []
        var cloudWinIds = Set<String>()
        var toPush: [(WatchProgressRecord, Bool)] = []
        var skippedNoVid = 0

        for sid in allIds {
            let local = localMap[sid]
            let cloud = cloudMap[sid]

            if local == nil, let cloud {
                let deletedAt = deletedMap[sid] ?? 0
                if deletedAt > 0 && cloud.watchedAtMs <= deletedAt {
                    continue
                }
            }

            let resolved = ProgressConflictResolver.resolve(local: local, cloud: cloud)
            guard let merged = resolved.merged else { continue }

            switch resolved.winner {
            case .cloud:
                cloudWinIds.insert(sid)
                toMerge.append(CloudMergeEntry(record: merged, expectedLocalUpdatedAt: local?.updated_at))
            case .equal:
                if let local {
                    let needsUpdate = (local.sync_pending == true)
                        || (local.series_title.isEmpty && !merged.series_title.isEmpty)
                        || (local.cover.isEmpty && !merged.cover.isEmpty)
                        || (local.vid.isEmpty && !merged.vid.isEmpty)
                        || (local.episode_count == 0 && merged.episode_count > 0)
                        || (merged.watched_indexes.count > local.watched_indexes.count)
                    if needsUpdate {
                        toMerge.append(CloudMergeEntry(record: merged, expectedLocalUpdatedAt: local.updated_at))
                    }
                }
            case .local:
                if cloud != nil, let local {
                    let needsMeta = (merged.watched_indexes.count > local.watched_indexes.count)
                        || (local.series_title.isEmpty && !merged.series_title.isEmpty)
                        || (local.cover.isEmpty && !merged.cover.isEmpty)
                        || (local.episode_count == 0 && merged.episode_count > 0)
                    if needsMeta {
                        toMerge.append(CloudMergeEntry(record: merged, expectedLocalUpdatedAt: local.updated_at))
                    }
                }
                if Self.isValidUploadTarget(merged) {
                    let alreadySyncedOnlyLocal = (cloud == nil)
                        && (local?.sync_pending == false)
                        && ((local?.synced_at ?? 0) >= (local?.updated_at ?? 0))
                    toPush.append((merged, alreadySyncedOnlyLocal))
                } else if local != nil {
                    skippedNoVid += 1
                }
            }
        }

        let applied = (try? await userStore.applyCloudMergedHistory(toMerge)) ?? []
        let pulledMergedCount = applied.filter { cloudWinIds.contains($0) }.count
        toPush.sort { $0.0.updated_at > $1.0.updated_at }

        return PullOutcome(
            success: true,
            needRelogin: false,
            notice: "",
            toPush: toPush,
            mergedCount: pulledMergedCount,
            skippedNoVid: skippedNoVid
        )
    }

    private func shouldUploadProgress(_ progress: WatchProgressRecord, immediate: Bool) -> Bool {
        guard Self.isValidUploadTarget(progress) else { return false }
        guard let prev = lastUploadedBySeries[progress.series_id] else { return true }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let elapsed = nowMs - prev.atMs
        if immediate {
            if prev.episodeIndex == progress.episode_index
                && abs(progress.position_sec - prev.positionSec) < ProgressConflictResolver.tiePositionToleranceSec
                && elapsed < Self.immediateDedupeMs {
                return false
            }
            return true
        }
        if elapsed < Self.playbackThrottleMs { return false }
        if prev.episodeIndex == progress.episode_index && abs(progress.position_sec - prev.positionSec) < Self.playbackMinDeltaSec {
            return false
        }
        return true
    }

    private static func isValidUploadTarget(_ item: WatchProgressRecord) -> Bool {
        let sid = item.series_id
        let vid = item.vid
        return sid.count >= 6 && sid.count <= 30 && sid.allSatisfy({ $0.isASCII && $0.isNumber })
            && vid.count >= 6 && vid.count <= 30 && vid.allSatisfy({ $0.isASCII && $0.isNumber })
    }
}
