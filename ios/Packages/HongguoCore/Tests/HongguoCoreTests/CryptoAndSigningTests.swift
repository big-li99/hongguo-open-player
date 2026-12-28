// SPDX-License-Identifier: GPL-3.0-only

import Foundation
import XCTest
@testable import HongguoCore

final class CryptoAndSigningTests: XCTestCase {
    private func loadFixtureData(_ name: String) throws -> Data {
        guard let url = Bundle.module.url(forResource: name, withExtension: "json", subdirectory: "Fixtures") else {
            XCTFail("Missing fixture \(name).json")
            throw NSError(domain: "Fixture", code: 1)
        }
        return try Data(contentsOf: url)
    }

    private func loadGoldenJSON() throws -> [String: Any] {
        let data = try loadFixtureData("golden-vectors")
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    func testSM3MatchesGoldenVectors() throws {
        let golden = try loadGoldenJSON()
        let cases = try XCTUnwrap(golden["sm3"] as? [[String: Any]])
        XCTAssertGreaterThanOrEqual(cases.count, 5)
        for row in cases {
            let label = try XCTUnwrap(row["label"] as? String)
            let inputHex = try XCTUnwrap(row["inputHex"] as? String)
            let expectedHex = try XCTUnwrap(row["digestHex"] as? String)
            let input = try XCTUnwrap(CryptoPrimitives.fromHex(inputHex))
            let actual = CryptoPrimitives.hexString(SM3.hash(input), uppercase: false)
            XCTAssertEqual(actual, expectedHex, "SM3 mismatch for \(label)")
        }
    }

    func testGzipRoundTrip() throws {
        let samples = [
            Data(),
            Data("{\"series_id\":\"7696091370296970265\"}".utf8),
            Data(repeating: 0x41, count: 4096),
            Data("红果开源播放器 GZIP 压缩测试 1234567890".utf8),
        ]
        for sample in samples {
            let compressed = try CryptoPrimitives.gzipCompress(sample)
            XCTAssertGreaterThanOrEqual(compressed.count, 18)
            XCTAssertEqual(compressed[0], 0x1F)
            XCTAssertEqual(compressed[1], 0x8B)
            XCTAssertEqual(compressed[2], 0x08)
            let decompressed = try CryptoPrimitives.gzipDecompress(compressed)
            XCTAssertEqual(decompressed, sample)
        }
    }

    func testSimonMatchesGoldenVectorAndDecrypts() throws {
        let golden = try loadGoldenJSON()
        let simon = try XCTUnwrap(golden["simon"] as? [String: Any])
        let keyHex = try XCTUnwrap(simon["keyHex"] as? [String])
        let key = try keyHex.map { try XCTUnwrap(UInt64($0, radix: 16)) }
        let inLeft = try XCTUnwrap(UInt64(try XCTUnwrap(simon["inLeftHex"] as? String), radix: 16))
        let inRight = try XCTUnwrap(UInt64(try XCTUnwrap(simon["inRightHex"] as? String), radix: 16))
        let expLeft = try XCTUnwrap(UInt64(try XCTUnwrap(simon["outLeftHex"] as? String), radix: 16))
        let expRight = try XCTUnwrap(UInt64(try XCTUnwrap(simon["outRightHex"] as? String), radix: 16))

        let (ctL, ctR) = SimonCipher.encrypt(inLeft, inRight, key: key)
        XCTAssertEqual(ctL, expLeft)
        XCTAssertEqual(ctR, expRight)

        let (ptL, ptR) = SimonCipher.decrypt(ctL, ctR, key: key)
        XCTAssertEqual(ptL, inLeft)
        XCTAssertEqual(ptR, inRight)
    }

    func testArgusAndLadonMatchGoldenVectors() throws {
        let golden = try loadGoldenJSON()
        let argus = try XCTUnwrap(golden["argus"] as? [String: Any])
        let query = try XCTUnwrap(argus["query"] as? String)
        let stubHex = try XCTUnwrap(argus["stubHex"] as? String)
        let ts = try XCTUnwrap(argus["ts"] as? Int64 ?? (argus["ts"] as? Int).map(Int64.init))
        let aid = try XCTUnwrap(argus["aid"] as? Int)
        let licenseId = try XCTUnwrap(argus["licenseId"] as? Int64 ?? (argus["licenseId"] as? Int).map(Int64.init))
        let deviceId = try XCTUnwrap(argus["deviceId"] as? String)
        let installId = try XCTUnwrap(argus["installId"] as? String)
        let randField = Int32(try XCTUnwrap(argus["randField"] as? Int))
        let ladonRandom = try XCTUnwrap(CryptoPrimitives.fromHex(try XCTUnwrap(argus["ladonRandomHex"] as? String)))

        let actualLadon = LadonCipher.encrypt(khronos: ts, lcId: licenseId, aid: aid, randomBytes: ladonRandom)
        XCTAssertEqual(actualLadon, try XCTUnwrap(argus["expectedLadon"] as? String))

        let actualArgus = try ArgusSigner.sign(
            query: query,
            stubHex: stubHex,
            ts: ts,
            aid: aid,
            licenseId: licenseId,
            deviceId: deviceId,
            installId: installId,
            randField: randField
        )
        XCTAssertEqual(actualArgus, try XCTUnwrap(argus["expectedArgus"] as? String))
    }

    func testV5AesV3CarrierVectorsByteForByte() throws {
        let data = try loadFixtureData("signing-v5-carrier")
        let rows = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [[String: Any]])
        XCTAssertEqual(rows.count, 4)
        for (i, row) in rows.enumerated() {
            let key = try XCTUnwrap(CryptoPrimitives.fromHex(try XCTUnwrap(row["key"] as? String)))
            let ts = UInt32(try XCTUnwrap(row["ts"] as? Int))
            let source = try XCTUnwrap(CryptoPrimitives.fromHex(try XCTUnwrap(row["source"] as? String)))
            let iv = try XCTUnwrap(CryptoPrimitives.fromHex(try XCTUnwrap(row["iv"] as? String)))
            let expected = try XCTUnwrap(row["encrypted"] as? String)
            let actual = try V5Signer.AesV3V5(key: key, khronos: ts).encrypt(source: source, iv: iv)
            XCTAssertEqual(CryptoPrimitives.hexString(actual, uppercase: false), expected, "carrier variant \(i)")
        }
    }

    func testV5HashF13VectorsByteForByte() throws {
        let data = try loadFixtureData("signing-v5-f13")
        let rows = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [[String: Any]])
        XCTAssertEqual(rows.count, 32)
        for (i, row) in rows.enumerated() {
            let query = try XCTUnwrap(CryptoPrimitives.fromHex(try XCTUnwrap(row["query"] as? String)))
            let body = try XCTUnwrap(CryptoPrimitives.fromHex(try XCTUnwrap(row["body"] as? String)))
            let ts = UInt32(try XCTUnwrap(row["ts"] as? Int))
            let expectedDigest = try XCTUnwrap(row["digest"] as? String)
            let result = try V5Signer.hashF13V5(query: query, body: body, ts: ts)
            XCTAssertEqual(result.count, 20)
            XCTAssertEqual(CryptoPrimitives.hexString(Array(result.prefix(16)), uppercase: false), expectedDigest, "f13 vector \(i)")
            XCTAssertEqual(result[16] & 0x24, 0x24)
        }
    }

    func testV5PlaybackEnvelopeWireContractByteForByte() throws {
        let data = try loadFixtureData("signing-v5-playback-envelope")
        let fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let order = try XCTUnwrap(fixture["queryOrder"] as? [String])
        let identity = try XCTUnwrap(fixture["identity"] as? [String: String])
        let orderedValues = order.map { ($0, identity[$0] ?? "") }
        let body = try XCTUnwrap(Data(base64Encoded: try XCTUnwrap(fixture["body"] as? String)))
        let expectedURL = try XCTUnwrap(fixture["url"] as? String)
        let expectedHeaders = try XCTUnwrap(fixture["headers"] as? [String: String])

        let signed = try V5Signer.signPlaybackV5(
            base: "https://example.test/model",
            orderedValues: orderedValues,
            body: body,
            now: 1800000000000,
            options: V5SignOptions(random: { 0.5 }, nonce: "synthetic", started: 1800000000000, now: 1800000000000)
        )
        XCTAssertEqual(signed.url, expectedURL)
        XCTAssertEqual(signed.headers, expectedHeaders)
    }

    func testV5EmptyBodyGetMatchesGoldenVector() throws {
        let golden = try loadGoldenJSON()
        let v5 = try XCTUnwrap(golden["v5EmptyGet"] as? [String: Any])
        let base = try XCTUnwrap(v5["base"] as? String)
        let order = try XCTUnwrap(v5["queryOrder"] as? [String])
        let values = try XCTUnwrap(v5["values"] as? [String: String])
        let ordered = order.map { ($0, values[$0] ?? "") }
        let nowMs = Int64(try XCTUnwrap(v5["nowMs"] as? Int64 ?? (v5["nowMs"] as? Int).map(Int64.init)))
        let startedMs = Int64(try XCTUnwrap(v5["startedMs"] as? Int64 ?? (v5["startedMs"] as? Int).map(Int64.init)))
        let nonce = try XCTUnwrap(v5["nonce"] as? String)
        let expectedUrl = try XCTUnwrap(v5["expectedUrl"] as? String)
        let expectedHeaders = try XCTUnwrap(v5["expectedHeaders"] as? [String: String])

        let signed = try V5Signer.signPlaybackV5(
            base: base,
            orderedValues: ordered,
            body: Data(),
            now: nowMs,
            options: V5SignOptions(random: { 0.5 }, nonce: nonce, started: startedMs, now: nowMs)
        )
        XCTAssertEqual(signed.url, expectedUrl)
        XCTAssertEqual(signed.headers, expectedHeaders)
    }

    func testDanmakuSignMatchesGoldenVectorByteForByte() throws {
        let golden = try loadGoldenJSON()
        let dm = try XCTUnwrap(golden["danmakuSign"] as? [String: Any])
        let stampMs = Int64(try XCTUnwrap(dm["stampMs"] as? Int64 ?? (dm["stampMs"] as? Int).map(Int64.init)))
        let stamp = Int64(try XCTUnwrap(dm["stamp"] as? Int64 ?? (dm["stamp"] as? Int).map(Int64.init)))
        let deviceId = try XCTUnwrap(dm["deviceId"] as? String)
        let installId = try XCTUnwrap(dm["installId"] as? String)
        let nonce = try XCTUnwrap(CryptoPrimitives.fromHex(try XCTUnwrap(dm["nonceHex"] as? String)))
        let expectedQuery = try XCTUnwrap(dm["expectedQuery"] as? String)
        let expectedHeaders = try XCTUnwrap(dm["expectedHeaders"] as? [String: String])

        let actualQuery = DanmakuSigner.buildQuery(stampMs: stampMs, deviceId: deviceId, installId: installId)
        XCTAssertEqual(actualQuery, expectedQuery)

        let actualHeaders = try DanmakuSigner.signCommentHeaders(rawQuery: actualQuery, stamp: stamp, nonce: nonce)
        XCTAssertEqual(actualHeaders, expectedHeaders)
    }

    func testSpadeAKeyAndURLDecryptionMatchGoldenVector() throws {
        let golden = try loadGoldenJSON()
        let spade = try XCTUnwrap(golden["spade"] as? [String: Any])
        let spadeA = try XCTUnwrap(spade["spadeA"] as? String)
        let expectedKeyHex = try XCTUnwrap(spade["expectedKeyHex"] as? String)
        let seed = try XCTUnwrap(Data(base64Encoded: try XCTUnwrap(spade["urlSeedBase64"] as? String)))
        let cipherUrl = try XCTUnwrap(spade["urlCipherBase64"] as? String)
        let expectedUrl = try XCTUnwrap(spade["expectedUrl"] as? String)

        let derived = try SpadeA.deriveContentKey(spadeA)
        XCTAssertEqual(CryptoPrimitives.hexString(Array(derived), uppercase: false), expectedKeyHex)

        let decryptedUrl = try SpadeA.decryptSpadeURL(cipherUrl, seed: seed)
        XCTAssertEqual(decryptedUrl, expectedUrl)
    }
}
