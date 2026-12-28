// SPDX-License-Identifier: GPL-3.0-only

import HongguoCore
import SwiftUI
#if os(iOS)
import UIKit
import WebKit
#endif

struct AccountLoginSheet: View {
    enum LoginMode: String, CaseIterable, Identifiable {
        case web = "手机号 / 网页登录"
        case qr = "扫码登录"
        var id: String { rawValue }
    }

    @EnvironmentObject private var env: AppEnvironment
    @Environment(\.dismiss) private var dismiss

    @State private var mode: LoginMode = .web
    @State private var isFinalizing = false
    @State private var statusMessage = ""
    @State private var errorMessage = ""

    // QR State
    @State private var qrSession: QRCodeSession?
    @State private var qrStatusText = "正在获取官方登录二维码..."
    @State private var isLoadingQR = false
    @State private var qrPollTask: Task<Void, Never>?

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                Picker("登录方式", selection: $mode) {
                    ForEach(LoginMode.allCases) { item in
                        Text(item.rawValue).tag(item)
                    }
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 16)
                .padding(.vertical, 10)

                if isFinalizing {
                    VStack(spacing: 14) {
                        ProgressView()
                            .scaleEffect(1.2)
                        Text(statusMessage.isEmpty ? "登录成功，正在同步云端观看历史..." : statusMessage)
                            .font(.subheadline)
                            .foregroundColor(.secondary)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    switch mode {
                    case .web:
                        webLoginBody
                    case .qr:
                        qrLoginBody
                    }
                }
            }
            .navigationTitle("登录红果账号")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .navigationBarLeading) {
                    Button("关闭") { dismiss() }
                }
            }
        }
        .onChange(of: mode) { newMode in
            if newMode == .qr {
                startQRFlow()
            } else {
                qrPollTask?.cancel()
            }
        }
        .onDisappear {
            qrPollTask?.cancel()
        }
    }

    // MARK: - Web / Phone SMS Login

    private var webLoginBody: some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "info.circle.fill")
                    .foregroundColor(Theme.accent)
                Text("点击页面右上角「登录」，输入手机号验证码登录；登录完成后将自动捕获凭证并同步历史。")
                    .font(.caption)
                    .foregroundColor(.secondary)
                Spacer()
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .background(Color.secondary.opacity(0.1))

            if !errorMessage.isEmpty {
                Text(errorMessage)
                    .font(.caption)
                    .foregroundColor(.orange)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 6)
            }

            #if os(iOS)
            HongguoWebLoginView(
                onCookiesCaptured: { cookies in
                    completeWebLogin(cookies: cookies)
                }
            )
            #else
            Text("仅支持在 iOS 设备上使用内嵌网页登录")
                .foregroundColor(.secondary)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            #endif
        }
    }

    private func completeWebLogin(cookies: [WebCookieInput]) {
        guard !isFinalizing else { return }
        isFinalizing = true
        statusMessage = "已获取登录态，正在验证账号并同步云端历史..."
        errorMessage = ""

        Task {
            let st = await env.service.account.importWebCookies(cookies)
            guard st.loggedIn else {
                isFinalizing = false
                errorMessage = "尚未检测到有效登录凭证，请确认已在网页中完成登录。"
                return
            }
            await env.refreshAccountAndSyncStatus()
            _ = await env.syncNow(mode: "auto")
            dismiss()
        }
    }

    // MARK: - Official QR Code Login

    private var qrLoginBody: some View {
        ScrollView {
            VStack(spacing: 18) {
                Text("使用官方「红果免费短剧」或「抖音」App 扫码登录")
                    .font(.subheadline)
                    .foregroundColor(.secondary)
                    .multilineTextAlignment(.center)
                    .padding(.top, 12)

                ZStack {
                    RoundedRectangle(cornerRadius: 18, style: .continuous)
                        .fill(Color.white)
                        .frame(width: 232, height: 232)
                        .shadow(color: .black.opacity(0.25), radius: 10, y: 4)

                    if isLoadingQR {
                        ProgressView()
                            .tint(.black)
                    } else if let qrData = qrSession?.qrImageData {
                        #if os(iOS)
                        if let uiImg = UIImage(data: qrData) {
                            Image(uiImage: uiImg)
                                .interpolation(.none)
                                .resizable()
                                .scaledToFit()
                                .frame(width: 204, height: 204)
                        }
                        #endif
                    } else if let urlStr = qrSession?.qrImageURL, let url = URL(string: urlStr), urlStr.hasPrefix("http") {
                        AsyncImage(url: url) { img in
                            img.resizable().scaledToFit()
                        } placeholder: {
                            ProgressView().tint(.black)
                        }
                        .frame(width: 204, height: 204)
                    } else {
                        VStack(spacing: 8) {
                            Image(systemName: "qrcode")
                                .font(.largeTitle)
                                .foregroundColor(.gray)
                            Text("点击下方刷新二维码")
                                .font(.caption)
                                .foregroundColor(.gray)
                        }
                    }
                }

                Text(qrStatusText)
                    .font(.subheadline.weight(.medium))
                    .foregroundColor(qrStatusText.contains("已扫码") ? .green : .secondary)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 24)

                HStack(spacing: 12) {
                    Button {
                        startQRFlow()
                    } label: {
                        Label("刷新二维码", systemImage: "arrow.clockwise")
                    }
                    .buttonStyle(.bordered)

                    #if os(iOS)
                    if let qrData = qrSession?.qrImageData, let uiImg = UIImage(data: qrData) {
                        ShareLink(
                            item: Image(uiImage: uiImg),
                            preview: SharePreview("红果登录二维码", image: Image(uiImage: uiImg))
                        ) {
                            Label("保存 / 分享二维码", systemImage: "square.and.arrow.up")
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(Theme.accent)
                    }
                    #endif
                }

                Text("如果只有当前这一台手机，可点「保存 / 分享二维码」存到相册，再打开红果 App 扫一扫选择相册图片；或直接切换到上方「手机号 / 网页登录」用短信验证码登录。")
                    .font(.caption)
                    .foregroundColor(.secondary)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 24)
                    .padding(.top, 4)
            }
            .frame(maxWidth: .infinity)
            .padding(.bottom, 24)
        }
        .onAppear {
            if qrSession == nil && !isLoadingQR {
                startQRFlow()
            }
        }
    }

    private func startQRFlow() {
        qrPollTask?.cancel()
        isLoadingQR = true
        qrSession = nil
        qrStatusText = "正在获取官方登录二维码..."

        qrPollTask = Task {
            do {
                let session = try await env.service.account.startQRLogin()
                guard !Task.isCancelled else { return }
                qrSession = session
                isLoadingQR = false
                qrStatusText = "等待扫码确认..."

                while !Task.isCancelled {
                    try? await Task.sleep(nanoseconds: 2_000_000_000)
                    guard !Task.isCancelled else { return }
                    let poll = await env.service.account.pollQRLogin(token: session.token)
                    switch poll.state {
                    case .pending:
                        continue
                    case .scanned:
                        qrStatusText = "已扫码，请在手机上点击确认登录"
                    case .confirmed:
                        isFinalizing = true
                        statusMessage = "扫码登录成功，正在同步云端观看历史..."
                        await env.refreshAccountAndSyncStatus()
                        _ = await env.syncNow(mode: "auto")
                        dismiss()
                        return
                    case .expired:
                        qrStatusText = poll.notice.isEmpty ? "二维码已过期，请点击刷新" : poll.notice
                        return
                    case .failed:
                        qrStatusText = poll.notice.isEmpty ? "轮询失败，请点击刷新重试" : poll.notice
                        return
                    }
                }
            } catch {
                guard !Task.isCancelled else { return }
                isLoadingQR = false
                qrStatusText = "获取二维码失败：\(error.localizedDescription)"
            }
        }
    }
}

#if os(iOS)
private struct HongguoWebLoginView: UIViewRepresentable {
    let onCookiesCaptured: ([WebCookieInput]) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onCookiesCaptured: onCookiesCaptured)
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.defaultWebpagePreferences.allowsContentJavaScript = true

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.customUserAgent = AccountClient.webUA
        context.coordinator.attach(webView: webView)

        if let url = URL(string: "\(AccountClient.webBase)/") {
            webView.load(URLRequest(url: url))
        }
        return webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}

    static func dismantleUIView(_ uiView: WKWebView, coordinator: Coordinator) {
        coordinator.stopPolling()
    }

    final class Coordinator: NSObject, WKNavigationDelegate {
        private let onCookiesCaptured: ([WebCookieInput]) -> Void
        private weak var webView: WKWebView?
        private var timer: Timer?
        private var didCapture = false

        init(onCookiesCaptured: @escaping ([WebCookieInput]) -> Void) {
            self.onCookiesCaptured = onCookiesCaptured
        }

        func attach(webView: WKWebView) {
            self.webView = webView
            stopPolling()
            timer = Timer.scheduledTimer(withTimeInterval: 1.5, repeats: true) { [weak self] _ in
                self?.inspectCookies()
            }
        }

        func stopPolling() {
            timer?.invalidate()
            timer = nil
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            inspectCookies()
        }

        func inspectCookies() {
            guard !didCapture, let store = webView?.configuration.websiteDataStore.httpCookieStore else { return }
            store.getAllCookies { [weak self] cookies in
                guard let self, !self.didCapture else { return }
                let relevant = cookies.filter { cookie in
                    let domain = cookie.domain.lowercased()
                    return domain.contains("hongguoduanju.com") || domain.contains("fqnovel.com")
                }
                let hasSession = relevant.contains { c in
                    (c.name == "sessionid" || c.name == "sessionid_ss") && !c.value.isEmpty
                }
                guard hasSession else { return }
                self.didCapture = true
                let inputs = relevant.map { c in
                    WebCookieInput(
                        name: c.name,
                        value: c.value,
                        domain: c.domain,
                        expiresAtMs: c.expiresDate.map { Int64($0.timeIntervalSince1970 * 1000) }
                    )
                }
                DispatchQueue.main.async {
                    self.stopPolling()
                    self.onCookiesCaptured(inputs)
                }
            }
        }
    }
}
#endif
