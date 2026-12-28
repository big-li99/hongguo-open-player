// SPDX-License-Identifier: GPL-3.0-only

import HongguoCore
import SwiftUI

enum TheaterTab: Hashable, Identifiable {
    case recommend
    case catalog(CatalogCategory)

    var id: String {
        switch self {
        case .recommend: return "recommend"
        case .catalog(let cat): return cat.rawValue
        }
    }

    var title: String {
        switch self {
        case .recommend: return "推荐"
        case .catalog(let cat): return cat.displayName
        }
    }

    static let allTabs: [TheaterTab] = [.recommend] + CatalogCategory.allCases.map { .catalog($0) }
}

@MainActor
final class TheaterViewModel: ObservableObject {
    @Published var selectedTab: TheaterTab = .recommend
    @Published var selectedGenre: String = ""
    @Published var genres: [GenreOption] = []
    @Published var cards: [DramaCard] = []
    @Published var isLoading: Bool = false
    @Published var isLoadingMore: Bool = false
    @Published var hasMore: Bool = false
    @Published var errorMessage: String?

    private var recommendCursor: String?
    private var catalogPage: Int = 1
    private var loadTask: Task<Void, Never>?

    func loadInitial(service: HongguoService, forceRefresh: Bool = false) {
        loadTask?.cancel()
        isLoading = true
        errorMessage = nil
        if forceRefresh {
            recommendCursor = nil
            catalogPage = 1
        }
        let tab = selectedTab
        let genre = selectedGenre

        loadTask = Task {
            do {
                switch tab {
                case .recommend:
                    let page = try await service.recommend.fetch(cursor: nil, refresh: forceRefresh)
                    guard !Task.isCancelled else { return }
                    self.cards = page.results
                    self.genres = []
                    self.recommendCursor = page.nextCursor
                    self.hasMore = page.hasMore
                case .catalog(let category):
                    let page = try await service.catalog.browse(
                        category: category,
                        genre: genre,
                        page: 1,
                        forceRefresh: forceRefresh
                    )
                    guard !Task.isCancelled else { return }
                    self.cards = page.results
                    self.genres = page.genres
                    self.catalogPage = 1
                    self.hasMore = page.hasMore
                }
                self.isLoading = false
            } catch {
                guard !Task.isCancelled else { return }
                self.isLoading = false
                self.errorMessage = error.localizedDescription
            }
        }
    }

    func loadMore(service: HongguoService) {
        guard !isLoading, !isLoadingMore, hasMore else { return }
        isLoadingMore = true
        let tab = selectedTab
        let genre = selectedGenre

        Task {
            do {
                switch tab {
                case .recommend:
                    guard let cursor = recommendCursor else {
                        self.hasMore = false
                        self.isLoadingMore = false
                        return
                    }
                    let page = try await service.recommend.fetch(cursor: cursor, refresh: false)
                    let existingIds = Set(self.cards.map(\.seriesId))
                    let unique = page.results.filter { !existingIds.contains($0.seriesId) }
                    self.cards.append(contentsOf: unique)
                    self.recommendCursor = page.nextCursor
                    self.hasMore = page.hasMore && !unique.isEmpty
                case .catalog(let category):
                    let nextPage = self.catalogPage + 1
                    let page = try await service.catalog.browse(
                        category: category,
                        genre: genre,
                        page: nextPage,
                        forceRefresh: false
                    )
                    let existingIds = Set(self.cards.map(\.seriesId))
                    let unique = page.results.filter { !existingIds.contains($0.seriesId) }
                    self.cards.append(contentsOf: unique)
                    self.catalogPage = nextPage
                    self.hasMore = page.hasMore
                }
                self.isLoadingMore = false
            } catch {
                self.isLoadingMore = false
                CoreLogger.shared.warn("Theater", "加载更多失败: \(error.localizedDescription)")
            }
        }
    }

    func selectTab(_ tab: TheaterTab, service: HongguoService) {
        guard tab != selectedTab else { return }
        selectedTab = tab
        selectedGenre = ""
        genres = []
        cards = []
        recommendCursor = nil
        catalogPage = 1
        loadInitial(service: service, forceRefresh: false)
    }

    func selectGenre(_ slug: String, service: HongguoService) {
        guard slug != selectedGenre else { return }
        selectedGenre = slug
        cards = []
        catalogPage = 1
        loadInitial(service: service, forceRefresh: false)
    }
}

struct TheaterView: View {
    @EnvironmentObject private var env: AppEnvironment
    @Environment(\.horizontalSizeClass) private var sizeClass
    @StateObject private var vm = TheaterViewModel()

    private var columns: [GridItem] {
        let count = sizeClass == .regular ? 4 : 2
        return Array(repeating: GridItem(.flexible(), spacing: 12), count: count)
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                tabBar
                if !vm.genres.isEmpty {
                    genreBar
                }
                contentArea
            }
            .navigationTitle("红果剧场")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarTrailing) {
                    Button {
                        vm.loadInitial(service: env.service, forceRefresh: true)
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                    .disabled(vm.isLoading)
                }
            }
        }
        .task {
            if vm.cards.isEmpty && !vm.isLoading {
                vm.loadInitial(service: env.service, forceRefresh: false)
            }
        }
    }

    private var tabBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(TheaterTab.allTabs) { tab in
                    let isSelected = vm.selectedTab == tab
                    Button {
                        vm.selectTab(tab, service: env.service)
                    } label: {
                        Text(tab.title)
                            .font(.subheadline.weight(isSelected ? .bold : .medium))
                            .foregroundColor(isSelected ? .white : .secondary)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 7)
                            .background(
                                isSelected ? Theme.accent : Color.secondary.opacity(0.14),
                                in: Capsule()
                            )
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
        }
    }

    private var genreBar: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                genreChip(label: "全部", slug: "")
                ForEach(vm.genres) { genre in
                    genreChip(label: genre.label, slug: genre.slug)
                }
            }
            .padding(.horizontal, 14)
            .padding(.bottom, 8)
        }
    }

    private func genreChip(label: String, slug: String) -> some View {
        let isSelected = vm.selectedGenre == slug
        return Button {
            vm.selectGenre(slug, service: env.service)
        } label: {
            Text(label)
                .font(.caption.weight(isSelected ? .semibold : .regular))
                .foregroundColor(isSelected ? Theme.accent : .secondary)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(
                    isSelected ? Theme.accent.opacity(0.16) : Color.secondary.opacity(0.10),
                    in: Capsule()
                )
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private var contentArea: some View {
        if vm.isLoading && vm.cards.isEmpty {
            VStack(spacing: 12) {
                ProgressView()
                    .scaleEffect(1.1)
                Text("正在加载剧集...")
                    .font(.subheadline)
                    .foregroundColor(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if let err = vm.errorMessage, vm.cards.isEmpty {
            EmptyStateView(
                systemImage: "wifi.exclamationmark",
                title: "加载失败",
                subtitle: err,
                actionTitle: "重试"
            ) {
                vm.loadInitial(service: env.service, forceRefresh: true)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if vm.cards.isEmpty {
            EmptyStateView(
                systemImage: "film",
                title: "暂无短剧",
                subtitle: "下拉刷新或切换其他频道试试",
                actionTitle: "刷新"
            ) {
                vm.loadInitial(service: env.service, forceRefresh: true)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            ScrollView {
                LazyVGrid(columns: columns, spacing: 14) {
                    ForEach(Array(vm.cards.enumerated()), id: \.element.id) { index, card in
                        Button {
                            env.openDrama(
                                seriesId: card.seriesId,
                                title: card.seriesTitle,
                                cover: card.cover
                            )
                        } label: {
                            DramaPosterCard(card: card)
                        }
                        .buttonStyle(.plain)
                        .onAppear {
                            if index >= vm.cards.count - 4 {
                                vm.loadMore(service: env.service)
                            }
                        }
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)

                if vm.isLoadingMore {
                    HStack(spacing: 8) {
                        ProgressView()
                        Text("加载更多...")
                            .font(.caption)
                            .foregroundColor(.secondary)
                    }
                    .padding(.vertical, 16)
                } else if !vm.hasMore && !vm.cards.isEmpty {
                    Text("已显示全部内容")
                        .font(.caption)
                        .foregroundColor(.secondary)
                        .padding(.vertical, 16)
                }
            }
            .refreshable {
                vm.loadInitial(service: env.service, forceRefresh: true)
            }
        }
    }
}
