// SPDX-License-Identifier: GPL-3.0-only

import Foundation
import Testing
@testable import HongguoCore

@Suite("Crypto & Signing")
struct CryptoAndSigningTests {
    private func loadFixtureData(_ name: String) throws -> Data {
        let url = try #require(
            Bundle.module.url(forResource: name, withExtension: "json", subdirectory: "Fixtures"),
            "Missing fixture \(name).json"
        )
        return try Data(contentsOf: url)
    }

    private func loadGoldenJSON() throws -> [String: Any] {
        let data = try loadFixtureData("golden-vectors")
        return try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    @Test("SM3 matches golden vectors")
    func sm3MatchesGoldenVectors() throws {
        let golden = try loadGoldenJSON()
        let cases = try #require(golden["sm3"] as? [[String: Any]])
        #expect(cases.count >= 5)
        for row in cases {
            let label = try #require(row["label"] as? String)
            let inputHex = try #require(row["inputHex"] as? String)
            let expectedHex = try #require(row["digestHex"] as? String)
            let input = try #require(CryptoPrimitives.fromHex(inputHex))
            let actual = CryptoPrimitives.hexString(SM3.hash(input), uppercase: false)
            #expect(actual == expectedHex, "SM3 mismatch for \(label)")
        }
    }

    @Test("GZIP compress/decompress round trip")
    func gzipRoundTrip() throws {
        let samples = [
            Data(),
            Data("{\"series_id\":\"7696091370296970265\"}".utf8),
            Data(repeating: 0x41, count: 4096),
            Data("红果开源播放器 GZIP 压缩测试 1234567890".utf8),
        ]
        for sample in samples {
            let compressed = try CryptoPrimitives.gzipCompress(sample)
            #expect(compressed.count >= 18)
            #expect(compressed[0] == 0x1F)
            #expect(compressed[1] == 0x8B)
            #expect(compressed[2] == 0x08)
            let decompressed = try CryptoPrimitives.gzipDecompress(compressed)
            #expect(decompressed == sample)
        }
    }

    @Test("Simon cipher matches golden vector and decrypts")
    func simonMatchesGoldenVectorAndDecrypts() throws {
        let golden = try loadGoldenJSON()
        let simon = try #require(golden["simon"] as? [String: Any])
        let keyHex = try #require(simon["keyHex"] as? [String])
        let key = try keyHex.map { try #require(UInt64($0, radix: 16)) }
        let inLeftStr = try #require(simon["inLeftHex"] as? String)
        let inRightStr = try #require(simon["inRightHex"] as? String)
        let expLeftStr = try #require(simon["outLeftHex"] as? String)
        let expRightStr = try #require(simon["outRightHex"] as? String)
        let inLeft = try #require(UInt64(inLeftStr, radix: 16))
        let inRight = try #require(UInt64(inRightStr, radix: 16))
        let expLeft = try #require(UInt64(expLeftStr, radix: 16))
        let expRight = try #require(UInt64(expRightStr, radix: 16))

        let (ctL, ctR) = SimonCipher.encrypt(inLeft, inRight, key: key)
        #expect(ctL == expLeft)
        #expect(ctR == expRight)

        let (ptL, ptR) = SimonCipher.decrypt(ctL, ctR, key: key)
        #expect(ptL == inLeft)
        #expect(ptR == inRight)
    }

    @Test("Argus and Ladon match golden vectors")
    func argusAndLadonMatchGoldenVectors() throws {
        let golden = try loadGoldenJSON()
        let argus = try #require(golden["argus"] as? [String: Any])
        let query = try #require(argus["query"] as? String)
        let stubHex = try #require(argus["stubHex"] as? String)
        let ts = try #require(argus["ts"] as? Int64 ?? (argus["ts"] as? Int).map(Int64.init))
        let aid = try #require(argus["aid"] as? Int)
        let licenseId = try #require(argus["licenseId"] as? Int64 ?? (argus["licenseId"] as? Int).map(Int64.init))
        let deviceId = try #require(argus["deviceId"] as? String)
        let installId = try #require(argus["installId"] as? String)
        let randInt = try #require(argus["randField"] as? Int)
        let randField = Int32(randInt)
        let ladonRandomHex = try #require(argus["ladonRandomHex"] as? String)
        let ladonRandom = try #require(CryptoPrimitives.fromHex(ladonRandomHex))
        let expectedLadon = try #require(argus["expectedLadon"] as? String)
        let expectedArgus = try #require(argus["expectedArgus"] as? String)

        let actualLadon = LadonCipher.encrypt(khronos: ts, lcId: licenseId, aid: aid, randomBytes: ladonRandom)
        #expect(actualLadon == expectedLadon)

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
        #expect(actualArgus == expectedArgus)
    }

    @Test("V5 AesV3 carrier vectors match byte for byte")
    func v5AesV3CarrierVectorsByteForByte() throws {
        let data = try loadFixtureData("signing-v5-carrier")
        let rows = try #require(JSONSerialization.jsonObject(with: data) as? [[String: Any]])
        #expect(rows.count == 4)
        for (i, row) in rows.enumerated() {
            let keyHex = try #require(row["key"] as? String)
            let key = try #require(CryptoPrimitives.fromHex(keyHex))
            let tsInt = try #require(row["ts"] as? Int)
            let ts = UInt32(tsInt)
            let sourceHex = try #require(row["source"] as? String)
            let source = try #require(CryptoPrimitives.fromHex(sourceHex))
            let ivHex = try #require(row["iv"] as? String)
            let iv = try #require(CryptoPrimitives.fromHex(ivHex))
            let expected = try #require(row["encrypted"] as? String)
            let actual = try V5Signer.AesV3V5(key: key, khronos: ts).encrypt(source: source, iv: iv)
            #expect(CryptoPrimitives.hexString(actual, uppercase: false) == expected, "carrier variant \(i)")
        }
    }

    @Test("V5 hashF13 vectors match byte for byte")
    func v5HashF13VectorsByteForByte() throws {
        let data = try loadFixtureData("signing-v5-f13")
        let rows = try #require(JSONSerialization.jsonObject(with: data) as? [[String: Any]])
        #expect(rows.count == 32)
        for (i, row) in rows.enumerated() {
            let queryHex = try #require(row["query"] as? String)
            let query = try #require(CryptoPrimitives.fromHex(queryHex))
            let bodyHex = try #require(row["body"] as? String)
            let body = try #require(CryptoPrimitives.fromHex(bodyHex))
            let tsInt = try #require(row["ts"] as? Int)
            let ts = UInt32(tsInt)
            let expectedDigest = try #require(row["digest"] as? String)
            let result = try V5Signer.hashF13V5(query: query, body: body, ts: ts)
            #expect(result.count == 20)
            #expect(CryptoPrimitives.hexString(Array(result.prefix(16)), uppercase: false) == expectedDigest, "f13 vector \(i)")
            #expect((result[16] & 0x24) == 0x24)
        }
    }

    @Test("V5 playback envelope wire contract matches byte for byte")
    func v5PlaybackEnvelopeWireContractByteForByte() throws {
        let data = try loadFixtureData("signing-v5-playback-envelope")
        let fixture = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let order = try #require(fixture["queryOrder"] as? [String])
        let identity = try #require(fixture["identity"] as? [String: String])
        let orderedValues = order.map { ($0, identity[$0] ?? "") }
        let bodyBase64 = try #require(fixture["body"] as? String)
        let body = try #require(Data(base64Encoded: bodyBase64))
        let expectedURL = try #require(fixture["url"] as? String)
        let expectedHeaders = try #require(fixture["headers"] as? [String: String])

        let signed = try V5Signer.signPlaybackV5(
            base: "https://example.test/model",
            orderedValues: orderedValues,
            body: body,
            now: 1800000000000,
            options: V5SignOptions(random: { 0.5 }, nonce: "synthetic", started: 1800000000000, now: 1800000000000)
        )
        #expect(signed.url == expectedURL)
        #expect(signed.headers == expectedHeaders)
    }

    @Test("V5 empty body GET matches golden vector")
    func v5EmptyBodyGetMatchesGoldenVector() throws {
        let golden = try loadGoldenJSON()
        let v5 = try #require(golden["v5EmptyGet"] as? [String: Any])
        let base = try #require(v5["base"] as? String)
        let order = try #require(v5["queryOrder"] as? [String])
        let values = try #require(v5["values"] as? [String: String])
        let ordered = order.map { ($0, values[$0] ?? "") }
        let nowMs = try #require(v5["nowMs"] as? Int64 ?? (v5["nowMs"] as? Int).map(Int64.init))
        let startedMs = try #require(v5["startedMs"] as? Int64 ?? (v5["startedMs"] as? Int).map(Int64.init))
        let nonce = try #require(v5["nonce"] as? String)
        let expectedUrl = try #require(v5["expectedUrl"] as? String)
        let expectedHeaders = try #require(v5["expectedHeaders"] as? [String: String])

        let signed = try V5Signer.signPlaybackV5(
            base: base,
            orderedValues: ordered,
            body: Data(),
            now: nowMs,
            options: V5SignOptions(random: { 0.5 }, nonce: nonce, started: startedMs, now: nowMs)
        )
        #expect(signed.url == expectedUrl)
        #expect(signed.headers == expectedHeaders)
    }

    @Test("Danmaku sign matches golden vector byte for byte")
    func danmakuSignMatchesGoldenVectorByteForByte() throws {
        let golden = try loadGoldenJSON()
        let dm = try #require(golden["danmakuSign"] as? [String: Any])
        let stampMs = try #require(dm["stampMs"] as? Int64 ?? (dm["stampMs"] as? Int).map(Int64.init))
        let stamp = try #require(dm["stamp"] as? Int64 ?? (dm["stamp"] as? Int).map(Int64.init))
        let deviceId = try #require(dm["deviceId"] as? String)
        let installId = try #require(dm["installId"] as? String)
        let nonceHex = try #require(dm["nonceHex"] as? String)
        let nonce = try #require(CryptoPrimitives.fromHex(nonceHex))
        let expectedQuery = try #require(dm["expectedQuery"] as? String)
        let expectedHeaders = try #require(dm["expectedHeaders"] as? [String: String])

        let actualQuery = DanmakuSigner.buildQuery(stampMs: stampMs, deviceId: deviceId, installId: installId)
        #expect(actualQuery == expectedQuery)

        let actualHeaders = try DanmakuSigner.signCommentHeaders(rawQuery: actualQuery, stamp: stamp, nonce: nonce)
        #expect(actualHeaders == expectedHeaders)
    }

    @Test("Spade-A key and URL decryption match golden vector")
    func spadeAKeyAndURLDecryptionMatchGoldenVector() throws {
        let golden = try loadGoldenJSON()
        let spade = try #require(golden["spade"] as? [String: Any])
        let spadeA = try #require(spade["spadeA"] as? String)
        let expectedKeyHex = try #require(spade["expectedKeyHex"] as? String)
        let seedBase64 = try #require(spade["urlSeedBase64"] as? String)
        let seed = try #require(Data(base64Encoded: seedBase64))
        let cipherUrl = try #require(spade["urlCipherBase64"] as? String)
        let expectedUrl = try #require(spade["expectedUrl"] as? String)

        let derived = try SpadeA.deriveContentKey(spadeA)
        #expect(CryptoPrimitives.hexString(Array(derived), uppercase: false) == expectedKeyHex)

        let decryptedUrl = try SpadeA.decryptSpadeURL(cipherUrl, seed: seed)
        #expect(decryptedUrl == expectedUrl)
    }
}
