// SPDX-License-Identifier: GPL-3.0-only
// Hongguo official account authentication (QR scan + Web cookie import), Keychain credential storage,
// and cloud watch history / progress read-write matching src/server/native/account.js.

import Foundation
import Security

// MARK: - Domain Models

public struct AccountUserInfo: Codable, Sendable, Equatable {
    public let userId: String
    public let name: String
    public let avatar: String

    public init(userId: String = "", name: String = "", avatar: String = "") {
        self.userId = userId
        self.name = name
        self.avatar = avatar
    }
}

public struct AccountDeviceSnapshot: Codable, Sendable, Equatable {
    public let deviceId: String
    public let iid: String
    public let cdid: String
    public let cookie: String

    public init(deviceId: String, iid: String, cdid: String, cookie: String = "") {
        self.deviceId = deviceId
        self.iid = iid
        self.cdid = cdid
        self.cookie = cookie
    }
}

public struct AccountCredentials: Codable, Sendable, Equatable {
    public var cookies: [String: String]
    public var user: AccountUserInfo
    public var device: AccountDeviceSnapshot?
    public var expiresAtMs: Int64
    public var savedAtMs: Int64

    public init(
        cookies: [String: String],
        user: AccountUserInfo = AccountUserInfo(),
        device: AccountDeviceSnapshot? = nil,
        expiresAtMs: Int64 = 0,
        savedAtMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) {
        self.cookies = cookies
        self.user = user
        self.device = device
        self.expiresAtMs = expiresAtMs
        self.savedAtMs = savedAtMs
    }
}

public struct AccountStatus: Sendable, Equatable {
    public let loggedIn: Bool
    public let user: AccountUserInfo?
    public let expiresAtMs: Int64
    public let expired: Bool
    public let notice: String

    public init(loggedIn: Bool, user: AccountUserInfo?, expiresAtMs: Int64, expired: Bool, notice: String) {
        self.loggedIn = loggedIn
        self.user = user
        self.expiresAtMs = expiresAtMs
        self.expired = expired
        self.notice = notice
    }
}

public struct QRCodeSession: Sendable, Equatable {
    public let token: String
    public let qrImageData: Data?
    public let qrImageURL: String
    public let expireAtMs: Int64

    public init(token: String, qrImageData: Data?, qrImageURL: String, expireAtMs: Int64) {
        self.token = token
        self.qrImageData = qrImageData
        self.qrImageURL = qrImageURL
        self.expireAtMs = expireAtMs
    }
}

public enum QRCodePollState: String, Sendable, Equatable {
    case pending
    case scanned
    case confirmed
    case expired
    case failed
}

public struct QRCodePollResult: Sendable, Equatable {
    public let state: QRCodePollState
    public let user: AccountUserInfo?
    public let notice: String

    public init(state: QRCodePollState, user: AccountUserInfo? = nil, notice: String = "") {
        self.state = state
        self.user = user
        self.notice = notice
    }
}

public struct AccountProfileResult: Sendable, Equatable {
    public let success: Bool
    public let anonymous: Bool
    public let user: AccountUserInfo?
    public let notice: String
    public let authFailed: Bool

    public init(success: Bool, anonymous: Bool = false, user: AccountUserInfo? = nil, notice: String = "", authFailed: Bool = false) {
        self.success = success
        self.anonymous = anonymous
        self.user = user
        self.notice = notice
        self.authFailed = authFailed
    }
}

public struct CloudHistoryItem: Sendable, Equatable {
    public let seriesId: String
    public let vid: String
    public var title: String
    public var cover: String
    public var episodeIndex: Int
    public var episodeCount: Int
    public var positionMs: Int64
    public var durationMs: Int64
    public var watchedAtMs: Int64

    public init(
        seriesId: String,
        vid: String = "",
        title: String = "",
        cover: String = "",
        episodeIndex: Int = 1,
        episodeCount: Int = 0,
        positionMs: Int64 = 0,
        durationMs: Int64 = 0,
        watchedAtMs: Int64 = 0
    ) {
        self.seriesId = seriesId
        self.vid = vid
        self.title = title
        self.cover = cover
        self.episodeIndex = max(1, episodeIndex)
        self.episodeCount = max(0, episodeCount)
        self.positionMs = max(0, positionMs)
        self.durationMs = max(0, durationMs)
        self.watchedAtMs = max(0, watchedAtMs)
    }
}

public struct CloudHistoryResult: Sendable, Equatable {
    public let success: Bool
    public let needLogin: Bool
    public let authFailed: Bool
    public let items: [CloudHistoryItem]
    public let source: String
    public let notice: String

    public init(
        success: Bool,
        needLogin: Bool = false,
        authFailed: Bool = false,
        items: [CloudHistoryItem] = [],
        source: String = "",
        notice: String = ""
    ) {
        self.success = success
        self.needLogin = needLogin
        self.authFailed = authFailed
        self.items = items
        self.source = source
        self.notice = notice
    }
}

public struct BatchUploadResult: Sendable, Equatable {
    public let success: Bool
    public let needLogin: Bool
    public let authFailed: Bool
    public let uploaded: [WatchProgressRecord]
    public let failed: [WatchProgressRecord]
    public let error: String

    public init(
        success: Bool,
        needLogin: Bool = false,
        authFailed: Bool = false,
        uploaded: [WatchProgressRecord] = [],
        failed: [WatchProgressRecord] = [],
        error: String = ""
    ) {
        self.success = success
        self.needLogin = needLogin
        self.authFailed = authFailed
        self.uploaded = uploaded
        self.failed = failed
        self.error = error
    }
}

public struct WebCookieInput: Sendable, Equatable {
    public let name: String
    public let value: String
    public let domain: String
    public let expiresAtMs: Int64?

    public init(name: String, value: String, domain: String = "", expiresAtMs: Int64? = nil) {
        self.name = name
        self.value = value
        self.domain = domain
        self.expiresAtMs = expiresAtMs
    }
}

// MARK: - Credential Persistence

public protocol AccountCredentialStore: Sendable {
    func load() -> AccountCredentials?
    func save(_ credentials: AccountCredentials) throws
    func clear() throws
}

public final class InMemoryAccountStore: AccountCredentialStore, @unchecked Sendable {
    private let lock = NSLock()
    private var stored: AccountCredentials?

    public init(initial: AccountCredentials? = nil) {
        self.stored = initial
    }

    public func load() -> AccountCredentials? {
        lock.withLock { stored }
    }

    public func save(_ credentials: AccountCredentials) throws {
        lock.withLock { stored = credentials }
    }

    public func clear() throws {
        lock.withLock { stored = nil }
    }
}

public final class KeychainAccountStore: AccountCredentialStore, @unchecked Sendable {
    private let service: String
    private let account: String

    public init(
        service: String = "com.bigli99.hongguo.openplayer.account",
        account: String = "hongguo_account_session"
    ) {
        self.service = service
        self.account = account
    }

    public func load() -> AccountCredentials? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess, let data = item as? Data else { return nil }
        return try? JSONDecoder().decode(AccountCredentials.self, from: data)
    }

    public func save(_ credentials: AccountCredentials) throws {
        let data = try JSONEncoder().encode(credentials)
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        let attributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let updateStatus = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if updateStatus == errSecItemNotFound {
            var addQuery = query
            addQuery[kSecValueData as String] = data
            addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            let addStatus = SecItemAdd(addQuery as CFDictionary, nil)
            guard addStatus == errSecSuccess else {
                throw NSError(domain: NSOSStatusErrorDomain, code: Int(addStatus))
            }
        } else if updateStatus != errSecSuccess {
            throw NSError(domain: NSOSStatusErrorDomain, code: Int(updateStatus))
        }
    }

    public func clear() throws {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        let status = SecItemDelete(query as CFDictionary)
        if status != errSecSuccess && status != errSecItemNotFound {
            throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
        }
    }
}

// MARK: - Account Cookie Jar

public struct AccountCookieJar: Sendable {
    private struct Entry: Sendable {
        let value: String
        let expiresAtMs: Int64?
        let domain: String
    }

    private static let passportCookieNames: Set<String> = [
        "sessionid", "sessionid_ss", "sid_guard", "sid_tt", "uid_tt", "uid_tt_ss",
        "odin_tt", "d_ticket", "cmpl_token", "ttwid", "install_id",
        "store-region", "store-region-src", "multi_sids",
    ]

    private var entries: [String: Entry] = [:]

    public init() {}

    public mutating func absorb(httpCookies: [HTTPCookie], nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) {
        for cookie in httpCookies {
            let name = cookie.name.trimmingCharacters(in: .whitespacesAndNewlines)
            let value = cookie.value.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !name.isEmpty else { continue }
            var expiresAt: Int64? = nil
            if let exp = cookie.expiresDate {
                let ts = Int64(exp.timeIntervalSince1970 * 1000)
                if ts <= nowMs {
                    entries.removeValue(forKey: name)
                    continue
                }
                expiresAt = ts
            }
            if value.isEmpty {
                entries.removeValue(forKey: name)
                continue
            }
            entries[name] = Entry(value: value, expiresAtMs: expiresAt, domain: cookie.domain.lowercased())
        }
    }

    public mutating func absorb(inputs: [WebCookieInput], nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) {
        for item in inputs {
            let name = item.name.trimmingCharacters(in: .whitespacesAndNewlines)
            let value = item.value.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !name.isEmpty else { continue }
            if let exp = item.expiresAtMs, exp <= nowMs {
                entries.removeValue(forKey: name)
                continue
            }
            if value.isEmpty {
                entries.removeValue(forKey: name)
                continue
            }
            entries[name] = Entry(value: value, expiresAtMs: item.expiresAtMs, domain: item.domain.lowercased())
        }
    }

    public mutating func restore(_ snapshot: [String: String]) {
        entries.removeAll()
        for (name, value) in snapshot {
            let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
            let cleanValue = value.trimmingCharacters(in: .whitespacesAndNewlines)
            if !cleanName.isEmpty && !cleanValue.isEmpty {
                entries[cleanName] = Entry(value: cleanValue, expiresAtMs: nil, domain: "")
            }
        }
    }

    public mutating func clear() {
        entries.removeAll()
    }

    public mutating func prune(nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) {
        entries = entries.filter { _, entry in
            guard let exp = entry.expiresAtMs else { return true }
            return exp > nowMs
        }
    }

    public mutating func get(_ name: String, nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> String {
        prune(nowMs: nowMs)
        return entries[name]?.value ?? ""
    }

    public mutating func hasSession(nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> Bool {
        !get("sessionid", nowMs: nowMs).isEmpty || !get("sessionid_ss", nowMs: nowMs).isEmpty
    }

    public mutating func cookieString(nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> String {
        prune(nowMs: nowMs)
        return entries.sorted { $0.key < $1.key }.map { "\($0.key)=\($0.value.value)" }.joined(separator: "; ")
    }

    public mutating func apiCookieString(baseCookie: String = "", nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> String {
        prune(nowMs: nowMs)
        var merged: [String: String] = [:]
        for part in baseCookie.split(separator: ";") {
            let trimmed = part.trimmingCharacters(in: .whitespacesAndNewlines)
            if let eq = trimmed.firstIndex(of: "=") {
                let k = String(trimmed[..<eq]).trimmingCharacters(in: .whitespacesAndNewlines)
                let v = String(trimmed[trimmed.index(after: eq)...]).trimmingCharacters(in: .whitespacesAndNewlines)
                if !k.isEmpty { merged[k] = v }
            }
        }
        for (name, entry) in entries {
            let lower = name.lowercased()
            let isPassport = Self.passportCookieNames.contains(lower) || lower.hasPrefix("passport_")
            let isApiDomain = entry.domain == "fqnovel.com" || entry.domain.hasSuffix(".fqnovel.com")
            if isPassport || isApiDomain {
                merged[name] = entry.value
            }
        }
        return merged.sorted { $0.key < $1.key }.map { "\($0.key)=\($0.value)" }.joined(separator: "; ")
    }

    public mutating func snapshot(nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> [String: String] {
        prune(nowMs: nowMs)
        return entries.mapValues(\.value)
    }

    public mutating func sessionExpiresAtMs(nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> Int64 {
        let guardVal = get("sid_guard", nowMs: nowMs)
        guard !guardVal.isEmpty else { return 0 }
        let decoded = guardVal.removingPercentEncoding ?? guardVal
        let parts = decoded.split(separator: "|")
        guard parts.count >= 3,
              let issued = Int64(parts[1]),
              let maxAge = Int64(parts[2]),
              issued > 0, maxAge > 0 else { return 0 }
        return (issued + maxAge) * 1000
    }
}

// MARK: - AccountClient

private final class NoRedirectSessionDelegate: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

public enum AccountClientError: Error, LocalizedError, Sendable {
    case securityBlocked(String)
    case invalidResponse(String, status: Int? = nil)
    case emptyResponse(String)
    case businessRejected(String, code: Int)

    public var errorDescription: String? {
        switch self {
        case .securityBlocked(let msg): return msg
        case .invalidResponse(let msg, _): return msg
        case .emptyResponse(let msg): return msg
        case .businessRejected(let msg, _): return msg
        }
    }

    public var isAuthFailure: Bool {
        switch self {
        case .emptyResponse, .businessRejected: return true
        case .invalidResponse(_, let status): return status == 401 || status == 403
        case .securityBlocked: return false
        }
    }
}

public actor AccountClient {
    public static let webBase = "https://hongguoduanju.com"
    public static let webUA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36"
    public static let apiHost = "api5-normal-sinfonlinea.fqnovel.com"

    private static let webQueryDefaults: [(String, String)] = [
        ("aid", "513755"),
        ("passport_jssdk_version", "3.4.10"),
        ("passport_jssdk_type", "normal"),
        ("account_sdk_source", "web"),
        ("is_from_ttaccountsdk", "1"),
        ("language", "zh"),
    ]

    public typealias RawTransport = @Sendable (URLRequest) async throws -> (Data, HTTPURLResponse)

    private struct PendingQR {
        let token: String
        let expireAtMs: Int64
    }

    private let deviceManager: PlaybackDeviceManager
    private let store: any AccountCredentialStore
    private let transport: RawTransport
    private let noRedirectDelegate = NoRedirectSessionDelegate()
    private let isolatedSession: URLSession

    private var jar = AccountCookieJar()
    private var credentials: AccountCredentials?
    private var pendingQR: PendingQR?
    private var restored = false

    public init(
        deviceManager: PlaybackDeviceManager,
        store: any AccountCredentialStore = KeychainAccountStore(),
        transport: RawTransport? = nil
    ) {
        self.deviceManager = deviceManager
        self.store = store
        let cfg = URLSessionConfiguration.ephemeral
        cfg.httpShouldSetCookies = false
        cfg.httpCookieAcceptPolicy = .never
        cfg.httpCookieStorage = nil
        cfg.timeoutIntervalForRequest = 15
        let delegate = NoRedirectSessionDelegate()
        let session = URLSession(configuration: cfg, delegate: delegate, delegateQueue: nil)
        self.isolatedSession = session
        self.transport = transport ?? { request in
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else {
                throw AccountClientError.invalidResponse("非 HTTP 响应")
            }
            return (data, http)
        }
    }

    // MARK: - Session Restore / Persist

    private func restoreIfNeeded() {
        guard !restored else { return }
        restored = true
        if let saved = store.load(), !saved.cookies.isEmpty {
            jar.restore(saved.cookies)
            credentials = saved
        }
    }

    private func persist() {
        guard var creds = credentials else { return }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        creds.cookies = jar.snapshot(nowMs: nowMs)
        let guardExp = jar.sessionExpiresAtMs(nowMs: nowMs)
        if guardExp > 0 { creds.expiresAtMs = guardExp }
        creds.savedAtMs = nowMs
        credentials = creds
        do {
            try store.save(creds)
        } catch {
            CoreLogger.shared.warn("Account", "保存账号凭据失败: \(error.localizedDescription)")
        }
    }

    public func isLoggedIn() -> Bool {
        restoreIfNeeded()
        return jar.hasSession()
    }

    public func status() -> AccountStatus {
        restoreIfNeeded()
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let logged = jar.hasSession(nowMs: nowMs)
        let guardExp = jar.sessionExpiresAtMs(nowMs: nowMs)
        let expiresAt = guardExp > 0 ? guardExp : (credentials?.expiresAtMs ?? 0)
        let expired = expiresAt > 0 && nowMs > expiresAt
        let notice = !logged ? "" : (expired ? "登录态已过期，请重新登录" : "")
        return AccountStatus(
            loggedIn: logged,
            user: credentials?.user,
            expiresAtMs: expiresAt,
            expired: expired,
            notice: notice
        )
    }

    public func logout() {
        restoreIfNeeded()
        jar.clear()
        credentials = nil
        pendingQR = nil
        try? store.clear()
        CoreLogger.shared.info("Account", "已退出红果账号")
    }

    // MARK: - QR Code Login

    public func startQRLogin() async throws -> QRCodeSession {
        restoreIfNeeded()
        let payload = try await webJSON(apiPath: "/passport/web/get_qrcode/", extraParams: [("next", "\(Self.webBase)/")])
        let data = (payload["data"] as? [String: Any]) ?? payload
        let token = Self.trimmedString(data["token"])
        var qrcode = Self.trimmedString(data["qrcode"] ?? data["qrcode_url"])
        guard !token.isEmpty, !qrcode.isEmpty else {
            throw AccountClientError.invalidResponse("官网未返回有效二维码，请稍后重试")
        }

        var imageData: Data? = nil
        if qrcode.hasPrefix("data:") {
            if let commaIdx = qrcode.firstIndex(of: ",") {
                let b64 = String(qrcode[qrcode.index(after: commaIdx)...])
                imageData = Data(base64Encoded: b64)
            }
        } else if !qrcode.hasPrefix("http") {
            imageData = Data(base64Encoded: qrcode)
            qrcode = "data:image/png;base64,\(qrcode)"
        }

        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let rawExpire = (data["expire_time"] as? Double) ?? Double(AppSourceClient.intValue(data["expire_time"]) ?? 0)
        let expireAtMs: Int64
        if rawExpire > 1e12 {
            expireAtMs = Int64(rawExpire)
        } else if rawExpire > 1e9 {
            expireAtMs = Int64(rawExpire * 1000)
        } else {
            let secs = min(max(rawExpire > 0 ? rawExpire : 180, 30), 600)
            expireAtMs = nowMs + Int64(secs * 1000)
        }

        pendingQR = PendingQR(token: token, expireAtMs: expireAtMs)
        return QRCodeSession(token: token, qrImageData: imageData, qrImageURL: qrcode, expireAtMs: expireAtMs)
    }

    public func pollQRLogin(token: String) async -> QRCodePollResult {
        restoreIfNeeded()
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        guard let pending = pendingQR, pending.token == token.trimmingCharacters(in: .whitespacesAndNewlines) else {
            return QRCodePollResult(state: .failed, notice: "二维码会话无效，请刷新二维码")
        }
        if nowMs > pending.expireAtMs {
            pendingQR = nil
            return QRCodePollResult(state: .expired, notice: "二维码已过期，请刷新")
        }

        do {
            let payload = try await webJSON(
                apiPath: "/passport/web/check_qrconnect/",
                extraParams: [("next", "\(Self.webBase)/"), ("token", pending.token)]
            )
            let data = (payload["data"] as? [String: Any]) ?? payload
            let statusStr = Self.trimmedString(data["status"] ?? payload["status"]).lowercased()
            if statusStr == "5" || statusStr == "expired" {
                pendingQR = nil
                return QRCodePollResult(state: .expired, notice: "二维码已过期，请刷新")
            }
            if statusStr == "4" || statusStr == "canceled" {
                pendingQR = nil
                return QRCodePollResult(state: .expired, notice: "扫码已取消，请刷新二维码")
            }
            if statusStr == "2" || statusStr == "scanned" {
                return QRCodePollResult(state: .scanned, notice: "已扫码，请在手机端确认登录")
            }
            guard statusStr == "3" || statusStr == "confirmed" else {
                return QRCodePollResult(state: .pending)
            }

            let redirectURL = Self.trimmedString(data["redirect_url"])
            guard !redirectURL.isEmpty else {
                return QRCodePollResult(state: .failed, notice: "扫码确认缺少跳转地址")
            }
            _ = try await webRequest(urlString: redirectURL, maxHops: 5)
            guard jar.hasSession() else {
                return QRCodePollResult(state: .failed, notice: "扫码已确认，但未获得登录凭据，请重试")
            }

            let finalStatus = await finalizeAuthenticatedSession()
            pendingQR = nil
            return QRCodePollResult(state: .confirmed, user: finalStatus.user, notice: "")
        } catch {
            if let existing = credentials?.cookies {
                jar.restore(existing)
            }
            CoreLogger.shared.warn("Account", "扫码登录轮询失败: \(error.localizedDescription)")
            return QRCodePollResult(state: .failed, notice: "登录确认失败，请刷新二维码后重试")
        }
    }

    // MARK: - In-App Web Login Cookie Import (iPhone native SMS/Web login)

    public func importWebCookies(_ cookies: [WebCookieInput]) async -> AccountStatus {
        restoreIfNeeded()
        jar.absorb(inputs: cookies)
        guard jar.hasSession() else {
            return status()
        }
        return await finalizeAuthenticatedSession()
    }

    private func finalizeAuthenticatedSession() async -> AccountStatus {
        var user = AccountUserInfo()
        if let info = try? await webJSON(apiPath: "/passport/account/info/v2/", extraParams: []) {
            let infoData = (info["data"] as? [String: Any]) ?? info
            user = AccountUserInfo(
                userId: Self.trimmedString(infoData["user_id_str"] ?? infoData["user_id"]),
                name: Self.trimmedString(infoData["name"] ?? infoData["screen_name"] ?? infoData["username"]),
                avatar: Self.trimmedString(infoData["avatar_url"] ?? infoData["avatar"])
            )
        }

        // Snapshot anonymous playback device identity so future playback device rotation doesn't break account signing.
        var deviceSnap: AccountDeviceSnapshot? = nil
        if let dev = try? await deviceManager.getDevice() {
            deviceSnap = AccountDeviceSnapshot(deviceId: dev.deviceId, iid: dev.iid, cdid: dev.cdid, cookie: dev.cookie)
        }

        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        credentials = AccountCredentials(
            cookies: jar.snapshot(nowMs: nowMs),
            user: user,
            device: deviceSnap,
            expiresAtMs: jar.sessionExpiresAtMs(nowMs: nowMs),
            savedAtMs: nowMs
        )
        persist()

        // Try refreshing App-side profile (display name & avatar) immediately
        let prof = await fetchProfile()
        if prof.success, let richUser = prof.user, !prof.anonymous {
            CoreLogger.shared.info("Account", "红果账号登录成功: \(richUser.name) (\(richUser.userId))")
        } else {
            CoreLogger.shared.info("Account", "红果账号登录成功: user_id=\(user.userId)")
        }
        return status()
    }

    // MARK: - Profile & Cloud History

    public func fetchProfile() async -> AccountProfileResult {
        guard isLoggedIn() else {
            return AccountProfileResult(success: false, notice: "请先登录红果账号", authFailed: true)
        }
        do {
            let payload = try await apiRequest(apiPath: "/reading/user/info/v1/")
            let data = (payload["data"] as? [String: Any]) ?? [:]
            let bizUserId = Self.trimmedString(data["biz_user_id"])
            let userName = Self.trimmedString(data["user_name"] ?? data["name"])
            let isDefaultAnonName = userName.range(of: #"^用户\d{6,}$"#, options: .regularExpression) != nil
            let hasSetName = (data["has_set_username"] as? Bool) ?? true
            let anonymous = bizUserId.isEmpty || !hasSetName || isDefaultAnonName
            let user = AccountUserInfo(
                userId: bizUserId.isEmpty ? Self.trimmedString(data["user_id"]) : bizUserId,
                name: userName,
                avatar: Self.trimmedString(data["avatar_url"] ?? data["avatar"])
            )
            if !anonymous, var creds = credentials {
                creds.user = AccountUserInfo(
                    userId: user.userId.isEmpty ? creds.user.userId : user.userId,
                    name: user.name.isEmpty ? creds.user.name : user.name,
                    avatar: user.avatar.isEmpty ? creds.user.avatar : user.avatar
                )
                credentials = creds
                persist()
            }
            return AccountProfileResult(
                success: true,
                anonymous: anonymous,
                user: user,
                notice: anonymous ? "当前登录态被服务端视为匿名账号，请重新登录" : ""
            )
        } catch let err as AccountClientError {
            CoreLogger.shared.warn("Account", "获取账号资料失败: \(err.localizedDescription)")
            return AccountProfileResult(success: false, notice: "账号资料获取失败，请稍后重试", authFailed: err.isAuthFailure)
        } catch {
            CoreLogger.shared.warn("Account", "获取账号资料失败: \(error.localizedDescription)")
            return AccountProfileResult(success: false, notice: "账号资料获取失败，请稍后重试", authFailed: false)
        }
    }

    public func fetchHistory(limit: Int = 50, enrich: Bool = true) async -> CloudHistoryResult {
        guard isLoggedIn() else {
            return CloudHistoryResult(success: false, needLogin: true, notice: "请先登录红果账号")
        }

        do {
            async let progressFetch = apiRequest(
                apiPath: "/reading/bookapi/read_progress/list/v1/",
                queryValues: [("book_types", "2"), ("limit", String(limit))]
            )
            async let historyFetch: [String: Any]? = try? await apiRequest(
                apiPath: "/reading/bookapi/read_history/list/v1/",
                queryValues: [
                    ("book_type", "2"),
                    ("limit", "0"),
                    ("offset", "0"),
                    ("last_min_read_timestamp_ms", "0"),
                    ("full_field", "true"),
                    ("is_first_load", "true"),
                    ("query_soft_deleted", "false"),
                ]
            )

            let progressPayload = try await progressFetch
            let historyPayload = await historyFetch

            let pData = (progressPayload["data"] as? [String: Any]) ?? [:]
            let pRows: [[String: Any]] = (progressPayload["video_data"] as? [[String: Any]])
                ?? (pData["video_data"] as? [[String: Any]])
                ?? ((pData["data"] as? [String: Any])?["video_data"] as? [[String: Any]])
                ?? []
            let progressItems = pRows.compactMap { Self.mapProgressRow($0) }

            var historyItems: [CloudHistoryItem] = []
            if let hList = (historyPayload?["data"] as? [String: Any])?["data_list"] as? [[String: Any]] {
                for row in hList {
                    if (row["is_delete"] as? Bool) == true { continue }
                    if let mapped = Self.mapProgressRow(row) {
                        historyItems.append(mapped)
                    }
                }
            }

            var merged: [String: CloudHistoryItem] = [:]
            for item in progressItems {
                merged[item.seriesId] = item
            }
            for item in historyItems {
                guard var existing = merged[item.seriesId] else {
                    merged[item.seriesId] = item
                    continue
                }
                if existing.title.isEmpty && !item.title.isEmpty { existing.title = item.title }
                if existing.cover.isEmpty && !item.cover.isEmpty { existing.cover = item.cover }
                if existing.episodeCount == 0 && item.episodeCount > 0 { existing.episodeCount = item.episodeCount }
                if item.watchedAtMs > existing.watchedAtMs {
                    if item.episodeIndex > existing.episodeIndex
                        || (item.episodeIndex == existing.episodeIndex && item.positionMs > existing.positionMs) {
                        existing = CloudHistoryItem(
                            seriesId: existing.seriesId,
                            vid: item.vid.isEmpty ? existing.vid : item.vid,
                            title: existing.title.isEmpty ? item.title : existing.title,
                            cover: existing.cover.isEmpty ? item.cover : existing.cover,
                            episodeIndex: item.episodeIndex,
                            episodeCount: max(existing.episodeCount, item.episodeCount),
                            positionMs: item.positionMs,
                            durationMs: item.durationMs > 0 ? item.durationMs : existing.durationMs,
                            watchedAtMs: item.watchedAtMs
                        )
                    } else {
                        existing.watchedAtMs = item.watchedAtMs
                    }
                }
                merged[item.seriesId] = existing
            }

            var items = Array(merged.values)
            if enrich {
                items = await enrichTitles(items)
            }
            items.sort { $0.watchedAtMs > $1.watchedAtMs }
            let source = (progressItems.isEmpty && !historyItems.isEmpty) ? "read_history" : "read_progress"
            CoreLogger.shared.info("Account", "拉取云端观看记录完成: source=\(source), progress=\(progressItems.count), history=\(historyItems.count), merged=\(items.count)")
            return CloudHistoryResult(
                success: true,
                items: items,
                source: source,
                notice: items.isEmpty ? "暂无云端播放记录" : ""
            )
        } catch let err as AccountClientError {
            CoreLogger.shared.warn("Account", "拉取云端观看记录失败: \(err.localizedDescription)")
            return CloudHistoryResult(
                success: false,
                authFailed: err.isAuthFailure,
                notice: err.isAuthFailure ? "登录态可能已失效，请重新登录" : "播放记录获取失败，请稍后重试"
            )
        } catch {
            CoreLogger.shared.warn("Account", "拉取云端观看记录失败: \(error.localizedDescription)")
            return CloudHistoryResult(success: false, notice: "播放记录获取失败，请稍后重试")
        }
    }

    public func reportProgress(_ item: WatchProgressRecord) async -> (success: Bool, needLogin: Bool, authFailed: Bool, error: String) {
        guard isLoggedIn() else {
            return (false, true, true, "请先登录红果账号")
        }
        guard let book = Self.buildProgressBookEntry(item),
              let hist = Self.buildHistoryUpdateEntry(item) else {
            return (false, false, false, "播放上报参数无效")
        }
        do {
            try await uploadSyncChunk([(book, hist)])
            CoreLogger.shared.info("Account", "单条观看进度上报成功: series_id=\(item.series_id), ep=\(item.episode_index)")
            return (true, false, false, "")
        } catch let err as AccountClientError {
            CoreLogger.shared.warn("Account", "播放进度上报失败: \(err.localizedDescription)")
            return (false, false, err.isAuthFailure, "播放记录同步失败，请稍后重试")
        } catch {
            CoreLogger.shared.warn("Account", "播放进度上报失败: \(error.localizedDescription)")
            return (false, false, false, "播放记录同步失败，请稍后重试")
        }
    }

    public func reportProgressBatch(_ items: [WatchProgressRecord], batchSize: Int = 10) async -> BatchUploadResult {
        guard isLoggedIn() else {
            return BatchUploadResult(success: false, needLogin: true, authFailed: true, error: "请先登录红果账号")
        }
        var normalized: [(raw: WatchProgressRecord, book: [String: Any], hist: [String: Any])] = []
        for item in items {
            if let b = Self.buildProgressBookEntry(item), let h = Self.buildHistoryUpdateEntry(item) {
                normalized.append((item, b, h))
            }
        }
        var uploaded: [WatchProgressRecord] = []
        var failed: [WatchProgressRecord] = []
        var authFailed = false

        var offset = 0
        while offset < normalized.count {
            let end = min(offset + batchSize, normalized.count)
            let slice = Array(normalized[offset..<end])
            do {
                try await uploadSyncChunk(slice.map { ($0.book, $0.hist) })
                uploaded.append(contentsOf: slice.map(\.raw))
            } catch let err as AccountClientError {
                CoreLogger.shared.warn("Account", "批量播放进度上报失败: \(err.localizedDescription)")
                failed.append(contentsOf: slice.map(\.raw))
                if err.isAuthFailure {
                    authFailed = true
                    if end < normalized.count {
                        failed.append(contentsOf: normalized[end...].map(\.raw))
                    }
                    break
                }
            } catch {
                CoreLogger.shared.warn("Account", "批量播放进度上报失败: \(error.localizedDescription)")
                failed.append(contentsOf: slice.map(\.raw))
            }
            offset = end
        }

        return BatchUploadResult(
            success: failed.isEmpty && !authFailed,
            authFailed: authFailed,
            uploaded: uploaded,
            failed: failed,
            error: (failed.isEmpty && !authFailed) ? "" : "部分或全部播放记录同步失败"
        )
    }

    // MARK: - Internal Network & Payload Helpers

    private func uploadSyncChunk(_ chunk: [([String: Any], [String: Any])]) async throws {
        let historyBody = try Self.serializeHistoryUpdateBody(chunk.map(\.1))
        let progressBody = try JSONSerialization.data(withJSONObject: ["books": chunk.map(\.0), "write_mode": 1], options: [])

        async let histReq = apiRequest(
            apiPath: "/reading/bookapi/read_history/update/v1/",
            payloadData: historyBody
        )
        async let progReq = apiRequest(
            apiPath: "/reading/bookapi/read_progress/upload/v1/",
            payloadData: progressBody
        )
        _ = try await histReq
        _ = try await progReq
    }

    private func enrichTitles(_ items: [CloudHistoryItem]) async -> [CloudHistoryItem] {
        var missing: [String] = []
        var seen = Set<String>()
        for item in items where (item.title.isEmpty || item.cover.isEmpty) && !item.seriesId.isEmpty {
            if !seen.contains(item.seriesId) {
                seen.insert(item.seriesId)
                missing.append(item.seriesId)
                if missing.count >= 50 { break }
            }
        }
        guard !missing.isEmpty else { return items }

        do {
            let payload = try await apiRequest(
                apiPath: "/reading/bookapi/multi-detail/v1/",
                queryValues: [("book_id", missing.joined(separator: ",")), ("book_type", "2")]
            )
            let extraMap = Self.extractMultiDetail(payload)
            return items.map { item in
                guard let extra = extraMap[item.seriesId] else { return item }
                var copy = item
                if copy.title.isEmpty { copy.title = extra.title }
                if copy.cover.isEmpty { copy.cover = extra.cover }
                if copy.episodeCount == 0 { copy.episodeCount = extra.episodeCount }
                return copy
            }
        } catch {
            CoreLogger.shared.warn("Account", "剧集元数据补充失败: \(error.localizedDescription)")
            return items
        }
    }

    private func webRequest(urlString: String, maxHops: Int = 5) async throws -> (status: Int, data: Data) {
        var current = urlString
        for _ in 0...maxHops {
            guard let url = URL(string: current),
                  url.scheme?.lowercased() == "https",
                  let host = url.host?.lowercased(),
                  Self.isWebHost(host) else {
                throw AccountClientError.securityBlocked("登录跳转指向了不受信任的站点")
            }

            var req = URLRequest(url: url)
            req.httpMethod = "GET"
            req.timeoutInterval = 15
            req.setValue(Self.webUA, forHTTPHeaderField: "User-Agent")
            req.setValue("application/json, text/plain, */*", forHTTPHeaderField: "Accept")
            req.setValue("\(Self.webBase)/", forHTTPHeaderField: "Referer")
            req.setValue(Self.webBase, forHTTPHeaderField: "Origin")
            let cookieStr = jar.cookieString()
            if !cookieStr.isEmpty {
                req.setValue(cookieStr, forHTTPHeaderField: "Cookie")
            }

            let (data, http) = try await transport(req)
            absorbResponseCookies(http: http, url: url)

            if [301, 302, 303, 307, 308].contains(http.statusCode) {
                guard let loc = http.value(forHTTPHeaderField: "Location"),
                      let nextURL = URL(string: loc, relativeTo: url)?.absoluteURL else {
                    throw AccountClientError.invalidResponse("登录跳转缺少目标地址")
                }
                current = nextURL.absoluteString
                continue
            }
            return (http.statusCode, data)
        }
        throw AccountClientError.securityBlocked("登录跳转次数过多")
    }

    private func webJSON(apiPath: String, extraParams: [(String, String)]) async throws -> [String: Any] {
        var comps = URLComponents(string: "\(Self.webBase)\(apiPath)")!
        var items = Self.webQueryDefaults.map { URLQueryItem(name: $0.0, value: $0.1) }
        for (k, v) in extraParams {
            items.append(URLQueryItem(name: k, value: v))
        }
        comps.queryItems = items
        let res = try await webRequest(urlString: comps.url!.absoluteString)
        guard res.status == 200 else {
            throw AccountClientError.invalidResponse("官网接口返回 HTTP \(res.status)", status: res.status)
        }
        guard let json = try? JSONSerialization.jsonObject(with: res.data) as? [String: Any] else {
            throw AccountClientError.invalidResponse("官网接口返回了非 JSON 内容")
        }
        return json
    }

    private func apiRequest(
        apiPath: String,
        queryValues: [(String, String)] = [],
        payloadData: Data? = nil,
        gzip: Bool = false,
        host: String = AccountClient.apiHost
    ) async throws -> [String: Any] {
        restoreIfNeeded()
        let identity: AccountDeviceSnapshot
        if let savedDev = credentials?.device, !savedDev.deviceId.isEmpty {
            identity = savedDev
        } else {
            let dev = try await deviceManager.getDevice()
            identity = AccountDeviceSnapshot(deviceId: dev.deviceId, iid: dev.iid, cdid: dev.cdid, cookie: dev.cookie)
        }

        var req = try AppSourceClient.buildSignedAccountRequest(
            apiPath: apiPath,
            queryValues: queryValues,
            deviceId: identity.deviceId,
            iid: identity.iid,
            cdid: identity.cdid,
            payloadData: payloadData,
            gzip: gzip,
            host: host
        )
        let cookieHeader = jar.apiCookieString(baseCookie: identity.cookie)
        if !cookieHeader.isEmpty {
            req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        }

        let (data, http) = try await transport(req)
        if [301, 302, 303, 307, 308].contains(http.statusCode) {
            throw AccountClientError.securityBlocked("账号接口发生不支持的跳转")
        }
        guard http.statusCode == 200 else {
            throw AccountClientError.invalidResponse("账号接口返回 HTTP \(http.statusCode)", status: http.statusCode)
        }
        guard let rawText = String(data: data, encoding: .utf8),
              !rawText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw AccountClientError.emptyResponse("账号接口返回空响应（可能登录态或签名失效）")
        }

        let parsed = try Self.parseBigIntSafeJSON(rawText)
        let code = AppSourceClient.intValue(parsed["code"] ?? parsed["Code"] ?? parsed["status_code"]) ?? 0
        if code != 0 {
            throw AccountClientError.businessRejected("账号接口拒绝请求（code=\(code)）", code: code)
        }
        let errCode = AppSourceClient.intValue(parsed["error_code"] ?? (parsed["data"] as? [String: Any])?["error_code"]) ?? 0
        if errCode != 0 {
            throw AccountClientError.businessRejected("账号接口返回业务错误（error_code=\(errCode)）", code: errCode)
        }
        return parsed
    }

    private func absorbResponseCookies(http: HTTPURLResponse, url: URL) {
        var headerMap: [String: String] = [:]
        for (k, v) in http.allHeaderFields {
            headerMap[String(describing: k)] = String(describing: v)
        }
        let cookies = HTTPCookie.cookies(withResponseHeaderFields: headerMap, for: url)
        jar.absorb(httpCookies: cookies)
    }

    // MARK: - Pure Static Parsers & Builders (Unit-Testable)

    public static func isWebHost(_ hostname: String) -> Bool {
        let h = hostname.lowercased()
        return h == "hongguoduanju.com" || h.hasSuffix(".hongguoduanju.com")
    }

    public static func parseBigIntSafeJSON(_ raw: String) throws -> [String: Any] {
        let pattern = #"("(?:vid|video_id|item_id|book_id|series_id|cell_id|group_id|user_id|biz_user_id)"\s*:\s*)(\d{16,})"#
        let quoted = raw.replacingOccurrences(of: pattern, with: "$1\"$2\"", options: .regularExpression)
        guard let data = quoted.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw AccountClientError.invalidResponse("账号接口返回了非 JSON 内容")
        }
        return obj
    }

    public static func buildProgressBookEntry(_ item: WatchProgressRecord) -> [String: Any]? {
        let bookId = digitsOnly(item.series_id)
        let itemId = digitsOnly(item.vid)
        guard bookId.count >= 6, bookId.count <= 30,
              itemId.count >= 6, itemId.count <= 30,
              item.episode_index >= 1 else { return nil }
        let posMs = max(0, Int64((item.position_sec * 1000).rounded()))
        let totalMs = max(0, Int64((item.duration_sec * 1000).rounded()))
        let rate = totalMs > 0 ? String(format: "%.4f", min(1.0, Double(posMs) / Double(totalMs))) : "0"
        let updatedMs = normalizeMs(item.updated_at) ?? Int64(Date().timeIntervalSince1970 * 1000)

        var book: [String: Any] = [
            "book_id": bookId,
            "item_id": itemId,
            "vid_index": item.episode_index,
            "current_play_time": posMs,
            "current_total_time": totalMs,
            "read_timestamp_ms": updatedMs,
            "book_type": 2,
            "progress_rate": rate,
            "player_cumulative_total_duration": posMs,
            "progress_type": 0,
            "channel_id": 0,
            "cur_channel_id": 0,
            "check_timestamp": false,
            "is_listen_mode": false,
            "is_local_book": false,
            "listen_and_read": false,
            "page_index": 0,
            "page_progress_rate": 0,
            "paragraph_offset": 0,
            "tone_id": 0,
        ]
        if item.episode_count > 0 {
            book["episode_count"] = item.episode_count
        }
        return book
    }

    public static func buildHistoryUpdateEntry(_ item: WatchProgressRecord) -> [String: Any]? {
        let bookId = digitsOnly(item.series_id)
        let vid = digitsOnly(item.vid)
        guard bookId.count >= 6, bookId.count <= 30,
              vid.count >= 6, vid.count <= 30,
              item.episode_index >= 1 else { return nil }
        let posMs = max(0, Int64((item.position_sec * 1000).rounded()))
        let totalMs = max(0, Int64((item.duration_sec * 1000).rounded()))
        let updatedMs = normalizeMs(item.updated_at) ?? Int64(Date().timeIntervalSince1970 * 1000)

        return [
            "book_id": "__NUM_\(bookId)__",
            "book_type": 2,
            "vid": "__NUM_\(vid)__",
            "vid_index": item.episode_index,
            "chapter_index": 0,
            "current_play_position": posMs,
            "player_accumulate_total_time": posMs,
            "read_timestamp_ms": updatedMs,
            "update_timestamp_ms": updatedMs,
            "is_delete": false,
            "is_interactive_game": false,
            "is_listen_mode": false,
            "is_multi_season": 0,
            "season_index": 0,
            "duration": totalMs,
            "episode_cnt": max(0, item.episode_count),
            "digged_count": 0,
            "user_digg": false,
            "origin_novel_book_id": 0,
            "recent_reads": 0,
            "retain_video_play_time": 0,
            "series_play_cnt": 0,
            "tone_id": 0,
            "use_soft_delete": false,
            "meet_guide_comment_tag": false,
            "user_playlet_comment_flag": false,
        ]
    }

    public static func serializeHistoryUpdateBody(_ entries: [[String: Any]]) throws -> Data {
        let data = try JSONSerialization.data(withJSONObject: ["update_datas": entries], options: [])
        guard let str = String(data: data, encoding: .utf8) else {
            throw AccountClientError.invalidResponse("历史记录序列化失败")
        }
        let unquoted = str.replacingOccurrences(of: #""__NUM_(\d{6,30})__""#, with: "$1", options: .regularExpression)
        return Data(unquoted.utf8)
    }

    public static func mapProgressRow(_ row: [String: Any]) -> CloudHistoryItem? {
        let seriesId = digitsOnly(trimmedString(row["series_id"] ?? row["book_id"] ?? row["book_id_str"]))
        guard !seriesId.isEmpty else { return nil }
        let detail = (row["video_detail"] as? [String: Any]) ?? [:]
        let title = trimmedString(row["series_title"] ?? detail["series_title"] ?? row["book_name"])
        let rawCover = trimmedString(row["series_cover_url"] ?? row["cover"] ?? row["thumb_url"] ?? detail["series_cover_url"])
        let cover = AppSourceClient.normalizeAppImageURL(rawCover)
        let epIdx = max(1, AppSourceClient.intValue(row["vid_index"]) ?? 1)
        let epCount = max(0, AppSourceClient.intValue(row["episode_count"] ?? row["episode_cnt"] ?? detail["episode_cnt"]) ?? 0)
        let posMs = plainMs(row["current_play_time"] ?? row["current_play_position"])
        let durMs = plainMs(row["current_total_time"] ?? row["duration"])
        let watchedAt = normalizeMs(row["last_watch_time"] ?? row["read_timestamp_ms"] ?? row["last_min_read_timestamp_ms"]) ?? 0
        let vid = digitsOnly(trimmedString(row["vid"] ?? row["item_id"]))

        return CloudHistoryItem(
            seriesId: seriesId,
            vid: vid,
            title: title,
            cover: cover,
            episodeIndex: epIdx,
            episodeCount: epCount,
            positionMs: posMs,
            durationMs: durMs,
            watchedAtMs: watchedAt
        )
    }

    private static func extractMultiDetail(_ payload: [String: Any]) -> [String: (title: String, cover: String, episodeCount: Int)] {
        var rows: [[String: Any]] = []
        if let arr = payload["data"] as? [[String: Any]] {
            rows = arr
        } else if let dict = payload["data"] as? [String: Any] {
            if let arr = dict["book_data"] as? [[String: Any]] {
                rows = arr
            } else {
                rows = dict.values.compactMap { $0 as? [String: Any] }
            }
        }
        var result: [String: (String, String, Int)] = [:]
        for row in rows {
            let id = digitsOnly(trimmedString(row["book_id"] ?? row["series_id"]))
            guard !id.isEmpty else { continue }
            let title = trimmedString(row["book_name"] ?? row["series_title"])
            let cover = AppSourceClient.normalizeAppImageURL(trimmedString(row["thumb_url"] ?? row["series_cover_url"] ?? row["cover"]))
            let epCount = AppSourceClient.intValue(row["episode_cnt"]) ?? 0
            result[id] = (title, cover, epCount)
        }
        return result
    }

    private static func trimmedString(_ value: Any?) -> String {
        AppSourceClient.stringValue(value).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func digitsOnly(_ value: String) -> String {
        String(value.filter { $0.isASCII && $0.isNumber })
    }

    private static func plainMs(_ value: Any?) -> Int64 {
        if let i = value as? Int64 { return max(0, i) }
        if let i = value as? Int { return max(0, Int64(i)) }
        if let d = value as? Double, d.isFinite, d > 0 { return Int64(d.rounded()) }
        if let s = value as? String, let d = Double(s), d.isFinite, d > 0 { return Int64(d.rounded()) }
        return 0
    }

    private static func normalizeMs(_ value: Any?) -> Int64? {
        let num: Double?
        if let i = value as? Int64 { num = Double(i) }
        else if let i = value as? Int { num = Double(i) }
        else if let d = value as? Double { num = d }
        else if let s = value as? String { num = Double(s) }
        else { num = nil }
        guard let n = num, n.isFinite, n > 0 else { return nil }
        return n < 1e12 ? Int64((n * 1000).rounded()) : Int64(n.rounded())
    }
}
