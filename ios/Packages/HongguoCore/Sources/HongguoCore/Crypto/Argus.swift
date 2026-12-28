// SPDX-License-Identifier: GPL-3.0-only
// Exact Swift port of src/server/native/argus.js (Simon 64/128, Ladon 34-round ARX, Argus 551 framing, PlayerSigner).

import Foundation

public enum SimonCipher {
    private static let zConst: UInt64 = 0x3DC94C3A046D678B

    public static func keyExpansion(_ k: [UInt64]) -> [UInt64] {
        var key = [UInt64](repeating: 0, count: 72)
        for i in 0..<4 {
            key[i] = k[i]
        }
        for i in 4..<72 {
            var tmp = CryptoPrimitives.ror64(key[i - 1], 3) ^ key[i - 3]
            tmp ^= CryptoPrimitives.ror64(tmp, 1)
            let bit = (zConst >> UInt64((i - 4) % 62)) & 1
            key[i] = ~key[i - 4] ^ tmp ^ bit ^ 3
        }
        return key
    }

    public static func encrypt(_ xInput: UInt64, _ x1Input: UInt64, key k: [UInt64]) -> (UInt64, UInt64) {
        let roundKeys = keyExpansion(k)
        var xi = xInput
        var xi1 = x1Input
        for rk in roundKeys {
            let tmp = xi1
            let f = CryptoPrimitives.rol64(xi1, 1) & CryptoPrimitives.rol64(xi1, 8)
            xi1 = xi ^ f ^ CryptoPrimitives.rol64(xi1, 2) ^ rk
            xi = tmp
        }
        return (xi, xi1)
    }

    public static func decrypt(_ xLeftInput: UInt64, _ xRightInput: UInt64, key k: [UInt64]) -> (UInt64, UInt64) {
        let roundKeys = keyExpansion(k)
        var xLeft = xLeftInput
        var xRight = xRightInput
        for i in stride(from: 71, through: 0, by: -1) {
            let tmp = xLeft
            let f = CryptoPrimitives.rol64(xLeft, 1) & CryptoPrimitives.rol64(xLeft, 8)
            xLeft = xRight ^ f ^ CryptoPrimitives.rol64(xLeft, 2) ^ roundKeys[i]
            xRight = tmp
        }
        return (xLeft, xRight)
    }
}

public enum LadonCipher {
    public static func expandTable(_ md5Hex: String) -> [UInt64] {
        var ht = [UInt8](repeating: 0, count: 288)
        let src = Array(md5Hex.utf8)
        let copyLen = min(32, src.count)
        if copyLen > 0 {
            ht.replaceSubrange(0..<copyLen, with: src[0..<copyLen])
        }
        var b0 = CryptoPrimitives.readUInt64LE(ht, at: 0)
        var b8 = CryptoPrimitives.readUInt64LE(ht, at: 8)
        var temp: [UInt64] = [
            CryptoPrimitives.readUInt64LE(ht, at: 16),
            CryptoPrimitives.readUInt64LE(ht, at: 24),
        ]
        for i in 0..<34 {
            var x8 = CryptoPrimitives.ror64(b8, 8) &+ b0
            x8 ^= UInt64(i)
            temp.append(x8)
            x8 ^= CryptoPrimitives.rol64(b0, 3)
            let bytes = CryptoPrimitives.writeUInt64LE(x8)
            let dst = (i + 1) * 8
            ht.replaceSubrange(dst..<(dst + 8), with: bytes)
            b0 = x8
            b8 = temp.removeFirst()
        }
        var table: [UInt64] = []
        table.reserveCapacity(36)
        for i in 0..<36 {
            table.append(CryptoPrimitives.readUInt64LE(ht, at: i * 8))
        }
        return table
    }

    public static func encryptBlock(_ ht: [UInt64], data: [UInt8], at offset: Int) -> [UInt8] {
        var data0 = CryptoPrimitives.readUInt64LE(data, at: offset)
        var data1 = CryptoPrimitives.readUInt64LE(data, at: offset + 8)
        for i in 0..<34 {
            data1 = ht[i] ^ (data0 &+ CryptoPrimitives.ror64(data1, 8))
            data0 = data1 ^ CryptoPrimitives.rol64(data0, 3)
        }
        return CryptoPrimitives.writeUInt64LE(data0) + CryptoPrimitives.writeUInt64LE(data1)
    }

    public static func encrypt(khronos: Int64, lcId: Int64, aid: Int, randomBytes: [UInt8]) -> String {
        let dataStr = "\(khronos)-\(lcId)-\(aid)"
        let md5Hex = CryptoPrimitives.md5Hex(randomBytes + Array(String(aid).utf8), uppercase: false)
        let ht = expandTable(md5Hex)
        let rawBytes = Array(dataStr.utf8)
        let padded = CryptoPrimitives.pkcs7Pad(rawBytes, blockSize: 16)
        var out: [UInt8] = []
        out.reserveCapacity(randomBytes.count + padded.count)
        out.append(contentsOf: randomBytes)
        var i = 0
        while i < padded.count {
            out.append(contentsOf: encryptBlock(ht, data: padded, at: i))
            i += 16
        }
        return Data(out).base64EncodedString()
    }
}

public enum ArgusSigner {
    private static let signKey: [UInt8] = CryptoPrimitives.fromHex("fc78e0a9657a0c748ce51559903ccf03510e51d3cff232d71343e88a321c5304")!
    private static let aesKey: [UInt8] = CryptoPrimitives.fromHex("d31e3718288a1027baab59f146a09a9c")!
    private static let aesIV: [UInt8] = CryptoPrimitives.fromHex("ea180a0336ed352fcd24e4d50018ae54")!
    private static let magic8: [UInt8] = [0xf2, 0xf7, 0xfc, 0xff, 0xf2, 0xf7, 0xfc, 0xff]
    private static let tail9: [UInt8] = [0xea, 0xfb, 0x2c, 0xfe, 0x85, 0x68, 0x51, 0x91, 0x54]

    public static func queryParam(_ query: String, name: String) -> String? {
        if query.isEmpty { return nil }
        for part in query.split(separator: "&", omittingEmptySubsequences: false) {
            let s = String(part)
            let k: String
            let v: String
            if let eq = s.firstIndex(of: "=") {
                k = String(s[..<eq])
                v = String(s[s.index(after: eq)...])
            } else {
                k = s
                v = ""
            }
            let decodedK = k.removingPercentEncoding ?? k
            if decodedK == name {
                return v.removingPercentEncoding ?? v
            }
        }
        return nil
    }

    public static func bodyHash(_ stubHex: String) -> [UInt8] {
        if stubHex.isEmpty {
            return Array(SM3.hash([UInt8](repeating: 0, count: 16)).prefix(6))
        }
        if let bytes = CryptoPrimitives.fromHex(stubHex) {
            return Array(SM3.hash(bytes).prefix(6))
        }
        return Array(SM3.hash([UInt8]()).prefix(6))
    }

    public static func queryHash(_ query: String) -> [UInt8] {
        if query.isEmpty {
            return Array(SM3.hash([UInt8](repeating: 0, count: 16)).prefix(6))
        }
        return Array(SM3.hash(Array(query.utf8)).prefix(6))
    }

    private static func simonEncryptPadded(_ protobuf: [UInt8]) -> [UInt8] {
        let key: [UInt64] = [
            CryptoPrimitives.readUInt64LE(signKey, at: 0),
            CryptoPrimitives.readUInt64LE(signKey, at: 8),
            CryptoPrimitives.readUInt64LE(signKey, at: 16),
            CryptoPrimitives.readUInt64LE(signKey, at: 24),
        ]
        var out = [UInt8](repeating: 0, count: protobuf.count)
        var i = 0
        while i < protobuf.count {
            let xIn = CryptoPrimitives.readUInt64LE(protobuf, at: i)
            let x1In = CryptoPrimitives.readUInt64LE(protobuf, at: i + 8)
            let (ct0, ct1) = SimonCipher.encrypt(xIn, x1In, key: key)
            out.replaceSubrange(i..<(i + 8), with: CryptoPrimitives.writeUInt64LE(ct0))
            out.replaceSubrange((i + 8)..<(i + 16), with: CryptoPrimitives.writeUInt64LE(ct1))
            i += 16
        }
        return out
    }

    public static func sign(
        query: String,
        stubHex: String,
        ts: Int64,
        aid: Int,
        licenseId: Int64,
        deviceId: String,
        installId: String,
        randField: Int32
    ) throws -> String {
        let bean = ArgusProtoBuf()
        bean.putVarint(1, 1077940818)
        bean.putVarint(2, 2)
        bean.putVarint(3, UInt64(UInt32(bitPattern: randField)))
        bean.putUtf8(4, String(aid == 0 ? 1967 : aid))
        bean.putUtf8(5, deviceId)
        bean.putUtf8(6, String(licenseId == 0 ? 1611921764 : licenseId))
        bean.putUtf8(7, queryParam(query, name: "version_name") ?? "")
        bean.putUtf8(8, "v04.04.05-ov-android")
        bean.putVarint(9, 134744640)
        bean.putBytes(10, [UInt8](repeating: 0, count: 8))
        bean.putVarint(11, 0)
        bean.putVarint(12, UInt64(UInt32(truncatingIfNeeded: UInt64(bitPattern: ts) << 1)))
        bean.putBytes(13, bodyHash(stubHex))
        bean.putBytes(14, queryHash(query))

        let sub15 = ArgusProtoBuf()
        sub15.putVarint(1, 1).putVarint(2, 1).putVarint(3, 1).putVarint(7, 0xC792ECCC)
        bean.putProtobuf(15, sub15)

        bean.putUtf8(16, installId)
        bean.putUtf8(20, "none")
        bean.putVarint(21, 738)

        let sub23 = ArgusProtoBuf()
        sub23.putUtf8(1, "NX551J").putVarint(2, 8196).putVarint(4, 0x80E0D800)
        bean.putProtobuf(23, sub23)
        bean.putVarint(25, 2)

        let protobuf = CryptoPrimitives.pkcs7Pad(bean.toBytes(), blockSize: 16)
        let encPb = simonEncryptPadded(protobuf)

        let un = magic8 + encPb + tail9
        var buf = un
        for i in 8..<un.count {
            buf[i] = un[i] ^ magic8[i % 8]
        }
        buf.reverse()
        let padded = CryptoPrimitives.pkcs7Pad(buf + [0x61, 0x6f], blockSize: 16)
        let encrypted = try CryptoPrimitives.aes128CBCEncrypt(padded, key: aesKey, iv: aesIV, pkcs7Padding: false)
        return Data([0xf2, 0x81] + encrypted).base64EncodedString()
    }
}

public enum PlayerSigner {
    public static let licenseId: Int64 = 1611921764

    public static func headers(
        query: String,
        body: Data?,
        ts: Int64 = Int64(Date().timeIntervalSince1970)
    ) throws -> [String: String] {
        let aid = Int(ArgusSigner.queryParam(query, name: "aid") ?? "") ?? 1967
        let stub: String
        if let body, !body.isEmpty {
            stub = CryptoPrimitives.md5Hex(body, uppercase: false)
        } else {
            stub = ""
        }
        let ladonRandom = CryptoPrimitives.randomBytes(4)
        let randBytes = CryptoPrimitives.randomBytes(4)
        let randField = Int32(bitPattern: CryptoPrimitives.readUInt32LE(randBytes, at: 0))
        let deviceId = ArgusSigner.queryParam(query, name: "device_id") ?? ""
        let installId = ArgusSigner.queryParam(query, name: "iid") ?? ""
        var headers: [String: String] = [
            "x-ss-req-ticket": String(ts * 1000),
            "x-khronos": String(ts),
            "x-ladon": LadonCipher.encrypt(khronos: ts, lcId: licenseId, aid: aid, randomBytes: ladonRandom),
            "x-argus": try ArgusSigner.sign(
                query: query,
                stubHex: stub,
                ts: ts,
                aid: aid,
                licenseId: licenseId,
                deviceId: deviceId,
                installId: installId,
                randField: randField
            ),
        ]
        if !stub.isEmpty {
            headers["x-ss-stub"] = stub.uppercased()
        }
        return headers
    }
}
