// SPDX-License-Identifier: GPL-3.0-only
// Anonymous playback device registration, rotation, session diagnostics, and Keychain persistence
// matching src/server/native/playback-device.js.

import Foundation
import Security

public struct DeviceSessionStats: Codable, Sendable, Equatable {
    public var lastUsedAtMs: Int64?
    public var lastResponseAtMs: Int64?
    public var lastSuccessAtMs: Int64?
    public var lastFailureAtMs: Int64?
    public var cookieUpdatedAtMs: Int64?
    public var requestCount: Int
    public var consecutiveFailures: Int
    public var lastError: String?

    public init(
        lastUsedAtMs: Int64? = nil,
        lastResponseAtMs: Int64? = nil,
        lastSuccessAtMs: Int64? = nil,
        lastFailureAtMs: Int64? = nil,
        cookieUpdatedAtMs: Int64? = nil,
        requestCount: Int = 0,
        consecutiveFailures: Int = 0,
        lastError: String? = nil
    ) {
        self.lastUsedAtMs = lastUsedAtMs
        self.lastResponseAtMs = lastResponseAtMs
        self.lastSuccessAtMs = lastSuccessAtMs
        self.lastFailureAtMs = lastFailureAtMs
        self.cookieUpdatedAtMs = cookieUpdatedAtMs
        self.requestCount = requestCount
        self.consecutiveFailures = consecutiveFailures
        self.lastError = lastError
    }
}

public struct PlaybackDeviceIdentity: Codable, Sendable, Equatable {
    public let deviceId: String
    public let iid: String
    public let cdid: String
    public let cookie: String
    public let createdAtMs: Int64
    public var cookieJar: ScopedCookieJar
    public var session: DeviceSessionStats

    public init(
        deviceId: String,
        iid: String,
        cdid: String,
        cookie: String,
        createdAtMs: Int64,
        cookieJar: ScopedCookieJar? = nil,
        session: DeviceSessionStats = DeviceSessionStats()
    ) {
        self.deviceId = deviceId
        self.iid = iid
        self.cdid = cdid
        self.cookie = cookie
        self.createdAtMs = createdAtMs
        self.cookieJar = cookieJar ?? ScopedCookieJar.fromLegacyCookieString(cookie)
        self.session = session
    }

    public var deviceKey: String {
        ScopedCookieJar.deviceKey(deviceId: deviceId, iid: iid, cdid: cdid)
    }

    public static let defaultVerified = PlaybackDeviceIdentity(
        deviceId: "1624456208323876",
        iid: "1624456208327972",
        cdid: "91d56f7e-c027-4ce9-9a3c-229d59a13c3b",
        cookie: "install_id=1624456208327972; store-region=cn-bj; store-region-src=did",
        createdAtMs: 1794307248831
    )
}

public protocol DeviceCredentialStore: Sendable {
    func load() -> PlaybackDeviceIdentity?
    func save(_ device: PlaybackDeviceIdentity) throws
    func clear() throws
}

public final class InMemoryDeviceStore: DeviceCredentialStore, @unchecked Sendable {
    private let lock = NSLock()
    private var stored: PlaybackDeviceIdentity?

    public init(initial: PlaybackDeviceIdentity? = nil) {
        self.stored = initial
    }

    public func load() -> PlaybackDeviceIdentity? {
        lock.withLock { stored }
    }

    public func save(_ device: PlaybackDeviceIdentity) throws {
        lock.withLock { stored = device }
    }

    public func clear() throws {
        lock.withLock { stored = nil }
    }
}

/// Persists anonymous device identity and scoped cookies securely in Apple Keychain.
public final class KeychainDeviceStore: DeviceCredentialStore, @unchecked Sendable {
    private let service: String
    private let account: String

    public init(
        service: String = "com.bigli99.hongguo.openplayer.device",
        account: String = "anonymous_playback_device"
    ) {
        self.service = service
        self.account = account
    }

    public func load() -> PlaybackDeviceIdentity? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess, let data = result as? Data else {
            return nil
        }
        return try? JSONDecoder().decode(PlaybackDeviceIdentity.self, from: data)
    }

    public func save(_ device: PlaybackDeviceIdentity) throws {
        let data = try JSONEncoder().encode(device)
        let baseQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        let updateAttributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        let updateStatus = SecItemUpdate(baseQuery as CFDictionary, updateAttributes as CFDictionary)
        if updateStatus == errSecItemNotFound {
            var addQuery = baseQuery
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

public enum PlaybackDeviceError: Error, LocalizedError, Sendable {
    case registrationFailed(String)

    public var errorDescription: String? {
        switch self {
        case .registrationFailed(let reason):
            return "匿名播放设备注册失败（\(reason)），请稍后重试"
        }
    }
}

public actor PlaybackDeviceManager {
    public static let registerURL = URL(string: "https://log5-applog-lf.fqnovel.com/service/2/device_register/?tt_data=a&cronet_version=8d40f833_2026-03-03&ttnet_version=4.2.243.31-douyin&use_store_region_cookie=1")!
    private static let kdfSalt: [UInt8] = CryptoPrimitives.fromHex(
        "4dd4c2e6b83162090e52b3c7a6733ba41cb2462b829ab58a196b39db57177524f49baf7f08e8d68d26a72e37c1a95a2f1f05a51892aef2949732b62a38aadd58"
    )!
    private static let registerUA = "com.phoenix.read/74332 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3; Cronet/TTNetVersion:04657795 2026-01-23 QuicVersion:c67e9834 2025-09-08)"

    public typealias RegistrationTransport = @Sendable (URLRequest) async throws -> (Data, HTTPURLResponse)

    private let store: any DeviceCredentialStore
    private let allowDefaultFallback: Bool
    private let transport: RegistrationTransport

    private var currentDevice: PlaybackDeviceIdentity?
    private var inFlightRegistration: Task<PlaybackDeviceIdentity, Error>?
    private var lastSavedAtMs: Int64 = 0

    public init(
        store: any DeviceCredentialStore = KeychainDeviceStore(),
        allowDefaultFallback: Bool = true,
        transport: RegistrationTransport? = nil
    ) {
        self.store = store
        self.allowDefaultFallback = allowDefaultFallback
        self.transport = transport ?? { request in
            let (data, response) = try await URLSession.shared.data(for: request)
            guard let http = response as? HTTPURLResponse else {
                throw PlaybackDeviceError.registrationFailed("INVALID_RESPONSE")
            }
            return (data, http)
        }
    }

    public func getCurrentDevice() -> PlaybackDeviceIdentity? {
        if let current = currentDevice { return current }
        if let loaded = store.load(), loaded.deviceId != PlaybackDeviceIdentity.defaultVerified.deviceId {
            currentDevice = loaded
            return loaded
        }
        return nil
    }

    public func getDevice() async throws -> PlaybackDeviceIdentity {
        if let existing = getCurrentDevice() {
            return existing
        }
        if let task = inFlightRegistration {
            return try await task.value
        }

        let task = Task<PlaybackDeviceIdentity, Error> {
            try await self.performRegistration(persistResult: true)
        }
        inFlightRegistration = task
        do {
            let device = try await task.value
            inFlightRegistration = nil
            currentDevice = device
            return device
        } catch {
            inFlightRegistration = nil
            if allowDefaultFallback {
                CoreLogger.shared.warn("PlaybackDevice", "匿名设备注册暂不可用，降级使用基准播放设备保底")
                currentDevice = PlaybackDeviceIdentity.defaultVerified
                return PlaybackDeviceIdentity.defaultVerified
            }
            throw error
        }
    }

    public func rotateDevice() async throws -> PlaybackDeviceIdentity {
        if let task = inFlightRegistration {
            _ = try? await task.value
        }
        CoreLogger.shared.info("PlaybackDevice", "开始注册全新匿名设备...")
        let newDevice = try await performRegistration(persistResult: true)
        currentDevice = newDevice
        lastSavedAtMs = Int64(Date().timeIntervalSince1970 * 1000)
        return newDevice
    }

    public func fallbackToDefault() {
        currentDevice = PlaybackDeviceIdentity.defaultVerified
        try? store.save(PlaybackDeviceIdentity.defaultVerified)
    }

    public func matchRequest(url: URL) -> PlaybackDeviceIdentity? {
        guard let device = getCurrentDevice(),
              let comps = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let items = comps.queryItems else { return nil }
        var map: [String: String] = [:]
        for item in items { map[item.name] = item.value ?? "" }
        guard map["device_id"] == device.deviceId,
              map["iid"] == device.iid else { return nil }
        if let cdid = map["cdid"], cdid != device.cdid { return nil }
        return device
    }

    public func beginRequest(for device: PlaybackDeviceIdentity, url: URL) -> String? {
        guard isSameDevice(device), var current = currentDevice else { return nil }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let pruned = current.cookieJar.pruneExpired(at: nowMs)
        let cookieStr = current.cookieJar.cookieHeader(for: url, nowMs: nowMs)
        current.session.lastUsedAtMs = nowMs
        current.session.requestCount += 1
        currentDevice = current
        persistIfNeeded(current, force: pruned, nowMs: nowMs)
        return cookieStr.isEmpty ? nil : cookieStr
    }

    public func recordResponse(
        for device: PlaybackDeviceIdentity,
        url: URL,
        setCookieHeaders: [String],
        outcome: String
    ) {
        guard isSameDevice(device), var current = currentDevice else { return }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let beforeCookies = current.cookieJar
        _ = current.cookieJar.applySetCookieHeaders(setCookieHeaders, for: url, nowMs: nowMs)
        _ = current.cookieJar.pruneExpired(at: nowMs)
        let changed = current.cookieJar != beforeCookies

        current.session.lastResponseAtMs = nowMs
        if outcome == "ok" {
            current.session.lastSuccessAtMs = nowMs
            current.session.consecutiveFailures = 0
            current.session.lastError = nil
        } else if outcome != "ERR_CANCELED" {
            current.session.lastFailureAtMs = nowMs
            current.session.consecutiveFailures += 1
            current.session.lastError = outcome
        }
        if changed {
            current.session.cookieUpdatedAtMs = nowMs
        }
        currentDevice = current
        persistIfNeeded(current, force: changed, nowMs: nowMs)
    }

    public func diagnostics(url: URL = ScopedCookieJar.playbackURL) -> DeviceDiagnostics? {
        guard let current = getCurrentDevice() else { return nil }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let cookies = current.cookieJar.matchingCookies(for: url, nowMs: nowMs)
        return DeviceDiagnostics(
            deviceId: current.deviceId,
            iid: current.iid,
            createdAtMs: current.createdAtMs,
            deviceKey: current.deviceKey,
            requestCount: current.session.requestCount,
            consecutiveFailures: current.session.consecutiveFailures,
            cookieCount: cookies.count,
            cookieNames: cookies.map(\.name).sorted(),
            lastError: current.session.lastError
        )
    }

    // MARK: - Registration Payload (ttEncrypt)

    public static func buildRegistrationRequest(nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) throws -> (request: URLRequest, cdid: String) {
        let cdid = UUID().uuidString.lowercased()
        let openudid = CryptoPrimitives.hexString(CryptoPrimitives.randomBytes(8), uppercase: false)
        let clientudid = UUID().uuidString.lowercased()
        let reqId = UUID().uuidString.lowercased()

        let headerObj: [String: Any] = [
            "display_name": "红果免费短剧",
            "update_version_code": 74332,
            "manifest_version_code": 74332,
            "app_version_minor": "7.4.3.32",
            "aid": 8662,
            "channel": "update_64",
            "package": "com.phoenix.read",
            "app_version": "7.4.3.32",
            "version_code": 74332,
            "sdk_version": "3.7.0-rc.34-fanqie-xiaoshuo",
            "sdk_target_version": 29,
            "git_hash": "3a88f4e",
            "os": "Android",
            "os_version": "16",
            "os_api": 36,
            "device_model": "25053RT47C",
            "device_brand": "Redmi",
            "device_manufacturer": "Redmi",
            "cpu_abi": "arm64-v8a",
            "release_build": "b5e187f",
            "density_dpi": 520,
            "display_density": "mdpi",
            "resolution": "1280x2772",
            "language": "zh",
            "timezone": 8,
            "access": "wifi",
            "not_request_sender": 0,
            "carrier": "CHINA MOBILE",
            "mcc_mnc": "46000",
            "rom": "eng.root.20231116.160340",
            "rom_version": "W528JS release-keys",
            "cdid": cdid,
            "sig_hash": "56a962410c494bbaf0b58dba20cae56f",
            "openudid": openudid,
            "clientudid": clientudid,
            "ipv6_list": [String](),
            "region": "CN",
            "tz_name": "Asia/Shanghai",
            "tz_offset": 28800,
            "sim_region": "cn",
            "sim_serial_number": [String](),
            "oaid_may_support": false,
            "req_id": reqId,
            "device_platform": "android",
            "custom": [
                "account_region_src": "fallback",
                "account_region": "cn",
                "host_bit": 64,
                "dragon_device_type": "phone",
            ],
            "pre_installed_channel": "",
            "apk_first_install_time": nowMs,
            "is_system_app": 0,
            "sdk_flavor": "china",
            "guest_mode": 0,
        ]
        let envelope: [String: Any] = [
            "magic_tag": "ss_app_log",
            "header": headerObj,
            "_gen_time": nowMs,
        ]
        let jsonData = try JSONSerialization.data(withJSONObject: envelope, options: [])
        let compressed = Array(try CryptoPrimitives.gzipCompress(jsonData))

        let random = CryptoPrimitives.randomBytes(32)
        let derived = CryptoPrimitives.sha512(CryptoPrimitives.sha512(random) + kdfSalt)
        let plaintext = CryptoPrimitives.sha512(compressed) + compressed
        let encrypted = try CryptoPrimitives.aes128CBCEncrypt(
            plaintext,
            key: Array(derived[0..<16]),
            iv: Array(derived[16..<32]),
            pkcs7Padding: true
        )
        let payload = Data([0x74, 0x63, 0x05, 0x10, 0x00, 0x00] + random + encrypted)

        var req = URLRequest(url: registerURL)
        req.httpMethod = "POST"
        req.httpBody = payload
        req.timeoutInterval = 8
        let headers: [String: String] = [
            "User-Agent": registerUA,
            "Accept": "application/json",
            "Content-Type": "application/octet-stream;tt-data=a",
            "log-encode-type": "gzip",
            "x-ss-dp": "8662",
            "x-ss-req-ticket": String(nowMs),
            "x-vc-bdturing-sdk-version": "4.0.3.cn",
            "lc": "101",
            "sdk-version": "2",
            "passport-sdk-version": "5051452",
            "x-neptune": "-8|50:51:59:30:40:47:49:39",
            "x-ss-stub": CryptoPrimitives.md5Hex(payload, uppercase: true),
        ]
        for (k, v) in headers { req.setValue(v, forHTTPHeaderField: k) }
        return (req, cdid)
    }

    private func performRegistration(persistResult: Bool) async throws -> PlaybackDeviceIdentity {
        let (req, cdid) = try Self.buildRegistrationRequest()
        var lastReason = "INVALID_RESPONSE"
        for attempt in 0..<3 {
            do {
                let (data, http) = try await transport(req)
                guard http.statusCode == 200 else {
                    lastReason = "HTTP \(http.statusCode)"
                    if http.statusCode == 429 || http.statusCode >= 500, attempt < 2 {
                        try await Task.sleep(nanoseconds: UInt64(250 * (attempt + 1)) * 1_000_000)
                        continue
                    }
                    throw PlaybackDeviceError.registrationFailed(lastReason)
                }
                guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                    lastReason = "INVALID_RESPONSE"
                    throw PlaybackDeviceError.registrationFailed(lastReason)
                }
                let code = (obj["code"] as? Int) ?? (obj["Code"] as? Int) ?? 0
                guard code == 0 else {
                    throw PlaybackDeviceError.registrationFailed("REGISTRATION_REJECTED")
                }
                let deviceId = Self.extractNumericId(obj, name: "device_id")
                let iid = Self.extractNumericId(obj, name: "install_id")
                guard !deviceId.isEmpty, !iid.isEmpty else {
                    lastReason = "INVALID_REGISTRATION"
                    throw PlaybackDeviceError.registrationFailed(lastReason)
                }

                let defaultCookie = "store-region=cn-bj; store-region-src=did; install_id=\(iid)"
                var jar = ScopedCookieJar.fromLegacyCookieString(defaultCookie)
                let setCookies = Self.extractSetCookieHeaders(from: http)
                _ = jar.applySetCookieHeaders(setCookies, for: Self.registerURL)
                let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
                let device = PlaybackDeviceIdentity(
                    deviceId: deviceId,
                    iid: iid,
                    cdid: cdid,
                    cookie: jar.cookieHeader(for: ScopedCookieJar.playbackURL, nowMs: nowMs),
                    createdAtMs: nowMs,
                    cookieJar: jar,
                    session: DeviceSessionStats(cookieUpdatedAtMs: nowMs)
                )
                if persistResult {
                    try? store.save(device)
                }
                CoreLogger.shared.info("PlaybackDevice", "匿名设备注册成功: device_id=\(deviceId), iid=\(iid)")
                return device
            } catch {
                if attempt == 2 { throw error }
                try await Task.sleep(nanoseconds: UInt64(250 * (attempt + 1)) * 1_000_000)
            }
        }
        throw PlaybackDeviceError.registrationFailed(lastReason)
    }

    private func isSameDevice(_ device: PlaybackDeviceIdentity) -> Bool {
        guard let current = currentDevice else { return false }
        return current.deviceId == device.deviceId && current.iid == device.iid && current.cdid == device.cdid
    }

    private func persistIfNeeded(_ device: PlaybackDeviceIdentity, force: Bool, nowMs: Int64) {
        if force || (nowMs - lastSavedAtMs >= 30_000) {
            try? store.save(device)
            lastSavedAtMs = nowMs
        }
    }

    private static func extractNumericId(_ obj: [String: Any], name: String) -> String {
        if let strVal = obj["\(name)_str"] as? String, isValidNumericId(strVal) { return strVal }
        if let strVal = obj[name] as? String, isValidNumericId(strVal) { return strVal }
        if let numVal = obj[name] as? NSNumber {
            let s = numVal.stringValue
            if isValidNumericId(s) { return s }
        }
        return ""
    }

    private static func isValidNumericId(_ s: String) -> Bool {
        guard !s.isEmpty, s.count <= 30 else { return false }
        return s.allSatisfy(\.isASCII) && s.allSatisfy(\.isNumber) && s.contains(where: { $0 != "0" })
    }

    public static func extractSetCookieHeaders(from response: HTTPURLResponse) -> [String] {
        guard let url = response.url else { return [] }
        var out: [String] = []
        for (k, v) in response.allHeaderFields {
            if let key = k as? String, key.lowercased() == "set-cookie", let val = v as? String {
                // Use HTTPCookie parsing fallback or split carefully on cookie boundaries
                let cookies = HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": val], for: url)
                if !cookies.isEmpty {
                    for c in cookies {
                        var parts = ["\(c.name)=\(c.value)"]
                        if !c.domain.isEmpty { parts.append("Domain=\(c.domain)") }
                        if !c.path.isEmpty { parts.append("Path=\(c.path)") }
                        if c.isSecure { parts.append("Secure") }
                        if let exp = c.expiresDate {
                            let maxAge = Int(exp.timeIntervalSinceNow)
                            parts.append("Max-Age=\(maxAge)")
                        }
                        out.append(parts.joined(separator: "; "))
                    }
                } else {
                    out.append(val)
                }
            }
        }
        return out
    }
}
