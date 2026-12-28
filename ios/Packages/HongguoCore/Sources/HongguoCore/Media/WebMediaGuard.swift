// SPDX-License-Identifier: GPL-3.0-only
// URL & host safety guard matching src/server/native/web-media-guard.js and app-source.js checkedUrl.

import Foundation

public enum MediaGuardError: Error, LocalizedError, Sendable {
    case invalidURL(String)
    case securityBlocked(String)

    public var errorDescription: String? {
        switch self {
        case .invalidURL(let msg): return msg
        case .securityBlocked(let msg): return msg
        }
    }
}

public enum WebMediaGuard {
    private static let trustedMediaDomainSuffixes: [String] = [
        "hongguoduanju.com",
        "fqnovel.com",
        "fqnovelpic.com",
        "qznovelvod.com",
        "fqnovelvod.com",
        "douyinvod.com",
        "bytecdn.cn",
        "byteimg.com",
        "snssdk.com",
        "pstatp.com",
        "volces.com",
        "ibytedtos.com",
        "bytedance.com",
        "novelquickapp.com",
    ]

    private static let forbiddenHostSuffixes: [String] = [
        "localhost",
        "local",
        "internal",
        "lan",
        "home",
    ]

    public static func isTrustedMediaDomain(_ hostname: String) -> Bool {
        let host = hostname.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
        return trustedMediaDomainSuffixes.contains { suffix in
            host == suffix || host.hasSuffix(".\(suffix)")
        }
    }

    public static func isPublicIPv4(_ address: String) -> Bool {
        let parts = address.split(separator: ".")
        guard parts.count == 4 else { return false }
        var octets: [UInt8] = []
        for p in parts {
            guard let v = UInt8(p) else { return false }
            octets.append(v)
        }
        let ip = (UInt32(octets[0]) << 24)
            | (UInt32(octets[1]) << 16)
            | (UInt32(octets[2]) << 8)
            | UInt32(octets[3])

        let blockedCIDRs: [(UInt32, Int)] = [
            (0x0000_0000, 8),  // 0.0.0.0/8
            (0x0A00_0000, 8),  // 10.0.0.0/8
            (0x6440_0000, 10), // 100.64.0.0/10
            (0x7F00_0000, 8),  // 127.0.0.0/8
            (0xA9FE_0000, 16), // 169.254.0.0/16
            (0xAC10_0000, 12), // 172.16.0.0/12
            (0xC000_0000, 24), // 192.0.0.0/24
            (0xC000_0200, 24), // 192.0.2.0/24
            (0xC0A8_0000, 16), // 192.168.0.0/16
            (0xC612_0000, 15), // 198.18.0.0/15
            (0xC633_6400, 24), // 198.51.100.0/24
            (0xCB00_7100, 24), // 203.0.113.0/24
            (0xE000_0000, 3),  // 224.0.0.0/3
        ]
        for (net, prefix) in blockedCIDRs {
            let mask: UInt32 = prefix == 0 ? 0 : (~UInt32(0) << (32 - prefix))
            if (ip & mask) == (net & mask) {
                return false
            }
        }
        return true
    }

    public static func isPublicMediaURL(_ value: String) -> Bool {
        guard let url = URL(string: value),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              url.user == nil,
              url.password == nil,
              let rawHost = url.host,
              !rawHost.isEmpty else {
            return false
        }
        var host = rawHost.lowercased()
        if host.hasPrefix("[") && host.hasSuffix("]") {
            host = String(host.dropFirst().dropLast())
        }
        if host.hasSuffix(".") {
            host.removeLast()
        }
        if isIPv4Literal(host) {
            return isPublicIPv4(host)
        }
        if host.contains(":") {
            // Restrict IPv6 literals strictly to global unicast (2000::/3), excluding doc/teredo/6to4
            let lower = host.lowercased()
            if lower == "::1" || lower == "::" || lower.hasPrefix("fe80:") || lower.hasPrefix("fc") || lower.hasPrefix("fd") {
                return false
            }
            return lower.hasPrefix("2") || lower.hasPrefix("3")
        }
        guard host.contains(".") else { return false }
        for suffix in forbiddenHostSuffixes {
            if host == suffix || host.hasSuffix(".\(suffix)") {
                return false
            }
        }
        return true
    }

    public static func checkedHTTPSURL(_ value: String, allowedDomains: [String]) throws -> URL {
        guard let url = URL(string: value) else {
            throw MediaGuardError.invalidURL("App 片源地址格式无效")
        }
        guard url.scheme?.lowercased() == "https",
              url.user == nil,
              url.password == nil,
              url.port == nil || url.port == 443,
              let host = url.host?.lowercased(),
              allowedDomains.contains(where: { host == $0 || host.hasSuffix(".\($0)") }) else {
            throw MediaGuardError.securityBlocked("App 片源返回了不受支持的服务地址")
        }
        return url
    }

    private static func isIPv4Literal(_ host: String) -> Bool {
        let parts = host.split(separator: ".")
        guard parts.count == 4 else { return false }
        return parts.allSatisfy { UInt8($0) != nil }
    }
}
