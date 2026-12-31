// SPDX-License-Identifier: GPL-3.0-only

import Foundation
import Network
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

    @Test("Loopback media server health probe, preferred-port restart, occupied-port fallback, and concurrent dedup")
    func loopbackMediaServerHealthProbePortReuseAndFallback() async throws {
        let payload = Data((0..<2048).map { UInt8(($0 * 3) & 0xFF) })
        let server = LoopbackMediaServer()
        defer { server.stop() }

        // 1. Concurrent ensureRunning deduplicates cleanly to a single port
        let concurrentPorts = try await withThrowingTaskGroup(of: UInt16.self) { group in
            for _ in 0..<6 {
                group.addTask { try await server.ensureRunning() }
            }
            var ports: [UInt16] = []
            for try await p in group { ports.append(p) }
            return ports
        }
        let initialPort = try #require(concurrentPorts.first)
        #expect(initialPort > 0)
        #expect(Set(concurrentPorts).count == 1)

        let url = try await server.register(streamId: "ep-bg", source: InMemoryMediaSource(data: payload))
        #expect(server.isURLMatchingCurrentPort(url))

        // 2. Healthy server passes liveness probe without restarting
        let healthyResult = try await server.ensureHealthy()
        #expect(healthyResult.port == initialPort)
        #expect(!healthyResult.restarted)
        #expect(!healthyResult.portChanged)

        // 3. After listener is stopped (simulating iOS background socket reclaim), ensureHealthy prefers the same port
        //    and previously registered sources remain servable on the original URL
        server.stop()
        #expect(!server.isRunning)
        #expect(!server.isURLMatchingCurrentPort(url))

        let recoveredResults = try await withThrowingTaskGroup(of: LoopbackRecoveryResult.self) { group in
            for _ in 0..<4 {
                group.addTask { try await server.ensureHealthy() }
            }
            var results: [LoopbackRecoveryResult] = []
            for try await r in group { results.append(r) }
            return results
        }
        let samePortResult = try #require(recoveredResults.first)
        #expect(samePortResult.restarted)
        #expect(samePortResult.port == initialPort)
        #expect(!samePortResult.portChanged)
        #expect(Set(recoveredResults.map(\.port)).count == 1)
        #expect(server.isURLMatchingCurrentPort(url))

        let (resumedData, resumedResp) = try await URLSession.shared.data(from: url)
        #expect((resumedResp as? HTTPURLResponse)?.statusCode == 200)
        #expect(resumedData == payload)

        // 4. When previous port is occupied while stopped, ensureHealthy falls back to a new port and marks portChanged
        server.stop()
        try? await Task.sleep(nanoseconds: 120_000_000)
        let blockerParams = NWParameters.tcp
        blockerParams.allowLocalEndpointReuse = false
        let nwInitialPort = try #require(NWEndpoint.Port(rawValue: initialPort))
        blockerParams.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: nwInitialPort)
        let blocker = try NWListener(using: blockerParams)
        defer { blocker.cancel() }

        let blockerQueue = DispatchQueue(label: "com.bigli99.hongguo.test-port-blocker")
        final class BlockerOnce: @unchecked Sendable {
            private let lock = NSLock()
            private var done = false
            private let continuation: CheckedContinuation<Bool, Never>
            init(_ continuation: CheckedContinuation<Bool, Never>) { self.continuation = continuation }
            func resume(_ value: Bool) {
                let shouldResume = lock.withLock {
                    if done { return false }
                    done = true
                    return true
                }
                if shouldResume { continuation.resume(returning: value) }
            }
        }
        let blockerReady: Bool = await withCheckedContinuation { continuation in
            let once = BlockerOnce(continuation)
            blocker.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    once.resume(true)
                case .waiting, .failed, .cancelled:
                    once.resume(false)
                default:
                    break
                }
            }
            blocker.newConnectionHandler = { conn in conn.cancel() }
            blocker.start(queue: blockerQueue)
        }
        #expect(blockerReady)

        let fallbackResult = try await server.ensureHealthy()
        #expect(fallbackResult.restarted)
        #expect(fallbackResult.portChanged)
        #expect(fallbackResult.port > 0)
        #expect(fallbackResult.port != initialPort)
        #expect(!server.isURLMatchingCurrentPort(url))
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
