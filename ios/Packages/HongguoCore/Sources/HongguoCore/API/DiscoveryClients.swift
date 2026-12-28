// SPDX-License-Identifier: GPL-3.0-only
// Catalog, Recommendation, and dual-channel Search clients matching
// hongguo-app-catalog.js, hongguo-recommend.js, hongguo-search.js, hongguo-app-search.js, and search-relevance.js.

import Foundation

public enum SearchRelevance {
    public static func cleanTitle(_ value: String) -> String {
        let noTags = value.replacingOccurrences(of: "<[^>]*>", with: "", options: .regularExpression)
        return noTags
            .replacingOccurrences(of: "&amp;", with: "&")
            .replacingOccurrences(of: "&lt;", with: "<")
            .replacingOccurrences(of: "&gt;", with: ">")
            .replacingOccurrences(of: "&quot;", with: "\"")
            .replacingOccurrences(of: "&#39;", with: "'")
            .replacingOccurrences(of: "&#039;", with: "'")
            .replacingOccurrences(of: "&nbsp;", with: " ", options: .caseInsensitive)
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func normalize(_ text: String) -> String {
        cleanTitle(text).precomposedStringWithCompatibilityMapping.lowercased()
    }

    public static func matches(keyword: String, fields: [String]) -> Bool {
        let terms = normalize(keyword).split(whereSeparator: \.isWhitespace).map(String.init)
        if terms.isEmpty { return true }
        let combined = fields.map(normalize).joined(separator: " ")
        return terms.allSatisfy { combined.contains($0) }
    }
}

// MARK: - CatalogClient

public actor CatalogClient {
    private static let categoryAPI = "/reading/distribution/category/landpage/v/"
    private static let rankAPI = "/reading/bookapi/bookmall/cell/change/v"

    private struct Cursor {
        let offset: Int
        let sessionId: String
    }

    private struct SessionState {
        var expiresAtMs: Int64
        var genres: [GenreOption]
        var pages: [Int: CatalogPage]
        var cursors: [Int: Cursor]
    }

    private let appSource: AppSourceClient
    private var sessions: [String: SessionState] = [:]

    public init(appSource: AppSourceClient) {
        self.appSource = appSource
    }

    public func clearCache() {
        sessions.removeAll()
    }

    public func browse(
        category: CatalogCategory = .hotDrama,
        genre: String = "",
        page: Int = 1,
        forceRefresh: Bool = false
    ) async throws -> CatalogPage {
        guard page >= 1 && page <= 50 else {
            throw AppSourceError.invalidInput("页码需为 1 至 50 的整数")
        }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let key = "\(category.rawValue)\0\(genre)"

        if let existing = sessions[key], existing.expiresAtMs <= nowMs || (forceRefresh && page == 1) {
            sessions.removeValue(forKey: key)
        }
        if sessions[key] == nil {
            guard page == 1 else {
                throw AppSourceError.invalidInput("分页记录已失效，请重新加载第 1 页")
            }
            sessions[key] = SessionState(
                expiresAtMs: nowMs + 120_000,
                genres: [],
                pages: [:],
                cursors: [1: Cursor(offset: 0, sessionId: "")]
            )
            if sessions.count > 32, let oldest = sessions.min(by: { $0.value.expiresAtMs < $1.value.expiresAtMs })?.key {
                sessions.removeValue(forKey: oldest)
            }
        }

        if !forceRefresh, let cached = sessions[key]?.pages[page] {
            return cached
        }
        guard let cursor = sessions[key]?.cursors[page] else {
            throw AppSourceError.invalidInput("尚无该页游标，请逐页浏览或刷新")
        }

        let req: URLRequest
        if category.isRanking {
            let pair = Self.rankParams(for: category)
            let values: [(String, String)] = [
                ("tab_type", page == 1 ? "26" : "18"),
                ("client_req_type", "2"),
                ("client_template", "2"),
                ("background_selected_items", ""),
                ("category_id", "0"),
                ("limit", "20"),
                ("cell_sub_id", "0"),
                ("gender", "2"),
                ("cell_id", "7470092475068071998"),
                ("selected_items", pair.0),
                ("sub_selected_items", pair.1),
                ("panel_selected_items", ""),
                ("offset", String(cursor.offset)),
                ("session_id", cursor.sessionId),
                ("filter_ids", ""),
                ("unlimited_selector_change_type", "0"),
            ]
            req = try await appSource.buildMetadataRequest(apiPath: Self.rankAPI, queryValues: values, payloadData: nil)
        } else {
            let pair = Self.categoryParams(for: category)
            let body: [String: Any] = [
                "filter_ids": "",
                "req_scene": pair.0,
                "offset": cursor.offset,
                "need_selector_panel": page == 1,
                "limit": 15,
                "select_items": [
                    "genre": [pair.1],
                    "sort": ["hot_score"],
                    "category_dim_theme": genre.isEmpty ? [] : [genre],
                    "category_dim_role": [],
                    "category_dim_epoch": [],
                    "gender": [],
                    "online_time": [],
                    "creation_status": [],
                ],
                "session_id": cursor.sessionId,
                "req_type": page == 1 ? "default" : "only_content",
                "client_req_type": 3,
            ]
            let bodyData = try JSONSerialization.data(withJSONObject: body, options: [])
            req = try await appSource.buildMetadataRequest(apiPath: Self.categoryAPI, queryValues: [], payloadData: bodyData)
        }

        let payloadData = try await appSource.requestRawJSONData(req, timeoutSeconds: 10)
        guard let payload = try? JSONSerialization.jsonObject(with: payloadData) as? [String: Any] else {
            throw AppSourceError.invalidResponse("App 目录返回异常数据")
        }
        guard (AppSourceClient.intValue(payload["code"]) ?? -1) == 0,
              let data = payload["data"] as? [String: Any] else {
            throw AppSourceError.businessRejected("App 目录服务暂不可用")
        }

        var genres = sessions[key]?.genres ?? []
        let rows: [[String: Any]]
        let view = data["cell_view"] as? [String: Any]
        if category.isRanking {
            let cellData = (view?["cell_data"] as? [[String: Any]]) ?? []
            var collected: [[String: Any]] = []
            for cell in cellData {
                if let list = cell["video_data"] as? [[String: Any]] {
                    collected.append(contentsOf: list)
                } else if let single = cell["video_data"] as? [String: Any] {
                    collected.append(single)
                }
            }
            rows = collected
        } else {
            rows = (data["video_data"] as? [[String: Any]]) ?? []
            if let selectorRows = data["selector_rows"] as? [[String: Any]], page == 1 || !selectorRows.isEmpty {
                if let themeRow = selectorRows.first(where: { ($0["type"] as? String) == "category_dim_theme" }),
                   let items = themeRow["items"] as? [[String: Any]] {
                    var seen = Set<String>()
                    var parsedGenres: [GenreOption] = []
                    for item in items {
                        let slug = AppSourceClient.stringValue(item["selector_item_id"])
                        let label = SearchRelevance.cleanTitle(AppSourceClient.stringValue(item["show_name"]))
                        if slug.hasPrefix("cate_"), !label.isEmpty, !seen.contains(slug) {
                            seen.insert(slug)
                            parsedGenres.append(GenreOption(slug: slug, label: label))
                        }
                    }
                    genres = parsedGenres
                }
            }
        }

        let allowedTypes: Set<Int>
        switch category {
        case .hotDrama: allowedTypes = [1, 1004]
        case .realDrama, .hotRealDrama: allowedTypes = [1]
        case .comicDrama, .hotComicDrama, .aiDrama, .hotAiDrama: allowedTypes = [1004]
        }

        let cards = Self.parseCards(rows: rows, allowedContentTypes: allowedTypes)
        let hasMoreRaw = (data["has_more"] as? Bool) ?? (view?["has_more"] as? Bool) ?? false
        let nextOffset = AppSourceClient.intValue(data["next_offset"] ?? view?["next_offset"])
        let nextSessionId = AppSourceClient.stringValue(data["session_id"] ?? view?["session_id"])
        let canContinue = hasMoreRaw && page < 50 && (nextOffset ?? 0) > cursor.offset && !nextSessionId.isEmpty

        let result = CatalogPage(results: cards, page: page, hasMore: canContinue, genres: genres)
        sessions[key]?.genres = genres
        sessions[key]?.pages[page] = result
        if canContinue, let nextOffset {
            sessions[key]?.cursors[page + 1] = Cursor(offset: nextOffset, sessionId: nextSessionId)
        } else {
            sessions[key]?.cursors.removeValue(forKey: page + 1)
        }
        return result
    }

    private static func rankParams(for category: CatalogCategory) -> (String, String) {
        switch category {
        case .hotDrama: return ("all", "ranklist_hot_play_sc")
        case .hotRealDrama: return ("human", "human_hot_play")
        case .hotComicDrama: return ("comic_series_rank", "comic_series_hot_play")
        case .hotAiDrama: return ("ai_playlet", "ai_playlet_hot_play")
        default: return ("all", "ranklist_hot_play_sc")
        }
    }

    private static func categoryParams(for category: CatalogCategory) -> (String, String) {
        switch category {
        case .realDrama: return ("default", "short_play")
        case .comicDrama: return ("comic_series", "comic_series")
        case .aiDrama: return ("ai_series", "ai_series")
        default: return ("default", "short_play")
        }
    }

    private static func parseCards(rows: [[String: Any]], allowedContentTypes: Set<Int>) -> [DramaCard] {
        var seen = Set<String>()
        var out: [DramaCard] = []
        for video in rows {
            let sid = AppSourceClient.stringValue(video["series_id"])
            let title = SearchRelevance.cleanTitle(AppSourceClient.stringValue(video["title"] ?? video["series_title"] ?? video["series_name"]))
            let contentType = AppSourceClient.intValue(video["content_type"]) ?? 0
            guard !sid.isEmpty, sid.allSatisfy({ $0.isASCII && $0.isNumber }),
                  !title.isEmpty, !seen.contains(sid), allowedContentTypes.contains(contentType) else {
                continue
            }
            seen.insert(sid)
            let subList = (video["sub_title_list"] as? [[String: Any]]) ?? []
            let tags = subList
                .map { SearchRelevance.cleanTitle(AppSourceClient.stringValue($0["content"])) }
                .filter { !$0.isEmpty }
                .prefix(4)
            out.append(DramaCard(
                seriesId: sid,
                seriesTitle: title,
                cover: AppSourceClient.normalizeAppImageURL(AppSourceClient.stringValue(video["cover"])),
                episodeCount: AppSourceClient.intValue(video["episode_cnt"]) ?? 0,
                description: SearchRelevance.cleanTitle(AppSourceClient.stringValue(video["video_desc"] ?? video["series_intro"])),
                tags: Array(tags)
            ))
        }
        return out
    }
}

// MARK: - RecommendClient

public actor RecommendClient {
    private static let tabAPI = "/reading/bookapi/bookmall/tab/v"
    private static let cellChangeAPI = "/reading/bookapi/bookmall/cell/change/v"
    private static let recommendTabType = "8"
    private static let defaultCellId = "6952850996422770718"
    private static let defaultClientTemplate = "12"
    private static let minInitialBatch = 12

    private struct SessionState {
        var sessionId: String
        var cellId: String
        var clientTemplate: String
        var nextOffset: Int
        var hasMore: Bool
        var seenIds: Set<String>
        var expiresAtMs: Int64
    }

    private let appSource: AppSourceClient
    private var sessions: [String: SessionState] = [:]

    public init(appSource: AppSourceClient) {
        self.appSource = appSource
    }

    public func clearSessions() {
        sessions.removeAll()
    }

    public func fetch(cursor: String? = nil, refresh: Bool = false) async throws -> RecommendPage {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        sessions = sessions.filter { $0.value.expiresAtMs > nowMs }

        if let cursor, !cursor.isEmpty, !refresh {
            guard var state = sessions[cursor] else {
                throw AppSourceError.invalidInput("推荐会话已过期，请刷新推荐")
            }
            guard state.hasMore else {
                return RecommendPage(results: [], nextCursor: nil, hasMore: false)
            }
            let values = Self.cellChangeParams(
                cellId: state.cellId,
                clientTemplate: state.clientTemplate,
                offset: state.nextOffset,
                sessionId: state.sessionId
            )
            let req = try await appSource.buildMetadataRequest(apiPath: Self.cellChangeAPI, queryValues: values)
            let rawData = try await appSource.requestRawJSONData(req, timeoutSeconds: 12)
            guard let payload = try? JSONSerialization.jsonObject(with: rawData) as? [String: Any] else {
                throw AppSourceError.invalidResponse("官方推荐翻页返回异常数据")
            }
            let parsed = try Self.parseCellChange(payload, fallbackSessionId: state.sessionId, excludeIds: state.seenIds)
            for item in parsed.results { state.seenIds.insert(item.seriesId) }
            state.sessionId = parsed.sessionId
            if let next = parsed.nextOffset { state.nextOffset = next }
            state.hasMore = parsed.hasMore
            state.expiresAtMs = nowMs + 600_000
            sessions[cursor] = state
            return RecommendPage(results: parsed.results, nextCursor: state.hasMore ? cursor : nil, hasMore: state.hasMore)
        }

        // Initial batch
        let tabValues: [(String, String)] = [
            ("tab_type", Self.recommendTabType),
            ("gender", "2"),
            ("is_first_enter", "1"),
            ("need_personal_recommend", "1"),
            ("offset", "0"),
            ("limit", "20"),
        ]
        let req = try await appSource.buildMetadataRequest(apiPath: Self.tabAPI, queryValues: tabValues)
        let rawTabData = try await appSource.requestRawJSONData(req, timeoutSeconds: 12)
        guard let payload = try? JSONSerialization.jsonObject(with: rawTabData) as? [String: Any] else {
            throw AppSourceError.invalidResponse("官方推荐接口返回异常数据")
        }
        var parsed = try Self.parseTab(payload)
        var seenIds = Set(parsed.results.map(\.seriesId))
        var combined = parsed.results

        // Auto top-up when first mobile batch returns fewer than 12 cards
        if combined.count < Self.minInitialBatch && parsed.hasMore && !parsed.sessionId.isEmpty && parsed.nextOffset > 0 {
            do {
                let changeValues = Self.cellChangeParams(
                    cellId: parsed.cellId,
                    clientTemplate: parsed.clientTemplate,
                    offset: parsed.nextOffset,
                    sessionId: parsed.sessionId
                )
                let changeReq = try await appSource.buildMetadataRequest(apiPath: Self.cellChangeAPI, queryValues: changeValues)
                let rawChangeData = try await appSource.requestRawJSONData(changeReq, timeoutSeconds: 10)
                guard let changePayload = try? JSONSerialization.jsonObject(with: rawChangeData) as? [String: Any] else {
                    throw AppSourceError.invalidResponse("官方推荐翻页返回异常数据")
                }
                let page2 = try Self.parseCellChange(changePayload, fallbackSessionId: parsed.sessionId, excludeIds: seenIds)
                for item in page2.results {
                    seenIds.insert(item.seriesId)
                    combined.append(item)
                }
                parsed.sessionId = page2.sessionId
                if let next = page2.nextOffset, next > parsed.nextOffset { parsed.nextOffset = next }
                parsed.hasMore = page2.hasMore
            } catch {
                CoreLogger.shared.warn("Recommend", "首屏补充批次失败，保留首批 \(combined.count) 条")
            }
        }

        let token = UUID().uuidString
        sessions[token] = SessionState(
            sessionId: parsed.sessionId,
            cellId: parsed.cellId,
            clientTemplate: parsed.clientTemplate,
            nextOffset: parsed.nextOffset,
            hasMore: parsed.hasMore,
            seenIds: seenIds,
            expiresAtMs: nowMs + 600_000
        )
        return RecommendPage(results: combined, nextCursor: parsed.hasMore ? token : nil, hasMore: parsed.hasMore)
    }

    private static func cellChangeParams(cellId: String, clientTemplate: String, offset: Int, sessionId: String) -> [(String, String)] {
        [
            ("tab_type", recommendTabType),
            ("client_req_type", "2"),
            ("client_template", clientTemplate.isEmpty ? defaultClientTemplate : clientTemplate),
            ("category_id", "0"),
            ("limit", "20"),
            ("cell_sub_id", "0"),
            ("gender", "2"),
            ("cell_id", cellId.isEmpty ? defaultCellId : cellId),
            ("selected_items", "all"),
            ("sub_selected_items", ""),
            ("offset", String(offset)),
            ("session_id", sessionId),
            ("filter_ids", ""),
            ("unlimited_selector_change_type", "0"),
        ]
    }

    private struct ParsedTab {
        var results: [DramaCard]
        var sessionId: String
        var nextOffset: Int
        var cellId: String
        var clientTemplate: String
        var hasMore: Bool
    }

    private static func parseTab(_ payload: [String: Any]) throws -> ParsedTab {
        guard (AppSourceClient.intValue(payload["code"]) ?? -1) == 0,
              let data = payload["data"] as? [String: Any],
              let tabItems = data["tab_item"] as? [[String: Any]], !tabItems.isEmpty else {
            throw AppSourceError.invalidResponse("官方推荐接口缺少频道数据")
        }
        let tab = tabItems.first(where: { AppSourceClient.stringValue($0["tab_type"]) == recommendTabType })
            ?? tabItems.first(where: { !(($0["cell_data"] as? [Any]) ?? []).isEmpty })
        guard let tab, let cellData = tab["cell_data"] as? [[String: Any]], !cellData.isEmpty else {
            throw AppSourceError.invalidResponse("官方推荐接口未返回推荐模块")
        }
        let recCell = cellData.first(where: { ($0["use_recommend"] as? Bool) == true && $0["cell_data"] is [Any] })
            ?? cellData.first(where: { $0["cell_data"] is [Any] })
            ?? cellData[0]

        let rows = extractVideos(from: recCell["cell_data"] as? [[String: Any]] ?? [])
        let cards = parseRecommendCards(rows: rows, excludeIds: nil)
        let sessionId = AppSourceClient.stringValue(tab["session_id"] ?? recCell["session_id"])
        let nextOffset = AppSourceClient.intValue(recCell["next_offset"] ?? tab["next_offset"]) ?? cards.count
        let cellIdStr = AppSourceClient.stringValue(recCell["cell_id_str"] ?? recCell["cell_id"])
        let cellId = (cellIdStr.count >= 6 && cellIdStr.allSatisfy(\.isNumber)) ? cellIdStr : defaultCellId
        let clientTemplate = {
            let t = AppSourceClient.stringValue(tab["client_template"])
            return t.isEmpty ? defaultClientTemplate : t
        }()
        let hasMore = !sessionId.isEmpty && nextOffset > 0 && (
            (tab["bottom_unlimited"] as? Bool) == true
                || (tab["has_more"] as? Bool) == true
                || (recCell["has_more"] as? Bool) == true
                || !cards.isEmpty
        )
        return ParsedTab(results: cards, sessionId: sessionId, nextOffset: nextOffset, cellId: cellId, clientTemplate: clientTemplate, hasMore: hasMore)
    }

    private static func parseCellChange(_ payload: [String: Any], fallbackSessionId: String, excludeIds: Set<String>) throws -> (results: [DramaCard], sessionId: String, nextOffset: Int?, hasMore: Bool) {
        guard (AppSourceClient.intValue(payload["code"]) ?? -1) == 0,
              let data = payload["data"] as? [String: Any],
              let view = data["cell_view"] as? [String: Any],
              let cellData = view["cell_data"] as? [[String: Any]] else {
            throw AppSourceError.invalidResponse("官方推荐翻页缺少列表数据")
        }
        let rows = extractVideos(from: cellData)
        let cards = parseRecommendCards(rows: rows, excludeIds: excludeIds)
        let rawHasMore = (data["has_more"] as? Bool) ?? (view["has_more"] as? Bool) ?? false
        let nextOffset = AppSourceClient.intValue(data["next_offset"] ?? view["next_offset"])
        let sidRaw = AppSourceClient.stringValue(data["session_id"] ?? view["session_id"])
        let sessionId = sidRaw.isEmpty ? fallbackSessionId : sidRaw
        let hasMore = rawHasMore && (nextOffset ?? 0) > 0 && !sessionId.isEmpty
        return (cards, sessionId, nextOffset, hasMore)
    }

    private static func extractVideos(from cellData: [[String: Any]]) -> [[String: Any]] {
        var rows: [[String: Any]] = []
        for entry in cellData {
            if let list = entry["video_data"] as? [[String: Any]] {
                rows.append(contentsOf: list)
            } else if let single = entry["video_data"] as? [String: Any] {
                rows.append(single)
            }
        }
        return rows
    }

    private static func parseRecommendCards(rows: [[String: Any]], excludeIds: Set<String>?) -> [DramaCard] {
        var seen = Set<String>()
        var out: [DramaCard] = []
        for video in rows {
            let sid = AppSourceClient.stringValue(video["series_id"])
            let title = SearchRelevance.cleanTitle(AppSourceClient.stringValue(video["title"] ?? video["series_title"] ?? video["series_name"]))
            let contentType = AppSourceClient.intValue(video["content_type"]) ?? 0
            guard !sid.isEmpty, sid.allSatisfy({ $0.isASCII && $0.isNumber }),
                  !title.isEmpty, (contentType == 1 || contentType == 1004),
                  !seen.contains(sid), excludeIds?.contains(sid) != true else {
                continue
            }
            seen.insert(sid)

            let tagInfo = video["tag_info"] as? [String: Any]
            let coverTags = (video["cover_tag_info_list"] as? [[String: Any]]) ?? []
            let primaryCoverTag = coverTags.first { AppSourceClient.intValue($0["position"]) == 1 && !AppSourceClient.stringValue($0["text"]).isEmpty }
            let cornerBadge = SearchRelevance.cleanTitle(AppSourceClient.stringValue(tagInfo?["text"] ?? primaryCoverTag?["text"]))
            let cornerType = cornerBadge.contains("爆") ? "hot" : cornerBadge.contains("新") ? "new" : (cornerBadge.isEmpty ? "" : "default")
            let heatText = SearchRelevance.cleanTitle(AppSourceClient.stringValue(video["rec_text"]))

            var tags: [String] = []
            if let subs = video["sub_title_list"] as? [[String: Any]] {
                for s in subs {
                    let t = SearchRelevance.cleanTitle(AppSourceClient.stringValue(s["content"]))
                    if !t.isEmpty && !tags.contains(t) && tags.count < 4 { tags.append(t) }
                }
            }

            out.append(DramaCard(
                seriesId: sid,
                seriesTitle: title,
                cover: AppSourceClient.normalizeAppImageURL(AppSourceClient.stringValue(video["cover"])),
                episodeCount: AppSourceClient.intValue(video["episode_cnt"]) ?? 0,
                description: SearchRelevance.cleanTitle(AppSourceClient.stringValue(video["video_desc"] ?? video["series_intro"])),
                tags: tags,
                cornerBadge: cornerBadge,
                cornerBadgeType: cornerType,
                heatText: heatText
            ))
        }
        return out
    }
}

// MARK: - SearchClient (Web primary + Signed App fallback)

public actor SearchClient {
    private static let webEndpoint = "https://hongguoduanju.com/api/search/result"
    private static let webUA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36"

    private struct AppSearchSession {
        var expiresAtMs: Int64
        var cursors: [Int: SearchCursor]
    }

    private let appSource: AppSourceClient
    private let session: URLSession
    private var appSessions: [String: AppSearchSession] = [:]

    public init(appSource: AppSourceClient, session: URLSession = .shared) {
        self.appSource = appSource
        self.session = session
    }

    public func search(keyword: String, page: Int = 1) async throws -> SearchPage {
        let cleanKw = keyword.precomposedStringWithCompatibilityMapping.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleanKw.isEmpty {
            return SearchPage(results: [], page: 1, hasMore: false)
        }
        guard cleanKw.count <= 80, page >= 1 && page <= 50 else {
            throw AppSourceError.invalidInput("搜索词或页码参数无效")
        }

        // 1. Try web search first
        do {
            return try await searchWeb(keyword: cleanKw, page: page)
        } catch {
            CoreLogger.shared.warn("Search", "Web 搜索失败，回退至 App 签名搜索: \(error.localizedDescription)")
        }

        // 2. Fallback to signed App search
        return try await searchApp(keyword: cleanKw, page: page)
    }

    private func searchWeb(keyword: String, page: Int) async throws -> SearchPage {
        var comps = URLComponents(string: Self.webEndpoint)!
        comps.queryItems = [
            URLQueryItem(name: "aid", value: "8662"),
            URLQueryItem(name: "query", value: keyword),
            URLQueryItem(name: "page", value: String(page)),
        ]
        var req = URLRequest(url: comps.url!)
        req.timeoutInterval = 8
        req.setValue(Self.webUA, forHTTPHeaderField: "User-Agent")
        req.setValue("application/json, text/plain, */*", forHTTPHeaderField: "Accept")
        req.setValue("https://hongguoduanju.com/", forHTTPHeaderField: "Referer")

        let (data, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse, http.statusCode == 200,
              let payload = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let list = payload["searchList"] as? [[String: Any]] else {
            throw AppSourceError.invalidResponse("Web 搜索返回异常数据")
        }

        var seen = Set<String>()
        var results: [DramaCard] = []
        for item in list {
            let vd = (item["video_data"] as? [String: Any]).flatMap { $0.isEmpty ? nil : $0 } ?? item
            let sid = AppSourceClient.stringValue(vd["series_id"] ?? item["series_id"] ?? item["keyword"])
            let title = SearchRelevance.cleanTitle(AppSourceClient.stringValue(vd["series_name"] ?? vd["series_title"] ?? item["name"] ?? vd["title"]))
            guard sid.count >= 6, sid.allSatisfy({ $0.isASCII && $0.isNumber }), !title.isEmpty, !seen.contains(sid) else { continue }
            seen.insert(sid)

            let intro = SearchRelevance.cleanTitle(AppSourceClient.stringValue(vd["series_intro"]))
            let tags = extractTags(from: vd)
            guard SearchRelevance.matches(keyword: keyword, fields: [title, intro] + tags) else { continue }

            let epCount = AppSourceClient.intValue(vd["episode_cnt"]) ?? 0
            let cover = AppSourceClient.normalizeAppImageURL(AppSourceClient.stringValue(vd["series_cover"] ?? vd["cover"]))
            results.append(DramaCard(
                seriesId: sid,
                seriesTitle: title,
                cover: cover,
                episodeCount: epCount,
                description: intro,
                tags: tags
            ))
        }
        let hasMore = (payload["hasMore"] as? Bool) == true && !results.isEmpty
        return SearchPage(results: results, page: page, hasMore: hasMore, channel: "web")
    }

    private func searchApp(keyword: String, page: Int) async throws -> SearchPage {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        if page == 1 || (appSessions[keyword]?.expiresAtMs ?? 0) <= nowMs {
            appSessions[keyword] = AppSearchSession(expiresAtMs: nowMs + 120_000, cursors: [:])
        }
        let cursor = appSessions[keyword]?.cursors[page]
        let req = try await appSource.buildSignedSearchRequest(keyword: keyword, page: page, cursor: cursor)
        let rawData = try await appSource.requestRawJSONData(req, timeoutSeconds: 8)
        guard let payload = try? JSONSerialization.jsonObject(with: rawData) as? [String: Any] else {
            throw AppSourceError.invalidResponse("App 搜索返回异常数据")
        }
        guard (AppSourceClient.intValue(payload["code"]) ?? 0) == 0 else {
            throw AppSourceError.businessRejected("App 搜索返回业务错误")
        }
        let tabs = (payload["search_tabs"] as? [[String: Any]])
            ?? ((payload["data"] as? [String: Any])?["search_tabs"] as? [[String: Any]])
            ?? []
        guard let tab = tabs.first(where: { AppSourceClient.intValue($0["tab_type"]) == 11 }) else {
            throw AppSourceError.invalidResponse("App 搜索暂未返回短剧结果")
        }

        var seen = Set<String>()
        var results: [DramaCard] = []
        let cells = (tab["data"] as? [[String: Any]]) ?? []
        for cell in cells {
            var videos: [[String: Any]] = []
            collectVideos(from: cell, depth: 0, into: &videos)
            for video in videos {
                let sid = AppSourceClient.stringValue(video["series_id"])
                guard !sid.isEmpty, sid.allSatisfy({ $0.isASCII && $0.isNumber }), !seen.contains(sid) else { continue }
                let detail = video["video_detail"] as? [String: Any]
                let title = SearchRelevance.cleanTitle(AppSourceClient.stringValue(video["title"] ?? detail?["series_title"] ?? cell["cell_name"]))
                guard !title.isEmpty else { continue }
                seen.insert(sid)

                let intro = SearchRelevance.cleanTitle(AppSourceClient.stringValue(video["series_intro"] ?? video["video_desc"] ?? detail?["series_intro"]))
                let tags = extractTags(from: video)
                guard SearchRelevance.matches(keyword: keyword, fields: [title, intro] + tags) else { continue }
                let cover = AppSourceClient.normalizeAppImageURL(AppSourceClient.stringValue(video["cover"] ?? detail?["series_cover"]))
                let epCount = AppSourceClient.intValue(video["episode_cnt"] ?? video["episode_count"] ?? detail?["episode_cnt"]) ?? 0
                results.append(DramaCard(
                    seriesId: sid,
                    seriesTitle: title,
                    cover: cover,
                    episodeCount: epCount,
                    description: intro,
                    tags: tags
                ))
            }
        }

        let hasMore = !results.isEmpty && (tab["has_more"] as? Bool) == true && page < 50
        let nextCursor = SearchCursor(
            searchId: AppSourceClient.stringValue(tab["search_id"]),
            passback: AppSourceClient.stringValue(tab["passback"]),
            nextOffset: AppSourceClient.intValue(tab["next_offset"])
        )
        if hasMore {
            appSessions[keyword]?.cursors[page + 1] = nextCursor
        }
        return SearchPage(results: results, page: page, hasMore: hasMore, channel: "app", cursor: nextCursor)
    }

    private func collectVideos(from cell: [String: Any], depth: Int, into out: inout [[String: Any]]) {
        guard depth <= 3 else { return }
        if let arr = cell["video_data"] as? [[String: Any]] {
            out.append(contentsOf: arr)
        } else if let single = cell["video_data"] as? [String: Any] {
            out.append(single)
        }
        if let children = cell["cell_data"] as? [[String: Any]] {
            for child in children { collectVideos(from: child, depth: depth + 1, into: &out) }
        }
        if let lynxStr = cell["lynx_data"] as? String,
           let data = lynxStr.data(using: .utf8),
           let lynx = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
            collectVideos(from: lynx, depth: depth + 1, into: &out)
        }
    }

    private func extractTags(from video: [String: Any]) -> [String] {
        var tags: [String] = []
        let rawList = (video["tags"] as? [Any]) ?? (video["category_list"] as? [Any]) ?? []
        for item in rawList {
            let label: String
            if let s = item as? String {
                label = s
            } else if let d = item as? [String: Any] {
                label = AppSourceClient.stringValue(d["name"] ?? d["tag_name"] ?? d["title"] ?? d["content"])
            } else {
                label = ""
            }
            let cleaned = SearchRelevance.cleanTitle(label)
            if !cleaned.isEmpty && !tags.contains(cleaned) && tags.count < 4 {
                tags.append(cleaned)
            }
        }
        return tags
    }
}
