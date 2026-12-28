// SPDX-License-Identifier: GPL-3.0-only
// App protocol transport, Medusa v5 playback/detail resolution, fallback channels,
// 60s empty-response cooldown, and v3 metadata/search signing matching src/server/native/app-source.js.

import Foundation

public enum AppSourceError: Error, LocalizedError, Sendable {
    case invalidInput(String)
    case emptyResponse(cooldown: Bool)
    case missingModel(String)
    case businessRejected(String)
    case invalidResponse(String)
    case unsupportedByteVC2
    case unsupportedCodec(String)
    case networkError(String)
    case securityBlocked(String)

    public var errorDescription: String? {
        switch self {
        case .invalidInput(let msg): return msg
        case .emptyResponse(let cooldown):
            return cooldown
                ? "播放接口空响应冷却中，请稍后重试"
                : "上游接口返回空响应，请尝试在设置中“生成新的设备ID”后重试"
        case .missingModel(let msg): return msg
        case .businessRejected(let msg): return msg
        case .invalidResponse(let msg): return msg
        case .unsupportedByteVC2:
            return "本集仅提供 ByteVC2 编码片源，iOS 首期暂不支持该编码解码"
        case .unsupportedCodec(let msg): return msg
        case .networkError(let msg): return msg
        case .securityBlocked(let msg): return msg
        }
    }
}

public actor AppSourceClient {
    public static let videoAPIs = [
        "https://reading.snssdk.com/novel/player/multi_video_model/preload/v1",
        "https://api5-normal-sinfonlinea.fqnovel.com/novel/player/multi_video_model/preload/v1",
        "https://api5-normal-lq.fqnovel.com/novel/player/multi_video_model/preload/v1",
        "https://is.snssdk.com/novel/player/multi_video_model/preload/v1",
        "https://api5-normal-hl.fqnovel.com/novel/player/multi_video_model/preload/v1",
    ]
    public static let detailAPIs = [
        "https://reading.snssdk.com/novel/player/multi_video_detail/preload/v1",
        "https://api5-normal-sinfonlinea.fqnovel.com/novel/player/multi_video_detail/preload/v1",
        "https://api5-normal-sinfonlineb.fqnovel.com/novel/player/multi_video_detail/preload/v1",
        "https://api5-normal-lq.fqnovel.com/novel/player/multi_video_detail/preload/v1",
        "https://is.snssdk.com/novel/player/multi_video_detail/preload/v1",
        "https://api5-normal-hl.fqnovel.com/novel/player/multi_video_detail/preload/v1",
        "https://reading.snssdk.com/novel/player/multi_video_detail/v1/",
        "https://api5-normal-sinfonlineb.fqnovel.com/novel/player/multi_video_detail/v1/",
    ]
    public static let v5SingleAPIs = [
        "https://reading.snssdk.com/novel/player/video_model/v1/",
        "https://is.snssdk.com/novel/player/video_model/v1/",
        "https://api5-normal-lq.fqnovel.com/novel/player/video_model/v1/",
        "https://api5-normal-sinfonlinea.fqnovel.com/novel/player/video_model/v1/",
        "https://api5-normal-sinfonlineb.fqnovel.com/novel/player/video_model/v1/",
        "https://api5-normal-hl.fqnovel.com/novel/player/video_model/v1/",
        "https://api5-normal-lf.fqnovel.com/novel/player/video_model/v1/",
    ]
    public static let shortplayAPIs = [
        "https://api3-normal-sinfonlinea.fqnovel.com/novel/player/video_model/v1/",
        "https://api5-normal-lq.fqnovel.com/novel/player/video_model/v1/",
        "https://reading.snssdk.com/novel/player/video_model/v1/",
    ]
    public static let tabAPIs = [
        "https://api5-normal-sinfonlineb.fqnovel.com/reading/bookapi/video_tab/multi_video_model/v1/",
        "https://api5-normal-hl.fqnovel.com/reading/bookapi/video_tab/multi_video_model/v1/",
        "https://api5-normal-lf.fqnovel.com/reading/bookapi/video_tab/multi_video_model/v1/",
    ]
    public static let searchAPI = "https://api5-normal-sinfonlinea.fqnovel.com/reading/bookapi/search/tab/v"

    public static let videoUA = "com.phoenix.read/71332 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3; Cronet/TTNetVersion:04657795 2026-01-23 QuicVersion:c67e9834 2025-09-08)"
    public static let playbackUA = "com.phoenix.read/74732 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3; Cronet/TTNetVersion:04657795 2026-01-23 QuicVersion:c67e9834 2025-09-08)"
    public static let searchUA = "com.phoenix.read/72232 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3)"

    private static let v5PlaybackQueryOrder: [(String, String)] = [
        ("aid", "8662"), ("app_name", "novelread"),
        ("version_code", "74732"), ("version_name", "7.4.7.32"),
        ("update_version_code", "74732"), ("manifest_version_code", "74732"),
        ("os", "android"), ("ssmix", "a"),
        ("channel", "update_64"), ("device_platform", "android"),
        ("device_type", "25053RT47C"), ("device_brand", "Redmi"),
        ("os_version", "16"), ("os_api", "36"),
        ("ac", "wifi"), ("language", "zh"), ("host_abi", "arm64-v8a"),
    ]

    private static let baseDevicePairs: [(String, String)] = [
        ("ac", "wifi"), ("channel", "update_64"), ("aid", "8662"), ("app_name", "novelread"),
        ("version_code", "71332"), ("version_name", "7.1.3.32"), ("device_platform", "android"), ("os", "android"),
        ("ssmix", "a"), ("device_type", "25053RT47C"), ("device_brand", "Redmi"), ("language", "zh"), ("os_api", "36"),
        ("os_version", "16"), ("manifest_version_code", "71332"), ("resolution", "1280*2772"), ("dpi", "520"),
        ("update_version_code", "71332"), ("host_abi", "arm64-v8a"), ("dragon_device_type", "phone"), ("pv_player", "71332"),
        ("compliance_status", "0"), ("need_personal_recommend", "1"), ("player_so_load", "1"), ("is_android_pad_screen", "0"),
    ]

    private static let allowedMetadataPaths: Set<String> = [
        "/reading/distribution/category/landpage/v/",
        "/reading/bookapi/bookmall/cell/change/v",
        "/reading/bookapi/bookmall/tab/v",
        "/reading/bookapi/plan/v",
    ]

    public static let allowedAccountPaths: Set<String> = [
        "/reading/user/info/v1/",
        "/reading/bookapi/read_history/list/v1/",
        "/reading/bookapi/read_history/update/v1/",
        "/reading/bookapi/read_progress/list/v1/",
        "/reading/bookapi/multi-detail/v1/",
        "/reading/bookapi/read_progress/upload/v1/",
        "/reading/bookapi/bookmall/tab/v",
        "/reading/bookapi/bookmall/cell/change/v",
    ]

    private static let h264Codecs: Set<String> = ["h264", "avc", "avc1"]
    private static let hevcCodecs: Set<String> = ["hevc", "h265", "hvc1", "hev1", "bytevc1"]
    private static let bytevc2Codecs: Set<String> = ["bytevc2", "bvc2"]

    private enum RouteKind: String {
        case multi, single, shortplay, tab
    }

    private struct PreferredRoute {
        let kind: RouteKind
        let apiBase: String
        let expiresAtMs: Int64?
    }

    private struct CachedEntry {
        let rawJSON: Data
        let expiresAtMs: Int64
    }

    private let deviceManager: PlaybackDeviceManager
    private let session: URLSession
    private let fallbackMetadataId: String
    private let fallbackMetadataIid: String

    private var entryCache: [String: CachedEntry] = [:]
    private var preferredRoutes: [String: PreferredRoute] = [:]
    private var preferredDetailAPI: [String: String] = [:]
    private var playbackCooldownUntilMs: Int64 = 0

    public init(
        deviceManager: PlaybackDeviceManager,
        session: URLSession? = nil
    ) {
        self.deviceManager = deviceManager
        if let session {
            self.session = session
        } else {
            let config = URLSessionConfiguration.ephemeral
            config.httpShouldSetCookies = false
            config.httpCookieAcceptPolicy = .never
            config.timeoutIntervalForRequest = 12
            self.session = URLSession(configuration: config)
        }
        self.fallbackMetadataId = Self.randomLocalId()
        self.fallbackMetadataIid = Self.randomLocalId()
    }

    public func clearCache(vid: String? = nil) {
        if let vid {
            entryCache.removeValue(forKey: vid)
        } else {
            entryCache.removeAll()
            preferredRoutes.removeAll()
            preferredDetailAPI.removeAll()
            playbackCooldownUntilMs = 0
        }
    }

    // MARK: - Signed Request Builders

    public func buildMetadataRequest(
        apiPath: String,
        queryValues: [(String, String)] = [],
        payloadData: Data? = nil
    ) async throws -> URLRequest {
        guard Self.allowedMetadataPaths.contains(apiPath) else {
            throw AppSourceError.invalidInput("不支持的 App 目录接口")
        }
        let current = await deviceManager.getCurrentDevice()
        let deviceId = current?.deviceId ?? fallbackMetadataId
        let iid = current?.iid ?? fallbackMetadataIid
        let cdid = current?.cdid ?? ""

        var pairs = queryValues
        for (k, v) in Self.baseDevicePairs {
            switch k {
            case "version_code", "manifest_version_code", "update_version_code", "pv_player":
                pairs.append((k, "73532"))
            case "version_name":
                pairs.append((k, "7.3.5.32"))
            default:
                pairs.append((k, v))
            }
        }
        pairs.append(("iid", iid))
        pairs.append(("device_id", deviceId))
        if !cdid.isEmpty { pairs.append(("cdid", cdid)) }

        let bodyData: Data? = payloadData
        let bodyMd5 = bodyData.map { CryptoPrimitives.md5($0) } ?? [UInt8](repeating: 0, count: 16)
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let khronos = UInt32(truncatingIfNeeded: nowMs / 1000)

        var chosenQuery = ""
        var chosenTicket = nowMs
        var found = false
        for n in 0..<128 {
            let ticket = nowMs + Int64(n)
            let qPairs = pairs + [("ts", String(khronos)), ("_rticket", String(ticket))]
            let query = CryptoPrimitives.urlEncodeOrderedPairs(qPairs, quotePlus: false)
            if V3Signer.branchOf(queryString: query, body: bodyData, khronos: khronos, precomputedBodyMd5: bodyMd5) == 0 {
                chosenQuery = query
                chosenTicket = ticket
                found = true
                break
            }
        }
        guard found else { throw AppSourceError.invalidInput("无法生成 App 目录请求签名") }

        let urlStr = "https://api5-normal-sinfonlineb.fqnovel.com\(apiPath)?\(chosenQuery)"
        let url = try WebMediaGuard.checkedHTTPSURL(urlStr, allowedDomains: ["fqnovel.com", "snssdk.com"])
        var req = URLRequest(url: url)
        req.httpMethod = bodyData != nil ? "POST" : "GET"
        req.httpBody = bodyData
        req.timeoutInterval = 10

        let rand16 = UInt16.random(in: 0...UInt16.max)
        let headers: [String: String] = [
            "User-Agent": Self.videoUA.replacingOccurrences(of: "71332", with: "73532"),
            "Accept": "application/json",
            "Accept-Encoding": "identity",
            "x-xs-from-web": "0",
            "sdk-version": "2",
            "x-ss-dp": "8662",
            "x-tt-store-region": "cn",
            "x-tt-store-region-src": "did",
            "x-ss-req-ticket": String(chosenTicket),
            "x-khronos": String(khronos),
            "x-gorgon": V3Signer.xGorgon(query: chosenQuery, body: bodyData, timestamp: khronos, random: rand16),
            "x-ladon": Data(CryptoPrimitives.writeUInt32BE(khronos)).base64EncodedString(),
            "x-argus": Data(CryptoPrimitives.writeUInt32LE(khronos)).base64EncodedString(),
            "x-helios": V3Signer.helios(khronos: khronos),
            "x-medusa": V3Signer.buildMedusa(queryString: chosenQuery, body: bodyData, khronos: khronos, deviceId: deviceId, versionName: "7.3.5.32"),
            "x-tt-dt": "",
        ]
        for (k, v) in headers { req.setValue(v, forHTTPHeaderField: k) }
        if let bodyData {
            req.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
            req.setValue(CryptoPrimitives.md5Hex(bodyData, uppercase: true), forHTTPHeaderField: "x-ss-stub")
        }
        return req
    }

    public func buildSignedSearchRequest(
        keyword: String,
        page: Int = 1,
        cursor: SearchCursor? = nil
    ) async throws -> URLRequest {
        guard page >= 1 && page <= 50 else {
            throw AppSourceError.invalidInput("App 搜索页码需为 1 至 50 的整数")
        }
        let identity = try await deviceManager.getDevice()
        var pairs: [(String, String)] = []
        for (k, v) in Self.baseDevicePairs {
            switch k {
            case "version_code", "manifest_version_code", "update_version_code", "pv_player":
                pairs.append((k, "72232"))
            case "version_name":
                pairs.append((k, "7.2.2.32"))
            default:
                pairs.append((k, v))
            }
        }
        pairs.append(("iid", identity.iid))
        pairs.append(("device_id", identity.deviceId))
        pairs.append(("cdid", identity.cdid))
        pairs.append(("query", String(keyword.prefix(80))))
        pairs.append(("count", "20"))
        pairs.append(("tab_type", "11"))
        pairs.append(("bookshelf_search_plan", "4"))
        pairs.append(("use_correct", "true"))
        pairs.append(("user_is_login", "0"))
        if let sid = cursor?.searchId, !sid.isEmpty { pairs.append(("search_id", sid)) }
        if let pb = cursor?.passback, !pb.isEmpty { pairs.append(("passback", pb)) }
        let offset = cursor?.nextOffset ?? ((page - 1) * 20)
        pairs.append(("offset", String(offset)))

        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let khronos = UInt32(truncatingIfNeeded: nowMs / 1000)

        var chosenQuery = ""
        var chosenTicket = nowMs
        var found = false
        for n in 0..<128 {
            let ticket = nowMs + Int64(n)
            let qPairs = pairs + [("ts", String(khronos)), ("_rticket", String(ticket))]
            let query = CryptoPrimitives.urlEncodeOrderedPairs(qPairs, quotePlus: false)
            if V3Signer.branchOf(queryString: query, body: nil, khronos: khronos) == 0 {
                chosenQuery = query
                chosenTicket = ticket
                found = true
                break
            }
        }
        guard found else { throw AppSourceError.invalidInput("无法生成搜索请求签名") }

        let url = try WebMediaGuard.checkedHTTPSURL("\(Self.searchAPI)?\(chosenQuery)", allowedDomains: ["fqnovel.com", "snssdk.com"])
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.timeoutInterval = 8

        let headers: [String: String] = [
            "User-Agent": Self.searchUA,
            "Accept": "application/json; charset=utf-8,application/x-protobuf",
            "x-ss-req-ticket": String(chosenTicket),
            "x-tt-request-tag": "t=0;n=0",
            "sdk-version": "2",
            "passport-sdk-version": "50561",
            "x-xs-from-web": "0",
            "x-khronos": String(khronos),
            "x-ladon": Data(CryptoPrimitives.writeUInt32BE(khronos)).base64EncodedString(),
            "x-argus": Data(CryptoPrimitives.writeUInt32LE(khronos)).base64EncodedString(),
            "x-gorgon": V3Signer.xGorgon(query: chosenQuery, body: nil, timestamp: khronos, random: UInt16.random(in: 0...UInt16.max)),
            "x-helios": V3Signer.helios(khronos: khronos),
            "x-medusa": V3Signer.buildMedusa(queryString: chosenQuery, body: nil, khronos: khronos, deviceId: identity.deviceId, versionName: "7.2.2.32"),
            "x-tt-dt": "",
        ]
        for (k, v) in headers { req.setValue(v, forHTTPHeaderField: k) }
        return req
    }

    /// Signs account profile / cloud history / progress upload requests matching `signedAccountRequest` in `app-source.js`.
    /// Note: Cookie header is intentionally NOT injected here so account sessions remain isolated from anonymous playback cookies.
    public static func buildSignedAccountRequest(
        apiPath: String,
        queryValues: [(String, String)] = [],
        deviceId: String,
        iid: String,
        cdid: String,
        payloadData: Data? = nil,
        gzip: Bool = false,
        host: String = "api5-normal-sinfonlinea.fqnovel.com"
    ) throws -> URLRequest {
        guard allowedAccountPaths.contains(apiPath) else {
            throw AppSourceError.invalidInput("不支持的账号接口")
        }
        let validDigits: (String) -> Bool = { val in
            !val.isEmpty && val.count <= 30 && val.allSatisfy({ $0.isASCII && $0.isNumber }) && val.contains(where: { $0 != "0" })
        }
        let validCdid = cdid.count == 36 && cdid.allSatisfy { c in
            (c.isASCII && c.isHexDigit) || c == "-"
        }
        guard validDigits(deviceId), validDigits(iid), validCdid else {
            throw AppSourceError.invalidInput("账号请求设备身份无效")
        }

        let isWrite = payloadData != nil
        let versionCode = isWrite ? "73932" : "72232"
        let versionName = isWrite ? "7.3.9.32" : "7.2.2.32"

        var pairs: [(String, String)] = queryValues
        for (k, v) in Self.baseDevicePairs {
            switch k {
            case "version_code", "manifest_version_code", "update_version_code", "pv_player":
                pairs.append((k, versionCode))
            case "version_name":
                pairs.append((k, versionName))
            default:
                pairs.append((k, v))
            }
        }
        pairs.append(("iid", iid))
        pairs.append(("device_id", deviceId))
        pairs.append(("cdid", cdid))

        let bodyData: Data?
        if let rawPayload = payloadData {
            bodyData = gzip ? try CryptoPrimitives.gzipCompress(rawPayload) : rawPayload
        } else {
            bodyData = nil
        }
        let bodyMd5 = bodyData.map { CryptoPrimitives.md5($0) } ?? [UInt8](repeating: 0, count: 16)
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let khronos = UInt32(truncatingIfNeeded: nowMs / 1000)

        var chosenQuery = ""
        var chosenTicket = nowMs
        var found = false
        for n in 0..<128 {
            let ticket = nowMs + Int64(n)
            let qPairs = pairs + [("ts", String(khronos)), ("_rticket", String(ticket))]
            let query = CryptoPrimitives.urlEncodeOrderedPairs(qPairs, quotePlus: false)
            if V3Signer.branchOf(queryString: query, body: bodyData, khronos: khronos, precomputedBodyMd5: bodyMd5) == 0 {
                chosenQuery = query
                chosenTicket = ticket
                found = true
                break
            }
        }
        guard found else { throw AppSourceError.invalidInput("无法生成账号请求签名") }

        let url = try WebMediaGuard.checkedHTTPSURL("https://\(host)\(apiPath)?\(chosenQuery)", allowedDomains: ["fqnovel.com", "snssdk.com"])
        var req = URLRequest(url: url)
        req.httpMethod = isWrite ? "POST" : "GET"
        req.httpBody = bodyData
        req.timeoutInterval = 15

        let headers: [String: String] = [
            "User-Agent": Self.searchUA.replacingOccurrences(of: "72232", with: versionCode),
            "Accept": "application/json; charset=utf-8,application/x-protobuf",
            "x-ss-req-ticket": String(chosenTicket),
            "x-tt-request-tag": "t=0;n=0",
            "sdk-version": "2",
            "passport-sdk-version": "50561",
            "x-xs-from-web": "0",
            "x-khronos": String(khronos),
            "x-ladon": Data(CryptoPrimitives.writeUInt32BE(khronos)).base64EncodedString(),
            "x-argus": Data(CryptoPrimitives.writeUInt32LE(khronos)).base64EncodedString(),
            "x-gorgon": V3Signer.xGorgon(query: chosenQuery, body: bodyData, timestamp: khronos, random: UInt16.random(in: 0...UInt16.max)),
            "x-helios": V3Signer.helios(khronos: khronos),
            "x-medusa": V3Signer.buildMedusa(queryString: chosenQuery, body: bodyData, khronos: khronos, deviceId: deviceId, versionName: versionName),
            "x-tt-dt": "",
        ]
        for (k, v) in headers { req.setValue(v, forHTTPHeaderField: k) }
        if let bodyData {
            req.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
            req.setValue(CryptoPrimitives.md5Hex(bodyData, uppercase: true), forHTTPHeaderField: "x-ss-stub")
            if gzip {
                req.setValue("gzip", forHTTPHeaderField: "Content-Encoding")
            }
        }
        return req
    }

    // MARK: - Core JSON Transport

    public func requestRawJSONData(
        _ request: URLRequest,
        explicitIdentity: PlaybackDeviceIdentity? = nil,
        timeoutSeconds: TimeInterval = 8
    ) async throws -> Data {
        guard let initialURL = request.url else {
            throw AppSourceError.invalidInput("请求地址为空")
        }
        _ = try WebMediaGuard.checkedHTTPSURL(initialURL.absoluteString, allowedDomains: ["fqnovel.com", "snssdk.com"])

        let matched = await deviceManager.matchRequest(url: initialURL)
        var req = request
        req.timeoutInterval = timeoutSeconds

        if let matched, let cookieStr = await deviceManager.beginRequest(for: matched, url: initialURL) {
            req.setValue(cookieStr, forHTTPHeaderField: "Cookie")
        } else if let explicitIdentity, !explicitIdentity.cookie.isEmpty, req.value(forHTTPHeaderField: "Cookie") == nil {
            req.setValue(explicitIdentity.cookie, forHTTPHeaderField: "Cookie")
        }

        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: req)
        } catch {
            let outcome = Task.isCancelled ? "ERR_CANCELED" : "ERR_NETWORK"
            if let matched {
                await deviceManager.recordResponse(for: matched, url: initialURL, setCookieHeaders: [], outcome: outcome)
            }
            throw AppSourceError.networkError("App 片源网络请求失败，请稍后重试")
        }

        guard let http = response as? HTTPURLResponse else {
            throw AppSourceError.invalidResponse("App 接口未返回有效 HTTP 响应")
        }
        let setCookies = PlaybackDeviceManager.extractSetCookieHeaders(from: http)
        let text = String(data: data, encoding: .utf8) ?? ""
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)

        if http.statusCode != 200 {
            if let matched {
                await deviceManager.recordResponse(for: matched, url: initialURL, setCookieHeaders: setCookies, outcome: "HTTP_\(http.statusCode)")
            }
            throw AppSourceError.networkError("App 片源请求失败（HTTP \(http.statusCode)）")
        }
        if trimmed.isEmpty {
            if let matched {
                await deviceManager.recordResponse(for: matched, url: initialURL, setCookieHeaders: setCookies, outcome: "EMPTY_RESPONSE")
            }
            throw AppSourceError.emptyResponse(cooldown: false)
        }
        guard let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            if let matched {
                await deviceManager.recordResponse(for: matched, url: initialURL, setCookieHeaders: setCookies, outcome: "INVALID_RESPONSE")
            }
            throw AppSourceError.invalidResponse("App 接口未返回有效数据")
        }
        let businessCode = Self.intValue(parsed["Code"] ?? parsed["code"] ?? parsed["status_code"]) ?? 0
        let outcome = businessCode == 0 ? "ok" : "BUSINESS_REJECTED"
        if let matched {
            await deviceManager.recordResponse(for: matched, url: initialURL, setCookieHeaders: setCookies, outcome: outcome)
        }
        return data
    }

    private func requestJSON(
        _ request: URLRequest,
        explicitIdentity: PlaybackDeviceIdentity? = nil,
        timeoutSeconds: TimeInterval = 8
    ) async throws -> [String: Any] {
        let data = try await requestRawJSONData(request, explicitIdentity: explicitIdentity, timeoutSeconds: timeoutSeconds)
        guard let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw AppSourceError.invalidResponse("App 接口未返回有效数据")
        }
        return parsed
    }

    // MARK: - Series Detail (Medusa v5)

    public func fetchSeriesDetail(seriesId: String) async throws -> SeriesDetail {
        let sid = seriesId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !sid.isEmpty, sid.count <= 30, sid.allSatisfy({ $0.isASCII && $0.isNumber }) else {
            throw AppSourceError.invalidInput("剧集编号无效")
        }
        let device = try await deviceManager.getDevice()
        let devKey = device.deviceKey

        var endpoints = Self.detailAPIs
        if let pref = preferredDetailAPI[devKey], let idx = endpoints.firstIndex(of: pref) {
            endpoints.remove(at: idx)
            endpoints.insert(pref, at: 0)
        }

        var lastError: Error?
        var skipPreload = false
        for apiBase in endpoints {
            try Task.checkCancellation()
            if skipPreload && apiBase.contains("/preload/v1") { continue }
            do {
                let req = try buildDetailV5Request(seriesId: sid, identity: device, apiBase: apiBase)
                let resp = try await requestJSON(req, explicitIdentity: device, timeoutSeconds: 5)
                let detail = try Self.parseAppSeriesDetail(resp: resp, seriesId: sid)
                preferredDetailAPI[devKey] = apiBase
                return detail
            } catch let err as AppSourceError {
                if case .businessRejected = err { throw err }
                lastError = err
                if case .emptyResponse = err {
                    continue
                } else if apiBase.contains("/preload/v1") {
                    skipPreload = true
                }
            } catch {
                lastError = error
            }
        }
        throw lastError ?? AppSourceError.missingModel("App 分集列表为空")
    }

    // MARK: - Playback Info Resolution (Medusa v5 + Single + Shortplay + GET video_tab + Cooldown)

    public func fetchPlayInfo(
        vid: String,
        nextVids: [String] = [],
        refresh: Bool = false
    ) async throws -> PlaybackInfo {
        let cleanVid = vid.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanVid.isEmpty, cleanVid.count <= 30, cleanVid.allSatisfy({ $0.isASCII && $0.isNumber }) else {
            throw AppSourceError.invalidInput("分集编号无效")
        }

        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        if !refresh, let cached = entryCache[cleanVid], cached.expiresAtMs > nowMs {
            if let entryObj = try? JSONSerialization.jsonObject(with: cached.rawJSON) as? [String: Any] {
                do {
                    return try await parseEntryPlayInfo(vid: cleanVid, entry: entryObj)
                } catch let err as AppSourceError {
                    if case .unsupportedByteVC2 = err { throw err }
                    entryCache.removeValue(forKey: cleanVid)
                }
            }
        } else if refresh {
            entryCache.removeValue(forKey: cleanVid)
        }

        if nowMs < playbackCooldownUntilMs {
            throw AppSourceError.emptyResponse(cooldown: true)
        }

        var batch = [cleanVid]
        for next in nextVids where !next.isEmpty && next.allSatisfy({ $0.isASCII && $0.isNumber }) && !batch.contains(next) {
            batch.append(next)
            if batch.count >= 4 { break }
        }

        let device = try await deviceManager.getDevice()
        let steps = buildPlaybackSteps(devKey: device.deviceKey, nowMs: nowMs)
        var outcome = try await runPlaybackSteps(steps: steps, vid: cleanVid, batch: batch, device: device)

        // Fallback 1: GET video_tab (empty body MD5("")) when all POST routes returned empty
        if outcome.entry == nil && outcome.allEmpty {
            CoreLogger.shared.warn("AppSource", "POST 播放通道返回空响应，降级尝试 GET video_tab 通道...")
            let tabSteps = Self.tabAPIs.map { (RouteKind.tab, $0) }
            outcome = try await runPlaybackSteps(steps: tabSteps, vid: cleanVid, batch: batch, device: device)
        }

        // Fallback 2: default verified device if current custom device returned empty across all routes
        if outcome.entry == nil && outcome.allEmpty && device.deviceId != PlaybackDeviceIdentity.defaultVerified.deviceId {
            CoreLogger.shared.warn("AppSource", "当前设备全部播放通道为空，尝试基准设备恢复...")
            let fallbackSteps: [(RouteKind, String)] = [
                (.multi, Self.videoAPIs[0]),
                (.single, Self.v5SingleAPIs[0]),
                (.single, Self.v5SingleAPIs[1]),
            ]
            let fb = try await runPlaybackSteps(steps: fallbackSteps, vid: cleanVid, batch: batch, device: .defaultVerified)
            if fb.entry != nil {
                await deviceManager.fallbackToDefault()
                outcome = fb
            }
        }

        if outcome.entry == nil && outcome.allEmpty {
            playbackCooldownUntilMs = Int64(Date().timeIntervalSince1970 * 1000) + 60_000
            CoreLogger.shared.warn("AppSource", "全部播放通道返回空响应，进入 60 秒冷却期")
        }
        if outcome.entry != nil {
            playbackCooldownUntilMs = 0
        }

        guard let entry = outcome.entry else {
            throw outcome.lastError ?? AppSourceError.missingModel("App 接口未返回所选分集")
        }
        return try await parseEntryPlayInfo(vid: cleanVid, entry: entry)
    }

    // MARK: - Playback Steps Execution

    private func buildPlaybackSteps(devKey: String, nowMs: Int64) -> [(RouteKind, String)] {
        if let pref = preferredRoutes[devKey] {
            if let exp = pref.expiresAtMs, exp <= nowMs {
                preferredRoutes.removeValue(forKey: devKey)
            } else {
                switch pref.kind {
                case .tab:
                    return [(RouteKind.tab, pref.apiBase)]
                        + Self.videoAPIs.map { (.multi, $0) }
                        + Self.v5SingleAPIs.map { (.single, $0) }
                        + Self.shortplayAPIs.map { (.shortplay, $0) }
                case .single:
                    let rest = Self.v5SingleAPIs.filter { $0 != pref.apiBase }
                    return [(.single, pref.apiBase)]
                        + rest.map { (.single, $0) }
                        + Self.videoAPIs.map { (.multi, $0) }
                        + Self.shortplayAPIs.map { (.shortplay, $0) }
                case .shortplay:
                    let rest = Self.shortplayAPIs.filter { $0 != pref.apiBase }
                    return [(.shortplay, pref.apiBase)]
                        + Self.videoAPIs.map { (.multi, $0) }
                        + Self.v5SingleAPIs.map { (.single, $0) }
                        + rest.map { (.shortplay, $0) }
                case .multi:
                    let rest = Self.videoAPIs.filter { $0 != pref.apiBase }
                    return [(.multi, pref.apiBase)]
                        + rest.map { (.multi, $0) }
                        + Self.v5SingleAPIs.map { (.single, $0) }
                        + Self.shortplayAPIs.map { (.shortplay, $0) }
                }
            }
        }
        return Self.videoAPIs.map { (.multi, $0) }
            + Self.v5SingleAPIs.map { (.single, $0) }
            + Self.shortplayAPIs.map { (.shortplay, $0) }
    }

    private func runPlaybackSteps(
        steps: [(RouteKind, String)],
        vid: String,
        batch: [String],
        device: PlaybackDeviceIdentity
    ) async throws -> (entry: [String: Any]?, lastError: Error?, allEmpty: Bool) {
        let devKey = device.deviceKey
        var lastError: Error?
        var allEmpty = true
        var skipRemainingMulti = false

        for (kind, apiBase) in steps {
            try Task.checkCancellation()
            if kind == .multi && skipRemainingMulti { continue }

            do {
                switch kind {
                case .multi:
                    let req = try buildMultiPlaybackV5Request(batch: batch, identity: device, apiBase: apiBase)
                    let resp = try await requestJSON(req, explicitIdentity: device, timeoutSeconds: 4.5)
                    let code = Self.intValue(resp["Code"] ?? resp["code"]) ?? 0
                    if code != 0 {
                        throw AppSourceError.businessRejected("App 接口暂未提供本集播放信息")
                    }
                    cacheEntries(from: resp)
                    if let entry = extractModelEntries(resp["data"])?[vid] as? [String: Any] {
                        rememberRoute(devKey: devKey, kind: .multi, apiBase: apiBase)
                        return (entry, nil, false)
                    }
                    allEmpty = false

                case .single:
                    let req = try buildSinglePlaybackV5Request(vid: vid, identity: device, apiBase: apiBase)
                    let resp = try await requestJSON(req, explicitIdentity: device, timeoutSeconds: 4.0)
                    let code = Self.intValue(resp["Code"] ?? resp["code"]) ?? 0
                    if code == 0, let dataObj = resp["data"] as? [String: Any] {
                        let explicitId = Self.stringValue(dataObj["video_id"])
                        if explicitId.isEmpty || explicitId == vid {
                            let row = (extractModelEntries(dataObj)?[vid] as? [String: Any])
                                ?? (dataObj["video_model"] != nil ? dataObj : nil)
                            if let row, let model = Self.parseJSONDict(row["video_model"]),
                               !((model["video_list"] as? [Any])?.isEmpty == true && model["fallback_api"] == nil) {
                                var normalized = row
                                normalized["video_model"] = model
                                cacheEntry(vid: vid, entry: normalized)
                                rememberRoute(devKey: devKey, kind: .single, apiBase: apiBase)
                                return (normalized, nil, false)
                            }
                        }
                    }
                    allEmpty = false

                case .shortplay:
                    let req = try buildShortplayRequest(vid: vid, identity: device, apiBase: apiBase)
                    let resp = try await requestJSON(req, explicitIdentity: device, timeoutSeconds: 4.0)
                    if let dataObj = resp["data"] as? [String: Any] {
                        let row = (dataObj[vid] as? [String: Any]) ?? (dataObj["video_model"] != nil ? dataObj : nil)
                        if let row {
                            cacheEntry(vid: vid, entry: row)
                            rememberRoute(devKey: devKey, kind: .shortplay, apiBase: apiBase)
                            return (row, nil, false)
                        }
                    }
                    allEmpty = false

                case .tab:
                    let req = try buildTabVideoModelRequest(vid: vid, identity: device, apiBase: apiBase)
                    let resp = try await requestJSON(req, explicitIdentity: device, timeoutSeconds: 4.0)
                    let code = Self.intValue(resp["Code"] ?? resp["code"]) ?? 0
                    if code == 0, let dataObj = resp["data"] as? [String: Any] {
                        let rows = (dataObj["video_model_data"] as? [String: Any]) ?? dataObj
                        if let row = rows[vid] as? [String: Any],
                           let model = Self.parseJSONDict(row["video_model"]),
                           !((model["video_list"] as? [Any])?.isEmpty == true) {
                            var normalized = row
                            normalized["video_model"] = model
                            cacheEntry(vid: vid, entry: normalized)
                            rememberRoute(devKey: devKey, kind: .tab, apiBase: apiBase)
                            return (normalized, nil, false)
                        }
                    }
                    allEmpty = false
                }
            } catch let err as AppSourceError {
                if case .businessRejected = err { throw err }
                lastError = err
                if case .emptyResponse = err {
                    continue
                }
                allEmpty = false
                if kind == .multi { skipRemainingMulti = true }
            } catch {
                lastError = error
                allEmpty = false
                if kind == .multi { skipRemainingMulti = true }
            }
        }
        return (nil, lastError, allEmpty)
    }

    private func rememberRoute(devKey: String, kind: RouteKind, apiBase: String) {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let exp: Int64? = kind == .multi ? nil : (nowMs + 300_000)
        preferredRoutes[devKey] = PreferredRoute(kind: kind, apiBase: apiBase, expiresAtMs: exp)
    }

    private func buildPlaybackV5Request(payload: Data, identity: PlaybackDeviceIdentity, apiBase: String) throws -> URLRequest {
        let gzipped = try CryptoPrimitives.gzipCompress(payload)
        let ordered = Self.v5PlaybackQueryOrder + [
            ("iid", identity.iid),
            ("cdid", identity.cdid),
            ("device_id", identity.deviceId),
        ]
        let signed = try V5Signer.signPlaybackV5(base: apiBase, orderedValues: ordered, body: gzipped)
        let url = try WebMediaGuard.checkedHTTPSURL(signed.url, allowedDomains: ["fqnovel.com", "snssdk.com"])
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.httpBody = gzipped
        req.setValue(Self.playbackUA, forHTTPHeaderField: "User-Agent")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue("gzip", forHTTPHeaderField: "Content-Encoding")
        for (k, v) in signed.headers { req.setValue(v, forHTTPHeaderField: k) }
        return req
    }

    private func buildDetailV5Request(seriesId: String, identity: PlaybackDeviceIdentity, apiBase: String) throws -> URLRequest {
        let bodyObj: [String: Any] = [
            "biz_param": [
                "detail_page_version": 0,
                "disable_digg_stat": false,
                "need_all_video_definition": false,
                "need_mp4_align": false,
                "screen_width_px": "1280",
                "source": 7,
                "use_os_player": false,
                "use_server_dns": false,
            ],
            "dr_scene": "preload",
            "series_id": seriesId,
        ]
        let payload = try JSONSerialization.data(withJSONObject: bodyObj, options: [])
        return try buildPlaybackV5Request(payload: payload, identity: identity, apiBase: apiBase)
    }

    private func buildMultiPlaybackV5Request(batch: [String], identity: PlaybackDeviceIdentity, apiBase: String) throws -> URLRequest {
        let bodyObj: [String: Any] = [
            "biz_param": [
                "detail_page_version": 0,
                "device_level": 1,
                "disable_digg_stat": false,
                "disable_video_relate_book": false,
                "need_all_video_definition": true,
                "need_mp4_align": false,
                "use_os_player": false,
                "use_server_dns": false,
                "video_platform": 1024,
            ],
            "mixed_video_id_map": ["1004": batch],
            "dr_scene": "preload",
        ]
        let payload = try JSONSerialization.data(withJSONObject: bodyObj, options: [])
        return try buildPlaybackV5Request(payload: payload, identity: identity, apiBase: apiBase)
    }

    private func buildSinglePlaybackV5Request(vid: String, identity: PlaybackDeviceIdentity, apiBase: String) throws -> URLRequest {
        let bodyObj: [String: Any] = [
            "video_id": vid,
            "biz_param": [
                "detail_page_version": 0,
                "device_level": 1,
                "disable_digg_stat": false,
                "disable_video_relate_book": false,
                "need_all_video_definition": true,
                "need_mp4_align": false,
                "use_os_player": false,
                "use_server_dns": false,
                "video_platform": 1024,
            ],
        ]
        let payload = try JSONSerialization.data(withJSONObject: bodyObj, options: [])
        return try buildPlaybackV5Request(payload: payload, identity: identity, apiBase: apiBase)
    }

    private func buildShortplayRequest(vid: String, identity: PlaybackDeviceIdentity, apiBase: String) throws -> URLRequest {
        let khronos = Int64(Date().timeIntervalSince1970)
        let query = CryptoPrimitives.urlEncodeOrderedPairs([
            ("iid", identity.iid),
            ("device_id", identity.deviceId),
            ("aid", "1967"),
            ("app_name", "novelapp"),
            ("version_code", "72132"),
            ("version_name", "7.2.1.32"),
            ("device_platform", "android"),
            ("device_brand", "Xiaomi"),
            ("os_version", "13"),
            ("cdid", identity.cdid),
        ], quotePlus: false)
        let bodyObj: [String: Any] = [
            "video_id": vid,
            "content_type": 1004,
            "biz_param": [
                "detail_page_version": 0,
                "device_level": 3,
                "disable_digg_stat": false,
                "disable_video_relate_book": false,
                "from_video_id": "",
                "need_all_video_definition": true,
                "need_mp4_align": false,
                "source": 4,
                "use_os_player": false,
                "use_server_dns": false,
                "video_platform": 3,
            ],
        ]
        let body = try JSONSerialization.data(withJSONObject: bodyObj, options: [])
        let signerHeaders = try PlayerSigner.headers(query: query, body: body, ts: khronos)
        let url = try WebMediaGuard.checkedHTTPSURL("\(apiBase)?\(query)", allowedDomains: ["fqnovel.com", "snssdk.com"])
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.httpBody = body
        req.setValue("com.dragon.read", forHTTPHeaderField: "User-Agent")
        req.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
        for (k, v) in signerHeaders { req.setValue(v, forHTTPHeaderField: k) }
        return req
    }

    private func buildTabVideoModelRequest(vid: String, identity: PlaybackDeviceIdentity, apiBase: String) throws -> URLRequest {
        let ordered = Self.v5PlaybackQueryOrder + [
            ("iid", identity.iid),
            ("cdid", identity.cdid),
            ("device_id", identity.deviceId),
            ("video_id", vid),
            ("video_id_type", "0"),
            ("device_level", "1"),
            ("need_all_video_definition", "1"),
            ("need_mp4_align", "0"),
            ("use_os_player", "0"),
            ("video_platform", "1024"),
            ("source", "0"),
            ("from_video_id", ""),
        ]
        // GET video_tab requires v5 signing over empty bytes MD5("")
        let signed = try V5Signer.signPlaybackV5(base: apiBase, orderedValues: ordered, body: Data())
        let url = try WebMediaGuard.checkedHTTPSURL(signed.url, allowedDomains: ["fqnovel.com", "snssdk.com"])
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.setValue(Self.playbackUA, forHTTPHeaderField: "User-Agent")
        req.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Accept")
        req.setValue("zh-CN,zh;q=0.9", forHTTPHeaderField: "Accept-Language")
        for (k, v) in signed.headers { req.setValue(v, forHTTPHeaderField: k) }
        return req
    }

    // MARK: - Playback Model Parsing (iOS Hardware HEVC / H.264 Selection)

    private func parseEntryPlayInfo(vid: String, entry: [String: Any]) async throws -> PlaybackInfo {
        guard let model = Self.parseJSONDict(entry["video_model"]) else {
            throw AppSourceError.missingModel("App 接口未返回所选分集，已停止取址")
        }

        let inlineList = (model["video_list"] as? [Any]) ?? []
        let isInline = !inlineList.isEmpty
        var info = model

        if !isInline {
            let fallbackStr = Self.parseFallbackAPI(model["fallback_api"])
            guard !fallbackStr.isEmpty else {
                throw AppSourceError.missingModel("App 接口未返回本集片源地址")
            }
            let fbURL = try WebMediaGuard.checkedHTTPSURL(fallbackStr, allowedDomains: ["fqnovel.com", "snssdk.com"])
            var req = URLRequest(url: fbURL)
            req.httpMethod = "GET"
            req.setValue(Self.videoUA, forHTTPHeaderField: "User-Agent")
            let outer = try await requestJSON(req, timeoutSeconds: 6)
            let outerCode = Self.intValue(outer["Code"] ?? outer["code"]) ?? 0
            let viObj = outer["video_info"] as? [String: Any]
            let viCode = Self.intValue(viObj?["Code"] ?? viObj?["code"]) ?? 0
            guard outerCode == 0 && viCode == 0, let viData = viObj?["data"] as? [String: Any] else {
                throw AppSourceError.businessRejected("App 接口暂未提供本集播放信息")
            }
            info = viData
        }

        let rawItems: [[String: Any]]
        if let arr = info["video_list"] as? [[String: Any]] {
            rawItems = arr
        } else if let dict = info["video_list"] as? [String: Any] {
            rawItems = dict.values.compactMap { $0 as? [String: Any] }
        } else {
            rawItems = []
        }

        struct Candidate {
            let item: [String: Any]
            let codec: String
            let codecRank: Int
            let quality: String
            let pixels: Int
            let width: Int
            let height: Int
        }

        var candidates: [Candidate] = []
        for item in rawItems {
            let hasURL = (item["main_url"] as? String)?.isEmpty == false
                || (item["backup_url"] as? String)?.isEmpty == false
                || !((item["backup_url_list"] as? [String]) ?? []).isEmpty
            guard hasURL else { continue }
            let meta = item["video_meta"] as? [String: Any]
            let codec = Self.stringValue(item["codec_type"] ?? meta?["codec_type"]).lowercased()
            let rank: Int
            if Self.h264Codecs.contains(codec) {
                rank = 0
            } else if Self.hevcCodecs.contains(codec) {
                rank = 1 // Native iOS VideoToolbox HEVC hardware decoding!
            } else {
                rank = 3 // ByteVC2 / unsupported in Phase 1
            }

            let quality = Self.stringValue(item["quality_desc"] ?? item["definition"] ?? meta?["definition"] ?? item["height"] ?? item["vheight"])
            let dims = Self.extractDimensions(item: item, meta: meta)
            let pixels = dims.0 > 0 && dims.1 > 0 ? min(dims.0, dims.1) : Self.extractLeadingInt(quality)
            candidates.append(Candidate(item: item, codec: codec, codecRank: rank, quality: quality, pixels: pixels, width: dims.0, height: dims.1))
        }

        let compatible = candidates
            .filter { $0.codecRank < 2 }
            .sorted { a, b in
                if a.pixels != b.pixels { return a.pixels > b.pixels }
                return a.codecRank < b.codecRank
            }

        if compatible.isEmpty {
            if candidates.contains(where: { Self.bytevc2Codecs.contains($0.codec) }) {
                throw AppSourceError.unsupportedByteVC2
            }
            throw AppSourceError.unsupportedCodec("本集暂未提供兼容的 H.264/HEVC 片源")
        }

        let bestPixels = compatible[0].pixels
        let selectedRows = bestPixels > 0 ? compatible.filter { $0.pixels == bestPixels } : [compatible[0]]
        let keySeedStr = Self.stringValue(info["key_seed"])
        let keySeedData = keySeedStr.isEmpty ? nil : Data(base64Encoded: keySeedStr)

        var variants: [MediaVariant] = []
        var seen = Set<String>()
        var lastError: Error?

        for selected in selectedRows {
            do {
                let encInfo = selected.item["encrypt_info"] as? [String: Any]
                let spade = Self.stringValue(selected.item["spade_a"] ?? encInfo?["spade_a"])
                let keyData = spade.isEmpty ? nil : try SpadeA.deriveContentKey(spade)
                let keyHex = keyData.map { CryptoPrimitives.hexString(Array($0), uppercase: false) }

                var urlCandidates: [String] = []
                if let u = selected.item["main_url"] as? String, !u.isEmpty { urlCandidates.append(u) }
                if let u = selected.item["backup_url"] as? String, !u.isEmpty { urlCandidates.append(u) }
                if let list = selected.item["backup_url_list"] as? [String] { urlCandidates.append(contentsOf: list) }

                for rawCandidate in urlCandidates where !rawCandidate.isEmpty {
                    do {
                        let mediaURLStr: String
                        if let seed = keySeedData {
                            mediaURLStr = try SpadeA.decryptSpadeURL(rawCandidate, seed: seed)
                        } else {
                            mediaURLStr = Self.cleanURL(rawCandidate)
                        }
                        let checked = try WebMediaGuard.checkedHTTPSURL(
                            mediaURLStr,
                            allowedDomains: ["qznovelvod.com", "fqnovelvod.com", "douyinvod.com"]
                        )
                        let identity = "\(checked.absoluteString):\(keyHex ?? "")"
                        if seen.contains(identity) { continue }
                        seen.insert(identity)

                        let normalizedCodec = selected.codec == "bytevc1" ? "hevc" : selected.codec
                        variants.append(MediaVariant(
                            url: checked.absoluteString,
                            contentKeyHex: keyHex,
                            codec: normalizedCodec,
                            source: "app",
                            vid: vid,
                            userAgent: isInline ? Self.playbackUA : Self.videoUA,
                            quality: selected.quality,
                            width: selected.width,
                            height: selected.height
                        ))
                    } catch {
                        lastError = error
                    }
                }
            } catch {
                lastError = error
            }
        }

        if let primary = variants.first {
            let duration = Self.doubleValue(model["video_duration"] ?? info["video_duration"]) ?? 0
            return PlaybackInfo(primary: primary, variants: variants, duration: duration)
        }
        throw lastError ?? AppSourceError.invalidResponse("本集片源地址或密钥无法解析")
    }

    // MARK: - Series Detail Parser

    public static func parseAppSeriesDetail(resp: [String: Any], seriesId: String) throws -> SeriesDetail {
        let sid = seriesId.trimmingCharacters(in: .whitespacesAndNewlines)
        let code = intValue(resp["Code"] ?? resp["code"]) ?? 0
        guard code == 0 else {
            throw AppSourceError.businessRejected("App 接口暂未提供该短剧分集信息")
        }
        guard let dataMap = resp["data"] as? [String: Any],
              let entry = dataMap[sid] as? [String: Any],
              let vd = entry["video_data"] as? [String: Any] else {
            throw AppSourceError.invalidResponse("App 分集接口返回的剧集与请求不一致")
        }
        if let strId = vd["series_id_str"] as? String, !strId.isEmpty, strId.trimmingCharacters(in: .whitespaces) != sid {
            throw AppSourceError.invalidResponse("App 分集接口返回的剧集与请求不一致")
        }
        guard let vl = vd["video_list"] as? [[String: Any]], !vl.isEmpty else {
            throw AppSourceError.missingModel("App 分集列表为空")
        }

        let seriesTitle = {
            let t = stringValue(vd["series_title"])
            return t.isEmpty ? "未命名短剧" : t
        }()
        let intro = stringValue(vd["series_intro"])
        let episodeLabel = stringValue(vd["episode_right_text"])
        let seriesCover = normalizeAppImageURL(stringValue(vd["series_cover"]))
            .nonEmptyOr(normalizeAppImageURL(stringValue(vd["cover_url"])))

        var seenVids = Set<String>()
        var episodes: [EpisodeItem] = []
        episodes.reserveCapacity(vl.count)

        for (idx, item) in vl.enumerated() {
            let vid = stringValue(item["vid"])
            guard !vid.isEmpty, vid.count <= 30, vid.allSatisfy({ $0.isASCII && $0.isNumber }), !seenVids.contains(vid) else {
                throw AppSourceError.invalidResponse("App 分集数据异常")
            }
            seenVids.insert(vid)
            let rawIdx = intValue(item["vid_index"]) ?? (idx + 1)
            let vidIndex = rawIdx > 0 ? rawIdx : (idx + 1)
            let rawTitle = stringValue(item["title"])
            let epTitle = (rawTitle.isEmpty || rawTitle == intro || rawTitle.count > 60) ? "" : rawTitle
            let epCover = normalizeAppImageURL(stringValue(item["cover"] ?? item["episode_cover"] ?? item["cover_url"]))
                .nonEmptyOr(seriesCover)
            episodes.append(EpisodeItem(
                vid: vid,
                vidIndex: vidIndex,
                title: epTitle,
                seriesId: sid,
                seriesTitle: seriesTitle,
                cover: epCover
            ))
        }
        episodes.sort { $0.vidIndex < $1.vidIndex }
        let cover = seriesCover.nonEmptyOr(episodes.first?.cover ?? "")

        var tags: [String] = []
        if let schemaArr = parseJSONArray(vd["category_schema"]) {
            for item in schemaArr {
                let name = stringValue((item as? [String: Any])?["name"])
                if !name.isEmpty && !tags.contains(name) { tags.append(name) }
            }
        }
        if tags.isEmpty, let sec = vd["secondary_infos"] as? [[String: Any]] {
            for item in sec where intValue(item["data_type"]) == 3 {
                let content = stringValue(item["content"])
                if !content.isEmpty && !tags.contains(content) { tags.append(content) }
            }
        }

        let secInfos = vd["secondary_infos"] as? [[String: Any]] ?? []
        let ratingStr = secInfos.first(where: { intValue($0["data_type"]) == 4 }).map { stringValue($0["content"]) } ?? ""
        let rating = extractDouble(ratingStr)
        let hotText = formatHotScore(vd["hot_score"], subTitles: vd["series_sub_title_list"] as? [Any])
        let diggCnt = intValue(vd["digg_cnt"]) ?? 0
        let favCnt = intValue(vd["followed_cnt"]) ?? 0
        let social: SocialInfo? = (rating != nil || !hotText.isEmpty || diggCnt > 0 || favCnt > 0)
            ? SocialInfo(
                rating: rating,
                ratingCount: "",
                hotText: hotText,
                likeCount: diggCnt > 0 ? String(diggCnt) : "",
                favoriteCount: favCnt > 0 ? String(favCnt) : ""
            )
            : nil

        return SeriesDetail(
            seriesId: sid,
            seriesTitle: seriesTitle,
            cover: cover,
            total: episodes.count,
            episodes: episodes,
            intro: intro,
            tags: tags,
            episodeLabel: episodeLabel,
            socialInfo: social,
            source: "app"
        )
    }

    // MARK: - Helpers

    private func extractModelEntries(_ data: Any?) -> [String: Any]? {
        guard let dict = data as? [String: Any] else { return nil }
        if let inner = dict["1004"] as? [String: Any] { return inner }
        return dict
    }

    private func cacheEntries(from resp: [String: Any]) {
        guard let entries = extractModelEntries(resp["data"]) else { return }
        for (id, value) in entries {
            if let entry = value as? [String: Any], (entry["video_model"] != nil || entry["fallback_api"] != nil) {
                cacheEntry(vid: id, entry: entry)
            }
        }
    }

    private func cacheEntry(vid: String, entry: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: entry, options: []) else { return }
        let expires = Int64(Date().timeIntervalSince1970 * 1000) + 180_000
        entryCache[vid] = CachedEntry(rawJSON: data, expiresAtMs: expires)
        if entryCache.count > 64, let oldest = entryCache.min(by: { $0.value.expiresAtMs < $1.value.expiresAtMs })?.key {
            entryCache.removeValue(forKey: oldest)
        }
    }

    public static func normalizeAppImageURL(_ value: String) -> String {
        let cleaned = cleanURL(value)
        guard !cleaned.isEmpty, let url = URL(string: cleaned),
              let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
            return ""
        }
        // iOS UIImage supports HEIC natively, but converting novel-pic HEIC to public JPEG also ensures consistent CDN reliability.
        if url.path.lowercased().hasSuffix(".heic"),
           let host = url.host?.lowercased(),
           (host.hasSuffix("fqnovelpic.com") || host.hasSuffix("byteimg.com")),
           url.path.hasPrefix("/novel-pic/"),
           let tildeIdx = url.path.firstIndex(of: "~") {
            let prefix = String(url.path[..<tildeIdx])
            return "https://p3-novel.byteimg.com\(prefix)~tplv-shrink:640:0.image"
        }
        return url.absoluteString
    }

    public static func cleanURL(_ value: String) -> String {
        value.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\\/", with: "/")
            .replacingOccurrences(of: "\\u0026", with: "&")
            .replacingOccurrences(of: "&amp;", with: "&")
    }

    private static func parseFallbackAPI(_ value: Any?) -> String {
        if let s = value as? String {
            if let dict = parseJSONDict(s), let fb = dict["fallback_api"] as? String { return fb }
            return s.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if let arr = value as? [Any], let first = arr.first {
            return stringValue(first)
        }
        if let dict = value as? [String: Any] {
            return stringValue(dict["fallback_api"])
        }
        return ""
    }

    private static func parseJSONDict(_ value: Any?) -> [String: Any]? {
        if let dict = value as? [String: Any] { return dict }
        if let s = value as? String, let data = s.data(using: .utf8) {
            return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        }
        return nil
    }

    private static func parseJSONArray(_ value: Any?) -> [Any]? {
        if let arr = value as? [Any] { return arr }
        if let s = value as? String, let data = s.data(using: .utf8) {
            return (try? JSONSerialization.jsonObject(with: data)) as? [Any]
        }
        return nil
    }

    private static func extractDimensions(item: [String: Any], meta: [String: Any]?) -> (Int, Int) {
        let pairs: [(Any?, Any?)] = [
            (item["vwidth"], item["vheight"]),
            (item["width"], item["height"]),
            (meta?["vwidth"], meta?["vheight"]),
            (meta?["width"], meta?["height"]),
        ]
        for (w, h) in pairs {
            if let wi = intValue(w), let hi = intValue(h), wi > 0, hi > 0 {
                return (wi, hi)
            }
        }
        return (0, 0)
    }

    private static func extractLeadingInt(_ s: String) -> Int {
        let digits = s.drop(while: { !$0.isNumber }).prefix(while: { $0.isNumber })
        return Int(digits) ?? 0
    }

    private static func extractDouble(_ s: String) -> Double? {
        guard let range = s.range(of: #"\d+(?:\.\d+)?"#, options: .regularExpression),
              let v = Double(s[range]), v > 0 else { return nil }
        return v
    }

    private static func formatHotScore(_ raw: Any?, subTitles: [Any]?) -> String {
        if let score = doubleValue(raw), score > 0 {
            if score >= 1e8 {
                let val = String(format: "%.1f", score / 1e8).replacingOccurrences(of: ".0", with: "")
                return "\(val)亿热度"
            }
            if score >= 1e4 {
                return "\(Int(score / 1e4))万热度"
            }
            return "\(Int(score))热度"
        }
        if let list = subTitles {
            for item in list {
                let s = stringValue(item)
                if s.contains("热度") { return s }
            }
        }
        return ""
    }

    private static func randomLocalId() -> String {
        let bytes = CryptoPrimitives.randomBytes(6)
        var v: UInt64 = 0
        for b in bytes { v = (v << 8) | UInt64(b) }
        return String(1_000_000_000_000_000 &+ v)
    }

    public static func stringValue(_ value: Any?) -> String {
        if value == nil || value is NSNull { return "" }
        if let s = value as? String { return s.trimmingCharacters(in: .whitespacesAndNewlines) }
        if let n = value as? NSNumber { return n.stringValue }
        return String(describing: value!).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public static func intValue(_ value: Any?) -> Int? {
        if let i = value as? Int { return i }
        if let n = value as? NSNumber { return n.intValue }
        if let s = value as? String { return Int(s.trimmingCharacters(in: .whitespacesAndNewlines)) }
        return nil
    }

    public static func doubleValue(_ value: Any?) -> Double? {
        if let d = value as? Double { return d }
        if let n = value as? NSNumber { return n.doubleValue }
        if let s = value as? String { return Double(s.trimmingCharacters(in: .whitespacesAndNewlines)) }
        return nil
    }
}

private extension String {
    func nonEmptyOr(_ fallback: String) -> String {
        isEmpty ? fallback : self
    }
}
