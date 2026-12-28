// SPDX-License-Identifier: GPL-3.0-only
// Streaming HTTP Range media reader with 64KB prefix probe, tail moov optimization,
// 512KB chunked sliding-window prefetch, CDN failover, and parallel-range fallback.

import Foundation

public struct MediaVariant: Sendable, Equatable, Codable {
    public let url: String
    public let contentKeyHex: String?
    public let codec: String
    public let source: String
    public let vid: String
    public let userAgent: String
    public let quality: String
    public let width: Int
    public let height: Int

    public init(
        url: String,
        contentKeyHex: String? = nil,
        codec: String,
        source: String = "app",
        vid: String,
        userAgent: String,
        quality: String = "",
        width: Int = 0,
        height: Int = 0
    ) {
        self.url = url
        self.contentKeyHex = contentKeyHex
        self.codec = codec
        self.source = source
        self.vid = vid
        self.userAgent = userAgent
        self.quality = quality
        self.width = width
        self.height = height
    }

    public var contentKeyData: Data? {
        guard let hex = contentKeyHex, !hex.isEmpty, let bytes = CryptoPrimitives.fromHex(hex) else { return nil }
        return Data(bytes)
    }
}

public protocol MediaByteSource: Sendable {
    var totalSize: Int { get }
    func streamRange(start: Int, end: Int) -> AsyncThrowingStream<Data, Error>
}

public final class InMemoryMediaSource: MediaByteSource, @unchecked Sendable {
    private let data: Data
    public var totalSize: Int { data.count }

    public init(data: Data) {
        self.data = data
    }

    public func streamRange(start: Int, end: Int) -> AsyncThrowingStream<Data, Error> {
        let clampedStart = max(0, min(start, data.count))
        let clampedEnd = max(clampedStart - 1, min(end, data.count - 1))
        let slice = clampedStart <= clampedEnd ? data.subdata(in: clampedStart..<(clampedEnd + 1)) : Data()
        return AsyncThrowingStream { continuation in
            if !slice.isEmpty {
                continuation.yield(slice)
            }
            continuation.finish()
        }
    }
}

public enum RangeMediaError: Error, LocalizedError, Sendable {
    case rangeUnsupported
    case invalidRangeResponse(String)
    case sizeOutOfRange
    case tooManyBoxes
    case missingMoov
    case invalidKey

    public var errorDescription: String? {
        switch self {
        case .rangeUnsupported: return "CDN does not support byte ranges"
        case .invalidRangeResponse(let msg): return msg
        case .sizeOutOfRange: return "MP4 size exceeds supported range"
        case .tooManyBoxes: return "Too many MP4 boxes"
        case .missingMoov: return "MP4 metadata is missing"
        case .invalidKey: return "Invalid CENC key"
        }
    }
}

public actor HostMetricsTracker {
    public static let shared = HostMetricsTracker()

    private struct Stat {
        var ewmaBps: Double
        var failScore: Double
        var updatedAt: TimeInterval
    }

    private var stats: [String: Stat] = [:]

    public init() {}

    public func record(host: String, ok: Bool, bytes: Int = 0, elapsedMs: Double = 0) {
        guard !host.isEmpty else { return }
        let now = Date().timeIntervalSince1970
        let prev = stats[host] ?? Stat(ewmaBps: 0, failScore: 0, updatedAt: now)
        let elapsedSince = max(0, now - prev.updatedAt)
        var failScore = prev.failScore * exp(-elapsedSince / 120.0)
        var ewmaBps = prev.ewmaBps
        if ok {
            if bytes > 0 {
                let bps = Double(bytes) / max(0.01, elapsedMs / 1000.0)
                ewmaBps = ewmaBps > 0 ? (ewmaBps * 0.65 + bps * 0.35) : bps
            }
            failScore = max(0, failScore - 0.5)
        } else {
            failScore = min(10, failScore + 2.0)
        }
        stats[host] = Stat(ewmaBps: ewmaBps, failScore: failScore, updatedAt: now)
        if stats.count > 64 {
            if let oldest = stats.min(by: { $0.value.updatedAt < $1.value.updatedAt })?.key {
                stats.removeValue(forKey: oldest)
            }
        }
    }

    public func score(urlString: String) -> Double {
        let host = URL(string: urlString)?.host?.lowercased() ?? ""
        let isKnownThrottled = host.contains("v9-reading-video") || urlString.lowercased().contains("v9-reading-video")
        guard let stat = stats[host] else {
            return isKnownThrottled ? -100 : 0
        }
        let elapsed = max(0, Date().timeIntervalSince1970 - stat.updatedAt)
        let failPenalty = stat.failScore * exp(-elapsed / 120.0) * 50.0
        let speedBonus = stat.ewmaBps > 0 ? min(80.0, stat.ewmaBps / (128.0 * 1024.0)) : 0
        let prior = isKnownThrottled ? -30.0 : 0.0
        return speedBonus + prior - failPenalty
    }
}

/// Progressive on-demand Range decrypting source matching src/server/services/rangeMedia.js.
public final class RangeMediaSource: MediaByteSource, @unchecked Sendable {
    private static let streamChunkBytes = 512 * 1024
    private static let prefetchWindow = 2
    private static let tailMoovMaxBytes = 4 * 1024 * 1024

    public let totalSize: Int
    private let remoteTotal: Int
    private let plan: MP4StreamingPlan
    private let keyBytes: [UInt8]
    private let prefix: Data
    private let candidates: [(url: URL, userAgent: String)]
    private let session: URLSession
    private let metrics: HostMetricsTracker
    private let lock = NSLock()
    private var activeCandidateIndex: Int = 0

    private init(
        remoteTotal: Int,
        plan: MP4StreamingPlan,
        keyBytes: [UInt8],
        prefix: Data,
        candidates: [(url: URL, userAgent: String)],
        session: URLSession,
        metrics: HostMetricsTracker
    ) {
        self.totalSize = plan.totalSize
        self.remoteTotal = remoteTotal
        self.plan = plan
        self.keyBytes = keyBytes
        self.prefix = prefix
        self.candidates = candidates
        self.session = session
        self.metrics = metrics
    }

    public static func prepare(
        variant: MediaVariant,
        alternates: [MediaVariant] = [],
        session: URLSession = .shared,
        metrics: HostMetricsTracker = .shared
    ) async throws -> RangeMediaSource {
        var seen = Set<String>()
        var candidateList: [(url: URL, userAgent: String)] = []
        for item in [variant] + alternates {
            guard WebMediaGuard.isPublicMediaURL(item.url),
                  !seen.contains(item.url),
                  let url = URL(string: item.url) else { continue }
            seen.insert(item.url)
            candidateList.append((url, item.userAgent.isEmpty ? variant.userAgent : item.userAgent))
        }
        guard let primary = candidateList.first else {
            throw MediaGuardError.securityBlocked("视频源地址未通过安全检查")
        }

        // 1. Probe first 64KB
        let (prefixData, total) = try await fetchRange(
            url: primary.url,
            userAgent: primary.userAgent,
            start: 0,
            end: 65535,
            expectedTotal: nil,
            allowShortEnd: true,
            session: session,
            metrics: metrics
        )
        guard total >= 8 && total <= 1024 * 1024 * 1024 else {
            throw RangeMediaError.sizeOutOfRange
        }

        var tailBuf: Data? = nil
        var tailStart: Int = -1

        func readBytes(_ start: Int, _ end: Int) async throws -> Data {
            if end < prefixData.count {
                return prefixData.subdata(in: start..<(end + 1))
            }
            if let tail = tailBuf, start >= tailStart, end < tailStart + tail.count {
                return tail.subdata(in: (start - tailStart)..<(end - tailStart + 1))
            }
            let (chunk, _) = try await fetchRange(
                url: primary.url,
                userAgent: primary.userAgent,
                start: start,
                end: end,
                expectedTotal: total,
                allowShortEnd: false,
                session: session,
                metrics: metrics
            )
            return chunk
        }

        var topBoxes: [MP4TopBox] = []
        var metadata: Data? = nil
        var offset = 0
        while offset < total {
            guard topBoxes.count < 128 else { throw RangeMediaError.tooManyBoxes }
            if offset >= prefixData.count && tailBuf == nil && (total - offset) <= tailMoovMaxBytes {
                tailBuf = try await readBytes(offset, total - 1)
                tailStart = offset
            }
            let headerData = try await readBytes(offset, min(offset + 15, total - 1))
            let header = Array(headerData)
            var size = Int(CryptoPrimitives.readUInt32BE(header, at: 0))
            let minimum = size == 1 ? 16 : 8
            if size == 1 {
                guard header.count >= 16 else { throw MP4DecryptError.truncatedHeader }
                let ext = CryptoPrimitives.readUInt64BE(header, at: 8)
                guard ext <= UInt64(Int.max) else { throw MP4DecryptError.invalidBoxSize }
                size = Int(ext)
            } else if size == 0 {
                size = total - offset
            }
            guard size >= minimum && offset + size <= total else {
                throw MP4DecryptError.invalidBoxSize
            }
            let type = String(bytes: header[4..<8], encoding: .isoLatin1) ?? ""
            topBoxes.append(MP4TopBox(offset: offset, size: size, type: type))
            if type == "moov" {
                guard metadata == nil && size <= 4 * 1024 * 1024 else {
                    throw RangeMediaError.invalidRangeResponse("Unsupported MP4 metadata")
                }
                metadata = try await readBytes(offset, offset + size - 1)
            }
            offset += size
        }

        guard let moovData = metadata else { throw RangeMediaError.missingMoov }
        let plan = try CENCMP4Decryptor.createStreamingPlan(metadata: moovData, topBoxes: topBoxes, totalSize: total)
        let keyBytes = variant.contentKeyData.map { Array($0) } ?? []
        if plan.encrypted && keyBytes.count != 16 {
            throw RangeMediaError.invalidKey
        }
        CoreLogger.shared.info(
            "RangeMedia",
            "MP4 CENC 元数据解析完成: total=\(total), boxes=[\(topBoxes.map(\.type).joined(separator: ","))], samples=\(plan.samples.count)"
        )
        return RangeMediaSource(
            remoteTotal: total,
            plan: plan,
            keyBytes: keyBytes,
            prefix: prefixData,
            candidates: candidateList,
            session: session,
            metrics: metrics
        )
    }

    public func streamRange(start: Int, end: Int) -> AsyncThrowingStream<Data, Error> {
        AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    for segment in self.plan.segments {
                        try Task.checkCancellation()
                        let from = max(start, segment.start)
                        let to = min(end, segment.start + segment.size - 1)
                        if from > to { continue }
                        if let buffer = segment.buffer {
                            let slice = buffer.subdata(in: (from - segment.start)..<(to - segment.start + 1))
                            continuation.yield(slice)
                            continue
                        }
                        guard let segRemote = segment.remoteOffset else { continue }

                        // Split segment into prefix-hit + 512KB chunks
                        var chunkSpecs: [(remote: Int, length: Int)] = []
                        var pos = from
                        while pos <= to {
                            let remote = segRemote + (pos - segment.start)
                            var length = min(Self.streamChunkBytes, to - pos + 1)
                            if remote < self.prefix.count && remote + length > self.prefix.count {
                                length = self.prefix.count - remote
                            }
                            chunkSpecs.append((remote, length))
                            pos += length
                        }

                        // Sliding window prefetch (2 concurrent chunks)
                        var inFlight: [Int: Task<Data, Error>] = [:]
                        func launch(_ idx: Int) {
                            guard idx < chunkSpecs.count, inFlight[idx] == nil else { return }
                            let spec = chunkSpecs[idx]
                            inFlight[idx] = Task {
                                var bytes = try await self.fetchChunkWithFailover(remote: spec.remote, length: spec.length)
                                try CENCMP4Decryptor.decryptChunkInPlace(
                                    &bytes,
                                    remoteOffset: spec.remote,
                                    plan: self.plan,
                                    key: self.keyBytes
                                )
                                return Data(bytes)
                            }
                        }

                        defer {
                            for pending in inFlight.values { pending.cancel() }
                        }

                        for i in 0..<min(Self.prefetchWindow, chunkSpecs.count) {
                            launch(i)
                        }
                        for i in 0..<chunkSpecs.count {
                            try Task.checkCancellation()
                            launch(i + Self.prefetchWindow - 1)
                            if let chunkTask = inFlight.removeValue(forKey: i) {
                                let data = try await chunkTask.value
                                continuation.yield(data)
                            }
                        }
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in
                task.cancel()
            }
        }
    }

    private func fetchChunkWithFailover(remote: Int, length: Int) async throws -> [UInt8] {
        try Task.checkCancellation()
        if remote + length <= prefix.count {
            return Array(prefix.subdata(in: remote..<(remote + length)))
        }
        let count = candidates.count
        let startIdx: Int = lock.withLock { activeCandidateIndex }
        var lastError: Error?

        for attempt in 0..<count {
            try Task.checkCancellation()
            let idx = (startIdx + attempt) % count
            let cand = candidates[idx]
            do {
                let (data, _) = try await Self.fetchRange(
                    url: cand.url,
                    userAgent: cand.userAgent,
                    start: remote,
                    end: remote + length - 1,
                    expectedTotal: remoteTotal,
                    allowShortEnd: false,
                    session: session,
                    metrics: metrics
                )
                if idx != startIdx {
                    lock.withLock { activeCandidateIndex = idx }
                }
                return Array(data)
            } catch {
                if Task.isCancelled { throw error }
                lastError = error
            }
        }
        throw lastError ?? RangeMediaError.invalidRangeResponse("Invalid streaming media range")
    }

    /// Parallel range download fallback for full episode decryption (matches streamService.js downloadWithParallelRanges).
    public static func downloadAndDecryptFull(
        variant: MediaVariant,
        session: URLSession = .shared,
        metrics: HostMetricsTracker = .shared,
        maxConcurrency: Int = 6
    ) async throws -> InMemoryMediaSource {
        guard WebMediaGuard.isPublicMediaURL(variant.url), let url = URL(string: variant.url) else {
            throw MediaGuardError.securityBlocked("视频源地址未通过安全检查")
        }

        let probeResult: (data: Data, total: Int?) = try await {
            var req = URLRequest(url: url)
            req.httpMethod = "GET"
            req.timeoutInterval = 15
            req.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
            req.setValue("bytes=0-0", forHTTPHeaderField: "Range")
            if !variant.userAgent.isEmpty {
                req.setValue(variant.userAgent, forHTTPHeaderField: "User-Agent")
            }
            let (data, response) = try await session.data(for: req)
            guard let http = response as? HTTPURLResponse else {
                throw RangeMediaError.invalidRangeResponse("Invalid HTTP response")
            }
            if http.statusCode == 200 {
                return (data, nil)
            }
            guard http.statusCode == 206,
                  let cr = http.value(forHTTPHeaderField: "Content-Range"),
                  let parsed = parseContentRange(cr) else {
                throw RangeMediaError.invalidRangeResponse("Invalid range probe")
            }
            return (data, parsed.total)
        }()

        let rawMP4: Data
        if let total = probeResult.total, total > 0, total <= 64 * 1024 * 1024 {
            let cap = max(1, min(8, maxConcurrency))
            let concurrency = min(total, cap, max(4, (total + 1024 * 1024 - 1) / (1024 * 1024)))
            let chunkSize = (total + concurrency - 1) / concurrency
            var ranges: [(Int, Int, Int)] = []
            for idx in 0..<concurrency {
                let s = idx * chunkSize
                let e = min(total - 1, (idx + 1) * chunkSize - 1)
                if s <= e { ranges.append((idx, s, e)) }
            }

            let chunks: [(Int, Data)] = try await withThrowingTaskGroup(of: (Int, Data).self) { group in
                for (idx, s, e) in ranges {
                    group.addTask {
                        let (chunk, _) = try await fetchRange(
                            url: url,
                            userAgent: variant.userAgent,
                            start: s,
                            end: e,
                            expectedTotal: total,
                            allowShortEnd: false,
                            session: session,
                            metrics: metrics
                        )
                        return (idx, chunk)
                    }
                }
                var collected: [(Int, Data)] = []
                for try await item in group {
                    collected.append(item)
                }
                return collected.sorted { $0.0 < $1.0 }
            }

            var merged = Data(capacity: total)
            for (_, chunk) in chunks {
                merged.append(chunk)
            }
            rawMP4 = merged
        } else {
            rawMP4 = probeResult.data
        }

        let decrypted = try CENCMP4Decryptor.decryptMP4Buffer(rawMP4, key: variant.contentKeyData)
        return InMemoryMediaSource(data: decrypted)
    }

    private static func fetchRange(
        url: URL,
        userAgent: String,
        start: Int,
        end: Int,
        expectedTotal: Int?,
        allowShortEnd: Bool,
        session: URLSession,
        metrics: HostMetricsTracker
    ) async throws -> (Data, Int) {
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.timeoutInterval = 15
        req.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        req.setValue("bytes=\(start)-\(end)", forHTTPHeaderField: "Range")
        if !userAgent.isEmpty {
            req.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        }

        let host = url.host?.lowercased() ?? ""
        let t0 = Date()
        let (data, response): (Data, URLResponse)
        do {
            (data, response) = try await session.data(for: req)
        } catch {
            if !Task.isCancelled {
                await metrics.record(host: host, ok: false)
            }
            throw error
        }

        guard let http = response as? HTTPURLResponse else {
            await metrics.record(host: host, ok: false)
            throw RangeMediaError.invalidRangeResponse("Invalid CDN response")
        }
        if http.statusCode == 200 {
            throw RangeMediaError.rangeUnsupported
        }
        guard http.statusCode == 206,
              let cr = http.value(forHTTPHeaderField: "Content-Range"),
              let parsed = parseContentRange(cr),
              parsed.start == start,
              (expectedTotal == nil || parsed.total == expectedTotal) else {
            await metrics.record(host: host, ok: false)
            throw RangeMediaError.invalidRangeResponse("Invalid CDN range response")
        }
        let expectedEnd = allowShortEnd ? min(parsed.total - 1, end) : end
        guard parsed.end == expectedEnd, data.count == (expectedEnd - start + 1) else {
            await metrics.record(host: host, ok: false)
            throw RangeMediaError.invalidRangeResponse("Invalid CDN range length")
        }

        let elapsedMs = Date().timeIntervalSince(t0) * 1000.0
        await metrics.record(host: host, ok: true, bytes: data.count, elapsedMs: elapsedMs)
        return (data, parsed.total)
    }

    private static func parseContentRange(_ header: String) -> (start: Int, end: Int, total: Int)? {
        let trimmed = header.trimmingCharacters(in: .whitespaces)
        guard trimmed.lowercased().hasPrefix("bytes ") else { return nil }
        let body = trimmed.dropFirst(6)
        let parts = body.split(separator: "/")
        guard parts.count == 2, let total = Int(parts[1]) else { return nil }
        let rangeParts = parts[0].split(separator: "-")
        guard rangeParts.count == 2, let start = Int(rangeParts[0]), let end = Int(rangeParts[1]) else { return nil }
        return (start, end, total)
    }
}
