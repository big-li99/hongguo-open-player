// SPDX-License-Identifier: GPL-3.0-only

import HongguoCore
import SwiftUI

struct BookshelfView: View {
    enum Segment: String, CaseIterable, Identifiable {
        case history = "观看历史"
        case favorites = "我的收藏"
        var id: String { rawValue }
    }

    @EnvironmentObject private var env: AppEnvironment
    @Environment(\.horizontalSizeClass) private var sizeClass
    @State private var segment: Segment = .history
    @State private var showClearHistoryConfirm = false

    private var favColumns: [GridItem] {
        let count = sizeClass == .regular ? 4 : 2
        return Array(repeating: GridItem(.flexible(), spacing: 12), count: count)
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                Picker("书架分类", selection: $segment) {
                    ForEach(Segment.allCases) { item in
                        Text(item.rawValue).tag(item)
                    }
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 14)
                .padding(.vertical, 8)

                Group {
                    switch segment {
                    case .history:
                        historyContent
                    case .favorites:
                        favoritesContent
                    }
                }
            }
            .navigationTitle("书架")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if segment == .history && !env.history.isEmpty {
                    ToolbarItem(placement: .navigationBarTrailing) {
                        Button("清空", role: .destructive) {
                            showClearHistoryConfirm = true
                        }
                    }
                }
            }
            .confirmationDialog(
                "确认清空全部观看历史？",
                isPresented: $showClearHistoryConfirm,
                titleVisibility: .visible
            ) {
                Button("清空全部历史", role: .destructive) {
                    Task { await env.clearHistory() }
                }
                Button("取消", role: .cancel) {}
            } message: {
                Text("删除记录会写入墓碑时间戳，导出数据后可与桌面端同步删除。")
            }
        }
        .task {
            await env.refreshUserData()
        }
    }

    @ViewBuilder
    private var historyContent: some View {
        if env.history.isEmpty {
            EmptyStateView(
                systemImage: "clock.arrow.circlepath",
                title: "还没有观看记录",
                subtitle: "在剧场或搜索中打开任意短剧，播放进度会自动保存在这里"
            )
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            List {
                ForEach(env.history) { record in
                    Button {
                        env.openDrama(
                            seriesId: record.series_id,
                            title: record.series_title,
                            cover: record.cover,
                            episodeIndex: record.episode_index,
                            positionSec: record.position_sec
                        )
                    } label: {
                        historyRow(record)
                    }
                    .buttonStyle(.plain)
                    .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                        Button(role: .destructive) {
                            Task { await env.removeHistoryItem(record.series_id) }
                        } label: {
                            Label("删除", systemImage: "trash")
                        }
                    }
                }
            }
            .listStyle(.plain)
        }
    }

    private func historyRow(_ record: WatchProgressRecord) -> some View {
        HStack(spacing: 12) {
            PosterImageView(urlString: record.cover, cornerRadius: 8)
                .frame(width: 64, height: 86)

            VStack(alignment: .leading, spacing: 6) {
                Text(record.series_title.isEmpty ? "剧集 #\(record.series_id)" : record.series_title)
                    .font(.headline)
                    .foregroundColor(.primary)
                    .lineLimit(1)

                HStack(spacing: 6) {
                    let epSuffix = record.episode_count > 0 ? "/\(record.episode_count)集" : "集"
                    Text("看到第 \(record.episode_index)\(epSuffix)")
                        .font(.subheadline)
                        .foregroundColor(Theme.accent)

                    Text("· \(TimeFormat.clock(record.position_sec))")
                        .font(.subheadline.monospacedDigit())
                        .foregroundColor(.secondary)
                }

                if record.duration_sec > 1 {
                    ProgressView(value: min(1.0, max(0.0, record.position_sec / record.duration_sec)))
                        .tint(Theme.accent)
                }
            }

            Spacer(minLength: 4)

            Image(systemName: "play.circle.fill")
                .font(.title2)
                .foregroundColor(Theme.accent)
        }
        .padding(.vertical, 4)
    }

    @ViewBuilder
    private var favoritesContent: some View {
        if env.favorites.isEmpty {
            EmptyStateView(
                systemImage: "star",
                title: "还没有收藏的短剧",
                subtitle: "在播放页点击收藏图标即可添加到书架"
            )
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            ScrollView {
                LazyVGrid(columns: favColumns, spacing: 14) {
                    ForEach(env.favorites) { fav in
                        VStack(alignment: .leading, spacing: 6) {
                            ZStack(alignment: .topTrailing) {
                                Button {
                                    let saved = env.history.first { $0.series_id == fav.series_id }
                                    env.openDrama(
                                        seriesId: fav.series_id,
                                        title: fav.series_title,
                                        cover: fav.cover,
                                        episodeIndex: saved?.episode_index,
                                        positionSec: saved?.position_sec
                                    )
                                } label: {
                                    PosterImageView(urlString: fav.cover, cornerRadius: 10)
                                        .aspectRatio(3.0 / 4.0, contentMode: .fit)
                                }
                                .buttonStyle(.plain)

                                Button {
                                    Task {
                                        await env.toggleFavorite(
                                            seriesId: fav.series_id,
                                            title: fav.series_title,
                                            cover: fav.cover
                                        )
                                    }
                                } label: {
                                    Image(systemName: "star.fill")
                                        .font(.caption)
                                        .foregroundColor(.yellow)
                                        .padding(6)
                                        .background(.black.opacity(0.6), in: Circle())
                                }
                                .padding(6)
                            }

                            Text(fav.series_title.isEmpty ? "剧集 #\(fav.series_id)" : fav.series_title)
                                .font(.subheadline.weight(.semibold))
                                .lineLimit(1)
                        }
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
            }
        }
    }
}
