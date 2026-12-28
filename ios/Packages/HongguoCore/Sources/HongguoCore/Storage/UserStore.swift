// SPDX-License-Identifier: GPL-3.0-only
// Desktop-compatible atomic JSON persistence (user_data.json + .bak) with import/export
// matching src/server/services/storeService.js.

import Foundation

public struct WatchProgressRecord: Codable, Sendable, Equatable, Identifiable {
    public var id: String { series_id }
    public let series_id: String
    public var series_title: String
    public var cover: String
    public var episode_index: Int
    public var episode_count: Int
    public var vid: String
    public var position_sec: Double
    public var duration_sec: Double
    public var watched_indexes: [Int]
    public var updated_at: Int64
    public var sync_pending: Bool?
    public var synced_at: Int64?

    public init(
        series_id: String,
        series_title: String = "",
        cover: String = "",
        episode_index: Int = 1,
        episode_count: Int = 0,
        vid: String = "",
        position_sec: Double = 0,
        duration_sec: Double = 0,
        watched_indexes: [Int] = [],
        updated_at: Int64 = Int64(Date().timeIntervalSince1970 * 1000),
        sync_pending: Bool? = true,
        synced_at: Int64? = 0
    ) {
        self.series_id = series_id
        self.series_title = series_title
        self.cover = cover
        self.episode_index = max(1, episode_index)
        self.episode_count = max(0, episode_count)
        self.vid = vid
        self.position_sec = max(0, position_sec)
        self.duration_sec = max(0, duration_sec)
        self.watched_indexes = watched_indexes
        self.updated_at = updated_at
        self.sync_pending = sync_pending
        self.synced_at = synced_at
    }
}

public struct FavoriteRecord: Codable, Sendable, Equatable, Identifiable {
    public var id: String { series_id }
    public let series_id: String
    public var series_title: String
    public var cover: String
    public var updated_at: Int64

    public init(
        series_id: String,
        series_title: String = "",
        cover: String = "",
        updated_at: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) {
        self.series_id = series_id
        self.series_title = series_title
        self.cover = cover
        self.updated_at = updated_at
    }
}

public struct PlayerPreferences: Codable, Sendable, Equatable {
    public var danmakuEnabled: Bool?
    public var danmakuSpeed: String?       // "fast" | "medium" | "slow"
    public var danmakuRows: Int?           // 1 | 3 | 5
    public var danmakuOpacity: Double?     // 0.1 ... 1.0
    public var danmakuLikesPriority: Bool?
    public var volume: Double?
    public var isMuted: Bool?
    public var playbackRate: String?       // "0.75" | "1.0" | "1.25" | "1.5" | "2.0" | "3.0"
    public var fitMode: String?            // "contain" | "cover"
    public var autoNextEpisode: Bool?
    public var themeMode: String?          // "dark" | "system"

    public init(
        danmakuEnabled: Bool? = true,
        danmakuSpeed: String? = "medium",
        danmakuRows: Int? = 3,
        danmakuOpacity: Double? = 0.85,
        danmakuLikesPriority: Bool? = false,
        volume: Double? = nil,
        isMuted: Bool? = nil,
        playbackRate: String? = "1.0",
        fitMode: String? = "cover",
        autoNextEpisode: Bool? = true,
        themeMode: String? = "dark"
    ) {
        self.danmakuEnabled = danmakuEnabled
        self.danmakuSpeed = danmakuSpeed
        self.danmakuRows = danmakuRows
        self.danmakuOpacity = danmakuOpacity
        self.danmakuLikesPriority = danmakuLikesPriority
        self.volume = volume
        self.isMuted = isMuted
        self.playbackRate = playbackRate
        self.fitMode = fitMode
        self.autoNextEpisode = autoNextEpisode
        self.themeMode = themeMode
    }
}

public struct UserStoreState: Codable, Sendable, Equatable {
    public var history: [String: WatchProgressRecord]
    public var deletedHistory: [String: Int64]
    public var searchHistory: [String]
    public var preferences: PlayerPreferences
    public var favorites: [String: FavoriteRecord]

    public init(
        history: [String: WatchProgressRecord] = [:],
        deletedHistory: [String: Int64] = [:],
        searchHistory: [String] = [],
        preferences: PlayerPreferences = PlayerPreferences(),
        favorites: [String: FavoriteRecord] = [:]
    ) {
        self.history = history
        self.deletedHistory = deletedHistory
        self.searchHistory = searchHistory
        self.preferences = preferences
        self.favorites = favorites
    }

    enum CodingKeys: String, CodingKey {
        case history, deletedHistory, searchHistory, preferences, favorites
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.history = (try? c.decode([String: WatchProgressRecord].self, forKey: .history)) ?? [:]
        self.deletedHistory = (try? c.decode([String: Int64].self, forKey: .deletedHistory)) ?? [:]
        self.searchHistory = (try? c.decode([String].self, forKey: .searchHistory)) ?? []
        self.preferences = (try? c.decode(PlayerPreferences.self, forKey: .preferences)) ?? PlayerPreferences()
        self.favorites = (try? c.decode([String: FavoriteRecord].self, forKey: .favorites)) ?? [:]
    }
}

public enum UserStoreError: Error, LocalizedError, Sendable {
    case invalidSeriesId
    case invalidImportFormat

    public var errorDescription: String? {
        switch self {
        case .invalidSeriesId: return "无效的 series_id"
        case .invalidImportFormat: return "导入的 JSON 文件格式无效"
        }
    }
}

public struct CloudMergeEntry: Sendable, Equatable {
    public let record: WatchProgressRecord
    public let expectedLocalUpdatedAt: Int64?

    public init(record: WatchProgressRecord, expectedLocalUpdatedAt: Int64? = nil) {
        self.record = record
        self.expectedLocalUpdatedAt = expectedLocalUpdatedAt
    }
}

/// Actor-isolated desktop-compatible user store with atomic `.tmp` + `.bak` writes and JSON import/export.
public actor UserStore {
    private static let maxHistoryEntries = 1000
    private static let maxDeletedTombstones = 500
    private static let maxSearchHistory = 10

    private let dataURL: URL
    private let backupURL: URL
    private var state: UserStoreState

    public init(directory: URL) {
        self.dataURL = directory.appendingPathComponent("user_data.json")
        self.backupURL = directory.appendingPathComponent("user_data.json.bak")
        self.state = Self.loadFromDisk(primary: self.dataURL, backup: self.backupURL) ?? UserStoreState()
    }

    public static func defaultAppDirectory() -> URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return base.appendingPathComponent("HongguoOpenPlayer", isDirectory: true)
    }

    // MARK: - Queries

    public func snapshot() -> UserStoreState { state }

    public func historyList() -> [WatchProgressRecord] {
        state.history.values.sorted { $0.updated_at > $1.updated_at }
    }

    public func progress(for seriesId: String) -> WatchProgressRecord? {
        state.history[seriesId]
    }

    public func favoritesList() -> [FavoriteRecord] {
        state.favorites.values.sorted { $0.updated_at > $1.updated_at }
    }

    public func isFavorite(_ seriesId: String) -> Bool {
        state.favorites[seriesId] != nil
    }

    public func searchHistory() -> [String] {
        state.searchHistory
    }

    public func preferences() -> PlayerPreferences {
        state.preferences
    }

    public func deletedHistoryMap() -> [String: Int64] {
        state.deletedHistory
    }

    public func pendingSyncCount() -> Int {
        state.history.values.filter { item in
            item.sync_pending == true && Self.isValidVid(item.vid)
        }.count
    }

    @discardableResult
    public func applyCloudMergedHistory(_ entries: [CloudMergeEntry]) throws -> [String] {
        guard !entries.isEmpty else { return [] }
        var applied: [String] = []
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)

        for entry in entries {
            let rec = entry.record
            let sid = rec.series_id
            guard Self.isValidSeriesId(sid) else { continue }
            let recordUpdatedAt = rec.updated_at > 0 ? rec.updated_at : nowMs
            let deletedAt = state.deletedHistory[sid] ?? 0
            if deletedAt > 0 && recordUpdatedAt <= deletedAt {
                continue
            }
            let current = state.history[sid]
            if let current, let expected = entry.expectedLocalUpdatedAt, current.updated_at > expected {
                continue
            }
            if deletedAt > 0 && recordUpdatedAt > deletedAt {
                state.deletedHistory.removeValue(forKey: sid)
            }

            var watchedSet = Set(current?.watched_indexes ?? [])
            for idx in rec.watched_indexes where idx > 0 {
                watchedSet.insert(idx)
            }
            if rec.episode_index >= 1 {
                watchedSet.insert(rec.episode_index)
            }

            let sanitizedTitle = Self.sanitizeText(rec.series_title)
            let sanitizedCover = Self.sanitizeURL(rec.cover)
            let sanitizedVid = Self.isValidVid(rec.vid) ? rec.vid : ""

            let merged = WatchProgressRecord(
                series_id: sid,
                series_title: sanitizedTitle.isEmpty ? (current?.series_title ?? "") : sanitizedTitle,
                cover: sanitizedCover.isEmpty ? (current?.cover ?? "") : sanitizedCover,
                episode_index: max(1, rec.episode_index),
                episode_count: rec.episode_count > 0 ? rec.episode_count : (current?.episode_count ?? 0),
                vid: sanitizedVid.isEmpty ? (current?.vid ?? "") : sanitizedVid,
                position_sec: max(0, rec.position_sec),
                duration_sec: rec.duration_sec > 0 ? rec.duration_sec : (current?.duration_sec ?? 0),
                watched_indexes: Array(watchedSet).sorted().prefix(10_000).map { $0 },
                updated_at: recordUpdatedAt,
                sync_pending: rec.sync_pending ?? false,
                synced_at: rec.synced_at ?? 0
            )
            state.history[sid] = merged
            applied.append(sid)
        }

        if !applied.isEmpty {
            pruneHistory()
            try saveToDisk()
        }
        return applied
    }

    @discardableResult
    public func markProgressSynced(
        _ items: [WatchProgressRecord],
        syncedAtMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) throws -> [String] {
        guard !items.isEmpty else { return [] }
        var marked: [String] = []
        for item in items {
            let sid = item.series_id
            guard var current = state.history[sid] else { continue }
            if item.updated_at > 0 && current.updated_at > item.updated_at {
                continue
            }
            current.sync_pending = false
            current.synced_at = syncedAtMs
            state.history[sid] = current
            marked.append(sid)
        }
        if !marked.isEmpty {
            try saveToDisk()
        }
        return marked
    }

    private static func isValidVid(_ id: String) -> Bool {
        id.count >= 6 && id.count <= 30 && id.allSatisfy { $0.isASCII && $0.isNumber }
    }

    // MARK: - Mutations

    @discardableResult
    public func updateProgress(
        seriesId: String,
        seriesTitle: String,
        cover: String,
        episodeIndex: Int,
        episodeCount: Int = 0,
        vid: String,
        positionSec: Double,
        durationSec: Double,
        updatedAtMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) throws -> WatchProgressRecord {
        guard Self.isValidSeriesId(seriesId) else { throw UserStoreError.invalidSeriesId }
        let prev = state.history[seriesId]
        var watched = Set(prev?.watched_indexes ?? [])
        if episodeIndex >= 1 { watched.insert(episodeIndex) }

        let record = WatchProgressRecord(
            series_id: seriesId,
            series_title: seriesTitle.isEmpty ? (prev?.series_title ?? "") : Self.sanitizeText(seriesTitle),
            cover: cover.isEmpty ? (prev?.cover ?? "") : Self.sanitizeURL(cover),
            episode_index: max(1, episodeIndex),
            episode_count: episodeCount > 0 ? episodeCount : (prev?.episode_count ?? 0),
            vid: vid.isEmpty ? (prev?.vid ?? "") : vid,
            position_sec: max(0, positionSec),
            duration_sec: max(0, durationSec),
            watched_indexes: Array(watched).sorted(),
            updated_at: updatedAtMs,
            sync_pending: true,
            synced_at: prev?.synced_at ?? 0
        )

        state.history[seriesId] = record
        pruneHistory()
        if let deletedAt = state.deletedHistory[seriesId], updatedAtMs > deletedAt {
            state.deletedHistory.removeValue(forKey: seriesId)
        }
        try saveToDisk()
        return record
    }

    public func removeHistoryItem(_ seriesId: String, deletedAtMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) throws {
        guard Self.isValidSeriesId(seriesId) else { throw UserStoreError.invalidSeriesId }
        state.history.removeValue(forKey: seriesId)
        state.deletedHistory[seriesId] = deletedAtMs
        pruneTombstones()
        try saveToDisk()
    }

    public func clearHistory() throws {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        for sid in state.history.keys {
            state.deletedHistory[sid] = nowMs
        }
        state.history.removeAll()
        pruneTombstones()
        try saveToDisk()
    }

    @discardableResult
    public func toggleFavorite(seriesId: String, seriesTitle: String, cover: String) throws -> Bool {
        guard Self.isValidSeriesId(seriesId) else { throw UserStoreError.invalidSeriesId }
        if state.favorites[seriesId] != nil {
            state.favorites.removeValue(forKey: seriesId)
            try saveToDisk()
            return false
        } else {
            let fav = FavoriteRecord(
                series_id: seriesId,
                series_title: Self.sanitizeText(seriesTitle),
                cover: Self.sanitizeURL(cover),
                updated_at: Int64(Date().timeIntervalSince1970 * 1000)
            )
            state.favorites[seriesId] = fav
            try saveToDisk()
            return true
        }
    }

    public func addSearchHistory(_ keyword: String) throws {
        let trimmed = keyword.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 200 else { return }
        var next = state.searchHistory.filter { $0 != trimmed }
        next.insert(trimmed, at: 0)
        state.searchHistory = Array(next.prefix(Self.maxSearchHistory))
        try saveToDisk()
    }

    public func removeSearchHistory(_ keyword: String) throws {
        state.searchHistory.removeAll { $0 == keyword }
        try saveToDisk()
    }

    public func clearSearchHistory() throws {
        state.searchHistory.removeAll()
        try saveToDisk()
    }

    public func updatePreferences(_ mutate: (inout PlayerPreferences) -> Void) throws {
        mutate(&state.preferences)
        try saveToDisk()
    }

    // MARK: - Desktop JSON Import / Export

    public func exportJSONData() throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        return try encoder.encode(state)
    }

    /// Imports desktop/iOS `user_data.json`. When `merge` is true, keeps newer timestamps for history/favorites.
    public func importJSONData(_ data: Data, merge: Bool = true) throws {
        let incoming: UserStoreState
        do {
            incoming = try JSONDecoder().decode(UserStoreState.self, from: data)
        } catch {
            throw UserStoreError.invalidImportFormat
        }

        if !merge {
            state = incoming
        } else {
            for (sid, rec) in incoming.history where Self.isValidSeriesId(sid) {
                if let existing = state.history[sid] {
                    if rec.updated_at >= existing.updated_at {
                        state.history[sid] = rec
                    }
                } else {
                    state.history[sid] = rec
                }
            }
            for (sid, fav) in incoming.favorites where Self.isValidSeriesId(sid) {
                if let existing = state.favorites[sid] {
                    if fav.updated_at >= existing.updated_at {
                        state.favorites[sid] = fav
                    }
                } else {
                    state.favorites[sid] = fav
                }
            }
            for (sid, ts) in incoming.deletedHistory where Self.isValidSeriesId(sid) {
                state.deletedHistory[sid] = max(state.deletedHistory[sid] ?? 0, ts)
            }
            var mergedSearch = state.searchHistory
            for kw in incoming.searchHistory where !mergedSearch.contains(kw) {
                mergedSearch.append(kw)
            }
            state.searchHistory = Array(mergedSearch.prefix(Self.maxSearchHistory))
        }
        pruneHistory()
        pruneTombstones()
        try saveToDisk()
    }

    // MARK: - Atomic Disk I/O

    private func pruneHistory() {
        guard state.history.count > Self.maxHistoryEntries else { return }
        let sorted = state.history.sorted { $0.value.updated_at > $1.value.updated_at }
        state.history = Dictionary(uniqueKeysWithValues: sorted.prefix(Self.maxHistoryEntries).map { ($0.key, $0.value) })
    }

    private func pruneTombstones() {
        guard state.deletedHistory.count > Self.maxDeletedTombstones else { return }
        let sorted = state.deletedHistory.sorted { $0.value > $1.value }
        state.deletedHistory = Dictionary(uniqueKeysWithValues: sorted.prefix(Self.maxDeletedTombstones).map { ($0.key, $0.value) })
    }

    private static func loadFromDisk(primary: URL, backup: URL) -> UserStoreState? {
        for url in [primary, backup] {
            guard let data = try? Data(contentsOf: url),
                  let decoded = try? JSONDecoder().decode(UserStoreState.self, from: data) else {
                continue
            }
            return decoded
        }
        return nil
    }

    private func saveToDisk() throws {
        let fm = FileManager.default
        let dir = dataURL.deletingLastPathComponent()
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)

        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let payload = try encoder.encode(state)

        let tmpURL = dir.appendingPathComponent("user_data.\(UUID().uuidString).tmp")
        try payload.write(to: tmpURL, options: .atomic)

        if fm.fileExists(atPath: dataURL.path) {
            let bakTmp = dir.appendingPathComponent("user_data.\(UUID().uuidString).bak.tmp")
            try? fm.copyItem(at: dataURL, to: bakTmp)
            if fm.fileExists(atPath: bakTmp.path) {
                _ = try? fm.replaceItemAt(backupURL, withItemAt: bakTmp)
            }
        }
        _ = try fm.replaceItemAt(dataURL, withItemAt: tmpURL)
    }

    private static func isValidSeriesId(_ id: String) -> Bool {
        !id.isEmpty && id.count <= 30 && id.allSatisfy { $0.isASCII && $0.isNumber }
    }

    private static func sanitizeText(_ text: String, maxLen: Int = 300) -> String {
        let cleaned = text.unicodeScalars.filter { $0.value >= 0x20 && $0.value != 0x7F }
        return String(String(cleaned).trimmingCharacters(in: .whitespacesAndNewlines).prefix(maxLen))
    }

    private static func sanitizeURL(_ value: String) -> String {
        let trimmed = sanitizeText(value, maxLen: 2048)
        let lower = trimmed.lowercased()
        if lower.hasPrefix("http://") || lower.hasPrefix("https://") {
            return trimmed
        }
        return ""
    }
}
