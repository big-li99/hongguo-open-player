// SPDX-License-Identifier: GPL-3.0-only

import Foundation
import XCTest
@testable import HongguoCore

final class MediaAndServerTests: XCTestCase {
    private func loadGoldenJSON() throws -> [String: Any] {
        guard let url = Bundle.module.url(forResource: "golden-vectors", withExtension: "json", subdirectory: "Fixtures") else {
            XCTFail("Missing golden-vectors.json")
            throw NSError(domain: "Fixture", code: 1)
        }
        let data = try Data(contentsOf: url)
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    func testCENCMP4FullDecryptionMatchesGoldenVectorsByteForByte() throws {
        let golden = try loadGoldenJSON()
        let cenc = try XCTUnwrap(golden["cencMp4"] as? [String: Any])
        let key = Data(try XCTUnwrap(CryptoPrimitives.fromHex(try XCTUnwrap(cenc["keyHex"] as? String))))

        for variantName in ["moovFirst", "moovLastCo64", "simpleMoovLast"] {
            let entry = try XCTUnwrap(cenc[variantName] as? [String: Any])
            let enc = try XCTUnwrap(Data(base64Encoded: try XCTUnwrap(entry["encryptedBase64"] as? String)))
            let expectedDec = try XCTUnwrap(Data(base64Encoded: try XCTUnwrap(entry["decryptedBase64"] as? String)))

            let actual = try CENCMP4Decryptor.decryptMP4Buffer(enc, key: key)
            XCTAssertEqual(actual, expectedDec, "CENC full decrypt mismatch for \(variantName)")
        }
    }

    func testCENCMP4StreamingPlanAndMisalignedChunkDecryptMatchFullOutput() throws {
        let golden = try loadGoldenJSON()
        let cenc = try XCTUnwrap(golden["cencMp4"] as? [String: Any])
        let keyBytes = try XCTUnwrap(CryptoPrimitives.fromHex(try XCTUnwrap(cenc["keyHex"] as? String)))
        let co64 = try XCTUnwrap(cenc["moovLastCo64"] as? [String: Any])
        let enc = try XCTUnwrap(Data(base64Encoded: try XCTUnwrap(co64["encryptedBase64"] as? String)))
        let expectedDec = try XCTUnwrap(Data(base64Encoded: try XCTUnwrap(co64["decryptedBase64"] as? String)))
        let expectedPlanSize = try XCTUnwrap(co64["planTotalSize"] as? Int)
        let expectedSegCount = try XCTUnwrap(co64["planSegmentCount"] as? Int)

        let bytes = Array(enc)
        var topBoxes: [MP4TopBox] = []
        var off = 0
        while off + 8 <= bytes.count {
            let sz = Int(CryptoPrimitives.readUInt32BE(bytes, at: off))
            let typ = String(bytes: bytes[(off + 4)..<(off + 8)], encoding: .isoLatin1) ?? ""
            topBoxes.append(MP4TopBox(offset: off, size: sz, type: typ))
            off += sz
        }
        let moov = try XCTUnwrap(topBoxes.first { $0.type == "moov" })
        let moovData = enc.subdata(in: moov.offset..<(moov.offset + moov.size))

        let plan = try CENCMP4Decryptor.createStreamingPlan(metadata: moovData, topBoxes: topBoxes, totalSize: enc.count)
        XCTAssertEqual(plan.totalSize, expectedPlanSize)
        XCTAssertEqual(plan.segments.count, expectedSegCount)
        XCTAssertTrue(plan.encrypted)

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
        XCTAssertEqual(reassembled, expectedDec)
    }

    func testLoopbackMediaServerRangeAndTokenAuth() async throws {
        let payload = Data((0..<4096).map { UInt8($0 & 0xFF) })
        let server = LoopbackMediaServer()
        defer { server.stop() }

        let source = InMemoryMediaSource(data: payload)
        let url = try await server.register(streamId: "ep1", source: source)
        XCTAssertTrue(url.absoluteString.hasPrefix("http://127.0.0.1:"))

        // 1. HEAD request
        var headReq = URLRequest(url: url)
        headReq.httpMethod = "HEAD"
        let (_, headResp) = try await URLSession.shared.data(for: headReq)
        let headHTTP = try XCTUnwrap(headResp as? HTTPURLResponse)
        XCTAssertEqual(headHTTP.statusCode, 200)
        XCTAssertEqual(headHTTP.value(forHTTPHeaderField: "Accept-Ranges"), "bytes")
        XCTAssertEqual(headHTTP.value(forHTTPHeaderField: "Content-Length"), "4096")

        // 2. AVPlayer CoreMedia 2-byte initial probe (Range: bytes=0-1)
        var probeReq = URLRequest(url: url)
        probeReq.setValue("bytes=0-1", forHTTPHeaderField: "Range")
        let (probeData, probeResp) = try await URLSession.shared.data(for: probeReq)
        let probeHTTP = try XCTUnwrap(probeResp as? HTTPURLResponse)
        XCTAssertEqual(probeHTTP.statusCode, 206)
        XCTAssertEqual(probeHTTP.value(forHTTPHeaderField: "Content-Range"), "bytes 0-1/4096")
        XCTAssertEqual(probeData, payload.subdata(in: 0..<2))

        // 3. Mid-stream range request
        var midReq = URLRequest(url: url)
        midReq.setValue("bytes=100-355", forHTTPHeaderField: "Range")
        let (midData, midResp) = try await URLSession.shared.data(for: midReq)
        let midHTTP = try XCTUnwrap(midResp as? HTTPURLResponse)
        XCTAssertEqual(midHTTP.statusCode, 206)
        XCTAssertEqual(midData, payload.subdata(in: 100..<356))

        // 4. Invalid token -> 403 Forbidden
        let badURL = URL(string: "http://127.0.0.1:\(server.port)/stream/wrong-token/ep1.mp4")!
        let (_, badResp) = try await URLSession.shared.data(from: badURL)
        XCTAssertEqual((badResp as? HTTPURLResponse)?.statusCode, 403)

        // 5. Out-of-bounds Range -> 416
        var oobReq = URLRequest(url: url)
        oobReq.setValue("bytes=5000-6000", forHTTPHeaderField: "Range")
        let (_, oobResp) = try await URLSession.shared.data(for: oobReq)
        XCTAssertEqual((oobResp as? HTTPURLResponse)?.statusCode, 416)
    }

    func testWebMediaGuardRejectsPrivateAndLocalHosts() {
        XCTAssertTrue(WebMediaGuard.isPublicMediaURL("https://v3-default.fqnovelvod.com/video/sample.mp4"))
        XCTAssertTrue(WebMediaGuard.isTrustedMediaDomain("v3-default.fqnovelvod.com"))
        XCTAssertFalse(WebMediaGuard.isPublicMediaURL("http://127.0.0.1:8899/api/test"))
        XCTAssertFalse(WebMediaGuard.isPublicMediaURL("http://192.168.1.10/video.mp4"))
        XCTAssertFalse(WebMediaGuard.isPublicMediaURL("http://localhost/video.mp4"))
        XCTAssertFalse(WebMediaGuard.isPublicMediaURL("file:///etc/passwd"))
        XCTAssertThrowsError(try WebMediaGuard.checkedHTTPSURL("http://api5-normal-lq.fqnovel.com/test", allowedDomains: ["fqnovel.com"]))
        XCTAssertNoThrow(try WebMediaGuard.checkedHTTPSURL("https://api5-normal-lq.fqnovel.com/test", allowedDomains: ["fqnovel.com"]))
    }
}
