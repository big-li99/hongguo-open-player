// SPDX-License-Identifier: GPL-3.0-only
// Multi-season title parser and ascending season aggregator matching src/client/js/app.js.

import Foundation

public struct ParsedSeasonInfo: Sendable, Equatable {
    public let baseTitle: String
    public let seasonNum: Int
    public let seasonLabel: String
    public let isExplicit: Bool

    public init(baseTitle: String, seasonNum: Int, seasonLabel: String, isExplicit: Bool) {
        self.baseTitle = baseTitle
        self.seasonNum = seasonNum
        self.seasonLabel = seasonLabel
        self.isExplicit = isExplicit
    }
}

public enum SeriesSeasonAggregator {
    private static let chineseNums: [Character: Int] = [
        "零": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4,
        "五": 5, "六": 6, "七": 7, "八": 8, "九": 9, "十": 10,
    ]

    private static let patterns: [NSRegularExpression] = [
        try! NSRegularExpression(pattern: #"[（(【\s]*第\s*([0-9零一二两三四五六七八九十]+)\s*(?:季|部|期|辑)[）)】\s]*$"#, options: [.caseInsensitive]),
        try! NSRegularExpression(pattern: #"[（(【\s]*([0-9零一二两三四五六七八九十]+)\s*(?:季|部|期|辑)[）)】\s]*$"#, options: [.caseInsensitive]),
        try! NSRegularExpression(pattern: #"[（(【\s]*(?:Season|S)\s*([0-9]+)[）)】\s]*$"#, options: [.caseInsensitive]),
        try! NSRegularExpression(pattern: #"[（(【]\s*([0-9]+)\s*[）)】]$"#, options: [.caseInsensitive]),
    ]

    public static func parseChineseNumber(_ raw: String) -> Int? {
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !s.isEmpty else { return nil }
        if s.allSatisfy({ $0.isASCII && $0.isNumber }) {
            return Int(s)
        }
        let chars = Array(s)
        if chars.count == 1, let v = chineseNums[chars[0]] { return v }
        if s == "十" { return 10 }
        if chars.count == 2 {
            if chars[0] == "十", let low = chineseNums[chars[1]] { return 10 + low }
            if let high = chineseNums[chars[0]], chars[1] == "十" { return high * 10 }
        }
        if chars.count == 3, let high = chineseNums[chars[0]], chars[1] == "十", let low = chineseNums[chars[2]] {
            return high * 10 + low
        }
        return nil
    }

    public static func parseSeasonInfo(_ rawTitle: String) -> ParsedSeasonInfo {
        let title = rawTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty else {
            return ParsedSeasonInfo(baseTitle: "", seasonNum: 1, seasonLabel: "第1季", isExplicit: false)
        }
        let nsTitle = title as NSString
        let fullRange = NSRange(location: 0, length: nsTitle.length)

        for regex in patterns {
            if let match = regex.firstMatch(in: title, options: [], range: fullRange), match.numberOfRanges >= 2 {
                let numRange = match.range(at: 1)
                if numRange.location != NSNotFound {
                    let numStr = nsTitle.substring(with: numRange)
                    if let num = parseChineseNumber(numStr), num > 0, num <= 100 {
                        let rawBase = nsTitle.substring(to: match.range.location).trimmingCharacters(in: .whitespacesAndNewlines)
                        let baseTitle = stripTrailingSeparators(rawBase)
                        if !baseTitle.isEmpty {
                            return ParsedSeasonInfo(
                                baseTitle: baseTitle,
                                seasonNum: num,
                                seasonLabel: "第\(num)季",
                                isExplicit: true
                            )
                        }
                    }
                }
            }
        }
        let cleaned = stripTrailingSeparators(title)
        return ParsedSeasonInfo(baseTitle: cleaned.isEmpty ? title : cleaned, seasonNum: 1, seasonLabel: "第1季", isExplicit: false)
    }

    public static func normalizeBaseTitle(_ title: String) -> String {
        title.trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .replacingOccurrences(of: "：", with: ":")
            .replacingOccurrences(of: "，", with: ",")
            .replacingOccurrences(of: "！", with: "!")
            .replacingOccurrences(of: "？", with: "")
            .replacingOccurrences(of: "?", with: "")
            .replacingOccurrences(of: "“", with: "")
            .replacingOccurrences(of: "”", with: "")
            .replacingOccurrences(of: "\"", with: "")
            .replacingOccurrences(of: "'", with: "")
            .replacingOccurrences(of: #"\s+"#, with: "", options: .regularExpression)
    }

    public static func aggregate(current: SeriesDetail, candidates: [DramaCard]) -> [RelatedSeason] {
        let currentParsed = parseSeasonInfo(current.seriesTitle)
        let normBase = normalizeBaseTitle(currentParsed.baseTitle)
        var seen = Set<String>([current.seriesId])
        var result: [RelatedSeason] = [
            RelatedSeason(
                seriesId: current.seriesId,
                seriesTitle: current.seriesTitle,
                cover: current.cover,
                total: current.total,
                tags: current.tags,
                seasonNum: currentParsed.seasonNum,
                seasonLabel: currentParsed.seasonLabel,
                isExplicit: currentParsed.isExplicit
            ),
        ]

        for item in candidates {
            guard !item.seriesId.isEmpty, !seen.contains(item.seriesId) else { continue }
            let parsed = parseSeasonInfo(item.seriesTitle)
            let itemNorm = normalizeBaseTitle(parsed.baseTitle)
            if itemNorm == normBase || (normBase.count >= 4 && itemNorm.contains(normBase)) {
                seen.insert(item.seriesId)
                result.append(RelatedSeason(
                    seriesId: item.seriesId,
                    seriesTitle: item.seriesTitle,
                    cover: item.cover,
                    total: item.episodeCount,
                    tags: item.tags,
                    seasonNum: parsed.seasonNum,
                    seasonLabel: parsed.seasonLabel,
                    isExplicit: parsed.isExplicit
                ))
            }
        }

        return result.sorted { a, b in
            if a.seasonNum != b.seasonNum { return a.seasonNum < b.seasonNum }
            if a.isExplicit != b.isExplicit { return a.isExplicit && !b.isExplicit }
            return a.total > b.total
        }
    }

    private static func stripTrailingSeparators(_ s: String) -> String {
        let trimmed = s.replacingOccurrences(of: #"[\s:：·_—\-]+$"#, with: "", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? s : trimmed
    }
}
