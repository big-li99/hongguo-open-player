// SPDX-License-Identifier: GPL-3.0-only
// Platform-independent landscape video detection, hybrid orientation state machine,
// and portrait fullscreen-prompt layout calculation.

import Foundation

/// Video display dimensions and landscape classification (`width / height >= 1.15`).
public struct VideoAspectMetrics: Sendable, Equatable {
    public static let landscapeAspectThreshold: Double = 1.15

    public let width: Double
    public let height: Double

    public init(width: Double, height: Double) {
        self.width = width
        self.height = height
    }

    public var isValid: Bool {
        width.isFinite && height.isFinite && width > 0 && height > 0
    }

    public var aspectRatio: Double? {
        guard isValid else { return nil }
        return width / height
    }

    public var isLandscape: Bool {
        guard let ratio = aspectRatio else { return false }
        return ratio >= Self.landscapeAspectThreshold
    }

    /// Resolves video aspect metrics by preferring API stream metadata and falling back to AVPlayer presentationSize.
    public static func resolve(
        streamWidth: Int,
        streamHeight: Int,
        presentationWidth: Double,
        presentationHeight: Double
    ) -> VideoAspectMetrics? {
        if streamWidth > 0 && streamHeight > 0 {
            return VideoAspectMetrics(width: Double(streamWidth), height: Double(streamHeight))
        }
        let fallback = VideoAspectMetrics(width: presentationWidth, height: presentationHeight)
        return fallback.isValid ? fallback : nil
    }
}

/// Allowed UI interface orientation masks produced by `PlayerOrientationStateMachine`.
public enum PlayerAllowedOrientations: String, Sendable, Equatable {
    case portraitOnly
    case landscapeOnly
    case portraitAndLandscape
}

/// Explicit target orientation requested via `UIWindowScene.requestGeometryUpdate`.
public enum PlayerRequestedOrientation: String, Sendable, Equatable {
    case portrait
    case landscapeRight
    case landscapeLeft
}

/// Simplified physical device orientation reported by `UIDevice`.
public enum PlayerPhysicalOrientation: String, Sendable, Equatable {
    case portrait
    case landscapeLeft
    case landscapeRight
    case other
}

/// Output of a state-machine transition.
public struct PlayerOrientationDecision: Sendable, Equatable {
    public let allowed: PlayerAllowedOrientations
    public let request: PlayerRequestedOrientation?

    public init(allowed: PlayerAllowedOrientations, request: PlayerRequestedOrientation? = nil) {
        self.allowed = allowed
        self.request = request
    }
}

/// Hybrid iPhone orientation state machine (Bilibili / Douyin style):
/// - Outside player or for portrait dramas: locked to portrait.
/// - For landscape dramas:
///   - Default `.autoFlexible`: allows gravity-driven portrait <-> landscape rotation.
///   - Tapping "全屏观看": locks to `.manualLandscape` (supports left/right landscape flip, ignores upright tilt).
///   - Tapping Back / Exit Fullscreen while physically holding device sideways: locks to portrait
///     (`.manualPortraitAwaitingUpright`) to prevent immediate snap-back until device returns upright once.
///   - Switching episodes within the same landscape drama keeps the current orientation uninterrupted.
public struct PlayerOrientationStateMachine: Sendable, Equatable {
    public enum LockMode: String, Sendable, Equatable {
        case lockedPortrait
        case autoFlexible
        case manualLandscape
        case manualPortraitAwaitingUpright
    }

    public private(set) var isPlayerActive: Bool = false
    public private(set) var isLandscapeVideo: Bool = false
    public private(set) var lockMode: LockMode = .lockedPortrait

    public init() {}

    public var allowedOrientations: PlayerAllowedOrientations {
        guard isPlayerActive && isLandscapeVideo else {
            return .portraitOnly
        }
        switch lockMode {
        case .lockedPortrait, .manualPortraitAwaitingUpright:
            return .portraitOnly
        case .autoFlexible:
            return .portraitAndLandscape
        case .manualLandscape:
            return .landscapeOnly
        }
    }

    @discardableResult
    public mutating func enterPlayer(isLandscapeVideo: Bool) -> PlayerOrientationDecision {
        isPlayerActive = true
        self.isLandscapeVideo = isLandscapeVideo
        lockMode = isLandscapeVideo ? .autoFlexible : .lockedPortrait
        return PlayerOrientationDecision(allowed: allowedOrientations, request: nil)
    }

    @discardableResult
    public mutating func exitPlayer() -> PlayerOrientationDecision {
        isPlayerActive = false
        isLandscapeVideo = false
        lockMode = .lockedPortrait
        return PlayerOrientationDecision(allowed: .portraitOnly, request: .portrait)
    }

    /// Updates whether the active video is landscape.
    /// When switching to a confirmed portrait video, forces return to portrait.
    /// When remaining landscape (e.g. next episode of same landscape drama), preserves current lock mode.
    @discardableResult
    public mutating func updateVideoIsLandscape(_ landscape: Bool) -> PlayerOrientationDecision {
        guard isPlayerActive else {
            isLandscapeVideo = false
            lockMode = .lockedPortrait
            return PlayerOrientationDecision(allowed: .portraitOnly, request: nil)
        }

        isLandscapeVideo = landscape
        if landscape {
            if lockMode == .lockedPortrait {
                lockMode = .autoFlexible
            }
            return PlayerOrientationDecision(allowed: allowedOrientations, request: nil)
        } else {
            let needsPortraitReset = (lockMode != .lockedPortrait)
            lockMode = .lockedPortrait
            return PlayerOrientationDecision(
                allowed: .portraitOnly,
                request: needsPortraitReset ? .portrait : nil
            )
        }
    }

    /// User explicitly tapped "全屏观看" in portrait mode.
    @discardableResult
    public mutating func enterManualFullscreen(
        physicalOrientation: PlayerPhysicalOrientation
    ) -> PlayerOrientationDecision {
        guard isPlayerActive && isLandscapeVideo else {
            return PlayerOrientationDecision(allowed: allowedOrientations, request: nil)
        }
        lockMode = .manualLandscape
        let target: PlayerRequestedOrientation = (physicalOrientation == .landscapeLeft)
            ? .landscapeLeft
            : .landscapeRight
        return PlayerOrientationDecision(allowed: .landscapeOnly, request: target)
    }

    /// User explicitly tapped Back or "退出全屏" while in landscape fullscreen.
    @discardableResult
    public mutating func exitFullscreenToPortrait(
        physicalOrientation: PlayerPhysicalOrientation
    ) -> PlayerOrientationDecision {
        guard isPlayerActive else {
            lockMode = .lockedPortrait
            return PlayerOrientationDecision(allowed: .portraitOnly, request: .portrait)
        }
        guard isLandscapeVideo else {
            lockMode = .lockedPortrait
            return PlayerOrientationDecision(allowed: .portraitOnly, request: .portrait)
        }

        switch physicalOrientation {
        case .landscapeLeft, .landscapeRight:
            lockMode = .manualPortraitAwaitingUpright
            return PlayerOrientationDecision(allowed: .portraitOnly, request: .portrait)
        case .portrait, .other:
            lockMode = .autoFlexible
            return PlayerOrientationDecision(allowed: .portraitAndLandscape, request: .portrait)
        }
    }

    /// Physical device tilt update. Only unlocks `.manualPortraitAwaitingUpright` once held upright.
    @discardableResult
    public mutating func handlePhysicalOrientationChange(
        _ physicalOrientation: PlayerPhysicalOrientation
    ) -> PlayerOrientationDecision? {
        guard isPlayerActive && isLandscapeVideo else { return nil }
        if lockMode == .manualPortraitAwaitingUpright && physicalOrientation == .portrait {
            lockMode = .autoFlexible
            return PlayerOrientationDecision(allowed: .portraitAndLandscape, request: nil)
        }
        return nil
    }
}

/// Pure layout calculator for the portrait "全屏观看" capsule button.
public enum FullscreenPromptLayout {
    public static let buttonHeight: Double = 36
    public static let belowVideoGap: Double = 18

    /// Computes the local center-Y coordinate inside the safe-area `GeometryReader` for the prompt capsule.
    ///
    /// - Parameters:
    ///   - safeAreaHeight: Height of the safe-area container (`geo.size.height`).
    ///   - safeAreaTop: Top safe-area inset (`geo.safeAreaInsets.top`).
    ///   - safeAreaBottom: Bottom safe-area inset (`geo.safeAreaInsets.bottom`).
    ///   - fullWidth: Full-bleed video surface width (`geo.size.width + leading + trailing`).
    ///   - videoAspectRatio: Positive `width / height` ratio of the video.
    ///   - isCoverMode: Whether the player is temporarily in `.resizeAspectFill` ("cover") mode.
    ///   - hudVisible: Whether the top/bottom HUD overlay is currently shown.
    public static func promptCenterY(
        safeAreaHeight: Double,
        safeAreaTop: Double,
        safeAreaBottom: Double,
        fullWidth: Double,
        videoAspectRatio: Double,
        isCoverMode: Bool,
        hudVisible: Bool
    ) -> Double {
        let halfButton = buttonHeight * 0.5
        let minCenterY = min(max(64.0 + halfButton, halfButton + 12.0), max(safeAreaHeight - halfButton, halfButton))
        let bottomClearance = hudVisible ? 132.0 : 42.0
        let maxCenterY = max(minCenterY, safeAreaHeight - bottomClearance - halfButton)

        if isCoverMode {
            return maxCenterY
        }

        let safeRatio = (videoAspectRatio.isFinite && videoAspectRatio > 0.1) ? videoAspectRatio : (16.0 / 9.0)
        let fullHeight = safeAreaHeight + safeAreaTop + safeAreaBottom
        let videoHeight = min(fullHeight, fullWidth / safeRatio)

        // Full-screen center converted into safe-area local coordinates.
        let fullScreenCenterLocalY = (safeAreaHeight + safeAreaBottom - safeAreaTop) * 0.5
        let videoBottomLocalY = fullScreenCenterLocalY + videoHeight * 0.5
        let idealCenterY = videoBottomLocalY + belowVideoGap + halfButton

        return min(max(idealCenterY, minCenterY), maxCenterY)
    }
}
