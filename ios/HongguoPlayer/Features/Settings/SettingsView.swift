// SPDX-License-Identifier: GPL-3.0-only

import HongguoCore
import SwiftUI
import UniformTypeIdentifiers
#if os(iOS)
import UIKit
#endif

struct UserDataJSONDocument: FileDocument {
    static var readableContentTypes: [UTType] { [.json] }
    var data: Data

    init(data: Data = Data()) {
        self.data = data
    }

    init(configuration: ReadConfiguration) throws {
        self.data = configuration.file.regularFileContents ?? Data()
    }

    func fileWrapper(configuration: WriteConfiguration) throws -> FileWrapper {
        FileWrapper(regularFileWithContents: data)
    }
}

struct SettingsView: View {
    @EnvironmentObject private var env: AppEnvironment

    @State private var diagnostics: DeviceDiagnostics?
    @State private var isRotatingDevice = false
    @State private var isClearingCache = false
    @State private var isSyncingNow = false
    @State private var showLogoutConfirm = false

    @State private var exportDocument = UserDataJSONDocument()
    @State private var isExporting = false
    @State private var isImporting = false
    @State private var importMergeMode = true

    @State private var alertTitle = ""
    @State private var alertMessage = ""
    @State private var showAlert = false

    private let rateOptions = ["0.75", "1.0", "1.25", "1.5", "2.0", "3.0"]

    var body: some View {
        NavigationStack {
            Form {
                accountSyncSection
                deviceSection
                playbackPrefsSection
                danmakuPrefsSection
                dataMigrationSection
                maintenanceSection
                aboutSection
            }
            .navigationTitle("设置")
            .navigationBarTitleDisplayMode(.inline)
            .task {
                await reloadDiagnostics()
                await env.refreshAccountAndSyncStatus()
            }
            .confirmationDialog("退出红果账号？", isPresented: $showLogoutConfirm, titleVisibility: .visible) {
                Button("退出登录", role: .destructive) {
                    Task { await env.logoutAccount() }
                }
                Button("取消", role: .cancel) {}
            } message: {
                Text("退出后将清除本机 Keychain 中的红果登录态，但已同步到本地的观看历史与收藏会完整保留。")
            }
            .fileExporter(
                isPresented: $isExporting,
                document: exportDocument,
                contentType: .json,
                defaultFilename: "user_data"
            ) { result in
                switch result {
                case .success:
                    presentAlert(title: "导出成功", message: "已导出桌面端兼容的 user_data.json 备份文件。")
                case .failure(let err):
                    presentAlert(title: "导出失败", message: err.localizedDescription)
                }
            }
            .fileImporter(
                isPresented: $isImporting,
                allowedContentTypes: [.json],
                allowsMultipleSelection: false
            ) { result in
                handleImportResult(result)
            }
            .alert(alertTitle, isPresented: $showAlert) {
                Button("确定", role: .cancel) {}
            } message: {
                Text(alertMessage)
            }
        }
    }

    // MARK: - Hongguo Account & Cloud Sync

    private var accountSyncSection: some View {
        Section {
            if env.accountStatus.loggedIn {
                HStack(spacing: 12) {
                    if let avatarStr = env.accountStatus.user?.avatar, let url = URL(string: avatarStr), !avatarStr.isEmpty {
                        AsyncImage(url: url) { img in
                            img.resizable().scaledToFill()
                        } placeholder: {
                            Image(systemName: "person.crop.circle.fill")
                                .resizable()
                                .foregroundColor(Theme.accent)
                        }
                        .frame(width: 44, height: 44)
                        .clipShape(Circle())
                    } else {
                        Image(systemName: "person.crop.circle.fill")
                            .font(.system(size: 40))
                            .foregroundColor(Theme.accent)
                    }

                    VStack(alignment: .leading, spacing: 3) {
                        let name = env.accountStatus.user?.name ?? ""
                        Text(name.isEmpty ? "已登录红果账号" : name)
                            .font(.headline)
                        if let uid = env.accountStatus.user?.userId, !uid.isEmpty {
                            Text("ID: \(uid)")
                                .font(.caption.monospaced())
                                .foregroundColor(.secondary)
                        }
                    }

                    Spacer()

                    if env.accountStatus.expired || env.syncStatus.needRelogin {
                        Text("需重登")
                            .font(.caption2.bold())
                            .foregroundColor(.white)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(.orange, in: Capsule())
                    } else {
                        Text("已连接")
                            .font(.caption2.bold())
                            .foregroundColor(.white)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(.green, in: Capsule())
                    }
                }
                .padding(.vertical, 4)

                if env.syncStatus.lastSyncAtMs > 0 {
                    let date = Date(timeIntervalSince1970: Double(env.syncStatus.lastSyncAtMs) / 1000.0)
                    LabeledContent("上次云端同步") {
                        Text(date, style: .relative)
                            .foregroundColor(.secondary)
                    }
                }
                if env.syncStatus.pendingCount > 0 {
                    LabeledContent("待上传进度", value: "\(env.syncStatus.pendingCount) 部")
                }
                if !env.syncStatus.lastError.isEmpty {
                    Text(env.syncStatus.lastError)
                        .font(.caption)
                        .foregroundColor(.orange)
                } else if !env.syncStatus.lastNotice.isEmpty {
                    Text(env.syncStatus.lastNotice)
                        .font(.caption)
                        .foregroundColor(.secondary)
                }

                Button {
                    triggerManualSync()
                } label: {
                    HStack {
                        if isSyncingNow || env.syncStatus.syncing {
                            ProgressView().padding(.trailing, 4)
                        }
                        Label(
                            (isSyncingNow || env.syncStatus.syncing) ? "正在双向同步..." : "立即同步云端历史",
                            systemImage: "arrow.triangle.2.circlepath"
                        )
                    }
                }
                .disabled(isSyncingNow || env.syncStatus.syncing)

                if env.accountStatus.expired || env.syncStatus.needRelogin {
                    Button {
                        env.showLoginSheet = true
                    } label: {
                        Label("重新登录红果账号", systemImage: "person.badge.key")
                    }
                }

                Button(role: .destructive) {
                    showLogoutConfirm = true
                } label: {
                    Label("退出红果账号", systemImage: "rectangle.portrait.and.arrow.right")
                }
            } else {
                Button {
                    env.showLoginSheet = true
                } label: {
                    HStack(spacing: 12) {
                        Image(systemName: "person.crop.circle.badge.plus")
                            .font(.title2)
                            .foregroundColor(Theme.accent)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("登录红果账号")
                                .font(.headline)
                                .foregroundColor(.primary)
                            Text("支持本机手机号验证码登录或红果 App 扫码登录")
                                .font(.caption)
                                .foregroundColor(.secondary)
                        }
                        Spacer()
                        Image(systemName: "chevron.right")
                            .font(.caption)
                            .foregroundColor(.secondary)
                    }
                    .padding(.vertical, 4)
                }
            }
        } header: {
            Text("红果账号与云端历史同步")
        } footer: {
            Text("登录凭证安全存储在 iOS Keychain 中，并与匿名播放设备严格隔离。看剧时会自动双向同步观看历史与播放进度。")
        }
    }

    private func triggerManualSync() {
        isSyncingNow = true
        Task {
            let outcome = await env.syncNow(mode: "auto")
            isSyncingNow = false
            if outcome.needRelogin {
                presentAlert(title: "登录态已失效", message: "请重新登录红果账号后再同步。")
            } else if !outcome.notice.isEmpty {
                presentAlert(title: outcome.success ? "同步完成" : "同步提示", message: outcome.notice)
            }
        }
    }

    // MARK: - Device Diagnostics

    private var deviceSection: some View {
        Section {
            if let diag = diagnostics {
                LabeledContent("设备 ID", value: diag.deviceId)
                    .font(.footnote.monospaced())
                LabeledContent("安装 ID (iid)", value: diag.iid)
                    .font(.footnote.monospaced())
                LabeledContent("作用域 Cookie", value: "\(diag.cookieCount) 项")
                LabeledContent("请求 / 连续失败", value: "\(diag.requestCount) / \(diag.consecutiveFailures)")
                if let lastErr = diag.lastError, !lastErr.isEmpty {
                    LabeledContent("最近错误", value: lastErr)
                        .foregroundColor(.orange)
                }
            } else {
                Text("尚未初始化匿名播放设备（首次看剧时自动注册）")
                    .font(.footnote)
                    .foregroundColor(.secondary)
            }

            Button {
                rotateDevice()
            } label: {
                HStack {
                    if isRotatingDevice {
                        ProgressView()
                            .padding(.trailing, 4)
                    }
                    Text(isRotatingDevice ? "正在注册新设备..." : "生成新的设备 ID")
                }
            }
            .disabled(isRotatingDevice)
        } header: {
            Text("匿名播放设备诊断")
        } footer: {
            Text("匿名设备凭据安全存储在 iOS Keychain 中。如遇接口空响应或播放异常，可一键轮换全新设备身份。")
        }
    }

    // MARK: - Playback Preferences

    private var playbackPrefsSection: some View {
        Section("播放与主题") {
            Picker("外观主题", selection: Binding(
                get: { env.preferences.themeMode ?? "dark" },
                set: { mode in env.updatePreferences { $0.themeMode = mode } }
            )) {
                Text("深色影院（默认）").tag("dark")
                Text("跟随系统").tag("system")
            }

            Picker("默认倍速", selection: Binding(
                get: { env.preferences.playbackRate ?? "1.0" },
                set: { rate in env.updatePreferences { $0.playbackRate = rate } }
            )) {
                ForEach(rateOptions, id: \.self) { rate in
                    Text("\(rate)x").tag(rate)
                }
            }

            Picker("默认画面比例", selection: Binding(
                get: { env.preferences.fitMode ?? "cover" },
                set: { fit in env.updatePreferences { $0.fitMode = fit } }
            )) {
                Text("铺满屏幕 (9:16 沉浸)").tag("cover")
                Text("完整适应 (不裁剪)").tag("contain")
            }

            Toggle("自动连播下一集", isOn: Binding(
                get: { env.preferences.autoNextEpisode ?? true },
                set: { on in env.updatePreferences { $0.autoNextEpisode = on } }
            ))
        }
    }

    // MARK: - Danmaku Preferences

    private var danmakuPrefsSection: some View {
        Section("弹幕设置") {
            Toggle("默认开启弹幕", isOn: Binding(
                get: { env.preferences.danmakuEnabled ?? true },
                set: { on in env.updatePreferences { $0.danmakuEnabled = on } }
            ))

            Picker("显示行数", selection: Binding(
                get: { env.preferences.danmakuRows ?? 3 },
                set: { rows in env.updatePreferences { $0.danmakuRows = rows } }
            )) {
                Text("1 行").tag(1)
                Text("3 行").tag(3)
                Text("5 行").tag(5)
            }

            Picker("滚动速度", selection: Binding(
                get: { env.preferences.danmakuSpeed ?? "medium" },
                set: { speed in env.updatePreferences { $0.danmakuSpeed = speed } }
            )) {
                Text("慢速").tag("slow")
                Text("中速").tag("medium")
                Text("快速").tag("fast")
            }

            VStack(alignment: .leading, spacing: 4) {
                let opacity = env.preferences.danmakuOpacity ?? 0.85
                HStack {
                    Text("不透明度")
                    Spacer()
                    Text("\(Int((opacity * 100).rounded()))%")
                        .foregroundColor(.secondary)
                        .monospacedDigit()
                }
                Slider(
                    value: Binding(
                        get: { env.preferences.danmakuOpacity ?? 0.85 },
                        set: { val in env.updatePreferences { $0.danmakuOpacity = val } }
                    ),
                    in: 0.1...1.0,
                    step: 0.05
                )
            }
        }
    }

    // MARK: - JSON Import / Export

    private var dataMigrationSection: some View {
        Section {
            Button {
                Task {
                    do {
                        let data = try await env.service.userStore.exportJSONData()
                        exportDocument = UserDataJSONDocument(data: data)
                        isExporting = true
                    } catch {
                        presentAlert(title: "导出失败", message: error.localizedDescription)
                    }
                }
            } label: {
                Label("导出数据 (user_data.json)", systemImage: "square.and.arrow.up")
            }

            Button {
                importMergeMode = true
                isImporting = true
            } label: {
                Label("合并导入 (保留较新进度)", systemImage: "square.and.arrow.down")
            }

            Button(role: .destructive) {
                importMergeMode = false
                isImporting = true
            } label: {
                Label("覆盖导入 (完全替换本地)", systemImage: "arrow.triangle.2.circlepath")
            }
        } header: {
            Text("数据备份与迁移")
        } footer: {
            Text("与桌面端 data/user_data.json 格式完全兼容，支持历史进度、收藏、搜索记录与墓碑同步。")
        }
    }

    // MARK: - Maintenance & Logs

    private var maintenanceSection: some View {
        Section("缓存与诊断日志") {
            Button {
                clearCaches()
            } label: {
                HStack {
                    if isClearingCache {
                        ProgressView().padding(.trailing, 4)
                    }
                    Label("清理播放与接口缓存", systemImage: "trash")
                }
            }
            .disabled(isClearingCache)

            NavigationLink {
                LogsViewerView()
            } label: {
                Label("查看运行日志", systemImage: "doc.text.magnifyingglass")
            }
        }
    }

    // MARK: - About

    private var aboutSection: some View {
        Section("关于") {
            let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "1.17.2"
            LabeledContent("应用名称", value: "红果开源播放器")
            LabeledContent("版本", value: "v\(version)")
            LabeledContent("开源协议", value: "GPL-3.0-only")
        }
    }

    // MARK: - Actions

    private func reloadDiagnostics() async {
        diagnostics = await env.service.deviceManager.diagnostics()
    }

    private func rotateDevice() {
        isRotatingDevice = true
        Task {
            do {
                let dev = try await env.service.rotateDevice()
                await reloadDiagnostics()
                isRotatingDevice = false
                presentAlert(title: "设备轮换成功", message: "新设备 ID: \(dev.deviceId)")
            } catch {
                isRotatingDevice = false
                presentAlert(title: "设备轮换失败", message: error.localizedDescription)
            }
        }
    }

    private func clearCaches() {
        isClearingCache = true
        Task {
            await env.service.clearAllCaches()
            URLCache.shared.removeAllCachedResponses()
            isClearingCache = false
            presentAlert(title: "缓存已清理", message: "已清除内存片源索引、弹幕与网络缓存。")
        }
    }

    private func handleImportResult(_ result: Result<[URL], Error>) {
        switch result {
        case .failure(let err):
            presentAlert(title: "选择文件失败", message: err.localizedDescription)
        case .success(let urls):
            guard let url = urls.first else { return }
            let merge = importMergeMode
            Task {
                let scoped = url.startAccessingSecurityScopedResource()
                defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                do {
                    let data = try Data(contentsOf: url)
                    try await env.service.userStore.importJSONData(data, merge: merge)
                    await env.refreshUserData()
                    presentAlert(
                        title: "导入成功",
                        message: merge ? "已与本地观看历史和收藏完成合并。" : "已使用导入文件替换本地数据。"
                    )
                } catch {
                    presentAlert(title: "导入失败", message: error.localizedDescription)
                }
            }
        }
    }

    private func presentAlert(title: String, message: String) {
        alertTitle = title
        alertMessage = message
        showAlert = true
    }
}

struct LogsViewerView: View {
    @State private var entries: [CoreLogEntry] = []
    @State private var copiedBanner = false

    var body: some View {
        List {
            if entries.isEmpty {
                Text("暂无运行日志")
                    .foregroundColor(.secondary)
            } else {
                ForEach(entries.reversed()) { entry in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            Text(entry.level.rawValue)
                                .font(.caption2.bold())
                                .foregroundColor(levelColor(entry.level))
                            Text(entry.category)
                                .font(.caption2.weight(.semibold))
                                .foregroundColor(.secondary)
                            Spacer()
                            Text(entry.timestamp, style: .time)
                                .font(.caption2.monospacedDigit())
                                .foregroundColor(.secondary)
                        }
                        Text(entry.message)
                            .font(.caption.monospaced())
                            .foregroundColor(.primary)
                    }
                    .padding(.vertical, 2)
                }
            }
        }
        .navigationTitle("运行日志")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .navigationBarTrailing) {
                Button {
                    #if os(iOS)
                    UIPasteboard.general.string = CoreLogger.shared.exportText()
                    #endif
                    copiedBanner = true
                } label: {
                    Image(systemName: copiedBanner ? "checkmark" : "doc.on.doc")
                }

                Button(role: .destructive) {
                    CoreLogger.shared.clear()
                    entries = []
                } label: {
                    Image(systemName: "trash")
                }
            }
        }
        .onAppear {
            entries = CoreLogger.shared.recentEntries(limit: 300)
        }
    }

    private func levelColor(_ level: CoreLogLevel) -> Color {
        switch level {
        case .debug: return .secondary
        case .info: return .blue
        case .warn: return .orange
        case .error: return .red
        }
    }
}
