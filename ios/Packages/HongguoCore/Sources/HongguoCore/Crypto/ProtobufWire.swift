// SPDX-License-Identifier: GPL-3.0-only
// Minimal wire-level ProtoBuf encoders matching argus.js, v5-sign.js, app-source.js, and danmaku-sign.js.

import Foundation

public enum ProtobufWire {
    /// Unsigned 64-bit varint (matching v5-sign.js varint / danmaku-sign.js uvarint).
    public static func uvarint(_ value: UInt64) -> [UInt8] {
        var n = value
        var out: [UInt8] = []
        while n >= 0x80 {
            out.append(UInt8((n & 0x7F) | 0x80))
            n >>= 7
        }
        out.append(UInt8(n))
        return out
    }

    /// 32-bit truncated unsigned varint (matching argus.js ProtoBuf.writeVarint: BigInt.asUintN(32, v)).
    public static func varint32(_ value: UInt64) -> [UInt8] {
        uvarint(UInt64(UInt32(truncatingIfNeeded: value)))
    }

    /// Protobuf zigzag encoding for signed 64-bit integers.
    public static func zigzag(_ value: Int64) -> UInt64 {
        if value < 0 {
            // (-n) * 2 - 1 without Int64.min overflow
            return UInt64(bitPattern: ~value) &* 2 &+ 1
        } else {
            return UInt64(value) &* 2
        }
    }

    public enum FieldValue {
        case string(String)
        case bytes([UInt8])
        case message([UInt8])
        case sint(Int64)
        case uint(UInt64)
        case float(Float)
    }

    /// Encodes fields identically to v5-sign.js / app-source.js `proto(...)`.
    public static func encodeV5(_ fields: [(Int, FieldValue?)]) -> [UInt8] {
        var out: [UInt8] = []
        for (tag, optValue) in fields {
            guard let value = optValue else { continue }
            switch value {
            case .string(let s):
                if s.isEmpty { continue }
                let body = Array(s.utf8)
                out.append(contentsOf: uvarint((UInt64(tag) << 3) | 2))
                out.append(contentsOf: uvarint(UInt64(body.count)))
                out.append(contentsOf: body)
            case .bytes(let b), .message(let b):
                out.append(contentsOf: uvarint((UInt64(tag) << 3) | 2))
                out.append(contentsOf: uvarint(UInt64(b.count)))
                out.append(contentsOf: b)
            case .float(let f):
                out.append(contentsOf: uvarint((UInt64(tag) << 3) | 5))
                out.append(contentsOf: CryptoPrimitives.writeUInt32LE(f.bitPattern))
            case .sint(let v):
                out.append(contentsOf: uvarint(UInt64(tag) << 3))
                out.append(contentsOf: uvarint(zigzag(v)))
            case .uint(let v):
                out.append(contentsOf: uvarint(UInt64(tag) << 3))
                out.append(contentsOf: uvarint(v))
            }
        }
        return out
    }
}

/// 32-bit varint ProtoBuf bean writer matching argus.js `class ProtoBuf`.
public final class ArgusProtoBuf {
    private enum Entry {
        case varint(tag: Int, value: UInt64)
        case blob(tag: Int, data: [UInt8])
    }

    private var entries: [Entry] = []

    public init() {}

    @discardableResult
    public func putVarint(_ tag: Int, _ value: UInt64) -> ArgusProtoBuf {
        entries.append(.varint(tag: tag, value: value))
        return self
    }

    @discardableResult
    public func putUtf8(_ tag: Int, _ string: String) -> ArgusProtoBuf {
        entries.append(.blob(tag: tag, data: Array(string.utf8)))
        return self
    }

    @discardableResult
    public func putBytes(_ tag: Int, _ bytes: [UInt8]) -> ArgusProtoBuf {
        entries.append(.blob(tag: tag, data: bytes))
        return self
    }

    @discardableResult
    public func putProtobuf(_ tag: Int, _ nested: ArgusProtoBuf) -> ArgusProtoBuf {
        entries.append(.blob(tag: tag, data: nested.toBytes()))
        return self
    }

    public func toBytes() -> [UInt8] {
        var out: [UInt8] = []
        for entry in entries {
            switch entry {
            case .varint(let tag, let value):
                out.append(contentsOf: ProtobufWire.varint32((UInt64(tag) << 3) | 0))
                out.append(contentsOf: ProtobufWire.varint32(value))
            case .blob(let tag, let data):
                out.append(contentsOf: ProtobufWire.varint32((UInt64(tag) << 3) | 2))
                out.append(contentsOf: ProtobufWire.varint32(UInt64(data.count)))
                out.append(contentsOf: data)
            }
        }
        return out
    }
}
