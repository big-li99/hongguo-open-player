// SPDX-License-Identifier: GPL-3.0-only
// Exact Swift port of src/server/native/danmaku-sign.js (X-Gorgon / X-Ladon / X-Argus for comment danmaku API).

import Foundation

public enum DanmakuSigner {
    public static let nonceBytesCount = 11
    public static let argusKey: [UInt8] = CryptoPrimitives.fromHex(
        "ac1adaae95a7af94a5114ab3b3a97dd80050aa0a39314c40528caec95256c28c"
    )!

    @inline(__always)
    public static func rotl8(_ x: UInt8, _ n: Int) -> UInt8 {
        let s = UInt8(n & 7)
        if s == 0 { return x }
        return (x << s) | (x >> (8 - s))
    }

    @inline(__always)
    public static func reverse8(_ x: UInt8) -> UInt8 {
        var v = x
        v = ((v & 0xF0) >> 4) | ((v & 0x0F) << 4)
        v = ((v & 0xCC) >> 2) | ((v & 0x33) << 2)
        v = ((v & 0xAA) >> 1) | ((v & 0x55) << 1)
        return v
    }

    public static func newDeviceId(random: (Int) -> [UInt8] = CryptoPrimitives.randomBytes) -> String {
        let bytes = random(8)
        let raw = CryptoPrimitives.readUInt64BE(bytes, at: 0)
        return String(1_000_000_000_000_000_000 &+ (raw % 8_000_000_000_000_000_000))
    }

    public static func baseParams(deviceId: String, installId: String) -> [String: String] {
        [
            "aid": "8662",
            "app_name": "novelread",
            "version_code": "73532",
            "version_name": "7.3.5.32",
            "manifest_version_code": "73532",
            "update_version_code": "73532",
            "channel": "update_64",
            "device_platform": "android",
            "os": "android",
            "ssmix": "a",
            "device_type": "25053RT47C",
            "device_brand": "Redmi",
            "language": "zh",
            "os_api": "36",
            "os_version": "16",
            "resolution": "1280*2772",
            "dpi": "520",
            "ac": "wifi",
            "device_id": deviceId,
            "iid": installId,
        ]
    }

    public static func buildQuery(
        stampMs: Int64,
        deviceId: String? = nil,
        installId: String? = nil
    ) -> String {
        var params = baseParams(
            deviceId: deviceId ?? newDeviceId(),
            installId: installId ?? newDeviceId()
        )
        params["_rticket"] = String(stampMs)
        let sorted = params.sorted { $0.key < $1.key }
        return CryptoPrimitives.urlEncodeOrderedPairs(sorted, quotePlus: true)
    }

    public static func commentXGorgon(rawQuery: String, stamp: Int64, nonce: [UInt8]) -> String {
        let head2 = UInt8((((Int(nonce[0]) % 7) + 1) << 5) & 0xFF)
        let head3 = UInt8(0xE0 | (nonce[1] & 0x0F))

        var seed = [UInt8](repeating: 0, count: 20)
        let digest = CryptoPrimitives.md5(Array(rawQuery.utf8))
        seed.replaceSubrange(0..<4, with: digest[0..<4])
        seed.replaceSubrange(12..<16, with: [0, 1, 7, 4])
        seed.replaceSubrange(16..<20, with: CryptoPrimitives.writeUInt32BE(UInt32(truncatingIfNeeded: stamp)))

        let key: [UInt8] = [0x4A, 0x00, 0x16, head3, 0x47, 0x6C, 0x00, head2]

        var box = [UInt8](0...255)
        var j = 0
        for i in 0..<256 {
            j = (j + Int(box[i]) + Int(key[i & 7])) & 0xFF
            // Intentional assignment (not swap) matching reference server behavior.
            box[i] = box[j]
        }

        j = 0
        for offset in 0..<20 {
            let i = (offset + 1) & 0xFF
            j = (j + Int(box[i])) & 0xFF
            box[i] = box[j]
            seed[offset] ^= box[(Int(box[i]) + Int(box[j])) & 0xFF]
        }

        for i in 0..<20 {
            seed[i] = reverse8(rotl8(seed[i], 4) ^ seed[(i + 1) % 20]) ^ 0xEB
        }

        let full: [UInt8] = [0x84, 0x04, head2, head3, 0x00, 0x00] + seed
        return CryptoPrimitives.hexString(full, uppercase: false)
    }

    public static func commentLadon(aid: String, timestamp: Int64, prefix: [UInt8]) -> String {
        let md5Hex = CryptoPrimitives.md5Hex(prefix + Array(aid.utf8), uppercase: false)
        let digest = Array(md5Hex.utf8)

        var left = CryptoPrimitives.readUInt64LE(digest, at: 0)
        var right = CryptoPrimitives.readUInt64LE(digest, at: 8)
        var queue: [UInt64] = [
            CryptoPrimitives.readUInt64LE(digest, at: 16),
            CryptoPrimitives.readUInt64LE(digest, at: 24),
        ]

        var keys: [UInt64] = []
        keys.reserveCapacity(34)
        for i in 0..<34 {
            keys.append(left)
            let mixed = (CryptoPrimitives.ror64(right, 8) &+ left) ^ UInt64(i)
            queue.append(mixed)
            left = mixed ^ CryptoPrimitives.rol64(left, 3)
            right = queue.removeFirst()
        }

        var data = CryptoPrimitives.pkcs7Pad(Array("\(timestamp)-1611921764-3019".utf8), blockSize: 16)
        var offset = 0
        while offset < data.count {
            var bl = CryptoPrimitives.readUInt64LE(data, at: offset)
            var br = CryptoPrimitives.readUInt64LE(data, at: offset + 8)
            for k in keys {
                br = k ^ (bl &+ CryptoPrimitives.ror64(br, 8))
                bl = br ^ CryptoPrimitives.rol64(bl, 3)
            }
            data.replaceSubrange(offset..<(offset + 8), with: CryptoPrimitives.writeUInt64LE(bl))
            data.replaceSubrange((offset + 8)..<(offset + 16), with: CryptoPrimitives.writeUInt64LE(br))
            offset += 16
        }

        return Data(prefix + data).base64EncodedString()
    }

    public static func commentArgus(rawQuery: String, timestamp: Int64, nonce: [UInt8]) throws -> String {
        var parts: [UInt8] = []
        func varint(_ field: UInt64, _ value: UInt64) {
            parts.append(contentsOf: ProtobufWire.uvarint(field * 8))
            parts.append(contentsOf: ProtobufWire.uvarint(value))
        }
        func bytesField(_ field: UInt64, _ value: [UInt8]) {
            parts.append(contentsOf: ProtobufWire.uvarint(field * 8 + 2))
            parts.append(contentsOf: ProtobufWire.uvarint(UInt64(value.count)))
            parts.append(contentsOf: value)
        }

        varint(1, UInt64(0x20200929) * 2)
        varint(2, 2)
        varint(3, UInt64(CryptoPrimitives.readUInt32LE(nonce, at: 6)))
        bytesField(4, Array("3019".utf8))
        bytesField(6, Array("1611921764".utf8))
        bytesField(7, Array("6.8.1.32".utf8))
        bytesField(8, Array("v04.07.01-ml-android".utf8))
        varint(9, 135135744)
        bytesField(10, [UInt8](repeating: 0, count: 8))
        varint(12, UInt64(bitPattern: timestamp) &* 2)

        let bodyHash = SM3.hash([UInt8](repeating: 0, count: 16))
        let queryHash = SM3.hash(Array(rawQuery.utf8))
        bytesField(13, Array(bodyHash.prefix(6)))
        bytesField(14, Array(queryHash.prefix(6)))

        var nested: [UInt8] = [0x08, UInt8((2 + (Int(nonce[10]) % 49) * 2) & 0xFF)]
        for field: UInt64 in [2, 3, 4] {
            nested.append(contentsOf: ProtobufWire.uvarint(field * 8))
            nested.append(contentsOf: ProtobufWire.uvarint(1388734))
        }
        bytesField(15, nested)
        bytesField(20, Array("none".utf8))
        varint(21, 738)

        var data = CryptoPrimitives.pkcs7Pad(parts, blockSize: 16)
        let derived = SM3.hash(argusKey + [0x3C, 0xCC, 0x56, 0x7B] + argusKey)

        var rounds = [UInt64](repeating: 0, count: 72)
        for i in 0..<4 {
            rounds[i] = CryptoPrimitives.readUInt64LE(derived, at: i * 8)
        }
        for i in 4..<72 {
            var mixed = CryptoPrimitives.ror64(rounds[i - 1], 3) ^ rounds[i - 3]
            mixed ^= CryptoPrimitives.ror64(mixed, 1)
            let zBit = (UInt64(0x3DC94C3A046D678B) >> UInt64((i - 4) % 62)) & 1
            rounds[i] = (~rounds[i - 4]) ^ mixed ^ zBit ^ 3
        }

        var offset = 0
        while offset < data.count {
            var left = CryptoPrimitives.readUInt64LE(data, at: offset)
            var right = CryptoPrimitives.readUInt64LE(data, at: offset + 8)
            for round in rounds {
                let next = left ^ (CryptoPrimitives.rol64(right, 1) & CryptoPrimitives.rol64(right, 8)) ^ CryptoPrimitives.rol64(right, 2) ^ round
                left = right
                right = next
            }
            data.replaceSubrange(offset..<(offset + 8), with: CryptoPrimitives.writeUInt64LE(left))
            data.replaceSubrange((offset + 8)..<(offset + 16), with: CryptoPrimitives.writeUInt64LE(right))
            offset += 16
        }

        let xor: [UInt8] = [0xD0, 0x4F, 0xFD, 0xFF, 0xD0, 0x4F, 0xFD, 0xFF]
        for i in 0..<data.count {
            data[i] ^= xor[i % 8]
        }
        let reversed = Array((xor + data).reversed())
        let container = CryptoPrimitives.pkcs7Pad(
            [0xA6, 0xE7, 0x83, 0xEE, 0x70, 0x01, 0x10, 0x09, 0x18] + reversed + [0x56, 0x7B],
            blockSize: 16
        )

        let aesKey = CryptoPrimitives.md5(Array(argusKey[0..<16]))
        let aesIV = CryptoPrimitives.md5(Array(argusKey[16..<32]))
        let encrypted = try CryptoPrimitives.aes128CBCEncrypt(container, key: aesKey, iv: aesIV, pkcs7Padding: false)
        return Data([0x3C, 0xCC] + encrypted).base64EncodedString()
    }

    public static func signCommentHeaders(
        rawQuery: String,
        stamp: Int64,
        nonce: [UInt8],
        aid: String = "8662"
    ) throws -> [String: String] {
        [
            "X-Gorgon": commentXGorgon(rawQuery: rawQuery, stamp: stamp, nonce: nonce),
            "X-Khronos": String(stamp),
            "X-SS-Req-Ticket": String(stamp * 1000),
            "X-SS-STUB": "",
            "X-Argus": try commentArgus(rawQuery: rawQuery, timestamp: stamp, nonce: nonce),
            "X-Ladon": commentLadon(aid: aid, timestamp: stamp, prefix: Array(nonce[2..<6])),
        ]
    }
}
