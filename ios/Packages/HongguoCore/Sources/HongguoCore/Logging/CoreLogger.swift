// SPDX-License-Identifier: GPL-3.0-only
// Lightweight thread-safe ring-buffer logger for HongguoCore diagnostics.

import Foundation
import os

public enum CoreLogLevel: String, Codable, Sendable {
    case debug = "DEBUG"
    case info = "INFO"
    case warn = "WARN"
    case error = "ERROR"
}

public struct CoreLogEntry: Codable, Sendable, Identifiable {
    public let id: UUID
    public let timestamp: Date
    public let level: CoreLogLevel
    public let category: String
    public let message: String

    public init(id: UUID = UUID(), timestamp: Date = Date(), level: CoreLogLevel, category: String, message: String) {
        self.id = id
        self.timestamp = timestamp
        self.level = level
        self.category = category
        self.message = message
    }

    public var formattedLine: String {
        let iso = Self.formatter.string(from: timestamp)
        return "[\(iso)] [\(level.rawValue)] [\(category)] \(message)"
    }

    private static let formatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
}

public final class CoreLogger: @unchecked Sendable {
    public static let shared = CoreLogger()

    private let lock = NSLock()
    private var entries: [CoreLogEntry] = []
    private let maxEntries: Int
    private let osLogger = Logger(subsystem: "com.bigli99.hongguo.openplayer", category: "Core")

    public init(maxEntries: Int = 500) {
        self.maxEntries = max(50, maxEntries)
    }

    public func log(_ level: CoreLogLevel, category: String, _ message: String) {
        let entry = CoreLogEntry(level: level, category: category, message: message)
        lock.lock()
        entries.append(entry)
        if entries.count > maxEntries {
            entries.removeFirst(entries.count - maxEntries)
        }
        lock.unlock()

        switch level {
        case .debug: osLogger.debug("[\(category, privacy: .public)] \(message, privacy: .public)")
        case .info: osLogger.info("[\(category, privacy: .public)] \(message, privacy: .public)")
        case .warn: osLogger.warning("[\(category, privacy: .public)] \(message, privacy: .public)")
        case .error: osLogger.error("[\(category, privacy: .public)] \(message, privacy: .public)")
        }
    }

    public func debug(_ category: String, _ message: String) { log(.debug, category: category, message) }
    public func info(_ category: String, _ message: String) { log(.info, category: category, message) }
    public func warn(_ category: String, _ message: String) { log(.warn, category: category, message) }
    public func error(_ category: String, _ message: String) { log(.error, category: category, message) }

    public func recentEntries(limit: Int = 200) -> [CoreLogEntry] {
        lock.lock()
        defer { lock.unlock() }
        if entries.count <= limit { return entries }
        return Array(entries.suffix(limit))
    }

    public func exportText(limit: Int = 500) -> String {
        recentEntries(limit: limit).map(\.formattedLine).joined(separator: "\n")
    }

    public func clear() {
        lock.lock()
        entries.removeAll()
        lock.unlock()
    }
}
