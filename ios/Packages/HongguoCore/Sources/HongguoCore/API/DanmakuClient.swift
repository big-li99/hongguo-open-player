// SPDX-License-Identifier: GPL-3.0-only
// Official timed danmaku fetcher matching src/server/native/danmaku.js.

import Foundation

public actor DanmakuClient {
    public static let baseURL = "https://api5-normal-sinfonlineb.fqnovel.com"
    public static let userAgent = "com.phoenix.read/73532 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3; Cronet/TTNetVersion:04657795 2026-01-23 QuicVersion:c67e9834 2025-09-08)"

    private static let maxTextLen = 200
    private static let maxTimeSeconds: Double = 604_800
    private static let pageCount = 90
    private static let maxPages = 40
    private static let maxItems = 3000
    private static let effectiveDurationMs = 3_600_000
    private static let maxDurationMs = 24 * 60 * 60 * 1000
    private static let maxEmptyPages = 5
    private static let pageGapNs: UInt64 = 120_000_000
    private static let cacheTTLOkMs: Int64 = 5 * 60 * 1000
    private static let cacheTTLFailMs: Int64 = 15 * 1000

    private struct CacheEntry {
        let expiresAtMs: Int64
        let result: DanmakuResult
    }

    private let deviceManager: PlaybackDeviceManager
    private let session: URLSession
    private var cache: [String: CacheEntry] = [:]
    private var fallbackDevice: (deviceId: String, installId: String)?

    public init(deviceManager: PlaybackDeviceManager, session: URLSession = .shared) {
        self.deviceManager = deviceManager
        self.session = session
    }

    public func clearCache() {
        cache.removeAll()
    }

    public func fetchDanmaku(seriesId: String, vid: String, fresh: Bool = false, limit: Int = 3000) async -> DanmakuResult {
        let sid = seriesId.trimmingCharacters(in: .whitespacesAndNewlines)
        let episodeId = vid.trimmingCharacters(in: .whitespacesAndNewlines)
        guard sid.count >= 6, sid.count <= 30, sid.allSatisfy({ $0.isASCII && $0.isNumber }),
              episodeId.count >= 6, episodeId.count <= 30, episodeId.allSatisfy({ $0.isASCII && $0.isNumber }) else {
            return finalize(seriesId: sid, vid: episodeId, items: [], truncated: false, error: "仅红果来源的剧集支持弹幕")
        }

        let cacheKey = "\(sid):\(episodeId)"
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        if !fresh, let hit = cache[cacheKey], hit.expiresAtMs > nowMs {
            return present(hit.result, limit: limit)
        }

        let (deviceId, installId) = await resolveIdentity()
        var collected: [DanmakuItem] = []
        var seen = Set<String>()
        var start = 0
        var duration = Self.effectiveDurationMs
        var cursor = ""
        var emptyPages = 0
        var truncated = false
        var failure = ""

        for page in 0..<Self.maxPages {
            if Task.isCancelled {
                failure = "弹幕请求已取消"
                break
            }
            if page > 0 {
                try? await Task.sleep(nanoseconds: Self.pageGapNs)
                if Task.isCancelled {
                    failure = "弹幕请求已取消"
                    break
                }
            }

            let payload: [String: Any]
            do {
                payload = try await requestWindow(
                    vid: episodeId,
                    bookId: sid,
                    start: start,
                    duration: duration,
                    cursor: cursor,
                    deviceId: deviceId,
                    installId: installId
                )
            } catch {
                if Task.isCancelled {
                    failure = "弹幕请求已取消"
                } else if !collected.isEmpty {
                    failure = "后续弹幕加载中断，已保留已获取的部分"
                } else {
                    failure = "弹幕接口暂不可用，请稍后重试"
                }
                break
            }

            let parsed = Self.parsePage(payload: payload, vid: episodeId)
            if !parsed.cursor.isEmpty { cursor = parsed.cursor }
            if parsed.items.isEmpty { emptyPages += 1 } else { emptyPages = 0 }

            for item in parsed.items {
                guard let seconds = Self.toSeconds(item.timeRaw) else { continue }
                let text = Self.cleanControl(item.text)
                guard !text.isEmpty && text.count <= Self.maxTextLen else { continue }
                let dedupKey = "\(String(format: "%.3f", seconds))|\(text)"
                guard !seen.contains(dedupKey) else { continue }
                seen.insert(dedupKey)
                collected.append(DanmakuItem(time: seconds, text: text, likes: item.likes, color: item.color, mode: item.mode))
                if collected.count >= Self.maxItems { break }
            }

            if collected.count >= Self.maxItems {
                truncated = true
                break
            }
            guard let nextMs = parsed.nextMs else {
                if parsed.hasMore == true {
                    truncated = true
                    if collected.isEmpty { failure = "弹幕接口未返回有效分页，请稍后重试" }
                }
                break
            }
            if nextMs <= start || Double(nextMs) > Self.maxTimeSeconds * 1000 {
                truncated = true
                if collected.isEmpty { failure = "弹幕接口未返回有效分页，请稍后重试" }
                break
            }
            if emptyPages >= Self.maxEmptyPages || page == Self.maxPages - 1 {
                truncated = true
                break
            }
            start = nextMs
            duration = min(max(duration, start + Self.effectiveDurationMs), Self.maxDurationMs)
        }

        collected.sort { $0.time < $1.time }
        let result = finalize(seriesId: sid, vid: episodeId, items: collected, truncated: truncated, error: failure)

        if !Task.isCancelled {
            let ttl = failure.isEmpty ? Self.cacheTTLOkMs : Self.cacheTTLFailMs
            cache[cacheKey] = CacheEntry(expiresAtMs: Int64(Date().timeIntervalSince1970 * 1000) + ttl, result: result)
            if cache.count > 64, let oldest = cache.min(by: { $0.value.expiresAtMs < $1.value.expiresAtMs })?.key {
                cache.removeValue(forKey: oldest)
            }
        }
        return present(result, limit: limit)
    }

    private func resolveIdentity() async -> (String, String) {
        if let reg = try? await deviceManager.getDevice() {
            return (reg.deviceId, reg.iid)
        }
        if let fb = fallbackDevice { return fb }
        let created = (DanmakuSigner.newDeviceId(), DanmakuSigner.newDeviceId())
        fallbackDevice = created
        return created
    }

    private func requestWindow(
        vid: String,
        bookId: String,
        start: Int,
        duration: Int,
        cursor: String,
        deviceId: String,
        installId: String
    ) async throws -> [String: Any] {
        let stampMs = Int64(Date().timeIntervalSince1970 * 1000)
        let stamp = stampMs / 1000
        let nonce = CryptoPrimitives.randomBytes(DanmakuSigner.nonceBytesCount)
        let rawQuery = DanmakuSigner.buildQuery(stampMs: stampMs, deviceId: deviceId, installId: installId)
        let path = "/novel/commentapi/comment/list/\(vid)/v1/"
        let url = try WebMediaGuard.checkedHTTPSURL("\(Self.baseURL)\(path)?\(rawQuery)", allowedDomains: ["fqnovel.com"])

        let bodyObj: [String: Any] = [
            "comment_source": 601,
            "server_channel": 1000,
            "group_id": vid,
            "group_type": 30,
            "comment_type": 20,
            "sort": 1,
            "count": Self.pageCount,
            "cursor": cursor,
            "aid": 8662,
            "compliance_status": 0,
            "business_param": [
                "book_id": bookId,
                "start_offset_time": start,
                "playlet_item_duration": duration,
                "need_danmaku_guide_type": [1, 3, 4, 2],
            ],
        ]
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 15
        req.httpBody = try JSONSerialization.data(withJSONObject: bodyObj, options: [])
        req.setValue(Self.userAgent, forHTTPHeaderField: "User-Agent")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue("0", forHTTPHeaderField: "X-XS-From-Web")
        req.setValue("2", forHTTPHeaderField: "Sdk-Version")
        req.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
        req.setValue("601", forHTTPHeaderField: "Comment-Source")
        req.setValue("1000", forHTTPHeaderField: "Server-Channel")

        let signedHeaders = try DanmakuSigner.signCommentHeaders(rawQuery: rawQuery, stamp: stamp, nonce: nonce)
        for (k, v) in signedHeaders { req.setValue(v, forHTTPHeaderField: k) }

        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse, http.statusCode == 200,
              data.count <= 8 * 1024 * 1024,
              let payload = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              (AppSourceClient.intValue(payload["code"]) ?? -1) == 0,
              (payload["data"] as? [String: Any])?["data_list"] is [Any] else {
            throw AppSourceError.invalidResponse("弹幕接口响应无效")
        }
        return payload
    }

    // MARK: - Parsing & Normalization

    public struct RawParsedItem {
        public let text: String
        public let timeRaw: Any?
        public let likes: Int
        public let color: String
        public let mode: DanmakuMode
    }

    public struct ParsedPage {
        public let items: [RawParsedItem]
        public let nextMs: Int?
        public let hasMore: Bool?
        public let cursor: String
    }

    public static func parsePage(payload: [String: Any], vid: String) -> ParsedPage {
        guard let data = payload["data"] as? [String: Any] else {
            return ParsedPage(items: [], nextMs: nil, hasMore: nil, cursor: "")
        }
        let rows = (data["data_list"] as? [[String: Any]]) ?? []
        var nextMs: Int? = nil
        var hasMore: Bool? = nil
        var rawCursor = ""

        if let extra = data["extra"] as? [String: Any] {
            if let v = AppSourceClient.intValue(extra["next_query_danmaku_list_time"]) {
                nextMs = v
            }
        }
        if let info = data["common_list_info"] as? [String: Any] {
            if let cs = info["cursor"] as? String { rawCursor = cs }
            if let b = info["has_more"] as? Bool {
                hasMore = b
            } else if let s = info["has_more"] as? String {
                hasMore = ["1", "true", "yes"].contains(s.lowercased().trimmingCharacters(in: .whitespaces))
            } else if let n = AppSourceClient.intValue(info["has_more"]) {
                hasMore = n != 0
            }

            var cursorDict = info["cursor"] as? [String: Any]
            if cursorDict == nil, let cs = info["cursor"] as? String, cs.trimmingCharacters(in: .whitespaces).hasPrefix("{"),
               let d = cs.data(using: .utf8) {
                cursorDict = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any]
            }
            if let cDict = cursorDict {
                for key in ["end_offset_time", "next_offset_time", "offset"] {
                    if let candidate = AppSourceClient.intValue(cDict[key]) {
                        if nextMs == nil || candidate > nextMs! { nextMs = candidate }
                        break
                    }
                }
            }
        }
        if hasMore == false { nextMs = nil }
        if let n = nextMs, n <= 0 { nextMs = nil }

        var items: [RawParsedItem] = []
        for raw in rows {
            guard let comment = raw["comment"] as? [String: Any] else { continue }
            let common = (comment["common"] as? [String: Any]) ?? [:]
            let groupId = AppSourceClient.stringValue(common["group_id"])
            if !groupId.isEmpty && groupId != vid { continue }
            if AppSourceClient.stringValue(common["status"]) != "1" { continue }

            let content = common["content"] as? [String: Any]
            let text = AppSourceClient.stringValue(content?["text"])
            let expand = (comment["expand"] as? [String: Any]) ?? [:]
            let timeRaw = expand["offset_time"] ?? comment["offset_time"]

            var colorRaw: Any? = nil
            for holder in [content, common, expand, comment] {
                guard let h = holder else { continue }
                for key in ["color", "font_color", "text_color", "col"] {
                    if let v = h[key], !(v is NSNull) {
                        colorRaw = v
                        break
                    }
                }
                if colorRaw != nil { break }
            }
            let likes = max(0, AppSourceClient.intValue((comment["stat"] as? [String: Any])?["digg_count"]) ?? 0)
            items.append(RawParsedItem(
                text: text,
                timeRaw: timeRaw,
                likes: likes,
                color: normalizeColor(colorRaw),
                mode: normalizeMode(holders: [raw, comment])
            ))
        }
        return ParsedPage(items: items, nextMs: nextMs, hasMore: hasMore, cursor: rawCursor)
    }

    public static func normalizeColor(_ value: Any?) -> String {
        if let num = value as? Int, num >= 0 {
            return String(format: "#%06X", num & 0xFFFFFF)
        }
        if let str = value as? String {
            let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.range(of: #"^#[0-9A-Fa-f]{6}$"#, options: .regularExpression) != nil {
                return trimmed.uppercased()
            }
            if trimmed.range(of: #"^#[0-9A-Fa-f]{3}$"#, options: .regularExpression) != nil {
                let chars = Array(trimmed.dropFirst())
                return "#" + chars.map { "\($0)\($0)" }.joined().uppercased()
            }
            if let num = Int(trimmed), num >= 0 {
                return String(format: "#%06X", num & 0xFFFFFF)
            }
        }
        return "#FFFFFF"
    }

    public static func normalizeMode(holders: [[String: Any]]) -> DanmakuMode {
        for holder in holders {
            for key in ["mode", "danmaku_type", "position", "fix_type", "danmaku_position"] {
                let token = AppSourceClient.stringValue(holder[key]).lowercased()
                if ["top", "2", "fix_top", "顶部"].contains(token) { return .top }
                if ["bottom", "3", "fix_bottom", "底部"].contains(token) { return .bottom }
            }
        }
        return .scroll
    }

    public static func cleanControl(_ text: String) -> String {
        var out = ""
        out.reserveCapacity(text.count)
        for scalar in text.unicodeScalars {
            if scalar.value < 0x20 || scalar.value == 0x7F || scalar.value == 0x2028 || scalar.value == 0x2029 {
                out.append(" ")
            } else {
                out.unicodeScalars.append(scalar)
            }
        }
        return out.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public static func toSeconds(_ value: Any?) -> Double? {
        guard let ms = AppSourceClient.doubleValue(value), ms.isFinite else { return nil }
        let sec = ms / 1000.0
        guard sec >= 0 && sec <= maxTimeSeconds else { return nil }
        return sec
    }

    private func finalize(seriesId: String, vid: String, items: [DanmakuItem], truncated: Bool, error: String) -> DanmakuResult {
        let notice: String
        if !error.isEmpty {
            notice = error
        } else if items.isEmpty {
            notice = "本集暂无弹幕"
        } else if truncated {
            notice = "弹幕较多，本次仅载入前 \(items.count) 条"
        } else {
            notice = ""
        }
        return DanmakuResult(
            success: error.isEmpty,
            seriesId: seriesId,
            episodeId: vid,
            items: items,
            truncated: truncated && !items.isEmpty,
            partial: !error.isEmpty && !items.isEmpty,
            error: error,
            notice: notice
        )
    }

    private func present(_ result: DanmakuResult, limit: Int) -> DanmakuResult {
        guard result.items.count > limit else { return result }
        let sliced = Array(result.items.prefix(limit))
        let notice = !result.error.isEmpty
            ? result.notice
            : sliced.isEmpty ? "本集暂无弹幕" : "弹幕较多，本次仅载入前 \(sliced.count) 条"
        return DanmakuResult(
            success: result.success,
            seriesId: result.seriesId,
            episodeId: result.episodeId,
            items: sliced,
            truncated: true,
            partial: result.partial,
            error: result.error,
            notice: notice
        )
    }
}
