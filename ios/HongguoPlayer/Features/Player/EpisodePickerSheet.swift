// SPDX-License-Identifier: GPL-3.0-only

import HongguoCore
import SwiftUI

struct EpisodePickerSheet: View {
    enum Mode: String, CaseIterable, Identifiable {
        case episodes = "选集"
        case seasons = "系列全季"
        var id: String { rawValue }
    }

    @ObservedObject var controller: DualSlotPlayerController
    let initialMode: Mode
    var isDrawer: Bool = false
    var onClose: (() -> Void)? = nil
    @Environment(\.dismiss) private var dismiss

    @State private var mode: Mode = .episodes
    @State private var selectedGroupIndex: Int = 0

    private let groupSize = 30

    private var gridColumns: [GridItem] {
        Array(repeating: GridItem(.flexible(), spacing: 10), count: isDrawer ? 4 : 5)
    }

    private func closePanel() {
        if let onClose {
            onClose()
        } else {
            dismiss()
        }
    }

    var body: some View {
        Group {
            if isDrawer {
                VStack(spacing: 12) {
                    HStack(spacing: 10) {
                        Text(controller.seriesDetail?.seriesTitle ?? "选集")
                            .font(.subheadline.weight(.bold))
                            .foregroundColor(.white)
                            .lineLimit(1)
                        Spacer()
                        Button {
                            closePanel()
                        } label: {
                            Image(systemName: "xmark")
                                .font(.caption.weight(.bold))
                                .foregroundColor(.white.opacity(0.9))
                                .frame(width: 28, height: 28)
                                .background(.white.opacity(0.14), in: Circle())
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 14)

                    pickerContent
                }
            } else {
                NavigationStack {
                    pickerContent
                        .padding(.top, 8)
                        .navigationTitle(controller.seriesDetail?.seriesTitle ?? "选集")
                        .navigationBarTitleDisplayMode(.inline)
                        .toolbar {
                            ToolbarItem(placement: .navigationBarTrailing) {
                                Button("关闭") { closePanel() }
                            }
                        }
                }
            }
        }
        .onAppear {
            mode = (initialMode == .seasons && controller.relatedSeasons.count > 1) ? .seasons : .episodes
            selectedGroupIndex = controller.currentEpisodeIndex / groupSize
        }
    }

    @ViewBuilder
    private var pickerContent: some View {
        VStack(spacing: 12) {
            if controller.relatedSeasons.count > 1 {
                Picker("面板模式", selection: $mode) {
                    Text("分集列表").tag(Mode.episodes)
                    Text("系列全季 (\(controller.relatedSeasons.count))").tag(Mode.seasons)
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 16)
            }

            switch mode {
            case .episodes:
                episodesContent
            case .seasons:
                seasonsContent
            }
        }
    }

    @ViewBuilder
    private var episodesContent: some View {
        let episodes = controller.seriesDetail?.episodes ?? []
        if episodes.isEmpty {
            EmptyStateView(systemImage: "list.bullet", title: "暂无分集")
        } else {
            let groupCount = max(1, (episodes.count + groupSize - 1) / groupSize)
            if groupCount > 1 {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(0..<groupCount, id: \.self) { g in
                            let start = g * groupSize + 1
                            let end = min((g + 1) * groupSize, episodes.count)
                            let isSelected = selectedGroupIndex == g
                            Button {
                                selectedGroupIndex = g
                            } label: {
                                Text("\(start)-\(end)")
                                    .font(.caption.weight(isSelected ? .bold : .medium))
                                    .foregroundColor(isSelected ? .white : .secondary)
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 6)
                                    .background(
                                        isSelected ? Theme.accent : Color.secondary.opacity(0.16),
                                        in: Capsule()
                                    )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 16)
                }
            }

            let startIdx = selectedGroupIndex * groupSize
            let endIdx = min(startIdx + groupSize, episodes.count)
            ScrollView {
                LazyVGrid(columns: gridColumns, spacing: 10) {
                    ForEach(startIdx..<endIdx, id: \.self) { idx in
                        let ep = episodes[idx]
                        let isCurrent = idx == controller.currentEpisodeIndex
                        let isWatched = controller.watchedIndexes.contains(ep.vidIndex)

                        Button {
                            controller.playEpisode(at: idx)
                            closePanel()
                        } label: {
                            ZStack(alignment: .topTrailing) {
                                VStack(spacing: 2) {
                                    Text("\(ep.vidIndex)")
                                        .font(.subheadline.weight(.semibold).monospacedDigit())
                                        .foregroundColor(isCurrent ? .white : .primary)
                                    if isCurrent {
                                        Text("播放中")
                                            .font(.system(size: 9, weight: .bold))
                                            .foregroundColor(.white.opacity(0.9))
                                    }
                                }
                                .frame(maxWidth: .infinity)
                                .frame(height: 46)
                                .background(
                                    isCurrent ? Theme.accent : Theme.surfaceElevated,
                                    in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                                )

                                if isWatched && !isCurrent {
                                    Circle()
                                        .fill(Theme.accent.opacity(0.85))
                                        .frame(width: 6, height: 6)
                                        .padding(5)
                                }
                            }
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 24)
            }
        }
    }

    @ViewBuilder
    private var seasonsContent: some View {
        if isDrawer {
            ScrollView {
                LazyVStack(spacing: 10) {
                    ForEach(controller.relatedSeasons) { season in
                        seasonRow(season)
                            .padding(.horizontal, 16)
                    }
                }
                .padding(.bottom, 24)
            }
        } else {
            List {
                ForEach(controller.relatedSeasons) { season in
                    seasonRow(season)
                }
            }
            .listStyle(.plain)
        }
    }

    private func seasonRow(_ season: RelatedSeason) -> some View {
        let isCurrent = season.seriesId == controller.seriesDetail?.seriesId
        return Button {
            if !isCurrent {
                controller.switchSeason(season)
            }
            closePanel()
        } label: {
            HStack(spacing: 12) {
                PosterImageView(urlString: season.cover, cornerRadius: 6)
                    .frame(width: 48, height: 64)

                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Text(season.seasonLabel)
                            .font(.caption.weight(.bold))
                            .foregroundColor(.white)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(isCurrent ? Theme.accent : Color.secondary.opacity(0.45), in: Capsule())

                        if isCurrent {
                            Text("当前在看")
                                .font(.caption2)
                                .foregroundColor(Theme.accent)
                        }
                    }

                    Text(season.seriesTitle)
                        .font(.subheadline.weight(.semibold))
                        .foregroundColor(.primary)
                        .lineLimit(2)

                    if season.total > 0 {
                        Text("共 \(season.total) 集")
                            .font(.caption)
                            .foregroundColor(.secondary)
                    }
                }
                Spacer()
            }
            .padding(.vertical, 4)
        }
        .buttonStyle(.plain)
    }
}
