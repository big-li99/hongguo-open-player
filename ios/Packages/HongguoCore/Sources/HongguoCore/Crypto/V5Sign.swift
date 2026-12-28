// SPDX-License-Identifier: GPL-3.0-only
// Exact Swift port of src/server/native/v5-sign.js (v04.10.03 mobile playback signing).

import Foundation

public enum V5SignError: Error, LocalizedError, Sendable {
    case unsupportedHashBranch(UInt32)
    case aesSourceTooShort
    case cannotSignPlayback

    public var errorDescription: String? {
        switch self {
        case .unsupportedHashBranch(let low): return "v5 hash branch unsupported: \(low)"
        case .aesSourceTooShort: return "v5 AesV3 source too short"
        case .cannotSignPlayback: return "无法生成 v5 播放签名"
        }
    }
}

public struct V5SignOptions: Sendable {
    public var random: @Sendable () -> Double
    public var nonce: String
    public var started: Int64
    public var now: Int64?

    public init(
        random: @escaping @Sendable () -> Double = { Double.random(in: 0..<1) },
        nonce: String = V5Signer.defaultProcessNonce,
        started: Int64 = V5Signer.defaultProcessStarted,
        now: Int64? = nil
    ) {
        self.random = random
        self.nonce = nonce
        self.started = started
        self.now = now
    }
}

public struct SignedPlaybackRequest: Sendable, Equatable {
    public let url: String
    public let headers: [String: String]

    public init(url: String, headers: [String: String]) {
        self.url = url
        self.headers = headers
    }
}

public enum V5Signer {
    public static let v5Magic: [UInt8] = CryptoPrimitives.fromHex("2d4b4fca49750d433fb5ae2c226dcc56")!
    public static let v5License = "646637794"
    public static let v5Field21: Int64 = 369
    public static let v5SignKey: [UInt8] = CryptoPrimitives.fromHex(
        "b23c2a470a20d105dc3f8c4438f8272ed46d6c89ffdcdedd5108698d26e9489d"
    )!

    public static let v5SBox: [UInt8] = CryptoPrimitives.fromHex(
        "53290fe9e51f316f90f74a7e034d367784ab49237cd0135cdc632c322fd3be0e2624a417ecd9151a7ff64f60730a87f9445ec6ada2f865d22b696c4188f24c0d" +
        "f37b75510b939f6bc2fe6883e68bc8c722181ba0bdb08c9871b50c9a16b46eea8eed20ba4b8a14e0fcf1468dbbef05a93e5a9d7dcf06898635c1fd99f5de287a" +
        "80c594daaab19b6279fbd75070cb52eb2555c456e39e7839853874e2f0013ac0b64742d8ca10e4b79c955de8b843ce4ed464a6a72ed508091c92e7b3eedd1e1d" +
        "d12afac321618fa3d65f9167c982f43d66a53c6a1997585b346dbf9672ff37cdbc073b2dae11453304df00815476b2a13fccdb30b957a8acafe1274002485912" +
        "38922563e36406d37a24100b7902a028044e218453c2a399199c9d13dc40c55ba67e502273850ebdc1a2e2188b8f2d9e3cb909b8c46a2a9f4a6dd93007eafa65" +
        "b7b3a881aa908cc74f0ad76bbbb58617c37012ca05a469fd44e62eecf1e4272ce860c0ae5eadf99b20d8f0234174006f3f110d7657d01645d4eff8f71471cbfe" +
        "1cb2f52648727bf3c9de55153e031b4d61757db63dbf7782eeafe9018a8891362fb14759ac32bab03b349aeb5a377c5156be4c8dfbe13a684bda39cf836697c8" +
        "94545fe0f2491acea9fc6252f4ff1e0fe72bd2df6e67a7f635e5bcc6d1a5dd951d89960887a18eb40c785cdb1f80ed42299333ab98cdd67f316cd54346585dcc" +
        "d759fb722789b08807cc0fda293f7e5e1819bb0353517020b31d3d00374952bea2c421e862040a9ec892a05b266b7a0d0cc316f483b81af39715657ffe32ad8d" +
        "e0c13077646035236ee5363e5f900e9a7cf850a81cd9960b6df73317226f99eaa6fff15cec34acb98246639b918ab2851466a7cdfc4ad1b52c2ae95a58d3734e" +
        "47ddd5b7560193f644ef9c408b7dee39b4d6aabf4de761e3252d4c7ba3843187745d55e6a5db05d42b45caed43c0c5d0b64bfa9d94a4a9d8f2f0e1a108dcfd28" +
        "8fd2bc1fc7bd675412138169cb09249875ba3b68cfb11180afae104fc9789571c6dfce02413886796ae21e3c488cc21b9f423a066c2eabf98e2fdeeb5776e4f5" +
        "d09a515ba58cbbab3e37b09fd4f6d9244df80512e84cd7956be301cf64f1429d58577cc241f3a2c655144f81aaf95a4e108da894b38970561ae9002619fbbac9" +
        "1fa922ed202bfc62cb08e0de2a7f3631435f8b47c8a3c563b4db4071ce74c46da6fa696a9e282d1e825d663b93bfd56c48dce1884bb10fccea063929f746443f" +
        "d830a4232e53da21a1f2d1bdfebc3a02c10a1b8ad31d04fd616590d272ac737e98eb33af60528716bee78ec0ee8699031177277d9cff32542c67caf5f4459168" +
        "1335ae0e178f3409a7803db83892dde5b9b7f0c750e24aef077badd678a09b850b84ec1597e4963cb5e675df1c0d6fb618496ecd76c35c798325590c2fb27a5e"
    )!

    public static let hashTable: [UInt32] = [
        0xebb64faf, 0x07aadcc2, 0xcf3187bf, 0xe01138ff, 0x6d0bfcff, 0x5a30a3be, 0xb41ad638, 0x34180eb8,
        0xf233eb6f, 0xb1a584cc, 0xccc30dc7, 0x47d1db51, 0xd55653de, 0x70a84fa1, 0x57473c12, 0xf76f0288,
        0x2c077f0a, 0xda0dcad0, 0xfbb86f6c, 0xfdc4cf00, 0x688a020d, 0xe676c6a6, 0x8cd6338b, 0x1a3c8d0e,
        0xcce8b06b, 0x6ad0ed0b, 0xa0522717, 0xdc71ac83, 0x2285db71, 0xd5b4dda6, 0x736f8650, 0x6560306c,
        0x617ce2a6, 0xe423417e, 0x0a40e143, 0x544e4032, 0x88dffb2a, 0x716c1ae0, 0x4c467a88, 0x05b23bb3,
        0xe1d0b866, 0xbaa3dcb8, 0xae3374d3, 0xc3381a50, 0x1702f75b, 0xfe6da368, 0xf0b4cf48, 0x4e0ffbb8,
        0x72aad10d, 0x26c53a3d, 0xf2bce0f6, 0xb4557581, 0x4a257fdd, 0x8c3182a2, 0xab0b3b86, 0x3d5dfb14,
        0x4f103634, 0xd37b52d7, 0x444eff16, 0xeb0a33d1, 0x6ca86f6e, 0x00284ba7, 0x08387cfa, 0x5fb37586,
    ]

    public static let defaultProcessNonce: String = {
        Data(CryptoPrimitives.randomBytes(18))
            .base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }()

    public static let defaultProcessStarted: Int64 = Int64(Date().timeIntervalSince1970 * 1000)

    // MARK: - Low-level helpers

    public static func getIv(_ iv: UInt32, _ data: [UInt8]) -> UInt32 {
        var value = iv
        for i in 0..<data.count {
            let b = UInt32(data[i])
            if (i & 1) == 0 {
                value = (value >> 4) ^ value ^ (value << 6) ^ b
            } else {
                value = ~((value >> 7) ^ value ^ (b | (value << 12)))
            }
        }
        return value
    }

    public static func sumMd5(_ data: [UInt8]) -> UInt32 {
        var check: UInt32 = 0x20220420
        for i in 0..<12 {
            let temp = (i & 1) == 0 ? ((check >> 3) ^ check) : ((check >> 5) ^ check)
            let b = UInt32(data[i])
            check = (i & 1) == 0 ? (b ^ (check << 7)) : (b | (check << 11))
            if (i & 1) != 0 { check = ~check }
            check = check ^ temp
        }
        return (check | 4) ^ 0x1000000
    }

    private static func xorBytes(_ a: [UInt8], _ b: [UInt8]) -> [UInt8] {
        var out = [UInt8](repeating: 0, count: a.count)
        for i in 0..<a.count {
            out[i] = a[i] ^ b[i % b.count]
        }
        return out
    }

    private static func bxor(_ a: [UInt8], _ b: [UInt8]) -> [UInt8] {
        let len = min(a.count, b.count)
        var out = [UInt8](repeating: 0, count: len)
        for i in 0..<len {
            out[i] = a[i] ^ b[i]
        }
        return out
    }

    // MARK: - hashF13V5 & branchV5

    public static func ivOf(query: [UInt8], body: [UInt8], ts: UInt32) -> UInt32 {
        getIv(getIv(getIv(0x20230928, query), body), CryptoPrimitives.writeUInt32LE(ts))
    }

    public static func branchV5(
        queryString: String,
        body: Data?,
        ts: UInt32,
        precomputedBodyDigest: [UInt8]? = nil
    ) -> Int {
        let query = SM3.hash(Array(queryString.utf8))
        let digest = precomputedBodyDigest ?? (body != nil ? CryptoPrimitives.md5(body!) : [UInt8](repeating: 0, count: 16))
        let low = ivOf(query: query, body: digest, ts: ts) & 15
        return low == 12 ? 0 : 1
    }

    public static func hashF13V5(query: [UInt8], body: [UInt8], ts: UInt32) throws -> [UInt8] {
        let low = ivOf(query: query, body: body, ts: ts) & 15
        guard low == 12 else {
            throw V5SignError.unsupportedHashBranch(low)
        }
        let ivV1: UInt32 = 0x9d4a97c2
        let count = ivV1 &+ ts
        let tt = hashTable.map { CryptoPrimitives.ror32($0, Int(count &+ 1)) }
        let shift = Int((count &+ 2) & 7)
        let padSeed: [UInt32] = [0xfa, 0x45, 0x61, 0xd7]
        let pad = padSeed.map { UInt8(truncatingIfNeeded: ($0 | ($0 << 8)) >> UInt32(shift)) }
        let tail = CryptoPrimitives.fromHex("00000000000001a0")!
        let data = query + body + CryptoPrimitives.writeUInt32LE(ts) + pad + tail

        var di: [UInt32] = []
        di.reserveCapacity(data.count / 4 + 112)
        var off = 0
        while off < data.count {
            di.append(CryptoPrimitives.readUInt32BE(data, at: off))
            off += 4
        }
        var di0 = di[0]
        for i in 0..<112 {
            let x = di[i + 1]
            let y = di[i + 14]
            let r1 = CryptoPrimitives.rol32(x, 14) ^ CryptoPrimitives.rol32(x, 25) ^ (x >> 3)
            let r2 = CryptoPrimitives.rol32(y, 13) ^ CryptoPrimitives.rol32(y, 15) ^ (y >> 10)
            di.append(di0 &+ di[i + 9] &+ r1 &+ r2)
            di0 = x
        }

        let initialRaw: [UInt32] = [0x7aba4fc8, 0x67166507, 0x6403fa00, 0x340f512f, 984304912, 3005047866, 2874125293, 2152413264]
        let initial = initialRaw.map { CryptoPrimitives.ror32($0, Int(count)) }
        let chosen = [96, 1, 3, 4, 0, 6, 5, 2, 0, 7, 7]
        var d = initial
        for i in 0..<chosen[0] {
            let base = ivV1 &+ UInt32(i)
            let n1 = ((d[chosen[3]] ^ d[chosen[4]]) & d[chosen[1]]) ^ d[chosen[3]]
            let n2 = CryptoPrimitives.rol32(d[chosen[1]], 26) ^ CryptoPrimitives.rol32(d[chosen[1]], 21) ^ CryptoPrimitives.rol32(d[chosen[1]], 7)
            let n4 = di[Int(base & 127)] &+ n1 &+ n2 &+ tt[Int(base & 63)] &+ d[chosen[5]]
            let n5 = CryptoPrimitives.rol32(d[chosen[2]], 30) ^ CryptoPrimitives.rol32(d[chosen[2]], 19) ^ CryptoPrimitives.rol32(d[chosen[2]], 10)
            let n6 = (d[chosen[2]] & d[chosen[6]]) | ((d[chosen[2]] | d[chosen[6]]) & d[chosen[7]])
            let old = d[chosen[9]]
            let popped = d.removeLast()
            d.insert(popped, at: 0)
            d[chosen[10]] = n5 &+ n6 &+ n4
            d[chosen[8]] = old &+ n4
        }

        var ret = [UInt8](repeating: 0, count: 32)
        for i in 0..<8 {
            let bytes = CryptoPrimitives.writeUInt32BE(d[i] &+ initial[i])
            ret.replaceSubrange((i * 4)..<(i * 4 + 4), with: bytes)
        }
        let folded = bxor(Array(ret[0..<16]), Array(ret[16..<32]))
        let check = sumMd5(folded) | 0x20
        return folded + CryptoPrimitives.writeUInt32LE(check)
    }

    // MARK: - AesV3V5

    public struct AesV3V5 {
        private let box: [UInt8]
        private let con: [Int]
        private let order: [Int]
        private let keys: [[UInt8]]

        public init(key: [UInt8], khronos: UInt32) {
            let word = Int(khronos & 3)
            self.box = Array(V5Signer.v5SBox[(word * 256)..<((word + 1) * 256)])
            let cons = [[2, 0, 3, 1], [1, 3, 2, 0], [3, 2, 1, 0], [2, 3, 1, 0]]
            self.con = cons[word]
            let orders = [
                [0, 9, 14, 15, 4, 13, 2, 7, 8, 1, 6, 3, 12, 5, 10, 11],
                [0, 9, 14, 11, 4, 13, 2, 3, 8, 1, 6, 15, 12, 5, 10, 7],
                [0, 9, 14, 3, 4, 13, 2, 15, 8, 1, 6, 11, 12, 5, 10, 7],
                [0, 9, 14, 15, 4, 13, 2, 3, 8, 1, 6, 11, 12, 5, 10, 7],
            ]
            self.order = orders[word]
            let inits: [UInt32] = [0xbbb5de72, 0xd4638d5b, 0x92a5f73b, 0x89f8a1c9]
            let initVal = inits[word]
            var initial = [UInt8](repeating: 0, count: 16)
            let initBytes = CryptoPrimitives.writeUInt32LE(initVal)
            for i in 0..<4 {
                initial.replaceSubrange((i * 4)..<(i * 4 + 4), with: initBytes)
            }
            var expanded = V5Signer.xorBytes(initial, key) + [UInt8](repeating: 0, count: 32)
            var rounds = 8
            for i in 4..<12 {
                let at = 4 * (i - 1)
                var a = expanded[at]
                var b = expanded[at + 1]
                var c = expanded[at + 2]
                var d = expanded[at + 3]
                if (i & 3) == 0 {
                    // JS: (u32(init >> (rounds & 24)) ^ this.box[b]) & 255
                    // Note: JS `>>` is signed 32-bit shift, though low 8 bits are identical for shift 0..24!
                    let shifted = Int32(bitPattern: initVal) >> (rounds & 24)
                    let t = UInt8(truncatingIfNeeded: UInt32(bitPattern: shifted)) ^ box[Int(b)]
                    b = box[Int(c)]
                    c = box[Int(d)]
                    d = box[Int(a)]
                    a = t
                }
                rounds += 2
                expanded[at + 4] = a ^ expanded[at - 12]
                expanded[at + 5] = b ^ expanded[at - 11]
                expanded[at + 6] = c ^ expanded[at - 10]
                expanded[at + 7] = d ^ expanded[at - 9]
            }
            var k: [[UInt8]] = []
            k.reserveCapacity(12)
            for i in 0..<12 {
                k.append(Array(expanded[(i * 4)..<(i * 4 + 4)]))
            }
            self.keys = k
        }

        private static func matrix(_ bytes: [UInt8]) -> [[UInt8]] {
            (0..<4).map { i in Array(bytes[(i * 4)..<(i * 4 + 4)]) }
        }

        private static func flat(_ rows: [[UInt8]]) -> [UInt8] {
            var out: [UInt8] = []
            out.reserveCapacity(16)
            for row in rows { out.append(contentsOf: row) }
            return out
        }

        private static func aesMix(_ rows: inout [[UInt8]]) {
            @inline(__always)
            func xt(_ x: UInt8) -> UInt8 {
                let shifted = x << 1
                return (x & 128) != 0 ? (shifted ^ 0x1b) : shifted
            }
            for i in 0..<4 {
                let t = rows[0][i] ^ rows[1][i] ^ rows[2][i] ^ rows[3][i]
                let u = rows[0][i]
                rows[0][i] ^= t ^ xt(rows[0][i] ^ rows[1][i])
                rows[1][i] ^= t ^ xt(rows[1][i] ^ rows[2][i])
                rows[2][i] ^= t ^ xt(rows[2][i] ^ rows[3][i])
                rows[3][i] ^= t ^ xt(rows[3][i] ^ u)
            }
        }

        private func addCon(_ rows: inout [[UInt8]], keyOffset: Int) {
            for i in 0..<4 {
                for j in 0..<4 {
                    rows[i][j] ^= keys[keyOffset + i][con[j]]
                }
            }
        }

        private func sub(_ rows: inout [[UInt8]]) {
            for i in 0..<4 {
                for j in 0..<4 {
                    rows[i][j] = box[Int(rows[i][j])]
                }
            }
            let before = rows
            for i in 0..<4 {
                rows[i] = before[con[i]]
            }
        }

        private func shift(_ rows: inout [[UInt8]]) {
            let b = Self.flat(rows)
            for i in 0..<16 {
                rows[i / 4][i % 4] = b[order[i]]
            }
        }

        private func shiftCon(_ rows: inout [[UInt8]]) {
            let old = rows
            for i in 0..<4 {
                rows[i] = con.map { old[i][$0] }
            }
        }

        private func block(_ value: [UInt8]) -> [UInt8] {
            var rows = Self.matrix(value)
            addCon(&rows, keyOffset: 0)
            for round in 1..<3 {
                sub(&rows)
                shift(&rows)
                if round == 1 {
                    shiftCon(&rows)
                    Self.aesMix(&rows)
                }
                addCon(&rows, keyOffset: round * 4)
            }
            for i in 0..<4 {
                for j in 0..<4 {
                    rows[i][j] ^= keys[4 + i][j]
                }
            }
            return Self.flat(rows)
        }

        public func encrypt(source: [UInt8], iv: [UInt8]) throws -> [UInt8] {
            guard source.count >= 248 else { throw V5SignError.aesSourceTooShort }
            let wire = [6, 5, 3, 4, 2, 7, 1, 0]
            let compact = [1, 7, 3, 6, 2, 0, 4, 5]
            var plaintext = [UInt8](repeating: 0, count: 32)
            for i in 0..<31 {
                for j in 0..<8 {
                    let bit = (source[i * 8 + j] >> UInt8(wire[j])) & 1
                    plaintext[i] |= bit << UInt8(compact[j])
                }
            }
            plaintext[31] = 1
            let first = block(V5Signer.xorBytes(Array(plaintext[0..<16]), iv))
            let second = block(V5Signer.xorBytes(Array(plaintext[16..<32]), first))
            let key = first + second
            var out = source
            for i in 0..<31 {
                for j in 0..<8 {
                    let at = i * 8 + j
                    let mask = ~UInt8(1 << wire[j])
                    let bit = ((key[i] >> UInt8(compact[j])) & 1) << UInt8(wire[j])
                    out[at] = (out[at] & mask) | bit
                }
            }
            return [key[key.count - 1]] + out
        }
    }

    // MARK: - medusaV5 & heliosV5

    private static func randU32(_ randomFn: () -> Double) -> UInt32 {
        UInt32(truncatingIfNeeded: UInt64(floor(randomFn() * 4294967296.0)))
    }

    public static func xmxor(_ data: [UInt8], key: [UInt8]) -> [UInt8] {
        var encoded = [UInt8](repeating: 0, count: data.count)
        for i in 0..<data.count {
            let at = (i * 4) & 28
            let d0 = Int(key[at])
            let d1 = Int(key[at + 1])
            let b = Int(data[i])
            var d2 = (((b << 4) | (b >> 4)) & 255) + d0
            d2 = (~d2) ^ d1
            let d2Byte = d2 & 255
            d2 = ((d2Byte << 3) | (d2Byte >> 5)) & 255
            d2 = (d2 + d1) & 255
            d2 = (d2 ^ d0) & 255
            encoded[data.count - i - 1] = UInt8((~d2) & 255)
        }
        let n = encoded.count
        let last = Int(encoded[n - 1] ^ encoded[n - 2])
        let first = Int(encoded[0])
        encoded[0] = UInt8(((~last) + first) & 255)
        encoded[1] = UInt8(((Int(encoded[0]) ^ Int(encoded[n - 1]) ^ 254) + Int(encoded[1])) & 255)
        let e1 = Int(encoded[1])
        let e1Rot = ((e1 << 3) | (e1 >> 5)) & 255
        encoded[2] = UInt8((Int(encoded[2]) + ((last - first) ^ e1Rot ^ 2)) & 255)
        if n > 4 {
            for i in 0..<(n - 4) {
                let e2 = Int(encoded[i + 2])
                let e2Rot = ((e2 << 3) | (e2 >> 5)) & 255
                let temp = e2Rot ^ Int(encoded[i + 1]) ^ (i + 3)
                encoded[i + 3] = UInt8(((~temp) + Int(encoded[i + 3])) & 255)
            }
        }
        encoded[n - 1] ^= encoded[n - 2]
        var sum = 0
        for i in 0..<(n - 1) {
            sum += Int(encoded[i + 1])
        }
        encoded[0] = UInt8(((Int(encoded[0]) ^ Int(encoded[1])) + sum) & 255)
        return encoded
    }

    public static func keyHash(signKey: [UInt8], random: UInt32) -> (hash: [UInt8], seed: [UInt8]) {
        let hash = SM3.hash(signKey + CryptoPrimitives.writeUInt32LE(random) + signKey)
        let d1 = (random >> 16) & 255
        let d2 = ~(((d1 << 11) | (random >> 24)) ^ (d1 >> 5) ^ d1)
        return (hash, CryptoPrimitives.writeUInt32LE(d2))
    }

    public static func formatDeviceToken(_ processNonce: String) -> String {
        if processNonce.count == 25 && processNonce.hasPrefix("A") {
            return processNonce
        }
        let padded = processNonce + "AAAAAAAAAAAAAAAAAAAAAAAA"
        return "A" + String(padded.prefix(24))
    }

    public static func medusaV5(
        queryString: String,
        body: Data?,
        ts: UInt32,
        values: [String: String],
        options: V5SignOptions = V5SignOptions()
    ) throws -> String {
        let nowMs = options.now ?? Int64(Date().timeIntervalSince1970 * 1000)
        let query = SM3.hash(Array(queryString.utf8))
        let digest = body != nil ? CryptoPrimitives.md5(body!) : [UInt8](repeating: 0, count: 16)
        let f13 = try hashF13V5(query: query, body: digest, ts: ts)
        let flags = [UInt8](repeating: 0, count: 8)

        let version = values["version_name"] ?? ""
        let brand = (values["device_brand"]?.isEmpty == false) ? values["device_brand"]! : "HONOR"
        let type = values["device_type"] ?? ""
        let deviceId = values["device_id"] ?? ""
        let osVersion = values["os_version"] ?? ""
        let channel = values["channel"] ?? ""
        let deviceToken = formatDeviceToken(options.nonce)

        let envLaunch = Int64(floor(options.random() * 21.0)) + 100
        let envPid = Int64(floor(options.random() * 2000.0)) + 10001

        let deviceInfo = ProtobufWire.encodeV5([
            (1, .sint(1)), (2, .sint(2)), (3, .string("8662")), (4, .string(deviceId)),
            (5, .string(deviceToken)), (6, .string("!noperm!")),
            (7, .sint(-888888)), (8, .sint(-888888)), (9, .sint(3)), (10, .sint(-888888)),
            (11, .string("!notset!")), (12, .string("Asia/Shanghai,8")), (13, .string("zh_CN")), (14, .sint(4)),
            (16, .float(0)), (17, .float(0)), (18, .float(0)), (19, .float(0)), (20, .float(0)), (21, .float(0)),
            (22, .string(osVersion)), (23, .sint(41)), (24, .sint(36)),
            (25, .sint(options.started)), (26, .sint(options.started)), (27, .sint(options.started)), (28, .sint(nowMs)),
            (29, .sint(-1)), (30, .string(type)), (31, .string(brand)), (32, .string(type)), (33, .string(type)),
            (34, .string(brand)), (35, .string(brand)), (36, .string(brand)), (38, .sint(31)),
        ])

        let sub13 = ProtobufWire.encodeV5([
            (1, .sint(Int64(ts))), (2, .sint(-2)), (4, .sint(200)),
        ])
        let env = ProtobufWire.encodeV5([
            (1, .sint(envLaunch)), (2, .sint(247235599)), (3, .sint(247235596)),
            (5, .sint(7)), (6, .string("v04.10.03.04-bugfix")), (7, .sint(envPid)),
            (8, .string(channel)), (12, .message(deviceInfo)),
            (13, .message(sub13)), (14, .string(version)),
        ])

        let sub15 = ProtobufWire.encodeV5([
            (1, .sint(305)), (2, .sint(4)), (3, .sint(694367)), (5, .sint(1621072674)),
        ])
        let msgRand = randU32(options.random)
        let message = ProtobufWire.encodeV5([
            (1, .bytes(v5Magic)), (2, .sint(5)), (3, .sint(Int64(msgRand))), (4, .string("8662")),
            (5, .string(deviceId)), (6, .string(v5License)), (7, .string(version)), (8, .string("v04.10.03-ml-android")),
            (9, .sint(0x040a0300)), (10, .bytes(flags)), (12, .sint(Int64(ts))), (13, .bytes(f13)),
            (14, .bytes(Array(query.prefix(6)))),
            (15, .message(sub15)),
            (16, .string(deviceToken)),
            (17, .sint(Int64(ts))), (20, .string("none")), (21, .sint(v5Field21)), (23, .message(env)),
            (24, .string("{\"cmr\":16777216,\"cmr2\":16777216,\"un_h\":11,\"vpn\":0,\"kd\":0,\"dyn\":\"\",\"do\":1,\"tk\":true}")),
        ])

        let nonce = randU32(options.random)
        let (hash, seed) = keyHash(signKey: v5SignKey, random: nonce)
        var transformed = Array((flags + xmxor(message, key: hash)).reversed())
        for i in 0..<transformed.count {
            transformed[i] ^= seed[(~i) & 3]
        }
        let check: UInt32 = 0x18000001
            | (UInt32(query[0] & 63) << 14)
            | (UInt32(f13[0] & 63) << 8)
        let packedRand = randU32(options.random)
        let packed = [UInt8(0xca)]
            + CryptoPrimitives.writeUInt32LE(packedRand)
            + CryptoPrimitives.writeUInt32LE(check)
            + transformed
            + [UInt8(truncatingIfNeeded: nonce >> 16), UInt8(truncatingIfNeeded: nonce >> 24)]

        let aesKey = CryptoPrimitives.md5(Array(v5SignKey[0..<16]))
        let aesIv = CryptoPrimitives.md5(Array(v5SignKey[16..<32]))
        let encrypted = try AesV3V5(key: aesKey, khronos: ts).encrypt(source: packed, iv: aesIv)

        var prefix = CryptoPrimitives.writeUInt32LE(5) + v5Magic
        let tsBytes = CryptoPrimitives.writeUInt32LE(ts)
        for i in 0..<prefix.count {
            prefix[i] ^= tsBytes[i & 3]
        }
        let finalBytes = prefix
            + [UInt8(truncatingIfNeeded: nonce), UInt8(truncatingIfNeeded: nonce >> 8), 0, 1]
            + encrypted
        return Data(finalBytes).base64EncodedString()
    }

    public static func heliosV5(ts: UInt32, options: V5SignOptions = V5SignOptions()) -> String {
        let randomValue = randU32(options.random)
        let digestHex = CryptoPrimitives.md5Hex(
            CryptoPrimitives.writeUInt32LE(randomValue) + Array("8662".utf8),
            uppercase: false
        )
        let ascii = Array(digestHex.utf8)
        var words: [UInt64] = (0..<4).map { CryptoPrimitives.readUInt64LE(ascii, at: $0 * 8) }
        var table: [UInt64] = [words[0]]
        var b0 = words[0]
        var b8 = words[1]
        words.removeFirst(2)
        for i in 0..<34 {
            var x8 = CryptoPrimitives.ror64(b8, 8) &+ b0
            x8 ^= UInt64(i)
            words.append(x8)
            x8 ^= CryptoPrimitives.ror64(b0, 61)
            table.append(x8)
            b0 = x8
            b8 = words.removeFirst()
        }
        let text = Array("\(ts)-\(v5License)-8662".utf8)
        let padded = CryptoPrimitives.pkcs7Pad(text, blockSize: 16)
        var output = CryptoPrimitives.writeUInt32LE(randomValue)
        var at = 0
        while at < padded.count {
            var a = CryptoPrimitives.readUInt64LE(padded, at: at)
            var b = CryptoPrimitives.readUInt64LE(padded, at: at + 8)
            for i in 0..<34 {
                b = table[i] ^ (a &+ CryptoPrimitives.ror64(b, 8))
                a = b ^ CryptoPrimitives.ror64(a, 61)
            }
            output.append(contentsOf: CryptoPrimitives.writeUInt64LE(a))
            output.append(contentsOf: CryptoPrimitives.writeUInt64LE(b))
            at += 16
        }
        return Data(output).base64EncodedString()
    }

    public static func encodeValues(_ pairs: [(String, String)]) -> String {
        CryptoPrimitives.urlEncodeOrderedPairs(pairs, quotePlus: false)
    }

    /// Signs a v5 playback request with explicit key ordering (preserving JS object key order).
    public static func signPlaybackV5(
        base: String,
        orderedValues: [(String, String)],
        body: Data?,
        now: Int64 = Int64(Date().timeIntervalSince1970 * 1000),
        options: V5SignOptions = V5SignOptions()
    ) throws -> SignedPlaybackRequest {
        let ts = UInt32(truncatingIfNeeded: now / 1000)
        let bodyDigest = body != nil ? CryptoPrimitives.md5(body!) : [UInt8](repeating: 0, count: 16)
        let rticketIdx = orderedValues.firstIndex { $0.0 == "_rticket" }
        let encodedEntries = orderedValues.map {
            "\(CryptoPrimitives.urlEncodeComponentPython($0.0))=\(CryptoPrimitives.urlEncodeComponentPython($0.1))"
        }
        let prefix: String
        let suffix: String
        if let idx = rticketIdx {
            prefix = idx > 0 ? "\(encodedEntries[0..<idx].joined(separator: "&"))&_rticket=" : "_rticket="
            suffix = idx + 1 < encodedEntries.count
                ? "&\(encodedEntries[(idx + 1)...].joined(separator: "&"))"
                : ""
        } else {
            prefix = encodedEntries.isEmpty ? "_rticket=" : "\(encodedEntries.joined(separator: "&"))&_rticket="
            suffix = ""
        }

        var valuesDict: [String: String] = [:]
        for (k, v) in orderedValues { valuesDict[k] = v }

        for offset in 0..<1024 {
            let ticket = now + Int64(offset)
            let query = "\(prefix)\(ticket)\(suffix)"
            if branchV5(queryString: query, body: body, ts: ts, precomputedBodyDigest: bodyDigest) != 0 {
                continue
            }
            var nextValues = valuesDict
            nextValues["_rticket"] = String(ticket)
            var opts = options
            if opts.now == nil { opts.now = now }
            let url = "\(base)?\(query)"
            var headers: [String: String] = [
                "x-khronos": String(ts),
                "x-helios": heliosV5(ts: ts, options: opts),
                "x-medusa": try medusaV5(queryString: query, body: body, ts: ts, values: nextValues, options: opts),
            ]
            if let body, !body.isEmpty {
                headers["Content-Type"] = "application/json; charset=utf-8"
                headers["x-ss-stub"] = CryptoPrimitives.hexString(bodyDigest, uppercase: true)
            }
            return SignedPlaybackRequest(url: url, headers: headers)
        }
        throw V5SignError.cannotSignPlayback
    }
}
