// SPDX-License-Identifier: GPL-3.0-only
// Common cryptographic primitives (MD5, SHA256, SHA512, AES-128-CBC, AES-128-CTR, GZIP, hex/endian helpers).

import CommonCrypto
import Compression
import CryptoKit
import Foundation

public enum CryptoPrimitivesError: Error, LocalizedError, Sendable {
    case invalidKeyLength
    case invalidIVLength
    case aesOperationFailed(Int32)
    case gzipFailed

    public var errorDescription: String? {
        switch self {
        case .invalidKeyLength: return "AES 密钥长度无效"
        case .invalidIVLength: return "AES IV 长度无效"
        case .aesOperationFailed(let status): return "AES 加解密失败 (\(status))"
        case .gzipFailed: return "GZIP 压缩/解压失败"
        }
    }
}

public enum CryptoPrimitives {
    // MARK: - Digests

    public static func md5(_ data: Data) -> [UInt8] {
        Array(Insecure.MD5.hash(data: data))
    }

    public static func md5(_ bytes: [UInt8]) -> [UInt8] {
        Array(Insecure.MD5.hash(data: bytes))
    }

    public static func md5Hex(_ data: Data, uppercase: Bool = false) -> String {
        hexString(md5(data), uppercase: uppercase)
    }

    public static func md5Hex(_ bytes: [UInt8], uppercase: Bool = false) -> String {
        hexString(md5(bytes), uppercase: uppercase)
    }

    public static func sha256Hex(_ data: Data) -> String {
        hexString(Array(SHA256.hash(data: data)), uppercase: false)
    }

    public static func sha512(_ bytes: [UInt8]) -> [UInt8] {
        Array(SHA512.hash(data: bytes))
    }

    // MARK: - Random

    public static func randomBytes(_ count: Int) -> [UInt8] {
        var bytes = [UInt8](repeating: 0, count: count)
        if count == 0 { return bytes }
        let status = SecRandomCopyBytes(kSecRandomDefault, count, &bytes)
        if status != errSecSuccess {
            for i in 0..<count {
                bytes[i] = UInt8.random(in: 0...255)
            }
        }
        return bytes
    }

    public static func randomUInt32() -> UInt32 {
        let b = randomBytes(4)
        return readUInt32LE(b, at: 0)
    }

    // MARK: - AES-128-CBC

    public static func aes128CBCEncrypt(
        _ input: [UInt8],
        key: [UInt8],
        iv: [UInt8],
        pkcs7Padding: Bool
    ) throws -> [UInt8] {
        guard key.count == kCCKeySizeAES128 else { throw CryptoPrimitivesError.invalidKeyLength }
        guard iv.count == kCCBlockSizeAES128 else { throw CryptoPrimitivesError.invalidIVLength }
        let options: CCOptions = pkcs7Padding ? CCOptions(kCCOptionPKCS7Padding) : 0
        var out = [UInt8](repeating: 0, count: input.count + kCCBlockSizeAES128)
        var outLength = 0
        let status = out.withUnsafeMutableBytes { outPtr in
            input.withUnsafeBytes { inPtr in
                key.withUnsafeBytes { keyPtr in
                    iv.withUnsafeBytes { ivPtr in
                        CCCrypt(
                            CCOperation(kCCEncrypt),
                            CCAlgorithm(kCCAlgorithmAES),
                            options,
                            keyPtr.baseAddress,
                            key.count,
                            ivPtr.baseAddress,
                            inPtr.baseAddress,
                            input.count,
                            outPtr.baseAddress,
                            outPtr.count,
                            &outLength
                        )
                    }
                }
            }
        }
        guard status == kCCSuccess else {
            throw CryptoPrimitivesError.aesOperationFailed(status)
        }
        return Array(out.prefix(outLength))
    }

    public static func aes128CBCDecrypt(
        _ input: [UInt8],
        key: [UInt8],
        iv: [UInt8],
        pkcs7Padding: Bool
    ) throws -> [UInt8] {
        guard key.count == kCCKeySizeAES128 else { throw CryptoPrimitivesError.invalidKeyLength }
        guard iv.count == kCCBlockSizeAES128 else { throw CryptoPrimitivesError.invalidIVLength }
        let options: CCOptions = pkcs7Padding ? CCOptions(kCCOptionPKCS7Padding) : 0
        var out = [UInt8](repeating: 0, count: input.count + kCCBlockSizeAES128)
        var outLength = 0
        let status = out.withUnsafeMutableBytes { outPtr in
            input.withUnsafeBytes { inPtr in
                key.withUnsafeBytes { keyPtr in
                    iv.withUnsafeBytes { ivPtr in
                        CCCrypt(
                            CCOperation(kCCDecrypt),
                            CCAlgorithm(kCCAlgorithmAES),
                            options,
                            keyPtr.baseAddress,
                            key.count,
                            ivPtr.baseAddress,
                            inPtr.baseAddress,
                            input.count,
                            outPtr.baseAddress,
                            outPtr.count,
                            &outLength
                        )
                    }
                }
            }
        }
        guard status == kCCSuccess else {
            throw CryptoPrimitivesError.aesOperationFailed(status)
        }
        return Array(out.prefix(outLength))
    }

    // MARK: - AES-128-CTR (Big-Endian counter, matching OpenSSL / Node aes-128-ctr & CENC)

    public static func aes128CTR(
        _ input: [UInt8],
        key: [UInt8],
        iv: [UInt8],
        skipBytes: Int = 0
    ) throws -> [UInt8] {
        guard key.count == kCCKeySizeAES128 else { throw CryptoPrimitivesError.invalidKeyLength }
        guard iv.count == kCCBlockSizeAES128 else { throw CryptoPrimitivesError.invalidIVLength }
        if input.isEmpty { return [] }

        var cryptorRef: CCCryptorRef?
        let createStatus = key.withUnsafeBytes { keyPtr in
            iv.withUnsafeBytes { ivPtr in
                CCCryptorCreateWithMode(
                    CCOperation(kCCDecrypt),
                    CCMode(kCCModeCTR),
                    CCAlgorithm(kCCAlgorithmAES),
                    CCPadding(ccNoPadding),
                    ivPtr.baseAddress,
                    keyPtr.baseAddress,
                    key.count,
                    nil,
                    0,
                    0,
                    CCModeOptions(kCCModeOptionCTR_BE),
                    &cryptorRef
                )
            }
        }
        guard createStatus == kCCSuccess, let cryptor = cryptorRef else {
            throw CryptoPrimitivesError.aesOperationFailed(createStatus)
        }
        defer { CCCryptorRelease(cryptor) }

        if skipBytes > 0 {
            let zeros = [UInt8](repeating: 0, count: skipBytes)
            var discard = [UInt8](repeating: 0, count: skipBytes)
            var moved = 0
            let skipStatus = zeros.withUnsafeBytes { inPtr in
                discard.withUnsafeMutableBytes { outPtr in
                    CCCryptorUpdate(cryptor, inPtr.baseAddress, skipBytes, outPtr.baseAddress, skipBytes, &moved)
                }
            }
            guard skipStatus == kCCSuccess else {
                throw CryptoPrimitivesError.aesOperationFailed(skipStatus)
            }
        }

        var output = [UInt8](repeating: 0, count: input.count)
        var moved = 0
        let updateStatus = input.withUnsafeBytes { inPtr in
            output.withUnsafeMutableBytes { outPtr in
                CCCryptorUpdate(cryptor, inPtr.baseAddress, input.count, outPtr.baseAddress, output.count, &moved)
            }
        }
        guard updateStatus == kCCSuccess else {
            throw CryptoPrimitivesError.aesOperationFailed(updateStatus)
        }
        return moved == output.count ? output : Array(output.prefix(moved))
    }

    // MARK: - GZIP (RFC 1952 via Apple Compression raw deflate + CRC32)

    private static let crc32Table: [UInt32] = {
        (0..<256).map { i -> UInt32 in
            var c = UInt32(i)
            for _ in 0..<8 {
                c = (c & 1) != 0 ? (0xEDB88320 ^ (c >> 1)) : (c >> 1)
            }
            return c
        }
    }()

    public static func crc32(_ bytes: [UInt8]) -> UInt32 {
        var crc: UInt32 = 0xFFFF_FFFF
        for b in bytes {
            let idx = Int((crc ^ UInt32(b)) & 0xFF)
            crc = crc32Table[idx] ^ (crc >> 8)
        }
        return crc ^ 0xFFFF_FFFF
    }

    public static func gzipCompress(_ data: Data) throws -> Data {
        let source = Array(data)
        let crc = crc32(source)
        let isize = UInt32(truncatingIfNeeded: source.count)

        let deflated: [UInt8]
        if source.isEmpty {
            // Raw deflate of empty input is [0x03, 0x00]
            deflated = [0x03, 0x00]
        } else {
            var dstCapacity = max(source.count + 64, 256)
            var result: [UInt8]?
            for _ in 0..<4 {
                var dst = [UInt8](repeating: 0, count: dstCapacity)
                let written = source.withUnsafeBytes { srcPtr -> Int in
                    guard let srcBase = srcPtr.bindMemory(to: UInt8.self).baseAddress else { return 0 }
                    return dst.withUnsafeMutableBufferPointer { dstPtr -> Int in
                        guard let dstBase = dstPtr.baseAddress else { return 0 }
                        return compression_encode_buffer(
                            dstBase,
                            dstCapacity,
                            srcBase,
                            source.count,
                            nil,
                            COMPRESSION_ZLIB
                        )
                    }
                }
                if written > 0 {
                    result = Array(dst.prefix(written))
                    break
                }
                dstCapacity *= 2
            }
            guard let compressed = result else { throw CryptoPrimitivesError.gzipFailed }
            deflated = compressed
        }

        var out = [UInt8]()
        out.reserveCapacity(10 + deflated.count + 8)
        out.append(contentsOf: [0x1F, 0x8B, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03])
        out.append(contentsOf: deflated)
        out.append(contentsOf: writeUInt32LE(crc))
        out.append(contentsOf: writeUInt32LE(isize))
        return Data(out)
    }

    public static func gzipDecompress(_ data: Data) throws -> Data {
        let bytes = Array(data)
        guard bytes.count >= 18, bytes[0] == 0x1F, bytes[1] == 0x8B, bytes[2] == 0x08 else {
            throw CryptoPrimitivesError.gzipFailed
        }
        let flags = bytes[3]
        var idx = 10
        if (flags & 0x04) != 0 {
            guard idx + 2 <= bytes.count else { throw CryptoPrimitivesError.gzipFailed }
            let xlen = Int(bytes[idx]) | (Int(bytes[idx + 1]) << 8)
            idx += 2 + xlen
        }
        if (flags & 0x08) != 0 {
            while idx < bytes.count && bytes[idx] != 0 { idx += 1 }
            idx += 1
        }
        if (flags & 0x10) != 0 {
            while idx < bytes.count && bytes[idx] != 0 { idx += 1 }
            idx += 1
        }
        if (flags & 0x02) != 0 {
            idx += 2
        }
        guard idx <= bytes.count - 8 else { throw CryptoPrimitivesError.gzipFailed }
        let payload = Array(bytes[idx..<(bytes.count - 8)])
        let expectedCRC = readUInt32LE(bytes, at: bytes.count - 8)
        let expectedSize = readUInt32LE(bytes, at: bytes.count - 4)

        var dstCapacity = max(Int(expectedSize) + 16, payload.count * 4, 256)
        var decoded: [UInt8]?
        for _ in 0..<6 {
            var dst = [UInt8](repeating: 0, count: dstCapacity)
            let written = payload.withUnsafeBytes { srcPtr -> Int in
                guard let srcBase = srcPtr.bindMemory(to: UInt8.self).baseAddress else { return 0 }
                return dst.withUnsafeMutableBufferPointer { dstPtr -> Int in
                    guard let dstBase = dstPtr.baseAddress else { return 0 }
                    return compression_decode_buffer(
                        dstBase,
                        dstCapacity,
                        srcBase,
                        payload.count,
                        nil,
                        COMPRESSION_ZLIB
                    )
                }
            }
            if written > 0 && written < dstCapacity {
                decoded = Array(dst.prefix(written))
                break
            }
            if written == 0 && expectedSize == 0 {
                decoded = []
                break
            }
            dstCapacity *= 2
        }
        guard let result = decoded, crc32(result) == expectedCRC else {
            throw CryptoPrimitivesError.gzipFailed
        }
        return Data(result)
    }

    // MARK: - Hex & Endian & Bit Helpers

    public static func hexString(_ bytes: [UInt8], uppercase: Bool = false) -> String {
        let digits: [UInt8] = uppercase
            ? Array("0123456789ABCDEF".utf8)
            : Array("0123456789abcdef".utf8)
        var out = [UInt8](repeating: 0, count: bytes.count * 2)
        for (i, b) in bytes.enumerated() {
            out[i * 2] = digits[Int(b >> 4)]
            out[i * 2 + 1] = digits[Int(b & 0x0F)]
        }
        return String(decoding: out, as: UTF8.self)
    }

    public static func fromHex(_ hex: String) -> [UInt8]? {
        let chars = Array(hex.utf8)
        guard chars.count % 2 == 0 else { return nil }
        var out = [UInt8]()
        out.reserveCapacity(chars.count / 2)
        func nibble(_ c: UInt8) -> UInt8? {
            switch c {
            case 48...57: return c - 48
            case 65...70: return c - 55
            case 97...102: return c - 87
            default: return nil
            }
        }
        var i = 0
        while i < chars.count {
            guard let hi = nibble(chars[i]), let lo = nibble(chars[i + 1]) else { return nil }
            out.append((hi << 4) | lo)
            i += 2
        }
        return out
    }

    public static func pkcs7Pad(_ bytes: [UInt8], blockSize: Int = 16) -> [UInt8] {
        let pad = blockSize - (bytes.count % blockSize)
        return bytes + [UInt8](repeating: UInt8(pad), count: pad)
    }

    @inline(__always)
    public static func writeUInt32LE(_ value: UInt32) -> [UInt8] {
        [
            UInt8(truncatingIfNeeded: value),
            UInt8(truncatingIfNeeded: value >> 8),
            UInt8(truncatingIfNeeded: value >> 16),
            UInt8(truncatingIfNeeded: value >> 24),
        ]
    }

    @inline(__always)
    public static func writeUInt32BE(_ value: UInt32) -> [UInt8] {
        [
            UInt8(truncatingIfNeeded: value >> 24),
            UInt8(truncatingIfNeeded: value >> 16),
            UInt8(truncatingIfNeeded: value >> 8),
            UInt8(truncatingIfNeeded: value),
        ]
    }

    @inline(__always)
    public static func writeUInt64LE(_ value: UInt64) -> [UInt8] {
        [
            UInt8(truncatingIfNeeded: value),
            UInt8(truncatingIfNeeded: value >> 8),
            UInt8(truncatingIfNeeded: value >> 16),
            UInt8(truncatingIfNeeded: value >> 24),
            UInt8(truncatingIfNeeded: value >> 32),
            UInt8(truncatingIfNeeded: value >> 40),
            UInt8(truncatingIfNeeded: value >> 48),
            UInt8(truncatingIfNeeded: value >> 56),
        ]
    }

    @inline(__always)
    public static func writeUInt64BE(_ value: UInt64) -> [UInt8] {
        [
            UInt8(truncatingIfNeeded: value >> 56),
            UInt8(truncatingIfNeeded: value >> 48),
            UInt8(truncatingIfNeeded: value >> 40),
            UInt8(truncatingIfNeeded: value >> 32),
            UInt8(truncatingIfNeeded: value >> 24),
            UInt8(truncatingIfNeeded: value >> 16),
            UInt8(truncatingIfNeeded: value >> 8),
            UInt8(truncatingIfNeeded: value),
        ]
    }

    @inline(__always)
    public static func readUInt16BE(_ bytes: [UInt8], at offset: Int) -> UInt16 {
        (UInt16(bytes[offset]) << 8) | UInt16(bytes[offset + 1])
    }

    @inline(__always)
    public static func readUInt32BE(_ bytes: [UInt8], at offset: Int) -> UInt32 {
        (UInt32(bytes[offset]) << 24)
            | (UInt32(bytes[offset + 1]) << 16)
            | (UInt32(bytes[offset + 2]) << 8)
            | UInt32(bytes[offset + 3])
    }

    @inline(__always)
    public static func readUInt32LE(_ bytes: [UInt8], at offset: Int) -> UInt32 {
        UInt32(bytes[offset])
            | (UInt32(bytes[offset + 1]) << 8)
            | (UInt32(bytes[offset + 2]) << 16)
            | (UInt32(bytes[offset + 3]) << 24)
    }

    @inline(__always)
    public static func readUInt64BE(_ bytes: [UInt8], at offset: Int) -> UInt64 {
        var v: UInt64 = 0
        for i in 0..<8 {
            v = (v << 8) | UInt64(bytes[offset + i])
        }
        return v
    }

    @inline(__always)
    public static func readUInt64LE(_ bytes: [UInt8], at offset: Int) -> UInt64 {
        var v: UInt64 = 0
        for i in 0..<8 {
            v |= UInt64(bytes[offset + i]) << UInt64(i * 8)
        }
        return v
    }

    @inline(__always)
    public static func rol32(_ x: UInt32, _ count: Int) -> UInt32 {
        let s = UInt32(count & 31)
        return s == 0 ? x : ((x << s) | (x >> (32 - s)))
    }

    @inline(__always)
    public static func ror32(_ x: UInt32, _ count: Int) -> UInt32 {
        let s = UInt32(count & 31)
        return s == 0 ? x : ((x >> s) | (x << (32 - s)))
    }

    @inline(__always)
    public static func rol64(_ x: UInt64, _ count: Int) -> UInt64 {
        let s = UInt64(((count % 64) + 64) % 64)
        return s == 0 ? x : ((x << s) | (x >> (64 - s)))
    }

    @inline(__always)
    public static func ror64(_ x: UInt64, _ count: Int) -> UInt64 {
        let s = UInt64(((count % 64) + 64) % 64)
        return s == 0 ? x : ((x >> s) | (x << (64 - s)))
    }

    private static let asciiPythonAllowed = CharacterSet(
        charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~*"
    )
    private static let asciiQuotePlusAllowed = CharacterSet(
        charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~ "
    )

    public static func urlEncodeComponentPython(_ value: String) -> String {
        // Matches JS encodeURIComponent(value).replace(/[!'()]/g, ...) with '~' and '*' preserved
        value.addingPercentEncoding(withAllowedCharacters: asciiPythonAllowed) ?? value
    }

    public static func urlEncodeComponentQuotePlus(_ value: String) -> String {
        // Matches Python urllib.parse.quote_plus: preserves ASCII A-Za-z0-9_.-~, space -> '+'
        let encoded = value.addingPercentEncoding(withAllowedCharacters: asciiQuotePlusAllowed) ?? value
        return encoded.replacingOccurrences(of: " ", with: "+")
    }

    public static func urlEncodeOrderedPairs(_ pairs: [(String, String)], quotePlus: Bool = false) -> String {
        pairs.map { k, v in
            if quotePlus {
                return "\(urlEncodeComponentQuotePlus(k))=\(urlEncodeComponentQuotePlus(v))"
            } else {
                return "\(urlEncodeComponentPython(k))=\(urlEncodeComponentPython(v))"
            }
        }.joined(separator: "&")
    }
}
