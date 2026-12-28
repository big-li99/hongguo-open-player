// SPDX-License-Identifier: GPL-3.0-only

import HongguoCore
import SwiftUI

@MainActor
final class SearchViewModel: ObservableObject {
    @Published var query: String = ""
    @Published var submittedQuery: String = ""
    @Published var results: [DramaCard] = []
    @Published var isSearching: Bool = false
    @Published var isLoadingMore: Bool = false
    @Published var hasMore: Bool = false
    @Published var channelLabel: String = ""
    @Published var errorMessage: String?

    private var currentPage: Int = 1
    private var searchTask: Task<Void, Never>?

    func executeSearch(keyword: String? = nil, env: AppEnvironment) {
        let target = (keyword ?? query).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !target.isEmpty else {
            clearResults()
            return
        }
        query = target
        submittedQuery = target
        currentPage = 1
        errorMessage = nil
        isSearching = true
        searchTask?.cancel()

        searchTask = Task {
            await env.addSearchHistory(target)
            do {
                let page = try await env.service.searchClient.search(keyword: target, page: 1)
                guard !Task.isCancelled else { return }
                self.results = page.results
                self.hasMore = page.hasMore
                self.channelLabel = page.channel == "app" ? "App通道" : "Web通道"
                self.isSearching = false
            } catch {
                guard !Task.isCancelled else { return }
                self.results = []
                self.hasMore = false
                self.isSearching = false
                self.errorMessage = error.localizedDescription
            }
        }
    }

    func loadMore(env: AppEnvironment) {
        guard !isSearching, !isLoadingMore, hasMore, !submittedQuery.isEmpty else { return }
        isLoadingMore = true
        let nextPage = currentPage + 1
        let kw = submittedQuery

        Task {
            do {
                let page = try await env.service.searchClient.search(keyword: kw, page: nextPage)
                let existing = Set(self.results.map(\.seriesId))
                let unique = page.results.filter { !existing.contains($0.seriesId) }
                self.results.append(contentsOf: unique)
                self.currentPage = nextPage
                self.hasMore = page.hasMore && !unique.isEmpty
                self.isLoadingMore = false
            } catch {
                self.isLoadingMore = false
                CoreLogger.shared.warn("Search", "加载下一页失败: \(error.localizedDescription)")
            }
        }
    }

    func clearResults() {
        searchTask?.cancel()
        submittedQuery = ""
        results = []
        hasMore = false
        errorMessage = nil
        isSearching = false
        channelLabel = ""
    }
}

struct SearchView: View {
    @EnvironmentObject private var env: AppEnvironment
    @StateObject private var vm = SearchViewModel()
    @FocusState private var isInputFocused: Bool

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                searchBar
                contentArea
            }
            .navigationTitle("搜索短剧")
            .navigationBarTitleDisplayMode(.inline)
        }
    }

    private var searchBar: some View {
        HStack(spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass")
                    .foregroundColor(.secondary)
                TextField("输入剧名、关键词...", text: $vm.query)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled(true)
                    .submitLabel(.search)
                    .focused($isInputFocused)
                    .onSubmit {
                        vm.executeSearch(env: env)
                    }
                if !vm.query.isEmpty {
                    Button {
                        vm.query = ""
                        vm.clearResults()
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundColor(.secondary)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(Color.secondary.opacity(0.14), in: RoundedRectangle(cornerRadius: 12, style: .continuous))

            Button("搜索") {
                isInputFocused = false
                vm.executeSearch(env: env)
            }
            .font(.subheadline.weight(.semibold))
            .foregroundColor(Theme.accent)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
    }

    @ViewBuilder
    private var contentArea: some View {
        if vm.submittedQuery.isEmpty {
            recentHistoryView
        } else if vm.isSearching && vm.results.isEmpty {
            VStack(spacing: 12) {
                ProgressView()
                Text("正在搜索「\(vm.submittedQuery)」...")
                    .font(.subheadline)
                    .foregroundColor(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if let err = vm.errorMessage, vm.results.isEmpty {
            EmptyStateView(
                systemImage: "exclamationmark.magnifyingglass",
                title: "搜索失败",
                subtitle: err,
                actionTitle: "重试"
            ) {
                vm.executeSearch(env: env)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if vm.results.isEmpty {
            EmptyStateView(
                systemImage: "magnifyingglass",
                title: "未找到相关短剧",
                subtitle: "换个关键词试试吧"
            )
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            ScrollView {
                LazyVStack(spacing: 12) {
                    HStack {
                        Text("共 \(vm.results.count) 条结果")
                            .font(.caption)
                            .foregroundColor(.secondary)
                        Spacer()
                        if !vm.channelLabel.isEmpty {
                            Text(vm.channelLabel)
                                .font(.caption2)
                                .foregroundColor(.secondary)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(Color.secondary.opacity(0.14), in: Capsule())
                        }
                    }
                    .padding(.horizontal, 14)

                    ForEach(Array(vm.results.enumerated()), id: \.element.id) { idx, card in
                        Button {
                            env.openDrama(
                                seriesId: card.seriesId,
                                title: card.seriesTitle,
                                cover: card.cover
                            )
                        } label: {
                            searchResultRow(card)
                        }
                        .buttonStyle(.plain)
                        .onAppear {
                            if idx >= vm.results.count - 3 {
                                vm.loadMore(env: env)
                            }
                        }
                    }

                    if vm.isLoadingMore {
                        ProgressView()
                            .padding(.vertical, 12)
                    } else if vm.hasMore {
                        Button("加载更多") {
                            vm.loadMore(env: env)
                        }
                        .font(.subheadline)
                        .foregroundColor(Theme.accent)
                        .padding(.vertical, 12)
                    }
                }
                .padding(.vertical, 8)
            }
        }
    }

    private var recentHistoryView: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if !env.searchHistory.isEmpty {
                    HStack {
                        Text("最近搜索")
                            .font(.subheadline.weight(.semibold))
                        Spacer()
                        Button("清空") {
                            Task { await env.clearSearchHistory() }
                        }
                        .font(.caption)
                        .foregroundColor(.secondary)
                    }

                    LazyVGrid(
                        columns: [GridItem(.adaptive(minimum: 96), spacing: 8)],
                        alignment: .leading,
                        spacing: 8
                    ) {
                        ForEach(env.searchHistory, id: \.self) { kw in
                            HStack(spacing: 4) {
                                Button {
                                    isInputFocused = false
                                    vm.executeSearch(keyword: kw, env: env)
                                } label: {
                                    Text(kw)
                                        .font(.caption)
                                        .foregroundColor(.primary)
                                        .lineLimit(1)
                                }
                                .buttonStyle(.plain)

                                Button {
                                    Task { await env.removeSearchHistory(kw) }
                                } label: {
                                    Image(systemName: "xmark")
                                        .font(.system(size: 10, weight: .semibold))
                                        .foregroundColor(.secondary)
                                }
                                .buttonStyle(.plain)
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(Color.secondary.opacity(0.14), in: Capsule())
                        }
                    }
                } else {
                    EmptyStateView(
                        systemImage: "magnifyingglass",
                        title: "搜索你想看的短剧",
                        subtitle: "支持剧名模糊搜索，自动保留最近 10 条搜索记录"
                    )
                }
            }
            .padding(14)
        }
    }

    private func searchResultRow(_ card: DramaCard) -> some View {
        HStack(alignment: .top, spacing: 12) {
            PosterImageView(urlString: card.cover, cornerRadius: 8)
                .frame(width: 78, height: 104)

            VStack(alignment: .leading, spacing: 6) {
                Text(card.seriesTitle)
                    .font(.headline)
                    .foregroundColor(.primary)
                    .lineLimit(2)

                HStack(spacing: 6) {
                    if card.episodeCount > 0 {
                        Text("全\(card.episodeCount)集")
                            .font(.caption.weight(.medium))
                            .foregroundColor(Theme.accent)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Theme.accent.opacity(0.14), in: Capsule())
                    }
                    ForEach(card.tags.prefix(3), id: \.self) { tag in
                        Text(tag)
                            .font(.caption2)
                            .foregroundColor(.secondary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Color.secondary.opacity(0.14), in: Capsule())
                    }
                }

                if !card.description.isEmpty {
                    Text(card.description)
                        .font(.caption)
                        .foregroundColor(.secondary)
                        .lineLimit(2)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 6)
    }
}
