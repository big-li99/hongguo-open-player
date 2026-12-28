// SPDX-License-Identifier: GPL-3.0-only
// Spade-A AES key derivation and encrypted media URL decryption matching src/server/native/app-source.js.

import Foundation

public enum SpadeAError: Error, LocalizedError, Sendable {
    case invalidSpadeA(String)
    case invalidEncryptedURL(String)

    public var errorDescription: String? {
        switch self {
        case .invalidSpadeA(let msg): return msg
        case .invalidEncryptedURL(let msg): return msg
        }
    }
}

public enum SpadeA {
    private static let urlConstants: [UInt8] = CryptoPrimitives.fromHex(
        "4dd4c2e6b83162090e52b3c7a6733ba41cb2462b829ab58a196b39db57177524f49baf7f08e8d68d26a72e37c1a95a2f1f05a51892aef2949732b62a38aadd58"
    )!

    /// Matches app-source.js `deriveContentKey(value)`: spade_a -> 16-byte AES-128 content key.
    public static func deriveContentKey(_ value: String) throws -> Data {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        var base64 = trimmed
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        let rem = base64.count % 4
        if rem != 0 {
            base64 += String(repeating: "=", count: 4 - rem)
        }
        guard let rawData = Data(base64Encoded: base64, options: .ignoreUnknownCharacters) else {
            throw SpadeAError.invalidSpadeA("spade_a Base64 格式无效")
        }
        let raw = Array(rawData)
        guard raw.count >= 3 else {
            throw SpadeAError.invalidSpadeA("spade_a too short")
        }
        let xorHead = Int(raw[0] ^ raw[1] ^ raw[2])
        var v8 = raw.count - xorHead + 47
        v8 = min(v8, raw.count - 1)
        guard v8 >= 33 else {
            throw SpadeAError.invalidSpadeA("spade_a key length invalid")
        }

        var work = Array(raw[1..<(1 + v8)])
        var a: UInt8 = 85
        var b: UInt8 = 246
        for i in 0..<v8 {
            let old = work[i]
            let previous: UInt8 = (i & 1) != 0 ? a : b
            if (i & 1) != 0 {
                a = old
            } else {
                b = old
            }
            let pop = i.nonzeroBitCount
            let val = (-21 - pop + Int(previous ^ old)) & 0xFF
            work[i] = UInt8(val)
        }

        let hexBytes = Array(work[1..<33])
        guard let hex = String(bytes: hexBytes, encoding: .ascii),
              hex.count == 32,
              let keyBytes = CryptoPrimitives.fromHex(hex) else {
            throw SpadeAError.invalidSpadeA("App 视频密钥格式无效")
        }
        return Data(keyBytes)
    }

    /// Matches app-source.js `decryptSpadeUrl(value, seed)`.
    public static func decryptSpadeURL(_ value: String, seed: Data) throws -> String {
        let encoded = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if encoded.isEmpty { return "" }
        guard let rawData = Data(base64Encoded: encoded, options: .ignoreUnknownCharacters) else {
            throw SpadeAError.invalidEncryptedURL("spade URL Base64 格式无效")
        }
        let raw = Array(rawData)
        guard raw.count >= 5 else {
            throw SpadeAError.invalidEncryptedURL("spade URL ciphertext too short")
        }
        guard raw[0] == 0xa8 && raw[2] == 0x01 && raw[3] == 0x00 else {
            throw SpadeAError.invalidEncryptedURL("spade URL header format error")
        }
        let cipherLength = ((raw.count - 4) / 16) * 16
        guard cipherLength > 0 else {
            throw SpadeAError.invalidEncryptedURL("spade URL ciphertext has no complete block")
        }

        let h1 = CryptoPrimitives.sha512(Array(seed))
        let h2 = CryptoPrimitives.sha512(h1 + urlConstants)
        var plaintext = try CryptoPrimitives.aes128CBCDecrypt(
            Array(raw[4..<(4 + cipherLength)]),
            key: Array(h2[0..<16]),
            iv: Array(h2[16..<32]),
            pkcs7Padding: false
        )
        if let padding = plaintext.last {
            let padLen = Int(padding)
            if padLen >= 1 && padLen <= 16 && padLen <= plaintext.count {
                plaintext.removeLast(padLen)
            }
        }
        while plaintext.last == 0 {
            plaintext.removeLast()
        }
        return String(decoding: plaintext, as: UTF8.self)
    }
}
