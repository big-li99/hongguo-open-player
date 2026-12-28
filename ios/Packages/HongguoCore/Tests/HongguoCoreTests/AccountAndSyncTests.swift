// SPDX-License-Identifier: GPL-3.0-only

import Foundation
import Testing
@testable import HongguoCore

@Suite("Account & Cloud Progress Sync")
struct AccountAndSyncTests {
    @Test("AccountCookieJar parses sid_guard expiry and filters API cookies")
    func accountCookieJarSessionAndApiFiltering() {
        var jar = AccountCookieJar()
        let nowMs: Int64 = 1_800_000_000_000
        jar.absorb(inputs: [
            WebCookieInput(name: "sessionid", value: "sess_abc", domain: ".hongguoduanju.com"),
            WebCookieInput(name: "sid_guard", value: "tok%7C1799999000%7C2592000%7CMon", domain: ".hongguoduanju.com"),
            WebCookieInput(name: "irrelevant_tracker", value: "drop_me", domain: ".hongguoduanju.com"),
            WebCookieInput(name: "fq_custom", value: "keep_me", domain: ".fqnovel.com"),
        ], nowMs: nowMs)

        let hasSess = jar.hasSession(nowMs: nowMs)
        let expMs = jar.sessionExpiresAtMs(nowMs: nowMs)
        #expect(hasSess)
        #expect(expMs == (1_799_999_000 + 2_592_000) * 1000)

        let apiCookie = jar.apiCookieString(baseCookie: "install_id=12345; store-region=cn-bj", nowMs: nowMs)
        #expect(apiCookie.contains("sessionid=sess_abc"))
        #expect(apiCookie.contains("fq_custom=keep_me"))
        #expect(apiCookie.contains("install_id=12345"))
        #expect(!apiCookie.contains("irrelevant_tracker"))
    }

    @Test("AccountClient BigInt JSON parsing and numeric history body serialization")
    func accountBigIntParsingAndNumericHistorySerialization() throws {
        let raw = "{\"code\":0,\"data\":{\"book_id\":7696091370296970265,\"vid\":7696091370296970999,\"vid_index\":5,\"current_play_time\":42500}}"
        let parsed = try AccountClient.parseBigIntSafeJSON(raw)
        let data = try #require(parsed["data"] as? [String: Any])
        #expect(data["book_id"] as? String == "7696091370296970265")
        #expect(data["vid"] as? String == "7696091370296970999")

        let rec = WatchProgressRecord(
            series_id: "7696091370296970265",
            series_title: "测试短剧",
            episode_index: 5,
            episode_count: 80,
            vid: "7696091370296970999",
            position_sec: 42.5,
            duration_sec: 120.0,
            updated_at: 1_800_000_000_000
        )
        let entry = try #require(AccountClient.buildHistoryUpdateEntry(rec))
        let bodyData = try AccountClient.serializeHistoryUpdateBody([entry])
        let bodyText = try #require(String(data: bodyData, encoding: .utf8))
        #expect(bodyText.contains("\"book_id\":7696091370296970265"))
        #expect(bodyText.contains("\"vid\":7696091370296970999"))
        #expect(!bodyText.contains("__NUM_"))
    }

    @Test("Signed account request uses 72232 for GET and 73932 for POST without injecting Cookie")
    func signedAccountRequestHeaders() throws {
        let getReq = try AppSourceClient.buildSignedAccountRequest(
            apiPath: "/reading/user/info/v1/",
            deviceId: "1624456208323876",
            iid: "1624456208327972",
            cdid: "91d56f7e-c027-4ce9-9a3c-229d59a13c3b"
        )
        #expect(getReq.httpMethod == "GET")
        #expect(getReq.value(forHTTPHeaderField: "User-Agent")?.contains("72232") == true)
        #expect(getReq.value(forHTTPHeaderField: "Cookie") == nil)
        #expect(getReq.value(forHTTPHeaderField: "x-medusa")?.isEmpty == false)

        let postReq = try AppSourceClient.buildSignedAccountRequest(
            apiPath: "/reading/bookapi/read_progress/upload/v1/",
            deviceId: "1624456208323876",
            iid: "1624456208327972",
            cdid: "91d56f7e-c027-4ce9-9a3c-229d59a13c3b",
            payloadData: Data("{\"books\":[]}".utf8)
        )
        #expect(postReq.httpMethod == "POST")
        #expect(postReq.value(forHTTPHeaderField: "User-Agent")?.contains("73932") == true)
        #expect(postReq.value(forHTTPHeaderField: "x-ss-stub")?.count == 32)
    }

    @Test("ProgressConflictResolver resolves timestamps, tolerance, and watched union")
    func conflictResolutionRules() {
        let local = WatchProgressRecord(
            series_id: "7000000001",
            series_title: "测试剧",
            episode_index: 4,
            episode_count: 60,
            vid: "7000000044",
            position_sec: 30.0,
            duration_sec: 120.0,
            watched_indexes: [1, 2, 3, 4],
            updated_at: 1_800_000_000_000
        )
        let newerCloud = CloudHistoryItem(
            seriesId: "7000000001",
            vid: "7000000088",
            title: "测试剧",
            cover: "https://p3-novel.byteimg.com/cover.jpg",
            episodeIndex: 8,
            episodeCount: 60,
            positionMs: 55_000,
            durationMs: 120_000,
            watchedAtMs: 1_800_000_010_000
        )
        let res = ProgressConflictResolver.resolve(local: local, cloud: newerCloud)
        #expect(res.winner == .cloud)
        #expect(res.merged?.episode_index == 8)
        #expect(res.merged?.position_sec == 55.0)
        #expect(res.merged?.watched_indexes == [1, 2, 3, 4, 8])

        // Equal within 1.5s tolerance
        let nearCloud = CloudHistoryItem(
            seriesId: "7000000001",
            vid: "7000000044",
            episodeIndex: 4,
            positionMs: 31_000,
            watchedAtMs: 1_800_000_050_000
        )
        let eq = ProgressConflictResolver.resolve(local: local, cloud: nearCloud)
        #expect(eq.winner == .equal)
        #expect(eq.merged?.sync_pending == false)
    }

    @Test("ProgressSyncService merges cloud history, respects tombstones, and pushes pending local records")
    func bidirectionalSyncAndTombstones() async throws {
        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("hongguo-sync-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let userStore = UserStore(directory: tempDir)
        // Local record to push
        try await userStore.updateProgress(
            seriesId: "7000000101",
            seriesTitle: "本地新剧",
            cover: "https://p3-novel.byteimg.com/local.jpg",
            episodeIndex: 3,
            episodeCount: 50,
            vid: "7000009901",
            positionSec: 45.0,
            durationSec: 120.0,
            updatedAtMs: 1_800_000_020_000
        )
        // Deleted local tombstone (should block older cloud record 7000000103)
        try await userStore.removeHistoryItem("7000000103", deletedAtMs: 1_800_000_050_000)

        let deviceStore = InMemoryDeviceStore(initial: .defaultVerified)
        let deviceManager = PlaybackDeviceManager(store: deviceStore)
        let creds = AccountCredentials(
            cookies: ["sessionid": "test_sess"],
            user: AccountUserInfo(userId: "999", name: "测试用户"),
            device: AccountDeviceSnapshot(
                deviceId: PlaybackDeviceIdentity.defaultVerified.deviceId,
                iid: PlaybackDeviceIdentity.defaultVerified.iid,
                cdid: PlaybackDeviceIdentity.defaultVerified.cdid,
                cookie: PlaybackDeviceIdentity.defaultVerified.cookie
            )
        )
        let accountStore = InMemoryAccountStore(initial: creds)

        final class UploadRecorder: @unchecked Sendable {
            private let lock = NSLock()
            var paths: [String] = []
            func append(_ path: String) {
                lock.withLock { paths.append(path) }
            }
            func snapshot() -> [String] {
                lock.withLock { paths }
            }
        }
        let recorder = UploadRecorder()

        let account = AccountClient(
            deviceManager: deviceManager,
            store: accountStore,
            transport: { req in
                let path = req.url?.path ?? ""
                recorder.append(path)
                let http = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!
                if path.contains("/read_progress/list/v1") {
                    let body = """
                    {"code":0,"data":{"video_data":[
                      {"series_id":7000000102,"vid":7000009902,"series_title":"云端热剧","vid_index":12,"episode_count":80,"current_play_time":33000,"current_total_time":110000,"last_watch_time":1800000030000},
                      {"series_id":7000000103,"vid":7000009903,"series_title":"已删除剧","vid_index":2,"current_play_time":10000,"last_watch_time":1800000010000}
                    ]}}
                    """
                    return (Data(body.utf8), http)
                }
                if path.contains("/read_history/list/v1") {
                    return (Data("{\"code\":0,\"data\":{\"data_list\":[]}}".utf8), http)
                }
                if path.contains("/multi-detail/v1") {
                    return (Data("{\"code\":0,\"data\":[]}".utf8), http)
                }
                return (Data("{\"code\":0,\"data\":{}}".utf8), http)
            }
        )

        let syncService = ProgressSyncService(account: account, userStore: userStore)
        let outcome = await syncService.syncBidirectional(mode: "auto")
        #expect(outcome.success)
        #expect(outcome.summary?.pulledMerged == 1)
        #expect(outcome.summary?.pushed == 1)

        // Cloud record 7000000102 merged
        let pulled = await userStore.progress(for: "7000000102")
        #expect(pulled?.episode_index == 12)
        #expect(pulled?.series_title == "云端热剧")
        #expect(pulled?.sync_pending == false)

        // Tombstoned 7000000103 NOT resurrected
        let resurrected = await userStore.progress(for: "7000000103")
        #expect(resurrected == nil)

        // Local record 7000000101 marked synced after dual-write upload
        let pushed = await userStore.progress(for: "7000000101")
        #expect(pushed?.sync_pending == false)
        let paths = recorder.snapshot()
        #expect(paths.contains { $0.contains("/read_history/update/v1") })
        #expect(paths.contains { $0.contains("/read_progress/upload/v1") })
    }
}
