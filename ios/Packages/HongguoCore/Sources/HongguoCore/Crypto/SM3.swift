// SPDX-License-Identifier: GPL-3.0-only
// SM3 (GB/T 32905) pure Swift implementation matching src/server/native/sm3.js.

import Foundation

public enum SM3 {
    public static func hash(_ input: Data) -> Data {
        Data(hash(Array(input)))
    }

    public static func hash(_ input: String) -> Data {
        Data(hash(Array(input.utf8)))
    }

    public static func hash(_ source: [UInt8]) -> [UInt8] {
        let blockCount = ((source.count + 9) + 63) / 64
        var data = [UInt8](repeating: 0, count: blockCount * 64)
        if !source.isEmpty {
            data.replaceSubrange(0..<source.count, with: source)
        }
        data[source.count] = 0x80
        let bitLen = UInt64(source.count) &* 8
        let lenOffset = data.count - 8
        for i in 0..<8 {
            data[lenOffset + i] = UInt8(truncatingIfNeeded: bitLen >> UInt64((7 - i) * 8))
        }

        var state: [UInt32] = [
            0x7380166f, 0x4914b2b9, 0x172442d7, 0xda8a0600,
            0xa96f30bc, 0x163138aa, 0xe38dee4d, 0xb0fb0e4e,
        ]
        var words = [UInt32](repeating: 0, count: 68)

        @inline(__always)
        func rotate(_ x: UInt32, _ n: Int) -> UInt32 {
            let s = UInt32(n & 31)
            if s == 0 { return x }
            return (x << s) | (x >> (32 - s))
        }

        var offset = 0
        while offset < data.count {
            for i in 0..<16 {
                let p = offset + i * 4
                words[i] = (UInt32(data[p]) << 24)
                    | (UInt32(data[p + 1]) << 16)
                    | (UInt32(data[p + 2]) << 8)
                    | UInt32(data[p + 3])
            }
            for i in 16..<68 {
                let x = words[i - 16] ^ words[i - 9] ^ rotate(words[i - 3], 15)
                words[i] = x ^ rotate(x, 15) ^ rotate(x, 23) ^ rotate(words[i - 13], 7) ^ words[i - 6]
            }

            var a = state[0]
            var b = state[1]
            var c = state[2]
            var d = state[3]
            var e = state[4]
            var f = state[5]
            var g = state[6]
            var h = state[7]

            for i in 0..<64 {
                let a12 = rotate(a, 12)
                let tConst: UInt32 = i < 16 ? 0x79cc4519 : 0x7a879d8a
                let s1 = rotate(a12 &+ e &+ rotate(tConst, i), 7)
                let s2 = s1 ^ a12
                let ff: UInt32 = i < 16 ? (a ^ b ^ c) : ((a & b) | (a & c) | (b & c))
                let gg: UInt32 = i < 16 ? (e ^ f ^ g) : ((e & f) | (~e & g))
                let t1 = ff &+ d &+ s2 &+ (words[i] ^ words[i + 4])
                let t2 = gg &+ h &+ s1 &+ words[i]
                d = c
                c = rotate(b, 9)
                b = a
                a = t1
                h = g
                g = rotate(f, 19)
                f = e
                e = t2 ^ rotate(t2, 9) ^ rotate(t2, 17)
            }

            state[0] ^= a
            state[1] ^= b
            state[2] ^= c
            state[3] ^= d
            state[4] ^= e
            state[5] ^= f
            state[6] ^= g
            state[7] ^= h
            offset += 64
        }

        var digest = [UInt8](repeating: 0, count: 32)
        for i in 0..<8 {
            let w = state[i]
            digest[i * 4] = UInt8(truncatingIfNeeded: w >> 24)
            digest[i * 4 + 1] = UInt8(truncatingIfNeeded: w >> 16)
            digest[i * 4 + 2] = UInt8(truncatingIfNeeded: w >> 8)
            digest[i * 4 + 3] = UInt8(truncatingIfNeeded: w)
        }
        return digest
    }
}
