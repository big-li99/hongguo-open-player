// SPDX-License-Identifier: GPL-3.0-only

import SwiftUI

enum RootTab: Hashable {
    case theater
    case search
    case bookshelf
    case settings
}

struct RootTabView: View {
    @State private var selectedTab: RootTab = .theater

    var body: some View {
        TabView(selection: $selectedTab) {
            TheaterView()
                .tabItem {
                    Label("剧场", systemImage: "film.stack")
                }
                .tag(RootTab.theater)

            SearchView()
                .tabItem {
                    Label("搜索", systemImage: "magnifyingglass")
                }
                .tag(RootTab.search)

            BookshelfView()
                .tabItem {
                    Label("书架", systemImage: "books.vertical")
                }
                .tag(RootTab.bookshelf)

            SettingsView()
                .tabItem {
                    Label("设置", systemImage: "gearshape")
                }
                .tag(RootTab.settings)
        }
    }
}
