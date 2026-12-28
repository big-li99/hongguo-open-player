// SPDX-License-Identifier: GPL-3.0-only

import Foundation
import Testing
@testable import HongguoCore

@Suite("Device, Store & Parsers")
struct DeviceStoreAndParserTests {
    @Test("ScopedCookieJar migration and scoping")
    func scopedCookieJarMigrationAndScoping() throws {
        var jar = ScopedCookieJar.fromLegacyCookieString("install_id=12345; store-region=cn-bj; ttreq=secret; other_token=dropme")
        let fqURL = URL(string: "https://api5-normal-sinfonlinea.fqnovel.com/novel/player/test")!
        let header = jar.cookieHeader(for: fqURL)
        #expect(header.contains("install_id=12345"))
        #expect(header.contains("store-region=cn-bj"))
        #expect(!header.contains("ttreq"))
        #expect(!header.contains("other_token"))

        let nowMs: Int64 = 1_800_000_000_000
        let res = jar.applySetCookieHeaders(
            [
                "ttreq=ignoreme; Domain=fqnovel.com; Path=/",
                "sid_guard=abc123; Domain=.fqnovel.com; Path=/; Secure; Max-Age=60",
                "evil=nope; Domain=other.com; Path=/",
            ],
            for: fqURL,
            nowMs: nowMs
        )
        #expect(res.accepted == 1)
        #expect(res.rejected == 2)
        #expect(jar.cookieHeader(for: fqURL, nowMs: nowMs + 30_000).contains("sid_guard=abc123"))
        #expect(!jar.cookieHeader(for: fqURL, nowMs: nowMs + 61_000).contains("sid_guard"))
    }

    @Test("PlaybackDeviceManager registration and rotation")
    func playbackDeviceRegistrationAndRotation() async throws {
        final class Counter: @unchecked Sendable {
            private let lock = NSLock()
            private var value = 0
            func next() -> Int {
                lock.withLock {
                    value += 1
                    return value
                }
            }
        }
        let store = InMemoryDeviceStore()
        let counter = Counter()
        let manager = PlaybackDeviceManager(
            store: store,
            allowDefaultFallback: false,
            transport: { req in
                let idx = counter.next()
                #expect(req.httpMethod == "POST")
                #expect(req.value(forHTTPHeaderField: "log-encode-type") == "gzip")
                let body = try #require(req.httpBody)
                #expect(Array(body.prefix(6)) == [0x74, 0x63, 0x05, 0x10, 0x00, 0x00])
                let respJSON = "{\"code\":0,\"device_id_str\":\"700000000000000\(idx)\",\"install_id_str\":\"800000000000000\(idx)\"}"
                let http = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!
                return (Data(respJSON.utf8), http)
            }
        )

        let dev1 = try await manager.getDevice()
        #expect(dev1.deviceId == "7000000000000001")
        #expect(dev1.iid == "8000000000000001")

        let dev2 = try await manager.rotateDevice()
        #expect(dev2.deviceId == "7000000000000002")
        #expect(store.load()?.deviceId == "7000000000000002")
    }

    @Test("UserStore desktop compatibility and JSON import/export")
    func userStoreDesktopCompatibilityAndImportExport() async throws {
        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("hongguo-store-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tempDir) }

        let store = UserStore(directory: tempDir)
        try await store.updateProgress(
            seriesId: "7696091370296970265",
            seriesTitle: "测试短剧",
            cover: "https://p3-novel.byteimg.com/cover.jpg",
            episodeIndex: 4,
            episodeCount: 83,
            vid: "7696091370296970999",
            positionSec: 42.5,
            durationSec: 152.0,
            updatedAtMs: 1_800_000_000_000
        )
        let isFav = try await store.toggleFavorite(seriesId: "7696091370296970265", seriesTitle: "测试短剧", cover: "https://p3-novel.byteimg.com/cover.jpg")
        #expect(isFav)
        try await store.addSearchHistory("复仇")
        try await store.addSearchHistory("甜宠")

        // Export and verify desktop JSON shape
        let exported = try await store.exportJSONData()
        let jsonObj = try #require(JSONSerialization.jsonObject(with: exported) as? [String: Any])
        #expect(jsonObj["history"] as? [String: Any] != nil)
        #expect(jsonObj["favorites"] as? [String: Any] != nil)
        #expect(jsonObj["searchHistory"] as? [String] == ["甜宠", "复仇"])

        // Reload from disk in a fresh UserStore instance
        let reloaded = UserStore(directory: tempDir)
        let rec = await reloaded.progress(for: "7696091370296970265")
        #expect(rec?.episode_index == 4)
        #expect(rec?.position_sec == 42.5)
        let favFlag = await reloaded.isFavorite("7696091370296970265")
        #expect(favFlag)

        // Delete item and verify tombstone recorded
        try await reloaded.removeHistoryItem("7696091370296970265", deletedAtMs: 1_800_000_005_000)
        let snap = await reloaded.snapshot()
        #expect(snap.history["7696091370296970265"] == nil)
        #expect(snap.deletedHistory["7696091370296970265"] == 1_800_000_005_000)
    }

    @Test("SeriesSeasonAggregator parses and sorts seasons ascending")
    func seriesSeasonAggregatorParsesAndSortsAscending() {
        let s1 = SeriesSeasonAggregator.parseSeasonInfo("豪门千金归来")
        #expect(s1.baseTitle == "豪门千金归来")
        #expect(s1.seasonNum == 1)
        #expect(!s1.isExplicit)

        let s2 = SeriesSeasonAggregator.parseSeasonInfo("豪门千金归来 第二季")
        #expect(s2.baseTitle == "豪门千金归来")
        #expect(s2.seasonNum == 2)
        #expect(s2.isExplicit)

        let s12 = SeriesSeasonAggregator.parseSeasonInfo("豪门千金归来（第十二部）")
        #expect(s12.seasonNum == 12)

        let current = SeriesDetail(seriesId: "200", seriesTitle: "豪门千金归来 第二季", cover: "", total: 60, episodes: [])
        let candidates = [
            DramaCard(seriesId: "300", seriesTitle: "豪门千金归来 Season 3", episodeCount: 70),
            DramaCard(seriesId: "100", seriesTitle: "豪门千金归来", episodeCount: 80),
            DramaCard(seriesId: "999", seriesTitle: "完全无关短剧", episodeCount: 50),
        ]
        let seasons = SeriesSeasonAggregator.aggregate(current: current, candidates: candidates)
        #expect(seasons.map(\.seriesId) == ["100", "200", "300"])
        #expect(seasons.map(\.seasonNum) == [1, 2, 3])
    }

    @Test("Danmaku parsing and App series detail parsing")
    func danmakuParsingAndAppSeriesDetailParsing() throws {
        let dmPayload: [String: Any] = [
            "code": 0,
            "data": [
                "data_list": [
                    [
                        "comment": [
                            "common": ["group_id": "1001", "status": "1", "content": ["text": "弹幕测试一", "color": "#ff0"]],
                            "expand": ["offset_time": 1500],
                            "stat": ["digg_count": 7],
                        ],
                    ],
                    [
                        "comment": [
                            "common": ["group_id": "1001", "status": "2", "content": ["text": "隐藏弹幕"]],
                            "expand": ["offset_time": 2000],
                        ],
                    ],
                ],
                "common_list_info": [
                    "has_more": true,
                    "cursor": "{\"end_offset_time\":30000}",
                ],
            ],
        ]
        let parsed = DanmakuClient.parsePage(payload: dmPayload, vid: "1001")
        #expect(parsed.items.count == 1)
        #expect(parsed.items[0].text == "弹幕测试一")
        #expect(parsed.items[0].color == "#FFFF00")
        #expect(parsed.items[0].likes == 7)
        #expect(parsed.nextMs == 30000)

        let detailResp: [String: Any] = [
            "code": 0,
            "data": [
                "7696091370296970265": [
                    "video_data": [
                        "series_id_str": "7696091370296970265",
                        "series_title": "样本短剧",
                        "series_intro": "一段简介",
                        "series_cover": "https://p3-novel.byteimg.com/novel-pic/abc~tplv-noop.heic",
                        "video_list": [
                            ["vid": "10002", "vid_index": 2, "title": "第二集"],
                            ["vid": "10001", "vid_index": 1, "title": "一段简介"],
                        ],
                    ],
                ],
            ],
        ]
        let detail = try AppSourceClient.parseAppSeriesDetail(resp: detailResp, seriesId: "7696091370296970265")
        #expect(detail.episodes.map(\.vid) == ["10001", "10002"])
        #expect(detail.episodes[0].title == "") // Synopsis repeated as title is stripped
        #expect(detail.cover == "https://p3-novel.byteimg.com/novel-pic/abc~tplv-shrink:640:0.image")
    }
}
