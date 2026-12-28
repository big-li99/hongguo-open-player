// SPDX-License-Identifier: GPL-3.0-only

import Foundation
import Testing
@testable import HongguoCore

@Suite("Media & Loopback Server")
struct MediaAndServerTests {
    private func loadGoldenJSON() throws -> [String: Any] {
        let url = try #require(
            Bundle.module.url(forResource: "golden-vectors", withExtension: "json", subdirectory: "Fixtures"),
            "Missing golden-vectors.json"
        )
        let data = try Data(contentsOf: url)
        return try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    @Test("CENC MP4 full decryption matches golden vectors byte for byte")
    func cencMP4FullDecryptionMatchesGoldenVectorsByteForByte() throws {
        let golden = try loadGoldenJSON()
        let cenc = try #require(golden["cencMp4"] as? [String: Any])
        let keyHex = try #require(cenc["keyHex"] as? String)
        let keyBytes = try #require(CryptoPrimitives.fromHex(keyHex))
        let key = Data(keyBytes)

        for variantName in ["moovFirst", "moovLastCo64", "simpleMoovLast"] {
            let entry = try #require(cenc[variantName] as? [String: Any])
            let encB64 = try #require(entry["encryptedBase64"] as? String)
            let decB64 = try #require(entry["decryptedBase64"] as? String)
            let enc = try #require(Data(base64Encoded: encB64))
            let expectedDec = try #require(Data(base64Encoded: decB64))

            let actual = try CENCMP4Decryptor.decryptMP4Buffer(enc, key: key)
            #expect(actual == expectedDec, "CENC full decrypt mismatch for \(variantName)")
        }
    }

    @Test("CENC MP4 streaming plan and misaligned chunk decrypt match full output")
    func cencMP4StreamingPlanAndMisalignedChunkDecryptMatchFullOutput() throws {
        let golden = try loadGoldenJSON()
        let cenc = try #require(golden["cencMp4"] as? [String: Any])
        let keyHex = try #require(cenc["keyHex"] as? String)
        let keyBytes = try #require(CryptoPrimitives.fromHex(keyHex))
        let co64 = try #require(cenc["moovLastCo64"] as? [String: Any])
        let encB64 = try #require(co64["encryptedBase64"] as? String)
        let decB64 = try #require(co64["decryptedBase64"] as? String)
        let enc = try #require(Data(base64Encoded: encB64))
        let expectedDec = try #require(Data(base64Encoded: decB64))
        let expectedPlanSize = try #require(co64["planTotalSize"] as? Int)
        let expectedSegCount = try #require(co64["planSegmentCount"] as? Int)

        let bytes = Array(enc)
        var topBoxes: [MP4TopBox] = []
        var off = 0
        while off + 8 <= bytes.count {
            let sz = Int(CryptoPrimitives.readUInt32BE(bytes, at: off))
            let typ = String(bytes: bytes[(off + 4)..<(off + 8)], encoding: .isoLatin1) ?? ""
            topBoxes.append(MP4TopBox(offset: off, size: sz, type: typ))
            off += sz
        }
        let moov = try #require(topBoxes.first { $0.type == "moov" })
        let moovData = enc.subdata(in: moov.offset..<(moov.offset + moov.size))

        let plan = try CENCMP4Decryptor.createStreamingPlan(metadata: moovData, topBoxes: topBoxes, totalSize: enc.count)
        #expect(plan.totalSize == expectedPlanSize)
        #expect(plan.segments.count == expectedSegCount)
        #expect(plan.encrypted)

        // Reassemble entire output using misaligned 7-byte chunks to exercise mid-block AES-CTR skipping
        var reassembled = Data()
        for seg in plan.segments {
            if let buf = seg.buffer {
                reassembled.append(buf)
            } else if let remoteStart = seg.remoteOffset {
                var pos = 0
                while pos < seg.size {
                    let chunkLen = min(7, seg.size - pos)
                    var chunk = Array(bytes[(remoteStart + pos)..<(remoteStart + pos + chunkLen)])
                    try CENCMP4Decryptor.decryptChunkInPlace(&chunk, remoteOffset: remoteStart + pos, plan: plan, key: keyBytes)
                    reassembled.append(contentsOf: chunk)
                    pos += chunkLen
                }
            }
        }
        #expect(reassembled == expectedDec)
    }

    @Test("Loopback media server supports Range, HEAD, 403 token auth, and 416")
    func loopbackMediaServerRangeAndTokenAuth() async throws {
        let payload = Data((0..<4096).map { UInt8($0 & 0xFF) })
        let server = LoopbackMediaServer()
        defer { server.stop() }

        let source = InMemoryMediaSource(data: payload)
        let url = try await server.register(streamId: "ep1", source: source)
        #expect(url.absoluteString.hasPrefix("http://127.0.0.1:"))

        // 1. HEAD request
        var headReq = URLRequest(url: url)
        headReq.httpMethod = "HEAD"
        let (_, headResp) = try await URLSession.shared.data(for: headReq)
        let headHTTP = try #require(headResp as? HTTPURLResponse)
        #expect(headHTTP.statusCode == 200)
        #expect(headHTTP.value(forHTTPHeaderField: "Accept-Ranges") == "bytes")
        #expect(headHTTP.value(forHTTPHeaderField: "Content-Length") == "4096")

        // 2. AVPlayer CoreMedia 2-byte initial probe (Range: bytes=0-1)
        var probeReq = URLRequest(url: url)
        probeReq.setValue("bytes=0-1", forHTTPHeaderField: "Range")
        let (probeData, probeResp) = try await URLSession.shared.data(for: probeReq)
        let probeHTTP = try #require(probeResp as? HTTPURLResponse)
        #expect(probeHTTP.statusCode == 206)
        #expect(probeHTTP.value(forHTTPHeaderField: "Content-Range") == "bytes 0-1/4096")
        #expect(probeData == payload.subdata(in: 0..<2))

        // 3. Mid-stream range request
        var midReq = URLRequest(url: url)
        midReq.setValue("bytes=100-355", forHTTPHeaderField: "Range")
        let (midData, midResp) = try await URLSession.shared.data(for: midReq)
        let midHTTP = try #require(midResp as? HTTPURLResponse)
        #expect(midHTTP.statusCode == 206)
        #expect(midData == payload.subdata(in: 100..<356))

        // 4. Invalid token -> 403 Forbidden
        let badURL = URL(string: "http://127.0.0.1:\(server.port)/stream/wrong-token/ep1.mp4")!
        let (_, badResp) = try await URLSession.shared.data(from: badURL)
        #expect((badResp as? HTTPURLResponse)?.statusCode == 403)

        // 5. Out-of-bounds Range -> 416
        var oobReq = URLRequest(url: url)
        oobReq.setValue("bytes=5000-6000", forHTTPHeaderField: "Range")
        let (_, oobResp) = try await URLSession.shared.data(for: oobReq)
        #expect((oobResp as? HTTPURLResponse)?.statusCode == 416)
    }

    @Test("WebMediaGuard rejects private and local hosts")
    func webMediaGuardRejectsPrivateAndLocalHosts() throws {
        #expect(WebMediaGuard.isPublicMediaURL("https://v3-default.fqnovelvod.com/video/sample.mp4"))
        #expect(WebMediaGuard.isTrustedMediaDomain("v3-default.fqnovelvod.com"))
        #expect(!WebMediaGuard.isPublicMediaURL("http://127.0.0.1:8899/api/test"))
        #expect(!WebMediaGuard.isPublicMediaURL("http://192.168.1.10/video.mp4"))
        #expect(!WebMediaGuard.isPublicMediaURL("http://localhost/video.mp4"))
        #expect(!WebMediaGuard.isPublicMediaURL("file:///etc/passwd"))
        #expect(throws: (any Error).self) {
            _ = try WebMediaGuard.checkedHTTPSURL("http://api5-normal-lq.fqnovel.com/test", allowedDomains: ["fqnovel.com"])
        }
        _ = try WebMediaGuard.checkedHTTPSURL("https://api5-normal-lq.fqnovel.com/test", allowedDomains: ["fqnovel.com"])
    }
}
