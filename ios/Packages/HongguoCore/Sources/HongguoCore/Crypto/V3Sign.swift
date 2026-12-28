// SPDX-License-Identifier: GPL-3.0-only
// Exact Swift port of v3 metadata/search signing from src/server/native/app-source.js
// (branchOf, hashF13, xGorgon, AesV3, buildMedusa, helios).

import Foundation

public enum V3Signer {
    private static let branch2SV: [UInt32] = [
        0xa7aefe20, 0x7149f1d6, 0x47e4ca07, 0xe9b58f67, 0x93b924de, 0xc614d0f5, 0x38afe0ef, 0xb2bbad73,
        0xe24444c3, 0x9d3aec9b, 0xdf7b37e4, 0xd8b16d40, 0xf8ac31b8, 0x76b9a90b, 0x31d833ee, 0x953fce64,
        0x353595a4, 0x4609c13b, 0x36925008, 0x8c6d0925, 0x5df5c177, 0x1cfbf52b, 0x8a4fa7f0, 0x114ca35e,
        0x8193f984, 0x7a7a8733, 0x316ab4d5, 0x3c20cfc9, 0xa6d84453, 0x3a18500c, 0x798ec47a, 0x97a76b28,
        0x66c4ff96, 0x51716443, 0x0dd2fc3b, 0xb5696da7, 0xbbeb3ac5, 0x5c53d204, 0xd32608ce, 0x7279b9ec,
        0xf4188ecf, 0xf7d793db, 0x332cc491, 0xab76ae15, 0x9bebe727, 0x18a01384, 0x5be9f8a7, 0x5f90a754,
        0x39b663c0, 0x36673c83, 0x7c92f514, 0x9d7d94d7, 0xe2e8d9aa, 0x5f7e9ea9, 0x7abd4551, 0x569e05da,
        0x40a25632, 0x3df5a9a5, 0xbab37d80, 0x454286dc, 0x3f5d4e78, 0x03d7b75d, 0xb1fe4af7, 0xa5ab26a3,
    ]

    private static let branch2Orders: [UInt8] = CryptoPrimitives.fromHex(
        "0f0704000908030a060b050d0e010c020f05080c0009020103070e060b0a0d04060500070c000a04080f010b0d09020e060b02050403080101070a000d0c090e" +
        "0d070e0f0b0208030c0509010004060a0d0902060f0b0a040807000c0503010e0c090f07060f030e020d0405010b0a000c050a090e0802040407030f01060b00" +
        "0b0f0408020a0700090d06010e03050c0b060a0508020c03070f0e090d0001040906080f050800040a0b030d01020c0e090d0c0604070a03030f00080105020e" +
        "01000d0f090a0b0e0402080703060c0501080a0c0f0905060b000304020e070d04080f000c0f0e0d0a01060207090503040205080d0b0a0606000e0f070c0903" +
        "0a08040f000b01060d0c0709030e05020a070b050f00020e0108030d0c0609040d070f08050f06040b0a0e0c090002030d0c020704010b0e0e08060f09050003"
    )!

    private static let v3SBox: [UInt8] = Array(
        Data(base64Encoded:
            "+n0Ia5xZs0sEXznQOEqRmQBnpiCf9U2Ccybu3xhmgzOAAxn72f6uqqmwUsYL83klTni0NqxdGieeiNu9PGPsSRXBMB/cuFbUbM3KCUPINaPvHvSW0vwOcnuUhNHqRVpiAj/TEoE0K91+5ijypUYTATsh9mE3KSoN7Yyvv51cuyR2D3XkU4nhmI2xmmVwT1RMWKtub4sjxAcRDLrPoKSO2AU9FLLadMPX577Wf95IFj6FkKFVt3dCIsmGUC4X+WQxLJvxbRxEaOPpqJOXyzJX6+Vxaq3AzMfF/WAdoi1Hp+JRaV56zgpBtpWP97mH4DoGEIq1+FvV8LyS/3wvwugbQOwb2r26mJEMsiuDQTRn+wrYdrVGBVlhI3WQhyrjUBVMrLF5667llUcEaPCGPVGLD8qO5LlO8hKCvA7V9+8oJc9bXelqVQLhM76T5/WtnT45JKji+hdX0HoNCDDWuKON/QeaxB5uImSX0h2wv0VmP2zd2yeApxHcpsVS+MC2yFwAc2B7oBkTqsk1SEvTpM2fmfMQREBUfin0Bh+iq6EvPPavhWI2IX9e3yAas7Tm/3KEj2UmlFp36kN4x0rMLBRrxuh0U/zUHM4xcAMYjJY4MonxOl/X+alpt2M3WMI7w3HLnpIBigtNiJu7T21v4P6lSd5WFgntnMEt7oF92XzRLkJbTcGmXepE/UVOG6E/0YnhfS+q26utWcuxzpooyeD2cDlK1/8w9d28VzsRjbLuALbmGlp8+d7EzS6Au7lMpZ+ECMZvQmzwJ+eLOpxR+2chdUExp8ogQyq3v9l68rX4jCwjg0+PYKAEEzcU4wHFY2ZcdIHfWL1okD3SszT0GZMyKdZJrg1L2AeerB4tC0C4crp2EHGo5FYdSP7lwkeR2ocmnR+Ia8CYviUJlzOjhRZef9xuVOn3qcjow3fQgivsAmKKkg4+sA8F8/GWeDiGNhg8JM8KtFPMYWWkx5TVFX5t73kiNRJqjlIGVXtGZFCV4gzt0xcDopuZ6xz8r9Rzafpf9ywev8jh8592gHFIqpStZPuJxmDDMrNN0uBE3V+oscdoIzTJbRJ/t+sVvqnReJOgDJKk10fjisJwqyZBmnmn2BSFj8BvVtCMEbkuPOKdzw7eA11GPs04Qw8zWtkaZWwiO/wwpojqN6K0jY5RnNZA7vn4hPSul+nKCkVnVwQvg1zVxcSCtqORmB9KrJaBbssbCQivGJVJfVTt+hYxOtq4ZvWl8f4QAQZ0zGPffCgl9s6yT4vlvIdpu4YhBwA25wtQWZsc6GJYGWHyvSdeuh3mmUI9DSq13Fsp8C1MU3tqc04/df9LoTUXVXI5INOw/e8C7Hd+5CvbkMEFnnrUUmskEw=="
        )!
    )

    private static let v3SignKey: [UInt8] = CryptoPrimitives.fromHex(
        "8ebdfa3806ecc5cee79423e6029ed82540bc2218bb7eaef71cb691f7aa8aa2f5"
    )!
    private static let v3AesKey: [UInt8] = CryptoPrimitives.fromHex("f1593376766ea98d34f31b057a9d5be4")!
    private static let v3AesIV: [UInt8] = CryptoPrimitives.fromHex("1fe109a4125283f418de9e051a969e12")!
    private static let v3Magic: [UInt8] = CryptoPrimitives.fromHex("f7e85ffad7d7dc3bd62ac87057cf6118")!
    private static let v3Flags: [UInt8] = CryptoPrimitives.fromHex("4001000000000000")!
    private static let v3VersionPrefix: [UInt8] = CryptoPrimitives.fromHex("03000000f7e85ffad7d7dc3bd62ac87057cf6118")!

    private static func xorBytes(_ a: [UInt8], _ b: [UInt8]) -> [UInt8] {
        var out = a
        for i in 0..<out.count {
            out[i] ^= b[i % b.count]
        }
        return out
    }

    private static func bxor(_ a: [UInt8], _ b: [UInt8]) -> [UInt8] {
        let n = min(a.count, b.count)
        var out = [UInt8](repeating: 0, count: n)
        for i in 0..<n { out[i] = a[i] ^ b[i] }
        return out
    }

    public static func branchOf(
        queryString: String,
        body: Data?,
        khronos: UInt32,
        precomputedBodyMd5: [UInt8]? = nil
    ) -> Int {
        let bodyMd5 = precomputedBodyMd5 ?? (body != nil ? CryptoPrimitives.md5(body!) : [UInt8](repeating: 0, count: 16))
        let q = SM3.hash(Array(queryString.utf8))
        let iv = V5Signer.ivOf(query: q, body: bodyMd5, ts: khronos)
        let low = Int(iv & 15)
        return low - (((low * 171) >> 9) * 3)
    }

    private static func md5V3Step(_ kind: Int, _ a: UInt32, _ b: UInt32, _ c: UInt32, _ d: UInt32, _ m: UInt32, _ shift: Int, _ constant: UInt32) -> UInt32 {
        let f: UInt32
        switch kind {
        case 0: f = (b & c) | ((~b) & d)
        case 1: f = (b & d) | (c & (~d))
        case 2: f = b ^ c ^ d
        default: f = c ^ (b | (~d))
        }
        return b &+ CryptoPrimitives.rol32(a &+ f &+ m &+ constant, shift)
    }

    private static func md5SumV3(message: [UInt8], countV2: UInt32, orders: [UInt8], countV1: Int) -> [UInt8] {
        let sv = branch2SV.map { CryptoPrimitives.ror32($0, countV1) }
        let start: [UInt32] = [
            CryptoPrimitives.ror32(0x79e0f2fb, Int(countV2)),
            CryptoPrimitives.ror32(0xc8b52570, Int(countV2)),
            CryptoPrimitives.ror32(0xebc2f8cd, Int(countV2)),
            CryptoPrimitives.ror32(0x7c104d93, Int(countV2)),
        ]
        let endCount = Int((countV2 &+ 6) & 255)
        let end: [UInt32] = [
            CryptoPrimitives.ror32(0x19be4866, endCount),
            CryptoPrimitives.ror32(0xe85986b4, endCount),
            CryptoPrimitives.ror32(0xe19b326e, endCount),
            CryptoPrimitives.ror32(0x71d1d7d4, endCount),
        ]
        var m: [UInt32] = []
        m.reserveCapacity(16)
        for i in 0..<16 { m.append(CryptoPrimitives.readUInt32LE(message, at: i * 4)) }
        var a = start[0], b = start[1], c = start[2], d = start[3]

        func run(_ kind: Int, _ shifts: [Int], _ offset: Int) {
            for i in 0..<16 {
                let phase = i & 3
                let ord = Int(orders[offset + i])
                switch phase {
                case 0: a = md5V3Step(kind, a, b, c, d, m[ord], shifts[i], sv[offset + i])
                case 1: d = md5V3Step(kind, d, a, b, c, m[ord], shifts[i], sv[offset + i])
                case 2: c = md5V3Step(kind, c, d, a, b, m[ord], shifts[i], sv[offset + i])
                default: b = md5V3Step(kind, b, c, d, a, m[ord], shifts[i], sv[offset + i])
                }
            }
        }
        run(0, [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22], 0)
        run(1, [5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20], 16)
        run(2, [4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23], 32)
        run(3, [6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21], 48)

        let ret = CryptoPrimitives.writeUInt32LE((start[0] &+ a) ^ end[0])
            + CryptoPrimitives.writeUInt32LE((start[1] &+ b) ^ end[1])
            + CryptoPrimitives.writeUInt32LE((start[2] &+ c) ^ end[2])
            + CryptoPrimitives.writeUInt32LE((start[3] &+ d) ^ end[3])
        return ret + CryptoPrimitives.writeUInt32LE(V5Signer.sumMd5(ret))
    }

    private static func branch2F13(iv: UInt32, querySm3: [UInt8], bodyMd5: [UInt8], tsBytes: [UInt8], khronos: UInt32) -> [UInt8] {
        let v = (iv & 13) &* 86
        let ivV0 = Int(((v >> 15) & 255) &+ ((v >> 8) & 255))
        let n1List: [UInt32] = [0x8980f29b, 0xeb549c7f, 0xb08726db, 0xd40cb5e6, 0xe8f559e4]
        let n1 = n1List[ivV0]
        let countV1 = Int((n1 &+ khronos &+ 1) & 255)
        let countV2 = n1 &+ khronos
        let shift = Int((countV2 &+ 5) & 7)
        let seed: [UInt32] = [0x84, 0x96, 0x77, 0x9d, 0xd4, 0x15, 0x0b, 0xf8]
        let pad = seed.map { UInt8(truncatingIfNeeded: ($0 | ($0 << 8)) >> UInt32(shift)) }
        let input = querySm3 + bodyMd5 + tsBytes + pad + [0xa0, 0x01, 0x00, 0x00]
        let orderSlice = Array(branch2Orders[(ivV0 << 6)..<((ivV0 + 1) << 6)])
        return md5SumV3(message: input, countV2: countV2, orders: orderSlice, countV1: countV1)
    }

    public static func hashF13(querySm3: [UInt8], bodyMd5: [UInt8], tsBytes: [UInt8], khronos: UInt32) -> [UInt8] {
        let iv = V5Signer.getIv(V5Signer.getIv(V5Signer.getIv(0x20230928, querySm3), bodyMd5), tsBytes)
        let low = Int(iv & 15)
        let ivV0 = (low * 171) >> 9
        let branch = low - ivV0 * 3
        if branch == 2 {
            return branch2F13(iv: iv, querySm3: querySm3, bodyMd5: bodyMd5, tsBytes: tsBytes, khronos: khronos)
        }
        if branch != 0 {
            let combined = querySm3 + bodyMd5
            return Array(querySm3[0..<16]) + bodyMd5 + CryptoPrimitives.writeUInt32LE(V5Signer.sumMd5(combined))
        }

        let ivV1List: [UInt32] = [0xc4a78580, 0xb3c0fd39, 0xc58c5686, 0xc9aa3ba7, 0xf5a7adf2, 0x963c2ed1]
        let ivV1 = ivV1List[ivV0]
        let countV1 = Int((ivV1 &+ khronos &+ 1) & 255)
        let countV2 = ivV1 &+ khronos
        let tt = V5Signer.hashTable.map { CryptoPrimitives.ror32($0, countV1) }
        let n0 = Int((countV2 &+ 2) & 7)
        let seed: [UInt32] = [0xfa, 0x45, 0x61, 0xd7]
        let pad = seed.map { UInt8(truncatingIfNeeded: ($0 | ($0 << 8)) >> UInt32(n0)) }
        let data = querySm3 + bodyMd5 + tsBytes + pad + CryptoPrimitives.fromHex("00000000000001a0")!

        var di: [UInt32] = []
        di.reserveCapacity(data.count / 4 + 112)
        var off = 0
        while off < data.count {
            di.append(CryptoPrimitives.readUInt32BE(data, at: off))
            off += 4
        }
        var di0 = di[0]
        for i in 0..<112 {
            let di1 = di[i + 1]
            let di14 = di[i + 14]
            let r1 = CryptoPrimitives.rol32(di1, 14) ^ CryptoPrimitives.rol32(di1, 25) ^ (di1 >> 3)
            let r2 = CryptoPrimitives.rol32(di14, 13) ^ CryptoPrimitives.rol32(di14, 15) ^ (di14 >> 10)
            di.append(di0 &+ di[i + 9] &+ r1 &+ r2)
            di0 = di1
        }
        let initRaw: [UInt32] = [0x7aba4fc8, 0x67166507, 0x6403fa00, 0x340f512f, 984304912, 3005047866, 2874125293, 2152413264]
        let initial = initRaw.map { CryptoPrimitives.ror32($0, Int(countV2 & 31)) }
        let chosenTable = [
            [101, 5, 7, 6, 3, 2, 1, 0, 5, 4, 3],
            [96, 0, 6, 7, 5, 3, 2, 1, 5, 4, 4],
            [96, 7, 6, 2, 1, 4, 0, 5, 4, 3, 5],
            [99, 3, 6, 2, 4, 5, 1, 0, 0, 7, 6],
            [96, 0, 5, 6, 7, 3, 1, 2, 5, 4, 4],
            [100, 2, 0, 3, 5, 4, 6, 7, 2, 1, 5],
        ]
        let chosen = chosenTable[ivV0]
        var d = initial
        for i in 0..<chosen[0] {
            let base = ivV1 &+ UInt32(i)
            let n0v = di[Int(base & 127)]
            let n1 = ((d[chosen[3]] ^ d[chosen[4]]) & d[chosen[1]]) ^ d[chosen[3]]
            let n2 = CryptoPrimitives.rol32(d[chosen[1]], 26) ^ CryptoPrimitives.rol32(d[chosen[1]], 21) ^ CryptoPrimitives.rol32(d[chosen[1]], 7)
            let n4 = n0v &+ n1 &+ n2 &+ tt[Int(base & 63)] &+ d[chosen[5]]
            let n5 = CryptoPrimitives.rol32(d[chosen[2]], 30) ^ CryptoPrimitives.rol32(d[chosen[2]], 19) ^ CryptoPrimitives.rol32(d[chosen[2]], 10)
            let n6 = (d[chosen[2]] & d[chosen[6]]) | ((d[chosen[2]] | d[chosen[6]]) & d[chosen[7]])
            let n7 = n5 &+ n6
            let old = d[chosen[9]]
            let popped = d.removeLast()
            d.insert(popped, at: 0)
            d[chosen[10]] = n7 &+ n4
            d[chosen[8]] = old &+ n4
        }
        var ret = [UInt8](repeating: 0, count: 32)
        for i in 0..<8 {
            ret.replaceSubrange((i * 4)..<(i * 4 + 4), with: CryptoPrimitives.writeUInt32BE(d[i] &+ initial[i]))
        }
        let folded = bxor(Array(ret[0..<16]), Array(ret[16..<32]))
        return folded + CryptoPrimitives.writeUInt32LE(V5Signer.sumMd5(folded))
    }

    private static func reverseBits(_ value: UInt8) -> UInt8 {
        DanmakuSigner.reverse8(value)
    }

    private static func rc4Gorgon(_ data: [UInt8], key: [UInt8]) -> [UInt8] {
        var s = [UInt8](0...255)
        var j = 0
        for i in 0..<256 {
            j = (j + Int(s[i]) + Int(key[i % key.count])) & 255
            s[i] = s[j]
        }
        var i = 0
        j = 0
        var out = [UInt8](repeating: 0, count: data.count)
        for idx in 0..<data.count {
            i = (i + 1) & 255
            let x = Int(s[i])
            j = (j + x) & 255
            let y = s[j]
            s[i] = y
            out[idx] = data[idx] ^ s[(Int(y) + Int(y)) & 255]
        }
        return out
    }

    public static func xGorgon(query: String, body: Data?, timestamp: UInt32, random: UInt16) -> String {
        let sdk = CryptoPrimitives.writeUInt32LE(67503104)
        let qMd5 = Array(CryptoPrimitives.md5(Array(query.utf8)).prefix(4))
        let bMd5: [UInt8] = body != nil ? Array(CryptoPrimitives.md5(body!).prefix(4)) : [0, 0, 0, 0]
        let input = qMd5 + bMd5 + [0, 0, 0, 0] + sdk + CryptoPrimitives.writeUInt32BE(timestamp)
        let key: [UInt8] = [
            0x4a, 0x40, 0x16, UInt8(truncatingIfNeeded: random >> 8),
            0x47, 0x6c, 0x01, UInt8(truncatingIfNeeded: random),
        ]
        var out = rc4Gorgon(input, key: key)
        for i in 0..<out.count {
            let v = ((out[i] >> 4) | (out[i] << 4))
            let next = i + 1 < out.count ? out[i + 1] : out[0]
            out[i] = ~(reverseBits(next ^ v) ^ 20)
        }
        let header: [UInt8] = [
            0x84, 0x04,
            UInt8(truncatingIfNeeded: random),
            UInt8(truncatingIfNeeded: random >> 8),
            0x40, 0x01,
        ]
        return CryptoPrimitives.hexString(header + out, uppercase: false)
    }

    private struct AesV3 {
        private let box: [UInt8]
        private let con2: [Int]
        private let order: [Int]
        private let keys: [[UInt8]]

        init(key: [UInt8], khronos: UInt32) {
            let wordSize = Int(khronos & 3)
            self.box = Array(V3Signer.v3SBox[(wordSize * 256)..<((wordSize + 1) * 256)])
            let con2s = [[1, 0, 2, 3], [2, 0, 3, 1], [0, 1, 3, 2], [1, 0, 2, 3]]
            self.con2 = con2s[wordSize]
            let orders = [
                [0, 9, 14, 11, 4, 13, 2, 7, 8, 1, 6, 15, 12, 5, 10, 3],
                [0, 9, 14, 15, 4, 13, 2, 7, 8, 1, 6, 3, 12, 5, 10, 11],
                [0, 9, 14, 7, 4, 13, 2, 11, 8, 1, 6, 3, 12, 5, 10, 15],
                [0, 9, 14, 11, 4, 13, 2, 7, 8, 1, 6, 15, 12, 5, 10, 3],
            ]
            self.order = orders[wordSize]
            let inits: [UInt32] = [0xca025ddc, 0x823dc546, 0xc9420583, 0xc298225f]
            let initVal = inits[wordSize]
            var initial = [UInt8](repeating: 0, count: 16)
            let initBytes = CryptoPrimitives.writeUInt32LE(initVal)
            for i in 0..<4 { initial.replaceSubrange((i * 4)..<(i * 4 + 4), with: initBytes) }
            var expanded = V3Signer.xorBytes(initial, key) + [UInt8](repeating: 0, count: 32)
            var rounds = 8
            for i in 4..<12 {
                let at = 4 * (i - 1)
                var a = expanded[at], b = expanded[at + 1], c = expanded[at + 2], d = expanded[at + 3]
                if (i & 3) == 0 {
                    let shifted = Int32(bitPattern: initVal) >> (rounds & 24)
                    let t = UInt8(truncatingIfNeeded: UInt32(bitPattern: shifted)) ^ box[Int(b)]
                    b = box[Int(c)]; c = box[Int(d)]; d = box[Int(a)]; a = t
                }
                rounds += 2
                expanded[at + 4] = a ^ expanded[at - 12]
                expanded[at + 5] = b ^ expanded[at - 11]
                expanded[at + 6] = c ^ expanded[at - 10]
                expanded[at + 7] = d ^ expanded[at - 9]
            }
            self.keys = (0..<12).map { Array(expanded[($0 * 4)..<($0 * 4 + 4)]) }
        }

        private static func aesMix(_ rows: inout [[UInt8]]) {
            @inline(__always)
            func xt(_ x: UInt8) -> UInt8 { (x << 1) ^ ((x & 128) != 0 ? 0x1b : 0) }
            for i in 0..<4 {
                let t = rows[0][i] ^ rows[1][i] ^ rows[2][i] ^ rows[3][i]
                let u = rows[0][i]
                rows[0][i] ^= t ^ xt(rows[0][i] ^ rows[1][i])
                rows[1][i] ^= t ^ xt(rows[1][i] ^ rows[2][i])
                rows[2][i] ^= t ^ xt(rows[2][i] ^ rows[3][i])
                rows[3][i] ^= t ^ xt(rows[3][i] ^ u)
            }
        }

        private func block(_ value: [UInt8]) -> [UInt8] {
            var rows = (0..<4).map { Array(value[($0 * 4)..<($0 * 4 + 4)]) }
            for i in 0..<4 { for j in 0..<4 { rows[i][j] ^= keys[i][con2[j]] } }
            for round in 1..<3 {
                for i in 0..<4 { for j in 0..<4 { rows[i][j] = box[Int(rows[i][j])] } }
                let oldSub = rows
                for i in 0..<4 { rows[i] = oldSub[con2[i]] }
                let flatBytes = rows.flatMap { $0 }
                for i in 0..<16 { rows[i / 4][i % 4] = flatBytes[order[i]] }
                if round == 1 {
                    let oldCon = rows
                    for i in 0..<4 { rows[i] = con2.map { oldCon[i][$0] } }
                    Self.aesMix(&rows)
                }
                for i in 0..<4 { for j in 0..<4 { rows[i][j] ^= keys[round * 4 + i][con2[j]] } }
            }
            for i in 0..<4 { for j in 0..<4 { rows[i][j] ^= keys[4 + i][j] } }
            return rows.flatMap { $0 }
        }

        func encrypt(data: [UInt8], iv: [UInt8]) -> [UInt8] {
            var plaintext = [UInt8](repeating: 0, count: 32)
            for i in 0..<31 {
                let at = i * 8
                let n0 = (data[at] >> 4) & 2
                let n1 = n0 | (data[at + 1] & 64)
                let n2 = n1 | ((data[at + 2] >> 2) & 1)
                let n3 = n2 | ((data[at + 3] << 3) & 128)
                let n4 = n3 | ((data[at + 4] >> 1) & 4)
                let n5 = n4 | ((data[at + 5] << 3) & 16)
                let n6 = n5 | ((data[at + 6] << 5) & 32)
                plaintext[i] = n6 | ((data[at + 7] >> 4) & 8)
            }
            plaintext[31] = 1
            let first = block(V3Signer.xorBytes(Array(plaintext[0..<16]), iv))
            let second = block(V3Signer.xorBytes(Array(plaintext[16..<32]), first))
            let key = first + second
            var out = data
            for i in 0..<31 {
                let at = i * 8
                let k = key[i]
                out[at] = (out[at] & 0xdf) | ((k << 4) & 32)
                out[at + 1] = (out[at + 1] & 0xbf) | (k & 64)
                out[at + 2] = (out[at + 2] & 0xfb) | ((k << 2) & 4)
                out[at + 3] = (out[at + 3] & 0xef) | ((k >> 3) & 16)
                out[at + 4] = (out[at + 4] & 0xf7) | ((k &+ k) & 8)
                out[at + 5] = (out[at + 5] & 0xfd) | ((k >> 3) & 2)
                out[at + 6] = (out[at + 6] & 0xfe) | ((k >> 5) & 1)
                out[at + 7] = (out[at + 7] & 0x7f) | ((k << 4) & 128)
            }
            return [key[key.count - 1]] + out
        }
    }

    public static func helios(khronos: UInt32) -> String {
        let randomValue = CryptoPrimitives.randomUInt32()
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
        let text = Array("\(khronos)-1588093228-8662".utf8)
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

    public static func buildMedusa(
        queryString: String,
        body: Data?,
        khronos: UInt32,
        deviceId: String,
        versionName: String
    ) -> String {
        let bodyMd5 = body != nil ? CryptoPrimitives.md5(body!) : [UInt8](repeating: 0, count: 16)
        let queryBytes = Array(queryString.utf8)
        let querySm3 = SM3.hash(queryBytes)
        let tsBytes = CryptoPrimitives.writeUInt32LE(khronos)
        let queryBodyTs = hashF13(querySm3: querySm3, bodyMd5: bodyMd5, tsBytes: tsBytes, khronos: khronos)

        let nested = ProtobufWire.encodeV5([
            (1, .sint(111)), (2, .sint(10)), (3, .sint(694367)), (5, .sint(586952199)),
        ])
        let procNonce = V5Signer.defaultProcessNonce
        let procStarted = V5Signer.defaultProcessStarted
        let devicePb = ProtobufWire.encodeV5([
            (1, .sint(1)), (2, .sint(2)), (3, .string("8662")), (4, .string(deviceId)),
            (5, .string(procNonce)), (6, .string("!noperm!")),
            (7, .sint(-888888)), (8, .sint(-888888)), (9, .sint(3)), (10, .sint(-888888)),
            (11, .string("!notset!")), (12, .string("Asia/Shanghai,8")), (13, .string("zh_CN")), (14, .sint(4)),
            (16, .float(0)), (17, .float(0)), (18, .float(0)), (19, .float(0)), (20, .float(0)), (21, .float(0)),
            (22, .string("16")), (23, .sint(41)), (24, .sint(36)),
            (25, .sint(procStarted)), (26, .sint(procStarted)), (27, .sint(procStarted)), (28, .sint(procStarted)),
            (29, .sint(-1)), (30, .string("25053RT47C")), (31, .string("Redmi")),
            (32, .string("25053RT47C")), (33, .string("25053RT47C")),
            (34, .string("Xiaomi")), (35, .string("Redmi")), (36, .string("Redmi")), (38, .sint(31)),
        ])

        let envLaunch = Int64.random(in: 100...120)
        let envPid = Int64.random(in: 10001...12000)
        let nowSec = Int64(Date().timeIntervalSince1970)
        let env = ProtobufWire.encodeV5([
            (1, .sint(envLaunch)), (2, .sint(146331399)), (3, .sint(146331396)),
            (5, .sint(7)), (6, .string("v04.06.04.03-bugfix")), (7, .sint(envPid)),
            (12, .message(devicePb)),
            (13, .message(ProtobufWire.encodeV5([(1, .sint(nowSec)), (2, .sint(-2)), (4, .sint(200))]))),
            (14, .string(versionName)),
        ])

        let queryHash = SM3.hash(queryBytes + bodyMd5 + Array("none".utf8))
        let msgRand = CryptoPrimitives.randomUInt32()
        let message = ProtobufWire.encodeV5([
            (1, .bytes(v3Magic)), (2, .sint(3)), (3, .sint(Int64(msgRand))), (4, .string("8662")),
            (5, .string(deviceId)), (6, .string("1588093228")), (7, .string(versionName)), (8, .string("v04.06.04-ml-android")),
            (9, .sint(67503104)), (10, .bytes(v3Flags)), (12, .sint(Int64(khronos))), (13, .bytes(queryBodyTs)),
            (14, .bytes(Array(querySm3.prefix(6)))), (15, .message(nested)), (16, .string(procNonce)),
            (17, .sint(Int64(khronos))), (19, .bytes(queryHash)), (20, .string("none")), (21, .sint(312)),
            (23, .message(env)),
            (24, .string("{\"cmr\":16777216,\"cmr2\":16777216,\"un_h\":1879194040,\"vpn\":0,\"kd\":0,\"fkd\":3672518972,\"pd\":-1872573247,\"dyn\":\"\",\"do\":0,\"tk\":true}")),
        ])

        let random = CryptoPrimitives.randomUInt32()
        let (hash, seed) = V5Signer.keyHash(signKey: v3SignKey, random: random)
        var transformed = Array((v3Flags + V5Signer.xmxor(message, key: hash)).reversed())
        for i in 0..<transformed.count {
            transformed[i] ^= seed[(~i) & 3]
        }
        let check: UInt32 = (UInt32(querySm3[0] & 63) << 14) | 0x18000001 | (UInt32(queryBodyTs[0] & 63) << 8)
        let xmRand = CryptoPrimitives.randomUInt32()
        let packed = [UInt8(0x35)]
            + CryptoPrimitives.writeUInt32LE(xmRand)
            + CryptoPrimitives.writeUInt32LE(check)
            + transformed
            + [UInt8(truncatingIfNeeded: random >> 16), UInt8(truncatingIfNeeded: random >> 24)]
        let encrypted = AesV3(key: v3AesKey, khronos: khronos).encrypt(data: packed, iv: v3AesIV)

        var prefix = [UInt8](repeating: 0, count: 20)
        var off = 0
        while off < 20 {
            let word = CryptoPrimitives.readUInt32LE(v3VersionPrefix, at: off) ^ khronos
            prefix.replaceSubrange(off..<(off + 4), with: CryptoPrimitives.writeUInt32LE(word))
            off += 4
        }
        let full = prefix
            + [UInt8(truncatingIfNeeded: random), UInt8(truncatingIfNeeded: random >> 8), 0, 1]
            + encrypted
        return Data(full).base64EncodedString()
    }
}
