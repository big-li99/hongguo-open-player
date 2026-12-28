// SPDX-License-Identifier: GPL-3.0-only

import HongguoCore
import SwiftUI

enum Theme {
    static let background = Color(red: 11.0 / 255.0, green: 11.0 / 255.0, blue: 15.0 / 255.0)
    static let surface = Color(red: 22.0 / 255.0, green: 23.0 / 255.0, blue: 30.0 / 255.0)
    static let surfaceElevated = Color(red: 33.0 / 255.0, green: 35.0 / 255.0, blue: 45.0 / 255.0)
    static let accent = Color(red: 240.0 / 255.0, green: 61.0 / 255.0, blue: 80.0 / 255.0)
    static let badgeHot = Color(red: 245.0 / 255.0, green: 75.0 / 255.0, blue: 66.0 / 255.0)
    static let badgeNew = Color(red: 46.0 / 255.0, green: 184.0 / 255.0, blue: 114.0 / 255.0)
}

enum TimeFormat {
    static func clock(_ rawSeconds: Double) -> String {
        guard rawSeconds.isFinite && rawSeconds > 0 else { return "00:00" }
        let total = Int(rawSeconds.rounded(.down))
        let h = total / 3600
        let m = (total % 3600) / 60
        let s = total % 60
        if h > 0 {
            return String(format: "%d:%02d:%02d", h, m, s)
        }
        return String(format: "%02d:%02d", m, s)
    }
}

extension Color {
    init(hexString: String) {
        var cleaned = hexString.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.hasPrefix("#") { cleaned.removeFirst() }
        if cleaned.count == 3 {
            let chars = Array(cleaned)
            cleaned = "\(chars[0])\(chars[0])\(chars[1])\(chars[1])\(chars[2])\(chars[2])"
        }
        guard cleaned.count == 6, let val = UInt32(cleaned, radix: 16) else {
            self = .white
            return
        }
        let r = Double((val >> 16) & 0xFF) / 255.0
        let g = Double((val >> 8) & 0xFF) / 255.0
        let b = Double(val & 0xFF) / 255.0
        self = Color(red: r, green: g, blue: b)
    }
}

struct PosterImageView: View {
    let urlString: String
    var cornerRadius: CGFloat = 10

    var body: some View {
        ZStack {
            Theme.surface
            if let url = URL(string: urlString), !urlString.isEmpty {
                AsyncImage(url: url, transaction: Transaction(animation: .easeInOut(duration: 0.18))) { phase in
                    switch phase {
                    case .success(let image):
                        image
                            .resizable()
                            .scaledToFill()
                    case .failure:
                        placeholder
                    case .empty:
                        placeholder
                    @unknown default:
                        placeholder
                    }
                }
            } else {
                placeholder
            }
        }
        .clipped()
        .cornerRadius(cornerRadius)
    }

    private var placeholder: some View {
        ZStack {
            LinearGradient(
                colors: [Theme.surface, Theme.surfaceElevated],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            )
            Image(systemName: "film")
                .font(.title2)
                .foregroundColor(.secondary.opacity(0.5))
        }
    }
}

struct DramaPosterCard: View {
    let card: DramaCard

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ZStack {
                PosterImageView(urlString: card.cover, cornerRadius: 10)
                    .aspectRatio(3.0 / 4.0, contentMode: .fit)

                // Top-left corner badge or rank tag
                VStack {
                    HStack {
                        if !card.rankTag.isEmpty {
                            badgeLabel(card.rankTag, color: Theme.accent)
                        } else if !card.cornerBadge.isEmpty {
                            let color: Color = card.cornerBadgeType == "new" ? Theme.badgeNew : Theme.badgeHot
                            badgeLabel(card.cornerBadge, color: color)
                        }
                        Spacer()
                    }
                    Spacer()
                    // Bottom gradient overlay with episode count & heat
                    HStack(alignment: .bottom) {
                        if card.episodeCount > 0 {
                            Text("全\(card.episodeCount)集")
                                .font(.caption2.weight(.medium))
                                .foregroundColor(.white)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(.black.opacity(0.58), in: Capsule())
                        }
                        Spacer()
                        if !card.heatText.isEmpty {
                            Text(card.heatText)
                                .font(.caption2)
                                .foregroundColor(.white.opacity(0.92))
                                .lineLimit(1)
                                .shadow(radius: 2)
                        }
                    }
                    .padding(6)
                    .background(
                        LinearGradient(
                            colors: [.clear, .black.opacity(0.75)],
                            startPoint: .top,
                            endPoint: .bottom
                        )
                    )
                }
                .cornerRadius(10)
            }

            Text(card.seriesTitle)
                .font(.subheadline.weight(.semibold))
                .foregroundColor(.primary)
                .lineLimit(1)

            if !card.tags.isEmpty {
                Text(card.tags.prefix(3).joined(separator: " · "))
                    .font(.caption)
                    .foregroundColor(.secondary)
                    .lineLimit(1)
            } else if !card.description.isEmpty {
                Text(card.description)
                    .font(.caption)
                    .foregroundColor(.secondary)
                    .lineLimit(1)
            }
        }
    }

    private func badgeLabel(_ text: String, color: Color) -> some View {
        Text(text)
            .font(.caption2.weight(.bold))
            .foregroundColor(.white)
            .padding(.horizontal, 6)
            .padding(.vertical, 3)
            .background(color, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            .padding(6)
    }
}

struct EmptyStateView: View {
    let systemImage: String
    let title: String
    var subtitle: String = ""
    var actionTitle: String? = nil
    var action: (() -> Void)? = nil

    var body: some View {
        VStack(spacing: 12) {
            Image(systemName: systemImage)
                .font(.system(size: 40))
                .foregroundColor(.secondary.opacity(0.7))
            Text(title)
                .font(.headline)
                .foregroundColor(.primary)
            if !subtitle.isEmpty {
                Text(subtitle)
                    .font(.subheadline)
                    .foregroundColor(.secondary)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 32)
            }
            if let actionTitle, let action {
                Button(actionTitle, action: action)
                    .buttonStyle(.borderedProminent)
                    .tint(Theme.accent)
                    .padding(.top, 4)
            }
        }
        .frame(maxWidth: .infinity, minHeight: 260)
    }
}
