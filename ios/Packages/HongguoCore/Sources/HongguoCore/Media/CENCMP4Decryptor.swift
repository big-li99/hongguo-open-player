// SPDX-License-Identifier: GPL-3.0-only
// Exact Swift port of CENC-AES-128-CTR MP4 container parser, rewriter, full decryptor,
// and streaming plan from src/server/native/hongguo.js and src/server/services/rangeMedia.js.

import Foundation

public enum MP4DecryptError: Error, LocalizedError, Sendable {
    case nestingExceeded
    case truncatedHeader
    case invalidBoxSize
    case truncatedBox
    case missingMoov
    case missingMoovOrMdat
    case fragmentedUnsupported
    case invalidKey
    case unsupportedAudioVersion
    case unsupportedAudioCodec
    case unknownVideoCodec
    case invalidChunkTable
    case invalidChunkOffset
    case unsupportedEncryptedLayout
    case sampleBudgetExceeded
    case invalidSampleSizes
    case invalidSampleToChunk
    case unsupportedCencLayout
    case unsupportedExternalCenc
    case sampleOutOfBounds

    public var errorDescription: String? {
        switch self {
        case .nestingExceeded: return "MP4 box nesting exceeds limit"
        case .truncatedHeader: return "Truncated MP4 box header"
        case .invalidBoxSize: return "Invalid MP4 box size"
        case .truncatedBox: return "Truncated MP4 box"
        case .missingMoov: return "no moov box found in MP4"
        case .missingMoovOrMdat: return "MP4 requires moov and mdat"
        case .fragmentedUnsupported: return "Fragmented MP4 is not supported"
        case .invalidKey: return "Invalid CENC key"
        case .unsupportedAudioVersion: return "Unsupported audio sample entry version"
        case .unsupportedAudioCodec: return "Unsupported protected audio codec"
        case .unknownVideoCodec: return "无法确定加密视频的原始编码（codec），请更换片源重试。"
        case .invalidChunkTable: return "Invalid MP4 chunk table"
        case .invalidChunkOffset: return "Invalid MP4 chunk offset"
        case .unsupportedEncryptedLayout: return "Unsupported encrypted MP4 track layout"
        case .sampleBudgetExceeded: return "MP4 sample count exceeds budget"
        case .invalidSampleSizes: return "Invalid MP4 sample sizes"
        case .invalidSampleToChunk: return "Invalid MP4 sample-to-chunk table"
        case .unsupportedCencLayout: return "Unsupported CENC encryption layout (requires full samples and 8-byte IVs)"
        case .unsupportedExternalCenc: return "Unsupported external CENC auxiliary data"
        case .sampleOutOfBounds: return "MP4 sample exceeds file bounds"
        }
    }
}

public struct MP4TopBox: Sendable, Equatable {
    public let offset: Int
    public let size: Int
    public let type: String

    public init(offset: Int, size: Int, type: String) {
        self.offset = offset
        self.size = size
        self.type = type
    }
}

public final class MP4Box {
    public let type: String
    public let offset: Int
    public let size: Int
    public let headerSize: Int
    public var children: [MP4Box]?

    public init(type: String, offset: Int, size: Int, headerSize: Int, children: [MP4Box]?) {
        self.type = type
        self.offset = offset
        self.size = size
        self.headerSize = headerSize
        self.children = children
    }

    func clone() -> MP4Box {
        MP4Box(
            type: type,
            offset: offset,
            size: size,
            headerSize: headerSize,
            children: children?.map { $0.clone() }
        )
    }
}

public struct MP4EncryptedSample: Sendable, Equatable {
    public let offset: Int
    public let size: Int
    public let iv: [UInt8] // 8-byte nonce

    public init(offset: Int, size: Int, iv: [UInt8]) {
        self.offset = offset
        self.size = size
        self.iv = iv
    }
}

public struct MP4StreamingSegment: Sendable, Equatable {
    public let start: Int
    public let size: Int
    public let buffer: Data?
    public let remoteOffset: Int?

    public init(start: Int, size: Int, buffer: Data? = nil, remoteOffset: Int? = nil) {
        self.start = start
        self.size = size
        self.buffer = buffer
        self.remoteOffset = remoteOffset
    }
}

public struct MP4StreamingPlan: Sendable, Equatable {
    public let totalSize: Int
    public let segments: [MP4StreamingSegment]
    public let samples: [MP4EncryptedSample]
    public let encrypted: Bool

    public init(totalSize: Int, segments: [MP4StreamingSegment], samples: [MP4EncryptedSample], encrypted: Bool) {
        self.totalSize = totalSize
        self.segments = segments
        self.samples = samples
        self.encrypted = encrypted
    }
}

public enum CENCMP4Decryptor {
    private static let containerTypes: Set<String> = ["moov", "trak", "mdia", "minf", "stbl", "edts", "dinf", "udta"]
    private static let prunedTypes: Set<String> = ["senc", "saio", "saiz", "sgpd", "sbgp"]
    private static let supportedAudioCodecs: Set<String> = ["mp4a", "ac-3", "ec-3", "Opus", "fLaC"]
    private static let supportedVideoCodecs: Set<String> = ["avc1", "avc3", "hvc1", "hev1"]

    private struct TrackInfo {
        let sizes: [Int]
        let offsets: [Int]
        let ivs: [[UInt8]]
        let encrypted: Bool
    }

    // MARK: - Box Parsing

    public static func parseBoxes(_ data: [UInt8], start: Int, end: Int, depth: Int = 0) throws -> [MP4Box] {
        guard depth <= 32 else { throw MP4DecryptError.nestingExceeded }
        var boxes: [MP4Box] = []
        var off = start
        while off + 8 <= end {
            var size = Int(CryptoPrimitives.readUInt32BE(data, at: off))
            let type = latin1String(data, start: off + 4, length: 4)
            var hdr = 8
            if size == 1 {
                guard off + 16 <= end else { throw MP4DecryptError.truncatedHeader }
                let extSize = CryptoPrimitives.readUInt64BE(data, at: off + 8)
                guard extSize <= UInt64(Int.max) else { throw MP4DecryptError.invalidBoxSize }
                size = Int(extSize)
                hdr = 16
            } else if size == 0 {
                size = end - off
            }
            guard size >= hdr && off + size <= end else {
                throw MP4DecryptError.invalidBoxSize
            }
            var children: [MP4Box]? = nil
            if containerTypes.contains(type) {
                children = try parseBoxes(data, start: off + hdr, end: off + size, depth: depth + 1)
            }
            boxes.append(MP4Box(type: type, offset: off, size: size, headerSize: hdr, children: children))
            off += size
        }
        guard off == end else { throw MP4DecryptError.truncatedBox }
        return boxes
    }

    // MARK: - Full In-Memory MP4 Decryption

    public static func decryptMP4Buffer(_ input: Data, key: Data?) throws -> Data {
        var data = Array(input)
        let total = data.count
        let top = try parseBoxes(data, start: 0, end: total)
        guard let moov = top.first(where: { $0.type == "moov" }) else {
            throw MP4DecryptError.missingMoov
        }

        let trackInfo = try extractTrackInfo(data: data, top: top, total: total)
        let needsKey = hasSampleEncryption(top) || trackInfo.contains { $0.encrypted || !$0.ivs.isEmpty }
        let keyBytes = key.map { Array($0) } ?? []
        if needsKey && keyBytes.count != 16 {
            throw MP4DecryptError.invalidKey
        }

        for ti in trackInfo {
            for i in 0..<ti.offsets.count {
                let off = ti.offsets[i]
                let sz = ti.sizes[i]
                guard off >= 0 && off + sz <= total else {
                    throw MP4DecryptError.sampleOutOfBounds
                }
                if i < ti.ivs.count {
                    var iv = [UInt8](repeating: 0, count: 16)
                    iv.replaceSubrange(0..<8, with: ti.ivs[i][0..<8])
                    let cipher = Array(data[off..<(off + sz)])
                    let plain = try CryptoPrimitives.aes128CTR(cipher, key: keyBytes, iv: iv)
                    data.replaceSubrange(off..<(off + sz), with: plain)
                }
            }
        }

        var order = top
        if let firstMedia = order.firstIndex(where: { $0.type == "mdat" }),
           let moovIdx = order.firstIndex(where: { $0 === moov }),
           moovIdx > firstMedia {
            order.remove(at: moovIdx)
            order.insert(moov, at: firstMedia)
        }

        let newMoov = try rebuildMoov(data: &data, top: top, order: order, relocate: nil)
        var out: [UInt8] = []
        out.reserveCapacity(total)
        for box in order {
            if box.type == "moov" {
                out.append(contentsOf: newMoov)
            } else {
                out.append(contentsOf: data[box.offset..<(box.offset + box.size)])
            }
        }
        return Data(out)
    }

    // MARK: - Streaming Plan & Chunk Decryption

    public static func createStreamingPlan(
        metadata: Data,
        topBoxes: [MP4TopBox],
        totalSize: Int
    ) throws -> MP4StreamingPlan {
        if topBoxes.contains(where: { $0.type == "moof" }) {
            throw MP4DecryptError.fragmentedUnsupported
        }
        var metaBytes = Array(metadata)
        let localBoxes = try parseBoxes(metaBytes, start: 0, end: metaBytes.count)
        guard let moov = topBoxes.first(where: { $0.type == "moov" }) else {
            throw MP4DecryptError.missingMoovOrMdat
        }
        var order = topBoxes.filter { !($0.type == "moov" && $0.offset == moov.offset) }
        guard let firstMedia = order.firstIndex(where: { $0.type == "mdat" }) else {
            throw MP4DecryptError.missingMoovOrMdat
        }
        order.insert(moov, at: firstMedia)

        let tracks = try extractTrackInfo(data: metaBytes, top: localBoxes, total: totalSize)
        let relocate: (Int, Int) throws -> Int = { offset, moovSize in
            var destination = 0
            for box in order {
                if box.type != "moov" && offset >= box.offset && offset < box.offset + box.size {
                    return destination + offset - box.offset
                }
                destination += (box.type == "moov" ? moovSize : box.size)
            }
            throw MP4DecryptError.invalidChunkOffset
        }

        let rebuiltBytes = try rebuildMoov(data: &metaBytes, top: localBoxes, order: localBoxes, relocate: relocate)
        let rebuiltData = Data(rebuiltBytes)

        var cursor = 0
        var segments: [MP4StreamingSegment] = []
        segments.reserveCapacity(order.count)
        for box in order {
            if box.type == "moov" {
                segments.append(MP4StreamingSegment(start: cursor, size: rebuiltData.count, buffer: rebuiltData, remoteOffset: nil))
                cursor += rebuiltData.count
            } else {
                segments.append(MP4StreamingSegment(start: cursor, size: box.size, buffer: nil, remoteOffset: box.offset))
                cursor += box.size
            }
        }

        var samples: [MP4EncryptedSample] = []
        for track in tracks {
            for i in 0..<track.ivs.count {
                samples.append(MP4EncryptedSample(offset: track.offsets[i], size: track.sizes[i], iv: track.ivs[i]))
            }
        }
        samples.sort { $0.offset < $1.offset }
        guard samples.count <= 100_000 else { throw MP4DecryptError.sampleBudgetExceeded }
        for sample in samples {
            guard sample.offset >= 0 && sample.offset + sample.size <= totalSize else {
                throw MP4DecryptError.sampleOutOfBounds
            }
        }

        let encrypted = hasSampleEncryption(localBoxes) || tracks.contains { $0.encrypted || !$0.ivs.isEmpty }
        return MP4StreamingPlan(totalSize: cursor, segments: segments, samples: samples, encrypted: encrypted)
    }

    /// Decrypts a remote byte chunk in-place against the streaming plan's sorted CENC samples.
    public static func decryptChunkInPlace(
        _ data: inout [UInt8],
        remoteOffset: Int,
        plan: MP4StreamingPlan,
        key: [UInt8]
    ) throws {
        if !plan.encrypted || plan.samples.isEmpty || data.isEmpty { return }
        guard key.count == 16 else { throw MP4DecryptError.invalidKey }

        let length = data.count
        var lo = 0
        var hi = plan.samples.count
        while lo < hi {
            let mid = (lo + hi) >> 1
            if plan.samples[mid].offset + plan.samples[mid].size <= remoteOffset {
                lo = mid + 1
            } else {
                hi = mid
            }
        }

        var i = lo
        while i < plan.samples.count && plan.samples[i].offset < remoteOffset + length {
            let sample = plan.samples[i]
            let begin = max(remoteOffset, sample.offset)
            let finish = min(remoteOffset + length, sample.offset + sample.size)
            if begin < finish {
                let withinSample = begin - sample.offset
                var iv = [UInt8](repeating: 0, count: 16)
                iv.replaceSubrange(0..<8, with: sample.iv[0..<8])
                let blockCounter = UInt64(withinSample / 16)
                iv.replaceSubrange(8..<16, with: CryptoPrimitives.writeUInt64BE(blockCounter))
                let sliceStart = begin - remoteOffset
                let sliceEnd = finish - remoteOffset
                let cipher = Array(data[sliceStart..<sliceEnd])
                let plain = try CryptoPrimitives.aes128CTR(cipher, key: key, iv: iv, skipBytes: withinSample % 16)
                data.replaceSubrange(sliceStart..<sliceEnd, with: plain)
            }
            i += 1
        }
    }

    // MARK: - Internal Helpers

    private static func latin1String(_ data: [UInt8], start: Int, length: Int) -> String {
        String(bytes: data[start..<(start + length)], encoding: .isoLatin1) ?? ""
    }

    private static func hasSampleEncryption(_ boxes: [MP4Box]) -> Bool {
        for b in boxes {
            if b.type == "senc" { return true }
            if let children = b.children, hasSampleEncryption(children) { return true }
        }
        return false
    }

    private static func walkBoxes(_ boxes: [MP4Box]) -> [MP4Box] {
        var result: [MP4Box] = []
        for b in boxes {
            if let children = b.children {
                result.append(contentsOf: walkBoxes(children))
            }
            result.append(b)
        }
        return result
    }

    private static func walkChildren(_ box: MP4Box) -> [MP4Box] {
        var result: [MP4Box] = []
        for c in box.children ?? [] {
            result.append(c)
            result.append(contentsOf: walkChildren(c))
        }
        return result
    }

    private static func prune(_ box: MP4Box) -> MP4Box {
        guard let children = box.children else { return box }
        box.children = children
            .filter { !prunedTypes.contains($0.type) }
            .map { prune($0) }
        return box
    }

    private static func extractTrackInfo(data: [UInt8], top: [MP4Box], total: Int) throws -> [TrackInfo] {
        if top.contains(where: { $0.type == "moof" }) {
            throw MP4DecryptError.fragmentedUnsupported
        }
        let stbls = walkBoxes(top).filter { $0.type == "stbl" }
        var trackInfos: [TrackInfo] = []
        var sampleBudget = 0

        for stbl in stbls {
            let children = stbl.children ?? []
            let stsz = children.first { $0.type == "stsz" }
            let stco = children.first { $0.type == "stco" } ?? children.first { $0.type == "co64" }
            let stsc = children.first { $0.type == "stsc" }
            let senc = children.first { $0.type == "senc" }
            let stsd = children.first { $0.type == "stsd" }

            var encrypted = false
            if let stsd {
                var cursor = stsd.offset + 16
                let count = Int(CryptoPrimitives.readUInt32BE(data, at: stsd.offset + 12))
                for _ in 0..<count {
                    guard cursor + 8 <= stsd.offset + stsd.size else { throw MP4DecryptError.truncatedBox }
                    let size = Int(CryptoPrimitives.readUInt32BE(data, at: cursor))
                    guard size >= 8 && cursor + size <= stsd.offset + stsd.size else { throw MP4DecryptError.invalidBoxSize }
                    let entryType = latin1String(data, start: cursor + 4, length: 4)
                    if entryType == "encv" || entryType == "enca" {
                        encrypted = true
                    }
                    cursor += size
                }
            }

            if encrypted && (stsz == nil || stco == nil || stsc == nil || senc == nil) {
                throw MP4DecryptError.unsupportedEncryptedLayout
            }
            guard let stsz, let stco, let stsc else { continue }

            let ss = Int(CryptoPrimitives.readUInt32BE(data, at: stsz.offset + 12))
            let n = Int(CryptoPrimitives.readUInt32BE(data, at: stsz.offset + 16))
            sampleBudget += n
            guard sampleBudget <= 100_000 else { throw MP4DecryptError.sampleBudgetExceeded }
            guard n <= 100_000 && (ss != 0 || 20 + n * 4 <= stsz.size) else {
                throw MP4DecryptError.invalidSampleSizes
            }

            var sizes: [Int] = []
            sizes.reserveCapacity(n)
            if ss == 0 {
                for i in 0..<n {
                    sizes.append(Int(CryptoPrimitives.readUInt32BE(data, at: stsz.offset + 20 + i * 4)))
                }
            } else {
                sizes = [Int](repeating: ss, count: n)
            }

            let nc = Int(CryptoPrimitives.readUInt32BE(data, at: stco.offset + 12))
            let chunkStride = stco.type == "co64" ? 8 : 4
            guard 16 + nc * chunkStride <= stco.size else { throw MP4DecryptError.invalidChunkOffset }
            var chunkOffs: [Int] = []
            chunkOffs.reserveCapacity(nc)
            for i in 0..<nc {
                let pos = stco.offset + 16 + i * chunkStride
                let offVal: Int
                if chunkStride == 8 {
                    let raw = CryptoPrimitives.readUInt64BE(data, at: pos)
                    guard raw <= UInt64(Int.max) else { throw MP4DecryptError.invalidChunkOffset }
                    offVal = Int(raw)
                } else {
                    offVal = Int(CryptoPrimitives.readUInt32BE(data, at: pos))
                }
                chunkOffs.append(offVal)
            }

            let ns = Int(CryptoPrimitives.readUInt32BE(data, at: stsc.offset + 12))
            guard 16 + ns * 12 <= stsc.size else { throw MP4DecryptError.invalidSampleToChunk }
            var stscTab: [(first: Int, samples: Int)] = []
            stscTab.reserveCapacity(ns)
            for i in 0..<ns {
                let first = Int(CryptoPrimitives.readUInt32BE(data, at: stsc.offset + 16 + i * 12))
                let spc = Int(CryptoPrimitives.readUInt32BE(data, at: stsc.offset + 20 + i * 12))
                stscTab.append((first, spc))
            }

            var ivs: [[UInt8]] = []
            if let senc {
                let flags = CryptoPrimitives.readUInt32BE(data, at: senc.offset + 8)
                let sc = Int(CryptoPrimitives.readUInt32BE(data, at: senc.offset + 12))
                guard flags == 0 && sc == n && senc.size == 16 + sc * 8 else {
                    throw MP4DecryptError.unsupportedCencLayout
                }
                ivs.reserveCapacity(sc)
                for i in 0..<sc {
                    let start = senc.offset + 16 + i * 8
                    ivs.append(Array(data[start..<(start + 8)]))
                }
            }

            if senc == nil && children.contains(where: { $0.type == "saio" || $0.type == "saiz" }) {
                throw MP4DecryptError.unsupportedExternalCenc
            }
            if n > 0 && (stscTab.isEmpty || stscTab[0].first != 1) {
                throw MP4DecryptError.invalidSampleToChunk
            }
            for i in 0..<stscTab.count {
                let row = stscTab[i]
                if row.first < 1 || row.first > nc || row.samples < 1 || row.samples > n || (i > 0 && row.first <= stscTab[i - 1].first) {
                    throw MP4DecryptError.invalidSampleToChunk
                }
            }

            var chunkSpc = [Int](repeating: 1, count: nc)
            for i in 0..<stscTab.count {
                let fc = stscTab[i].first
                let spc = stscTab[i].samples
                let nxt = (i + 1 < stscTab.count) ? stscTab[i + 1].first : (nc + 1)
                if fc - 1 < nxt - 1 {
                    for ci in (fc - 1)..<(nxt - 1) {
                        chunkSpc[ci] = spc
                    }
                }
            }

            var sampleOffs: [Int] = []
            sampleOffs.reserveCapacity(n)
            var si = 0
            for ci in 0..<nc {
                var off = chunkOffs[ci]
                let spc = chunkSpc[ci]
                for _ in 0..<spc {
                    if si >= n { break }
                    sampleOffs.append(off)
                    off += sizes[si]
                    si += 1
                }
            }
            guard si == n else { throw MP4DecryptError.invalidSampleToChunk }
            trackInfos.append(TrackInfo(sizes: sizes, offsets: sampleOffs, ivs: ivs, encrypted: encrypted))
        }

        return trackInfos
    }

    private static func rebuildMoov(
        data: inout [UInt8],
        top: [MP4Box],
        order: [MP4Box],
        relocate: ((Int, Int) throws -> Int)?
    ) throws -> [UInt8] {
        guard let moovBox = top.first(where: { $0.type == "moov" }) else {
            throw MP4DecryptError.missingMoov
        }
        let tree = prune(moovBox.clone())
        var patches: [Int: [UInt8]] = [:]

        for b in walkChildren(tree) {
            guard b.type == "stsd" else { continue }
            let content = b.offset + 8
            let count = Int(CryptoPrimitives.readUInt32BE(data, at: content + 4))
            var p = content + 8
            var entries: [[UInt8]] = []
            for _ in 0..<count {
                let esize = Int(CryptoPrimitives.readUInt32BE(data, at: p))
                let etyp = latin1String(data, start: p + 4, length: 4)
                if etyp == "encv" || etyp == "enca" {
                    let hdrSize = etyp == "encv" ? 78 : 28
                    let children = try parseBoxes(data, start: p + 8 + hdrSize, end: p + esize)
                    let newType: String
                    if etyp == "enca" {
                        guard CryptoPrimitives.readUInt16BE(data, at: p + 16) == 0 else {
                            throw MP4DecryptError.unsupportedAudioVersion
                        }
                        let original = try extractOriginalFormat(data: data, children: children)
                        guard let orig = original, supportedAudioCodecs.contains(orig) else {
                            throw MP4DecryptError.unsupportedAudioCodec
                        }
                        newType = orig
                    } else {
                        let original = try extractOriginalFormat(data: data, children: children)
                        let hasAvc = children.contains { $0.type == "avcC" }
                        let hasHevc = children.contains { $0.type == "hvcC" }
                        let resolved = original ?? (hasAvc && !hasHevc ? "avc1" : (hasHevc && !hasAvc ? "hvc1" : nil))
                        guard let resolvedType = resolved,
                              supportedVideoCodecs.contains(resolvedType),
                              (resolvedType.hasPrefix("avc") ? (hasAvc && !hasHevc) : (hasHevc && !hasAvc)) else {
                            throw MP4DecryptError.unknownVideoCodec
                        }
                        newType = resolvedType
                    }

                    var fullEntry: [UInt8] = [0, 0, 0, 0]
                    fullEntry.append(contentsOf: Array(newType.utf8.prefix(4)))
                    fullEntry.append(contentsOf: data[(p + 8)..<(p + 8 + hdrSize)])
                    for child in children where child.type != "sinf" {
                        fullEntry.append(contentsOf: data[child.offset..<(child.offset + child.size)])
                    }
                    fullEntry.replaceSubrange(0..<4, with: CryptoPrimitives.writeUInt32BE(UInt32(fullEntry.count)))
                    entries.append(fullEntry)
                } else {
                    entries.append(Array(data[p..<(p + esize)]))
                }
                p += esize
            }

            var fullStsd = Array(data[b.offset..<(content + 8)])
            fullStsd.replaceSubrange(12..<16, with: CryptoPrimitives.writeUInt32BE(UInt32(entries.count)))
            for entry in entries {
                fullStsd.append(contentsOf: entry)
            }
            fullStsd.replaceSubrange(0..<4, with: CryptoPrimitives.writeUInt32BE(UInt32(fullStsd.count)))
            patches[b.offset] = fullStsd
        }

        func serialize(_ box: MP4Box, sourceData: [UInt8]) -> [UInt8] {
            guard let children = box.children else {
                return patches[box.offset] ?? Array(sourceData[box.offset..<(box.offset + box.size)])
            }
            var body: [UInt8] = []
            for child in children {
                body.append(contentsOf: serialize(child, sourceData: sourceData))
            }
            var hdrb = Array(sourceData[box.offset..<(box.offset + box.headerSize)])
            if box.headerSize == 8 {
                hdrb.replaceSubrange(0..<4, with: CryptoPrimitives.writeUInt32BE(UInt32(8 + body.count)))
            } else {
                hdrb.replaceSubrange(0..<4, with: CryptoPrimitives.writeUInt32BE(1))
                hdrb.replaceSubrange(8..<16, with: CryptoPrimitives.writeUInt64BE(UInt64(16 + body.count)))
            }
            return hdrb + body
        }

        let first = serialize(tree, sourceData: data)
        var destinations: [Int: Int] = [:]
        var destCursor = 0
        for box in order {
            destinations[box.offset] = destCursor
            destCursor += (box.type == "moov" ? first.count : box.size)
        }

        for b in walkChildren(tree) {
            guard b.type == "stco" || b.type == "co64" else { continue }
            let count = Int(CryptoPrimitives.readUInt32BE(data, at: b.offset + b.headerSize + 4))
            let stride = b.type == "co64" ? 8 : 4
            guard b.headerSize + 8 + count * stride <= b.size else {
                throw MP4DecryptError.invalidChunkTable
            }
            for i in 0..<count {
                let position = b.offset + b.headerSize + 8 + i * stride
                let old: Int
                if stride == 8 {
                    let raw = CryptoPrimitives.readUInt64BE(data, at: position)
                    guard raw <= UInt64(Int.max) else { throw MP4DecryptError.invalidChunkOffset }
                    old = Int(raw)
                } else {
                    old = Int(CryptoPrimitives.readUInt32BE(data, at: position))
                }
                let updated: Int
                if let relocate {
                    updated = try relocate(old, first.count)
                } else {
                    guard let source = top.first(where: { old >= $0.offset && old < $0.offset + $0.size }),
                          let newStart = destinations[source.offset] else {
                        throw MP4DecryptError.invalidChunkOffset
                    }
                    updated = old + newStart - source.offset
                }
                if stride == 8 {
                    data.replaceSubrange(position..<(position + 8), with: CryptoPrimitives.writeUInt64BE(UInt64(updated)))
                } else {
                    data.replaceSubrange(position..<(position + 4), with: CryptoPrimitives.writeUInt32BE(UInt32(updated)))
                }
            }
        }

        return serialize(tree, sourceData: data)
    }

    private static func extractOriginalFormat(data: [UInt8], children: [MP4Box]) throws -> String? {
        guard let sinf = children.first(where: { $0.type == "sinf" }) else { return nil }
        let sinfChildren = try parseBoxes(data, start: sinf.offset + sinf.headerSize, end: sinf.offset + sinf.size)
        guard let frma = sinfChildren.first(where: { $0.type == "frma" }),
              frma.size == frma.headerSize + 4 else { return nil }
        return latin1String(data, start: frma.offset + frma.headerSize, length: 4)
    }
}
