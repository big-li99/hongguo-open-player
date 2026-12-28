// SPDX-License-Identifier: GPL-3.0-only

import Foundation
import Testing
@testable import HongguoCore

@Suite("Landscape Playback Policy")
struct LandscapePlaybackPolicyTests {
    @Test("VideoAspectMetrics classifies landscape threshold and resolves fallbacks")
    func videoAspectMetricsClassificationAndFallback() {
        // 16:9 landscape
        let widescreen = VideoAspectMetrics(width: 1920, height: 1080)
        #expect(widescreen.isValid)
        #expect(widescreen.isLandscape)

        // 4:3 landscape (1.333 >= 1.15)
        let fourByThree = VideoAspectMetrics(width: 1440, height: 1080)
        #expect(fourByThree.isLandscape)

        // Exact threshold boundary (1.15)
        let boundary = VideoAspectMetrics(width: 1150, height: 1000)
        #expect(boundary.isLandscape)

        // Slightly wide but below threshold (1.10 < 1.15)
        let nearSquare = VideoAspectMetrics(width: 1100, height: 1000)
        #expect(!nearSquare.isLandscape)

        // 9:16 portrait short drama
        let portrait = VideoAspectMetrics(width: 1080, height: 1920)
        #expect(portrait.isValid)
        #expect(!portrait.isLandscape)

        // Stream metadata takes precedence over presentationSize
        let fromStream = VideoAspectMetrics.resolve(
            streamWidth: 1920,
            streamHeight: 1080,
            presentationWidth: 720,
            presentationHeight: 1280
        )
        #expect(fromStream == VideoAspectMetrics(width: 1920, height: 1080))
        #expect(fromStream?.isLandscape == true)

        // Falls back to AVPlayer presentationSize when stream metadata is missing (0x0)
        let fromFallback = VideoAspectMetrics.resolve(
            streamWidth: 0,
            streamHeight: 0,
            presentationWidth: 1280,
            presentationHeight: 720
        )
        #expect(fromFallback == VideoAspectMetrics(width: 1280, height: 720))
        #expect(fromFallback?.isLandscape == true)

        // Invalid dimensions return nil
        let invalid = VideoAspectMetrics.resolve(
            streamWidth: 0,
            streamHeight: 0,
            presentationWidth: 0,
            presentationHeight: 0
        )
        #expect(invalid == nil)
    }

    @Test("PlayerOrientationStateMachine enforces portrait lock outside player and for vertical dramas")
    func orientationStateMachinePortraitLock() {
        var sm = PlayerOrientationStateMachine()
        #expect(sm.allowedOrientations == .portraitOnly)

        let enterPortrait = sm.enterPlayer(isLandscapeVideo: false)
        #expect(enterPortrait.allowed == .portraitOnly)
        #expect(enterPortrait.request == nil)

        // Manual fullscreen is ignored on vertical short dramas
        let ignored = sm.enterManualFullscreen(physicalOrientation: .portrait)
        #expect(ignored.allowed == .portraitOnly)
        #expect(ignored.request == nil)
        #expect(sm.lockMode == .lockedPortrait)
    }

    @Test("PlayerOrientationStateMachine hybrid manual fullscreen and anti-bounce exit")
    func orientationStateMachineHybridAndAntiBounce() {
        var sm = PlayerOrientationStateMachine()
        _ = sm.enterPlayer(isLandscapeVideo: false)

        // Stream resolves as landscape drama -> autoFlexible
        let becameLandscape = sm.updateVideoIsLandscape(true)
        #expect(becameLandscape.allowed == .portraitAndLandscape)
        #expect(becameLandscape.request == nil)
        #expect(sm.lockMode == .autoFlexible)

        // Tap "全屏观看" while holding phone upright -> locks landscape, requests landscapeRight
        let manualEnter = sm.enterManualFullscreen(physicalOrientation: .portrait)
        #expect(manualEnter.allowed == .landscapeOnly)
        #expect(manualEnter.request == .landscapeRight)
        #expect(sm.lockMode == .manualLandscape)

        // Holding phone upright does NOT bounce out of manual landscape
        let uprightTilt = sm.handlePhysicalOrientationChange(.portrait)
        #expect(uprightTilt == nil)
        #expect(sm.allowedOrientations == .landscapeOnly)

        // Next episode is also landscape -> preserves manual landscape without jitter
        let nextEpLandscape = sm.updateVideoIsLandscape(true)
        #expect(nextEpLandscape.allowed == .landscapeOnly)
        #expect(nextEpLandscape.request == nil)
        #expect(sm.lockMode == .manualLandscape)

        // Tap Back / Exit Fullscreen while physically holding sideways -> locks portrait to prevent snap-back
        let exitWhileSideways = sm.exitFullscreenToPortrait(physicalOrientation: .landscapeRight)
        #expect(exitWhileSideways.allowed == .portraitOnly)
        #expect(exitWhileSideways.request == .portrait)
        #expect(sm.lockMode == .manualPortraitAwaitingUpright)

        // Remaining sideways does NOT unlock auto-rotation
        #expect(sm.handlePhysicalOrientationChange(.landscapeLeft) == nil)
        #expect(sm.allowedOrientations == .portraitOnly)

        // Holding device upright once restores gravity auto-rotation
        let restored = sm.handlePhysicalOrientationChange(.portrait)
        #expect(restored?.allowed == .portraitAndLandscape)
        #expect(restored?.request == nil)
        #expect(sm.lockMode == .autoFlexible)

        // Tapping fullscreen again while holding landscapeLeft targets landscapeLeft
        let enterLeft = sm.enterManualFullscreen(physicalOrientation: .landscapeLeft)
        #expect(enterLeft.allowed == .landscapeOnly)
        #expect(enterLeft.request == .landscapeLeft)

        // Exiting while held upright returns immediately to autoFlexible + portrait request
        let exitWhileUpright = sm.exitFullscreenToPortrait(physicalOrientation: .portrait)
        #expect(exitWhileUpright.allowed == .portraitAndLandscape)
        #expect(exitWhileUpright.request == .portrait)
        #expect(sm.lockMode == .autoFlexible)
    }

    @Test("PlayerOrientationStateMachine resets to portrait on vertical episode or player exit")
    func orientationStateMachineResetOnPortraitOrExit() {
        var sm = PlayerOrientationStateMachine()
        _ = sm.enterPlayer(isLandscapeVideo: true)
        _ = sm.enterManualFullscreen(physicalOrientation: .portrait)
        #expect(sm.allowedOrientations == .landscapeOnly)

        // Switching to a confirmed portrait episode restores portrait lock
        let switchedPortrait = sm.updateVideoIsLandscape(false)
        #expect(switchedPortrait.allowed == .portraitOnly)
        #expect(switchedPortrait.request == .portrait)
        #expect(sm.lockMode == .lockedPortrait)

        // Re-entering landscape then closing player always restores portrait lock
        _ = sm.updateVideoIsLandscape(true)
        _ = sm.enterManualFullscreen(physicalOrientation: .portrait)
        let closed = sm.exitPlayer()
        #expect(closed.allowed == .portraitOnly)
        #expect(closed.request == .portrait)
        #expect(!sm.isPlayerActive)
    }

    @Test("FullscreenPromptLayout positions capsule below contain video and clamps above HUD")
    func fullscreenPromptLayoutPositioning() {
        // iPhone 15 portrait: full 393x852, safeTop=59, safeBottom=34 -> safeAreaHeight=759
        let yHudHidden = FullscreenPromptLayout.promptCenterY(
            safeAreaHeight: 759,
            safeAreaTop: 59,
            safeAreaBottom: 34,
            fullWidth: 393,
            videoAspectRatio: 16.0 / 9.0,
            isCoverMode: false,
            hudVisible: false
        )
        let yHudVisible = FullscreenPromptLayout.promptCenterY(
            safeAreaHeight: 759,
            safeAreaTop: 59,
            safeAreaBottom: 34,
            fullWidth: 393,
            videoAspectRatio: 16.0 / 9.0,
            isCoverMode: false,
            hudVisible: true
        )
        // Below 16:9 frame (~513.5 local Y), steady regardless of HUD visibility
        #expect(abs(yHudHidden - yHudVisible) < 0.01)
        #expect(yHudVisible > 490 && yHudVisible < 600)

        // Cover mode floats above bottom HUD when visible and drops lower when HUD hides
        let coverHudVisible = FullscreenPromptLayout.promptCenterY(
            safeAreaHeight: 759,
            safeAreaTop: 59,
            safeAreaBottom: 34,
            fullWidth: 393,
            videoAspectRatio: 16.0 / 9.0,
            isCoverMode: true,
            hudVisible: true
        )
        let coverHudHidden = FullscreenPromptLayout.promptCenterY(
            safeAreaHeight: 759,
            safeAreaTop: 59,
            safeAreaBottom: 34,
            fullWidth: 393,
            videoAspectRatio: 16.0 / 9.0,
            isCoverMode: true,
            hudVisible: false
        )
        #expect(coverHudVisible < coverHudHidden)
        #expect(coverHudVisible <= 759 - 132 - FullscreenPromptLayout.buttonHeight * 0.5 + 0.01)

        // Compact iPhone SE (375x667, safeTop=20, safeBottom=0, safeHeight=647) with near-square 1.15 video clamps above HUD
        let compactY = FullscreenPromptLayout.promptCenterY(
            safeAreaHeight: 647,
            safeAreaTop: 20,
            safeAreaBottom: 0,
            fullWidth: 375,
            videoAspectRatio: 1.15,
            isCoverMode: false,
            hudVisible: true
        )
        #expect(compactY <= 647 - 132 - FullscreenPromptLayout.buttonHeight * 0.5 + 0.01)
    }
}
