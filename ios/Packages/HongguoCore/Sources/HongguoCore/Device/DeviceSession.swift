// SPDX-License-Identifier: GPL-3.0-only
// Domain/path/expiry-scoped Cookie Jar matching src/server/native/device-session.js.

import Foundation

public struct StoredCookie: Codable, Sendable, Equatable {
    public let name: String
    public var value: String
    public let domain: String
    public let path: String
    public let secure: Bool
    public let hostOnly: Bool
    public var expiresAtMs: Int64? // nil means session cookie

    public init(
        name: String,
        value: String,
        domain: String,
        path: String = "/",
        secure: Bool = true,
        hostOnly: Bool = false,
        expiresAtMs: Int64? = nil
    ) {
        self.name = name
        self.value = value
        self.domain = domain.lowercased()
        self.path = path.isEmpty ? "/" : path
        self.secure = secure
        self.hostOnly = hostOnly
        self.expiresAtMs = expiresAtMs
    }

    public func isExpired(at nowMs: Int64) -> Bool {
        if let exp = expiresAtMs {
            return exp <= nowMs
        }
        return false
    }

    public func matches(url: URL, nowMs: Int64) -> Bool {
        guard !isExpired(at: nowMs), let host = url.host?.lowercased() else { return false }
        if secure && url.scheme?.lowercased() != "https" { return false }
        if hostOnly {
            guard host == domain else { return false }
        } else {
            guard host == domain || host.hasSuffix(".\(domain)") else { return false }
        }
        let reqPath = url.path.isEmpty ? "/" : url.path
        if path == "/" { return true }
        return reqPath == path || reqPath.hasPrefix(path.hasSuffix("/") ? path : "\(path)/")
    }
}

public struct ScopedCookieJar: Codable, Sendable, Equatable {
    public static let playbackURL = URL(string: "https://api5-normal-sinfonlinea.fqnovel.com/novel/player/multi_video_model/preload/v1")!
    private static let identityCookieNames: Set<String> = ["install_id", "store-region", "store-region-src"]

    public private(set) var cookies: [StoredCookie]

    public init(cookies: [StoredCookie] = []) {
        self.cookies = cookies
    }

    /// Creates a scoped jar from legacy cookie string, migrating ONLY the three protocol identity cookies.
    public static func fromLegacyCookieString(_ cookieStr: String) -> ScopedCookieJar {
        var jar = ScopedCookieJar()
        for pair in cookieStr.split(separator: ";") {
            let trimmed = pair.trimmingCharacters(in: .whitespaces)
            guard let eq = trimmed.firstIndex(of: "=") else { continue }
            let name = String(trimmed[..<eq]).trimmingCharacters(in: .whitespaces)
            let value = String(trimmed[trimmed.index(after: eq)...]).trimmingCharacters(in: .whitespaces)
            guard identityCookieNames.contains(name), !value.isEmpty else { continue }
            for domain in ["fqnovel.com", "snssdk.com"] {
                jar.upsert(StoredCookie(name: name, value: value, domain: domain, path: "/", secure: true, hostOnly: false))
            }
        }
        return jar
    }

    public mutating func upsert(_ cookie: StoredCookie) {
        if let idx = cookies.firstIndex(where: {
            $0.name == cookie.name && $0.domain == cookie.domain && $0.path == cookie.path
        }) {
            cookies[idx] = cookie
        } else {
            cookies.append(cookie)
        }
    }

    @discardableResult
    public mutating func applySetCookieHeaders(_ rawHeaders: [String], for url: URL, nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> (received: Int, accepted: Int, rejected: Int) {
        guard let reqHost = url.host?.lowercased() else {
            return (rawHeaders.count, 0, rawHeaders.count)
        }
        var accepted = 0
        var rejected = 0

        for header in rawHeaders {
            let segments = header.split(separator: ";").map { $0.trimmingCharacters(in: .whitespaces) }
            guard let first = segments.first, let eq = first.firstIndex(of: "=") else {
                rejected += 1
                continue
            }
            let name = String(first[..<eq]).trimmingCharacters(in: .whitespaces)
            let value = String(first[first.index(after: eq)...]).trimmingCharacters(in: .whitespaces)
            if name.isEmpty || name.lowercased() == "ttreq" {
                rejected += 1
                continue
            }

            var domain = reqHost
            var hostOnly = true
            var path = "/"
            var secure = false
            var expiresAtMs: Int64? = nil
            var hasMaxAge = false

            for attr in segments.dropFirst() {
                let parts = attr.split(separator: "=", maxSplits: 1).map { $0.trimmingCharacters(in: .whitespaces) }
                let attrName = parts[0].lowercased()
                let attrVal = parts.count > 1 ? parts[1] : ""
                switch attrName {
                case "domain":
                    let cleaned = attrVal.trimmingCharacters(in: CharacterSet(charactersIn: ".")).lowercased()
                    if !cleaned.isEmpty {
                        domain = cleaned
                        hostOnly = false
                    }
                case "path":
                    if attrVal.hasPrefix("/") {
                        path = attrVal
                    }
                case "secure":
                    secure = true
                case "max-age":
                    if let seconds = Int64(attrVal) {
                        hasMaxAge = true
                        expiresAtMs = seconds <= 0 ? 0 : (nowMs + seconds * 1000)
                    }
                case "expires":
                    if !hasMaxAge, let date = Self.parseHTTPDate(attrVal) {
                        expiresAtMs = Int64(date.timeIntervalSince1970 * 1000)
                    }
                default:
                    break
                }
            }

            // Domain scope validation: request host must match or be subdomain of cookie domain
            if !hostOnly && !(reqHost == domain || reqHost.hasSuffix(".\(domain)")) {
                rejected += 1
                continue
            }

            let cookie = StoredCookie(
                name: name,
                value: value,
                domain: domain,
                path: path,
                secure: secure,
                hostOnly: hostOnly,
                expiresAtMs: expiresAtMs
            )
            if cookie.isExpired(at: nowMs) {
                cookies.removeAll { $0.name == cookie.name && $0.domain == cookie.domain && $0.path == cookie.path }
            } else {
                upsert(cookie)
            }
            accepted += 1
        }
        return (rawHeaders.count, accepted, rejected)
    }

    @discardableResult
    public mutating func pruneExpired(at nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> Bool {
        let before = cookies.count
        cookies.removeAll { $0.isExpired(at: nowMs) }
        return cookies.count != before
    }

    public func matchingCookies(for url: URL, nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> [StoredCookie] {
        cookies.filter { $0.matches(url: url, nowMs: nowMs) }
    }

    public func cookieHeader(for url: URL, nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> String {
        matchingCookies(for: url, nowMs: nowMs)
            .map { "\($0.name)=\($0.value)" }
            .joined(separator: "; ")
    }

    public static func deviceKey(deviceId: String, iid: String, cdid: String) -> String {
        let digest = CryptoPrimitives.sha256Hex(Data("\(deviceId):\(iid):\(cdid)".utf8))
        return String(digest.prefix(12))
    }

    private static let httpDateFormatters: [DateFormatter] = {
        let formats = [
            "EEE, dd MMM yyyy HH:mm:ss zzz",
            "EEE, dd-MMM-yyyy HH:mm:ss zzz",
            "EEEE, dd-MMM-yy HH:mm:ss zzz",
            "EEE MMM d HH:mm:ss yyyy",
        ]
        return formats.map { fmt in
            let df = DateFormatter()
            df.locale = Locale(identifier: "en_US_POSIX")
            df.timeZone = TimeZone(secondsFromGMT: 0)
            df.dateFormat = fmt
            return df
        }
    }()

    private static func parseHTTPDate(_ value: String) -> Date? {
        for df in httpDateFormatters {
            if let date = df.date(from: value) { return date }
        }
        return nil
    }
}
