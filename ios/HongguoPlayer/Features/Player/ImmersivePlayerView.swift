// SPDX-License-Identifier: GPL-3.0-only

import HongguoCore
import SwiftUI
#if os(iOS)
import UIKit
#endif

struct ImmersivePlayerView: View {
    let request: PlaybackLaunchRequest

    @EnvironmentObject private var env: AppEnvironment
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var controller = DualSlotPlayerController()

    @State private var showHUD = true
    @State private var hudHideTask: Task<Void, Never>?

    @State private var showEpisodeSheet = false
    @State private var episodeSheetInitialMode: EpisodePickerSheet.Mode = .episodes
    @State private var showDanmakuSettings = false
    @State private var isLandscapeMode = false

    // Gesture state
    private enum DragAxis { case none, horizontal, vertical }
    @State private var dragAxis: DragAxis = .none
    @State private var verticalDragOffset: CGFloat = 0
    @State private var isScrubbingGesture = false
    @State private var scrubStartSeconds: Double = 0
    @State private var scrubPreviewSeconds: Double = 0
    @State private var scrubDeltaSeconds: Double = 0

    // Slider drag state
    @State private var isDraggingSlider = false
    @State private var sliderValue: Double = 0

    private let rateChoices: [Float] = [0.75, 1.0, 1.25, 1.5, 2.0, 3.0]

    private var portraitEpisodeSheetBinding: Binding<Bool> {
        Binding(
            get: { showEpisodeSheet && !isLandscapeMode },
            set: { presented in
                if !presented && !isLandscapeMode {
                    showEpisodeSheet = false
                    scheduleHUDAutoHide()
                }
            }
        )
    }

    private var portraitDanmakuSheetBinding: Binding<Bool> {
        Binding(
            get: { showDanmakuSettings && !isLandscapeMode },
            set: { presented in
                if !presented && !isLandscapeMode {
                    showDanmakuSettings = false
                    scheduleHUDAutoHide()
                }
            }
        )
    }

    var body: some View {
        GeometryReader { geo in
            let isLandscapeLayout = geo.size.width > geo.size.height
            let danmakuTopPadding: CGFloat = isLandscapeLayout ? 16 : max(geo.safeAreaInsets.top + 48, 64)
            let danmakuHorizontalPadding: CGFloat = isLandscapeLayout ? max(geo.safeAreaInsets.leading, geo.safeAreaInsets.trailing) : 0

            ZStack {
                Color.black.ignoresSafeArea()

                #if os(iOS)
                DualSlotVideoSurface(
                    slotA: controller.slotA,
                    slotB: controller.slotB,
                    activeSlot: controller.activeSlot,
                    fitMode: controller.effectiveFitMode
                )
                .ignoresSafeArea()
                .offset(y: isLandscapeLayout ? 0 : verticalDragOffset * 0.35)
                #endif

                // Danmaku overlay in upper safe band
                VStack {
                    DanmakuOverlayView(
                        items: controller.danmakuItems,
                        currentTime: controller.currentTime,
                        isPlaying: controller.isPlaying,
                        enabled: env.preferences.danmakuEnabled ?? true,
                        rows: env.preferences.danmakuRows ?? 3,
                        speed: env.preferences.danmakuSpeed ?? "medium",
                        opacity: env.preferences.danmakuOpacity ?? 0.85,
                        revision: controller.danmakuRevision
                    )
                    .padding(.top, danmakuTopPadding)
                    .padding(.horizontal, danmakuHorizontalPadding)
                    Spacer()
                }
                .ignoresSafeArea()

                // Gesture capture layer (below HUD controls)
                gestureSurface(size: geo.size, isLandscape: isLandscapeLayout)

                // Center status overlays (loading / error / scrub / vertical swipe / 2x boost / toast)
                centerOverlays(isLandscape: isLandscapeLayout)

                // Top & bottom interactive HUD
                if showHUD {
                    hudOverlay(isLandscape: isLandscapeLayout)
                        .transition(.opacity)
                }

                // Persistent portrait "全屏观看" capsule below landscape video
                if shouldShowFullscreenPrompt(isLandscape: isLandscapeLayout) {
                    fullscreenPromptOverlay(geo: geo)
                        .transition(.opacity)
                }

                // Landscape right-side translucent drawer for Episodes / Danmaku Settings
                if isLandscapeLayout && (showEpisodeSheet || showDanmakuSettings) {
                    landscapeDrawerOverlay(geo: geo)
                        .transition(.opacity)
                }
            }
            .animation(.easeInOut(duration: 0.2), value: showHUD)
            .animation(.easeInOut(duration: 0.22), value: showEpisodeSheet)
            .animation(.easeInOut(duration: 0.22), value: showDanmakuSettings)
            .statusBarHidden(!showHUD)
            .persistentSystemOverlays(showHUD ? .automatic : .hidden)
            .onAppear {
                isLandscapeMode = isLandscapeLayout
            }
            .onChange(of: geo.size) { newSize in
                let nowLandscape = newSize.width > newSize.height
                if nowLandscape != isLandscapeMode {
                    isLandscapeMode = nowLandscape
                    if nowLandscape {
                        dragAxis = .none
                        verticalDragOffset = 0
                    }
                    if controller.isLandscapeVideo {
                        controller.resetLandscapeFitOverride()
                    }
                }
            }
        }
        .onAppear {
            #if os(iOS)
            UIApplication.shared.isIdleTimerDisabled = true
            #endif
            OrientationManager.shared.enterPlayer(isLandscapeVideo: controller.isLandscapeVideo)
            controller.start(request: request, env: env)
            scheduleHUDAutoHide()
        }
        .onDisappear {
            #if os(iOS)
            UIApplication.shared.isIdleTimerDisabled = false
            #endif
            hudHideTask?.cancel()
            OrientationManager.shared.exitPlayer()
            controller.teardown()
        }
        .onChange(of: controller.isLandscapeVideo) { isLandscape in
            OrientationManager.shared.updateVideoIsLandscape(isLandscape)
        }
        .onChange(of: scenePhase) { newPhase in
            switch newPhase {
            case .inactive:
                controller.persistProgressNow(force: true)
            case .background:
                controller.handleEnterBackground()
            case .active:
                controller.handleEnterForeground()
            @unknown default:
                break
            }
        }
        .onChange(of: controller.isPlaying) { playing in
            if playing {
                scheduleHUDAutoHide()
            } else {
                hudHideTask?.cancel()
                showHUD = true
            }
        }
        .sheet(isPresented: portraitEpisodeSheetBinding) {
            EpisodePickerSheet(controller: controller, initialMode: episodeSheetInitialMode)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
                .preferredColorScheme(.dark)
        }
        .sheet(isPresented: portraitDanmakuSheetBinding) {
            DanmakuQuickSettingsSheet()
                .environmentObject(env)
                .presentationDetents([.height(340)])
                .presentationDragIndicator(.visible)
                .preferredColorScheme(.dark)
        }
    }

    // MARK: - Portrait Fullscreen Prompt

    private func shouldShowFullscreenPrompt(isLandscape: Bool) -> Bool {
        OrientationManager.shared.isPhone
            && !isLandscape
            && controller.isLandscapeVideo
            && controller.errorMessage == nil
            && !controller.isLoadingDetail
            && !controller.isLoadingEpisode
            && !isScrubbingGesture
            && !(dragAxis == .vertical && abs(verticalDragOffset) > 28)
            && !showEpisodeSheet
            && !showDanmakuSettings
    }

    private func fullscreenPromptOverlay(geo: GeometryProxy) -> some View {
        let fullWidth = Double(geo.size.width + geo.safeAreaInsets.leading + geo.safeAreaInsets.trailing)
        let centerY = FullscreenPromptLayout.promptCenterY(
            safeAreaHeight: Double(geo.size.height),
            safeAreaTop: Double(geo.safeAreaInsets.top),
            safeAreaBottom: Double(geo.safeAreaInsets.bottom),
            fullWidth: fullWidth,
            videoAspectRatio: controller.videoAspectRatio,
            isCoverMode: controller.effectiveFitMode == "cover",
            hudVisible: showHUD
        )

        return Button {
            OrientationManager.shared.enterManualFullscreen()
            scheduleHUDAutoHide()
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "arrow.up.left.and.arrow.down.right")
                    .font(.caption.weight(.semibold))
                Text("全屏观看")
                    .font(.caption.weight(.semibold))
            }
            .foregroundColor(.white.opacity(0.92))
            .padding(.horizontal, 14)
            .frame(height: CGFloat(FullscreenPromptLayout.buttonHeight))
            .background(.black.opacity(0.55), in: Capsule())
            .overlay(
                Capsule()
                    .stroke(.white.opacity(0.28), lineWidth: 0.75)
            )
        }
        .buttonStyle(.plain)
        .position(x: geo.size.width * 0.5, y: CGFloat(centerY))
    }

    // MARK: - Landscape Right-Side Drawer

    private func landscapeDrawerOverlay(geo: GeometryProxy) -> some View {
        let drawerWidth = min(max(geo.size.width * 0.42, 300), 420)
        return ZStack(alignment: .trailing) {
            Color.black.opacity(0.35)
                .ignoresSafeArea()
                .onTapGesture {
                    closeLandscapeDrawers()
                }

            Group {
                if showEpisodeSheet {
                    EpisodePickerSheet(
                        controller: controller,
                        initialMode: episodeSheetInitialMode,
                        isDrawer: true,
                        onClose: closeLandscapeDrawers
                    )
                } else if showDanmakuSettings {
                    DanmakuQuickSettingsSheet(
                        isDrawer: true,
                        onClose: closeLandscapeDrawers
                    )
                    .environmentObject(env)
                }
            }
            .frame(width: drawerWidth)
            .frame(maxHeight: .infinity)
            .background(
                ZStack(alignment: .leading) {
                    Rectangle().fill(.ultraThinMaterial)
                    Color.black.opacity(0.55)
                    Rectangle()
                        .fill(.white.opacity(0.14))
                        .frame(width: 0.5)
                }
                .ignoresSafeArea(edges: [.vertical, .trailing])
            )
            .preferredColorScheme(.dark)
            .transition(.move(edge: .trailing))
        }
    }

    private func closeLandscapeDrawers() {
        withAnimation(.easeInOut(duration: 0.22)) {
            showEpisodeSheet = false
            showDanmakuSettings = false
        }
        scheduleHUDAutoHide()
    }

    // MARK: - Gesture Surface

    private func gestureSurface(size: CGSize, isLandscape: Bool) -> some View {
        Color.clear
            .contentShape(Rectangle())
            .onTapGesture(count: 2) {
                controller.togglePlayPause()
                if controller.isPlaying {
                    scheduleHUDAutoHide()
                }
            }
            .onTapGesture(count: 1) {
                toggleHUD()
            }
            .onLongPressGesture(
                minimumDuration: 0.35,
                maximumDistance: 24,
                perform: {
                    if controller.isPlaying {
                        controller.setLongPressBoost(true)
                    }
                },
                onPressingChanged: { pressing in
                    if !pressing && controller.isLongPressBoostActive {
                        controller.setLongPressBoost(false)
                    }
                }
            )
            .simultaneousGesture(
                DragGesture(minimumDistance: 16, coordinateSpace: .local)
                    .onChanged { value in
                        let dx = value.translation.width
                        let dy = value.translation.height

                        if dragAxis == .none {
                            if !isLandscape && abs(dy) > abs(dx) * 1.15 && abs(dy) > 16 {
                                dragAxis = .vertical
                            } else if abs(dx) > abs(dy) * 1.15 && abs(dx) > 16 {
                                dragAxis = .horizontal
                                scrubStartSeconds = controller.currentTime
                                scrubPreviewSeconds = controller.currentTime
                                scrubDeltaSeconds = 0
                                isScrubbingGesture = true
                            }
                        }

                        switch dragAxis {
                        case .vertical:
                            if !isLandscape {
                                verticalDragOffset = max(-140, min(140, dy))
                            }
                        case .horizontal:
                            let span = min(max(controller.duration, 60), 180)
                            let delta = Double(dx / max(size.width, 240)) * span
                            let maxDur = max(controller.duration, 0)
                            let target = max(0, min(maxDur > 0 ? maxDur : scrubStartSeconds + delta, scrubStartSeconds + delta))
                            scrubPreviewSeconds = target
                            scrubDeltaSeconds = target - scrubStartSeconds
                        case .none:
                            break
                        }
                    }
                    .onEnded { value in
                        defer {
                            withAnimation(.spring(response: 0.25, dampingFraction: 0.85)) {
                                verticalDragOffset = 0
                            }
                            isScrubbingGesture = false
                            dragAxis = .none
                        }

                        switch dragAxis {
                        case .vertical:
                            if !isLandscape {
                                let dy = value.translation.height
                                if dy <= -65 {
                                    _ = controller.nextEpisode()
                                } else if dy >= 65 {
                                    _ = controller.previousEpisode()
                                }
                            }
                        case .horizontal:
                            if abs(scrubDeltaSeconds) >= 0.5 {
                                controller.seek(to: scrubPreviewSeconds)
                            }
                        case .none:
                            break
                        }
                    }
            )
    }

    // MARK: - Center Overlays

    private func centerOverlays(isLandscape: Bool) -> some View {
        ZStack {
            // 2.0x Long Press Indicator
            if controller.isLongPressBoostActive {
                VStack {
                    HStack(spacing: 6) {
                        Image(systemName: "forward.fill")
                        Text("2.0x 倍速播放中")
                            .font(.subheadline.weight(.semibold))
                    }
                    .foregroundColor(.white)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(.black.opacity(0.72), in: Capsule())
                    .padding(.top, isLandscape ? 24 : 90)
                    Spacer()
                }
            }

            // Horizontal Scrub Preview
            if isScrubbingGesture {
                VStack(spacing: 6) {
                    Text("\(TimeFormat.clock(scrubPreviewSeconds)) / \(TimeFormat.clock(controller.duration))")
                        .font(.title3.weight(.bold).monospacedDigit())
                        .foregroundColor(.white)
                    let sign = scrubDeltaSeconds >= 0 ? "+" : ""
                    Text("\(sign)\(Int(scrubDeltaSeconds.rounded()))s")
                        .font(.subheadline.weight(.semibold).monospacedDigit())
                        .foregroundColor(Theme.accent)
                }
                .padding(.horizontal, 20)
                .padding(.vertical, 14)
                .background(.black.opacity(0.78), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            }

            // Vertical Swipe Hint (portrait only)
            if !isLandscape && dragAxis == .vertical && abs(verticalDragOffset) > 28 {
                let swipingUp = verticalDragOffset < 0
                let hasNext = (controller.seriesDetail?.episodes.count ?? 0) > controller.currentEpisodeIndex + 1
                let hasPrev = controller.currentEpisodeIndex > 0
                let hintText: String = {
                    if swipingUp {
                        return hasNext ? (abs(verticalDragOffset) >= 65 ? "松手切换下一集" : "上滑切换下一集") : "已是最后一集"
                    } else {
                        return hasPrev ? (abs(verticalDragOffset) >= 65 ? "松手切换上一集" : "下滑切换上一集") : "已是第一集"
                    }
                }()

                Text(hintText)
                    .font(.subheadline.weight(.semibold))
                    .foregroundColor(.white)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 9)
                    .background(.black.opacity(0.75), in: Capsule())
            }

            // Loading / Buffering
            if (controller.isLoadingDetail || controller.isLoadingEpisode || controller.isBuffering) && controller.errorMessage == nil {
                VStack(spacing: 10) {
                    ProgressView()
                        .tint(.white)
                        .scaleEffect(1.2)
                    Text(controller.isLoadingDetail ? "正在获取剧集目录..." : (controller.isLoadingEpisode ? "正在解析与解密片源..." : "正在缓冲..."))
                        .font(.caption)
                        .foregroundColor(.white.opacity(0.9))
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 14)
                .background(.black.opacity(0.68), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            }

            // Error / ByteVC2 Degradation Card
            if let errorMsg = controller.errorMessage {
                VStack(spacing: 12) {
                    Image(systemName: controller.isByteVC2Error ? "film.stack" : "exclamationmark.triangle.fill")
                        .font(.largeTitle)
                        .foregroundColor(controller.isByteVC2Error ? .orange : Theme.accent)

                    Text(controller.isByteVC2Error ? "暂不支持 ByteVC2 编码" : "播放遇到问题")
                        .font(.headline)
                        .foregroundColor(.white)

                    Text(errorMsg)
                        .font(.subheadline)
                        .foregroundColor(.white.opacity(0.85))
                        .multilineTextAlignment(.center)

                    HStack(spacing: 12) {
                        Button("重试") {
                            if controller.seriesDetail == nil {
                                controller.loadSeries(seriesId: request.seriesId)
                            } else {
                                controller.retryCurrentEpisode()
                            }
                        }
                        .buttonStyle(.bordered)
                        .tint(.white)

                        if (controller.seriesDetail?.episodes.count ?? 0) > controller.currentEpisodeIndex + 1 {
                            Button("跳至下一集") {
                                _ = controller.nextEpisode()
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(Theme.accent)
                        }
                    }
                }
                .padding(22)
                .frame(maxWidth: 320)
                .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .padding(.horizontal, 24)
            }

            // Toast Capsule
            if let toast = controller.toastMessage {
                VStack {
                    Spacer()
                    Text(toast)
                        .font(.caption.weight(.semibold))
                        .foregroundColor(.white)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .background(.black.opacity(0.75), in: Capsule())
                        .padding(.bottom, isLandscape ? 92 : 130)
                }
                .allowsHitTesting(false)
            }
        }
    }

    // MARK: - Top & Bottom HUD

    private func hudOverlay(isLandscape: Bool) -> some View {
        VStack(spacing: 0) {
            topBar(isLandscape: isLandscape)
            Spacer()
            bottomBar(isLandscape: isLandscape)
        }
    }

    private func topBar(isLandscape: Bool) -> some View {
        HStack(spacing: 10) {
            Button {
                if OrientationManager.shared.isPhone && isLandscape {
                    OrientationManager.shared.exitFullscreenToPortrait()
                    scheduleHUDAutoHide()
                } else {
                    dismiss()
                }
            } label: {
                Image(systemName: "chevron.left")
                    .font(.title3.weight(.semibold))
                    .foregroundColor(.white)
                    .frame(width: 36, height: 36)
                    .background(.black.opacity(0.42), in: Circle())
            }

            VStack(alignment: .leading, spacing: 2) {
                Text(controller.seriesDetail?.seriesTitle ?? request.seriesTitle)
                    .font(.subheadline.weight(.bold))
                    .foregroundColor(.white)
                    .lineLimit(1)

                HStack(spacing: 6) {
                    if let ep = controller.currentEpisode, let detail = controller.seriesDetail {
                        Text("第 \(ep.vidIndex) / \(max(detail.total, detail.episodes.count)) 集")
                            .font(.caption.monospacedDigit())
                            .foregroundColor(.white.opacity(0.85))
                    }
                    if let stream = controller.currentStream {
                        let codecLabel = stream.codec.isEmpty ? "" : stream.codec.uppercased()
                        let qualLabel = stream.quality.isEmpty ? (stream.height > 0 ? "\(stream.height)P" : "") : stream.quality
                        let meta = [codecLabel, qualLabel].filter { !$0.isEmpty }.joined(separator: " ")
                        if !meta.isEmpty {
                            Text(meta)
                                .font(.caption2.weight(.semibold))
                                .foregroundColor(.white.opacity(0.9))
                                .padding(.horizontal, 6)
                                .padding(.vertical, 1)
                                .background(.white.opacity(0.18), in: Capsule())
                        }
                    }
                }
            }

            Spacer(minLength: 4)

            if controller.relatedSeasons.count > 1 {
                Button {
                    episodeSheetInitialMode = .seasons
                    showDanmakuSettings = false
                    showEpisodeSheet = true
                    hudHideTask?.cancel()
                } label: {
                    Text("全\(controller.relatedSeasons.count)季")
                        .font(.caption.weight(.bold))
                        .foregroundColor(.white)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(Theme.accent, in: Capsule())
                }
            }

            let sid = controller.seriesDetail?.seriesId ?? request.seriesId
            let isFav = env.isFavorite(sid)
            Button {
                let title = controller.seriesDetail?.seriesTitle ?? request.seriesTitle
                let cover = controller.seriesDetail?.cover ?? request.cover
                Task {
                    await env.toggleFavorite(seriesId: sid, title: title, cover: cover)
                    controller.showToast(env.isFavorite(sid) ? "已加入书架收藏" : "已取消收藏")
                }
            } label: {
                Image(systemName: isFav ? "star.fill" : "star")
                    .font(.body.weight(.semibold))
                    .foregroundColor(isFav ? .yellow : .white)
                    .frame(width: 36, height: 36)
                    .background(.black.opacity(0.42), in: Circle())
            }
        }
        .padding(.horizontal, isLandscape ? 18 : 14)
        .padding(.top, isLandscape ? 10 : 8)
        .padding(.bottom, 18)
        .background(
            LinearGradient(
                colors: [.black.opacity(0.75), .clear],
                startPoint: .top,
                endPoint: .bottom
            )
            .ignoresSafeArea(edges: [.top, .horizontal])
        )
    }

    private func bottomBar(isLandscape: Bool) -> some View {
        let hasNextEpisode = (controller.seriesDetail?.episodes.count ?? 0) > controller.currentEpisodeIndex + 1

        return VStack(spacing: 10) {
            // Seek slider + time labels
            HStack(spacing: 10) {
                Text(TimeFormat.clock(isDraggingSlider ? sliderValue : controller.currentTime))
                    .font(.caption2.monospacedDigit())
                    .foregroundColor(.white.opacity(0.9))
                    .frame(width: 44, alignment: .leading)

                Slider(
                    value: Binding(
                        get: { isDraggingSlider ? sliderValue : controller.currentTime },
                        set: { val in sliderValue = val }
                    ),
                    in: 0...max(controller.duration, 1),
                    onEditingChanged: { editing in
                        isDraggingSlider = editing
                        if editing {
                            hudHideTask?.cancel()
                        } else {
                            controller.seek(to: sliderValue)
                            scheduleHUDAutoHide()
                        }
                    }
                )
                .tint(Theme.accent)

                Text(TimeFormat.clock(controller.duration))
                    .font(.caption2.monospacedDigit())
                    .foregroundColor(.white.opacity(0.9))
                    .frame(width: 44, alignment: .trailing)
            }

            // Controls bar
            HStack(spacing: 0) {
                HStack(spacing: isLandscape ? 6 : 0) {
                    Button {
                        controller.togglePlayPause()
                    } label: {
                        Image(systemName: controller.isPlaying ? "pause.fill" : "play.fill")
                            .font(.title3)
                            .foregroundColor(.white)
                            .frame(width: 38, height: 34)
                    }

                    if isLandscape {
                        Button {
                            _ = controller.nextEpisode()
                            scheduleHUDAutoHide()
                        } label: {
                            Image(systemName: "forward.end.fill")
                                .font(.body.weight(.semibold))
                                .foregroundColor(.white.opacity(hasNextEpisode ? 0.95 : 0.38))
                                .frame(width: 36, height: 34)
                        }
                    }
                }

                Spacer()

                // Playback Rate Menu
                Menu {
                    ForEach(rateChoices, id: \.self) { rate in
                        Button {
                            controller.setPlaybackRate(rate)
                        } label: {
                            let label = rate == floor(rate) ? String(format: "%.1fx", rate) : String(format: "%gx", rate)
                            if abs(controller.playbackRate - rate) < 0.01 {
                                Label(label, systemImage: "checkmark")
                            } else {
                                Text(label)
                            }
                        }
                    }
                } label: {
                    let rateLabel = controller.playbackRate == floor(controller.playbackRate)
                        ? String(format: "%.1fx", controller.playbackRate)
                        : String(format: "%gx", controller.playbackRate)
                    controlChip(text: rateLabel, highlighted: abs(controller.playbackRate - 1.0) > 0.01)
                }

                Spacer()

                // Fit / Fill toggle
                Button {
                    controller.toggleFitMode()
                    scheduleHUDAutoHide()
                } label: {
                    controlChip(
                        text: controller.effectiveFitMode == "cover" ? "铺满" : "适应",
                        highlighted: controller.effectiveFitMode == "contain"
                    )
                }

                Spacer()

                // Auto-next toggle
                Button {
                    controller.toggleAutoNext()
                    scheduleHUDAutoHide()
                } label: {
                    controlChip(text: "连播", highlighted: controller.autoNextEpisode)
                }

                Spacer()

                // Danmaku quick toggle + settings
                let dmEnabled = env.preferences.danmakuEnabled ?? true
                HStack(spacing: 4) {
                    Button {
                        env.updatePreferences { $0.danmakuEnabled = !dmEnabled }
                        controller.showToast(!dmEnabled ? "弹幕已开启" : "弹幕已关闭")
                        scheduleHUDAutoHide()
                    } label: {
                        controlChip(text: "弹幕", highlighted: dmEnabled)
                    }

                    Button {
                        hudHideTask?.cancel()
                        showEpisodeSheet = false
                        showDanmakuSettings = true
                    } label: {
                        Image(systemName: "slider.horizontal.3")
                            .font(.caption.weight(.semibold))
                            .foregroundColor(.white.opacity(0.9))
                            .padding(6)
                            .background(.white.opacity(0.14), in: Circle())
                    }
                }

                Spacer()

                // Episodes picker button
                Button {
                    hudHideTask?.cancel()
                    showDanmakuSettings = false
                    episodeSheetInitialMode = .episodes
                    showEpisodeSheet = true
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "list.bullet")
                        Text("选集")
                    }
                    .font(.caption.weight(.bold))
                    .foregroundColor(.white)
                    .padding(.horizontal, 11)
                    .padding(.vertical, 6)
                    .background(Theme.accent, in: Capsule())
                }

                if isLandscape && OrientationManager.shared.isPhone {
                    Spacer()

                    Button {
                        OrientationManager.shared.exitFullscreenToPortrait()
                        scheduleHUDAutoHide()
                    } label: {
                        Image(systemName: "arrow.down.right.and.arrow.up.left")
                            .font(.body.weight(.semibold))
                            .foregroundColor(.white)
                            .frame(width: 34, height: 34)
                            .background(.white.opacity(0.14), in: Circle())
                    }
                }
            }
        }
        .padding(.horizontal, isLandscape ? 18 : 14)
        .padding(.top, 20)
        .padding(.bottom, isLandscape ? 10 : 12)
        .background(
            LinearGradient(
                colors: [.clear, .black.opacity(0.82)],
                startPoint: .top,
                endPoint: .bottom
            )
            .ignoresSafeArea(edges: [.bottom, .horizontal])
        )
    }

    private func controlChip(text: String, highlighted: Bool) -> some View {
        Text(text)
            .font(.caption.weight(.semibold))
            .foregroundColor(highlighted ? Theme.accent : .white.opacity(0.9))
            .padding(.horizontal, 9)
            .padding(.vertical, 5)
            .background(
                highlighted ? Theme.accent.opacity(0.22) : .white.opacity(0.14),
                in: Capsule()
            )
    }

    // MARK: - HUD Auto Hide

    private func toggleHUD() {
        showHUD.toggle()
        if showHUD {
            scheduleHUDAutoHide()
        } else {
            hudHideTask?.cancel()
        }
    }

    private func scheduleHUDAutoHide() {
        hudHideTask?.cancel()
        guard controller.isPlaying else { return }
        hudHideTask = Task {
            try? await Task.sleep(nanoseconds: 4_000_000_000)
            guard !Task.isCancelled else { return }
            if controller.isPlaying && !isDraggingSlider && !showEpisodeSheet && !showDanmakuSettings {
                showHUD = false
            }
        }
    }
}

struct DanmakuQuickSettingsSheet: View {
    var isDrawer: Bool = false
    var onClose: (() -> Void)? = nil

    @EnvironmentObject private var env: AppEnvironment
    @Environment(\.dismiss) private var dismiss

    private func closePanel() {
        if let onClose {
            onClose()
        } else {
            dismiss()
        }
    }

    var body: some View {
        if isDrawer {
            VStack(spacing: 16) {
                HStack {
                    Text("弹幕设置")
                        .font(.subheadline.weight(.bold))
                        .foregroundColor(.white)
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

                ScrollView {
                    VStack(alignment: .leading, spacing: 18) {
                        Toggle("开启弹幕", isOn: Binding(
                            get: { env.preferences.danmakuEnabled ?? true },
                            set: { on in env.updatePreferences { $0.danmakuEnabled = on } }
                        ))
                        .tint(Theme.accent)
                        .foregroundColor(.white)

                        VStack(alignment: .leading, spacing: 8) {
                            Text("显示行数")
                                .font(.caption.weight(.semibold))
                                .foregroundColor(.white.opacity(0.8))
                            Picker("显示行数", selection: Binding(
                                get: { env.preferences.danmakuRows ?? 3 },
                                set: { rows in env.updatePreferences { $0.danmakuRows = rows } }
                            )) {
                                Text("1 行").tag(1)
                                Text("3 行").tag(3)
                                Text("5 行").tag(5)
                            }
                            .pickerStyle(.segmented)
                        }

                        VStack(alignment: .leading, spacing: 8) {
                            Text("滚动速度")
                                .font(.caption.weight(.semibold))
                                .foregroundColor(.white.opacity(0.8))
                            Picker("滚动速度", selection: Binding(
                                get: { env.preferences.danmakuSpeed ?? "medium" },
                                set: { speed in env.updatePreferences { $0.danmakuSpeed = speed } }
                            )) {
                                Text("慢").tag("slow")
                                Text("中").tag("medium")
                                Text("快").tag("fast")
                            }
                            .pickerStyle(.segmented)
                        }

                        VStack(alignment: .leading, spacing: 6) {
                            let opacity = env.preferences.danmakuOpacity ?? 0.85
                            HStack {
                                Text("透明度")
                                    .font(.caption.weight(.semibold))
                                    .foregroundColor(.white.opacity(0.8))
                                Spacer()
                                Text("\(Int((opacity * 100).rounded()))%")
                                    .font(.caption.monospacedDigit())
                                    .foregroundColor(.white.opacity(0.75))
                            }
                            Slider(
                                value: Binding(
                                    get: { env.preferences.danmakuOpacity ?? 0.85 },
                                    set: { val in env.updatePreferences { $0.danmakuOpacity = val } }
                                ),
                                in: 0.1...1.0,
                                step: 0.05
                            )
                            .tint(Theme.accent)
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.bottom, 24)
                }
            }
        } else {
            NavigationStack {
                Form {
                    Toggle("开启弹幕", isOn: Binding(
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
                    .pickerStyle(.segmented)

                    Picker("滚动速度", selection: Binding(
                        get: { env.preferences.danmakuSpeed ?? "medium" },
                        set: { speed in env.updatePreferences { $0.danmakuSpeed = speed } }
                    )) {
                        Text("慢").tag("slow")
                        Text("中").tag("medium")
                        Text("快").tag("fast")
                    }
                    .pickerStyle(.segmented)

                    VStack(alignment: .leading, spacing: 6) {
                        let opacity = env.preferences.danmakuOpacity ?? 0.85
                        HStack {
                            Text("透明度")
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
                .navigationTitle("弹幕设置")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .navigationBarTrailing) {
                        Button("完成") { closePanel() }
                    }
                }
            }
        }
    }
}
