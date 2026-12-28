// SPDX-License-Identifier: GPL-3.0-only
// Domain models shared across HongguoCore services and the iOS SwiftUI app.

import Foundation

public enum CatalogCategory: String, CaseIterable, Codable, Sendable, Identifiable {
    case hotDrama = "hot-drama"
    case hotRealDrama = "hot-real-drama"
    case hotComicDrama = "hot-comic-drama"
    case hotAiDrama = "hot-ai-drama"
    case realDrama = "real-drama"
    case comicDrama = "comic-drama"
    case aiDrama = "ai-drama"

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .hotDrama: return "热门短剧"
        case .hotRealDrama: return "热播真人"
        case .hotComicDrama: return "热播漫剧"
        case .hotAiDrama: return "热播AI"
        case .realDrama: return "真人短剧"
        case .comicDrama: return "漫剧"
        case .aiDrama: return "AI短剧"
        }
    }

    public var isRanking: Bool {
        switch self {
        case .hotDrama, .hotRealDrama, .hotComicDrama, .hotAiDrama: return true
        case .realDrama, .comicDrama, .aiDrama: return false
        }
    }
}

public struct GenreOption: Codable, Sendable, Equatable, Identifiable {
    public var id: String { slug }
    public let slug: String
    public let label: String

    public init(slug: String, label: String) {
        self.slug = slug
        self.label = label
    }
}

public struct DramaCard: Codable, Sendable, Equatable, Identifiable {
    public var id: String { seriesId }
    public let seriesId: String
    public let seriesTitle: String
    public let cover: String
    public let episodeCount: Int
    public let description: String
    public let tags: [String]
    public let cornerBadge: String
    public let cornerBadgeType: String
    public let genreBadge: String
    public let rankTag: String
    public let highlightTag: String
    public let heatText: String
    public let source: String
    public let url: String

    public init(
        seriesId: String,
        seriesTitle: String,
        cover: String = "",
        episodeCount: Int = 0,
        description: String = "",
        tags: [String] = [],
        cornerBadge: String = "",
        cornerBadgeType: String = "",
        genreBadge: String = "",
        rankTag: String = "",
        highlightTag: String = "",
        heatText: String = "",
        source: String = "hongguo",
        url: String = ""
    ) {
        self.seriesId = seriesId
        self.seriesTitle = seriesTitle
        self.cover = cover
        self.episodeCount = episodeCount
        self.description = description
        self.tags = tags
        self.cornerBadge = cornerBadge
        self.cornerBadgeType = cornerBadgeType
        self.genreBadge = genreBadge
        self.rankTag = rankTag
        self.highlightTag = highlightTag
        self.heatText = heatText
        self.source = source
        self.url = url.isEmpty ? "https://hongguoduanju.com/detail?series_id=\(seriesId)" : url
    }
}

public struct EpisodeItem: Codable, Sendable, Equatable, Identifiable {
    public var id: String { vid }
    public let vid: String
    public let vidIndex: Int
    public let title: String
    public let seriesId: String
    public let seriesTitle: String
    public let cover: String

    public init(
        vid: String,
        vidIndex: Int,
        title: String = "",
        seriesId: String,
        seriesTitle: String,
        cover: String = ""
    ) {
        self.vid = vid
        self.vidIndex = vidIndex
        self.title = title
        self.seriesId = seriesId
        self.seriesTitle = seriesTitle
        self.cover = cover
    }
}

public struct SocialInfo: Codable, Sendable, Equatable {
    public let rating: Double?
    public let ratingCount: String
    public let hotText: String
    public let likeCount: String
    public let favoriteCount: String

    public init(
        rating: Double? = nil,
        ratingCount: String = "",
        hotText: String = "",
        likeCount: String = "",
        favoriteCount: String = ""
    ) {
        self.rating = rating
        self.ratingCount = ratingCount
        self.hotText = hotText
        self.likeCount = likeCount
        self.favoriteCount = favoriteCount
    }
}

public struct SeriesDetail: Codable, Sendable, Equatable {
    public let seriesId: String
    public let seriesTitle: String
    public let cover: String
    public let total: Int
    public let episodes: [EpisodeItem]
    public let intro: String
    public let tags: [String]
    public let episodeLabel: String
    public let socialInfo: SocialInfo?
    public let source: String

    public init(
        seriesId: String,
        seriesTitle: String,
        cover: String,
        total: Int,
        episodes: [EpisodeItem],
        intro: String = "",
        tags: [String] = [],
        episodeLabel: String = "",
        socialInfo: SocialInfo? = nil,
        source: String = "app"
    ) {
        self.seriesId = seriesId
        self.seriesTitle = seriesTitle
        self.cover = cover
        self.total = total
        self.episodes = episodes
        self.intro = intro
        self.tags = tags
        self.episodeLabel = episodeLabel
        self.socialInfo = socialInfo
        self.source = source
    }
}

public struct RelatedSeason: Codable, Sendable, Equatable, Identifiable {
    public var id: String { seriesId }
    public let seriesId: String
    public let seriesTitle: String
    public let cover: String
    public let total: Int
    public let tags: [String]
    public let seasonNum: Int
    public let seasonLabel: String
    public let isExplicit: Bool

    public init(
        seriesId: String,
        seriesTitle: String,
        cover: String = "",
        total: Int = 0,
        tags: [String] = [],
        seasonNum: Int,
        seasonLabel: String,
        isExplicit: Bool
    ) {
        self.seriesId = seriesId
        self.seriesTitle = seriesTitle
        self.cover = cover
        self.total = total
        self.tags = tags
        self.seasonNum = seasonNum
        self.seasonLabel = seasonLabel
        self.isExplicit = isExplicit
    }
}

public struct CatalogPage: Sendable, Equatable {
    public let results: [DramaCard]
    public let page: Int
    public let hasMore: Bool
    public let genres: [GenreOption]

    public init(results: [DramaCard], page: Int, hasMore: Bool, genres: [GenreOption] = []) {
        self.results = results
        self.page = page
        self.hasMore = hasMore
        self.genres = genres
    }
}

public struct RecommendPage: Sendable, Equatable {
    public let results: [DramaCard]
    public let nextCursor: String?
    public let hasMore: Bool

    public init(results: [DramaCard], nextCursor: String?, hasMore: Bool) {
        self.results = results
        self.nextCursor = nextCursor
        self.hasMore = hasMore
    }
}

public struct SearchCursor: Sendable, Equatable {
    public let searchId: String
    public let passback: String
    public let nextOffset: Int?

    public init(searchId: String = "", passback: String = "", nextOffset: Int? = nil) {
        self.searchId = searchId
        self.passback = passback
        self.nextOffset = nextOffset
    }
}

public struct SearchPage: Sendable, Equatable {
    public let results: [DramaCard]
    public let page: Int
    public let hasMore: Bool
    public let channel: String
    public let cursor: SearchCursor?

    public init(results: [DramaCard], page: Int, hasMore: Bool, channel: String = "web", cursor: SearchCursor? = nil) {
        self.results = results
        self.page = page
        self.hasMore = hasMore
        self.channel = channel
        self.cursor = cursor
    }
}

public struct PlaybackInfo: Sendable, Equatable {
    public let primary: MediaVariant
    public let variants: [MediaVariant]
    public let duration: Double

    public init(primary: MediaVariant, variants: [MediaVariant], duration: Double) {
        self.primary = primary
        self.variants = variants
        self.duration = duration
    }
}

public enum DanmakuMode: String, Codable, Sendable, Equatable {
    case scroll
    case top
    case bottom
}

public struct DanmakuItem: Codable, Sendable, Equatable, Identifiable {
    public var id: String { "\(String(format: "%.3f", time))|\(text)" }
    public let time: Double
    public let text: String
    public let likes: Int
    public let color: String
    public let mode: DanmakuMode

    public init(time: Double, text: String, likes: Int = 0, color: String = "#FFFFFF", mode: DanmakuMode = .scroll) {
        self.time = time
        self.text = text
        self.likes = likes
        self.color = color
        self.mode = mode
    }
}

public struct DanmakuResult: Sendable, Equatable {
    public let success: Bool
    public let seriesId: String
    public let episodeId: String
    public let items: [DanmakuItem]
    public let truncated: Bool
    public let partial: Bool
    public let error: String
    public let notice: String

    public init(
        success: Bool,
        seriesId: String,
        episodeId: String,
        items: [DanmakuItem],
        truncated: Bool = false,
        partial: Bool = false,
        error: String = "",
        notice: String = ""
    ) {
        self.success = success
        self.seriesId = seriesId
        self.episodeId = episodeId
        self.items = items
        self.truncated = truncated
        self.partial = partial
        self.error = error
        self.notice = notice
    }
}

public struct DeviceDiagnostics: Sendable, Equatable {
    public let deviceId: String
    public let iid: String
    public let createdAtMs: Int64
    public let deviceKey: String
    public let requestCount: Int
    public let consecutiveFailures: Int
    public let cookieCount: Int
    public let cookieNames: [String]
    public let lastError: String?

    public init(
        deviceId: String,
        iid: String,
        createdAtMs: Int64,
        deviceKey: String,
        requestCount: Int,
        consecutiveFailures: Int,
        cookieCount: Int,
        cookieNames: [String],
        lastError: String?
    ) {
        self.deviceId = deviceId
        self.iid = iid
        self.createdAtMs = createdAtMs
        self.deviceKey = deviceKey
        self.requestCount = requestCount
        self.consecutiveFailures = consecutiveFailures
        self.cookieCount = cookieCount
        self.cookieNames = cookieNames
        self.lastError = lastError
    }
}
