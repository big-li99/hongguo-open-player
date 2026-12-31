// SPDX-License-Identifier: GPL-3.0-only
// Platform-independent foreground channel recovery and mid-playback silent auto-retry policies.

import Foundation

/// Inputs captured when returning to the foreground after entering `.background`.
public struct ForegroundRecoveryContext: Sendable, Equatable {
    public let backgroundDuration: TimeInterval
    public let serverRestarted: Bool
    public let portChanged: Bool
    public let currentServerPort: UInt16
    public let activeStreamPort: Int?
    public let activeItemFailed: Bool
    public let hasVisibleError: Bool
    public let standbyStreamPort: Int?
    public let standbyItemFailed: Bool
    public let hasActiveEpisode: Bool

    public init(
        backgroundDuration: TimeInterval,
        serverRestarted: Bool,
        portChanged: Bool,
        currentServerPort: UInt16,
        activeStreamPort: Int?,
        activeItemFailed: Bool,
        hasVisibleError: Bool,
        standbyStreamPort: Int?,
        standbyItemFailed: Bool,
        hasActiveEpisode: Bool
    ) {
        self.backgroundDuration = backgroundDuration
        self.serverRestarted = serverRestarted
        self.portChanged = portChanged
        self.currentServerPort = currentServerPort
        self.activeStreamPort = activeStreamPort
        self.activeItemFailed = activeItemFailed
        self.hasVisibleError = hasVisibleError
        self.standbyStreamPort = standbyStreamPort
        self.standbyItemFailed = standbyItemFailed
        self.hasActiveEpisode = hasActiveEpisode
    }
}

/// Actions the player controller should take when returning from background.
public struct ForegroundRecoveryDecision: Sendable, Equatable {
    public let rebuildActiveItem: Bool
    public let forceRefreshSource: Bool
    public let refreshStandbyPreload: Bool

    public init(
        rebuildActiveItem: Bool,
        forceRefreshSource: Bool,
        refreshStandbyPreload: Bool
    ) {
        self.rebuildActiveItem = rebuildActiveItem
        self.forceRefreshSource = forceRefreshSource
        self.refreshStandbyPreload = refreshStandbyPreload
    }
}

/// Decides whether foreground return requires rebuilding the active AVPlayerItem (paused at current progress)
/// and/or refreshing the standby next-episode preload slot.
public enum ForegroundRecoveryPolicy {
    public static let defaultStaleBackgroundThresholdSeconds: TimeInterval = 120

    public static func decide(
        _ context: ForegroundRecoveryContext,
        staleThresholdSeconds: TimeInterval = defaultStaleBackgroundThresholdSeconds
    ) -> ForegroundRecoveryDecision {
        guard context.hasActiveEpisode else {
            return ForegroundRecoveryDecision(
                rebuildActiveItem: false,
                forceRefreshSource: false,
                refreshStandbyPreload: false
            )
        }

        let activePortMismatch: Bool = {
            guard let streamPort = context.activeStreamPort, context.currentServerPort > 0 else {
                return false
            }
            return streamPort != Int(context.currentServerPort)
        }()

        let isLongBackground = context.backgroundDuration >= staleThresholdSeconds
        let rebuildActive = context.portChanged
            || activePortMismatch
            || isLongBackground
            || context.activeItemFailed
            || context.hasVisibleError

        let standbyPortMismatch: Bool = {
            guard let standbyPort = context.standbyStreamPort, context.currentServerPort > 0 else {
                return false
            }
            return standbyPort != Int(context.currentServerPort)
        }()

        let refreshStandby = rebuildActive
            || context.serverRestarted
            || standbyPortMismatch
            || context.standbyItemFailed

        return ForegroundRecoveryDecision(
            rebuildActiveItem: rebuildActive,
            forceRefreshSource: rebuildActive,
            refreshStandbyPreload: refreshStandby
        )
    }
}

/// Tracks silent mid-playback automatic recovery attempts (max 2: immediate, then 1.2s backoff).
public struct PlaybackAutoRetryState: Sendable, Equatable {
    public static let maxAutoRetries: Int = 2
    public static let secondAttemptDelayNanoseconds: UInt64 = 1_200_000_000
    public static let healthyPlaybackResetSeconds: TimeInterval = 5.0

    public private(set) var attemptCount: Int = 0
    private var lastRetryAt: TimeInterval?

    public init() {}

    /// Classifies whether a playback or stream-preparation error is eligible for silent automatic recovery.
    public static func isRecoverableError(_ error: Error?) -> Bool {
        if let appErr = error as? AppSourceError {
            switch appErr {
            case .unsupportedByteVC2,
                 .unsupportedCodec,
                 .invalidInput,
                 .securityBlocked,
                 .businessRejected:
                return false
            case .emptyResponse(let cooldown):
                return !cooldown
            case .missingModel, .invalidResponse, .networkError:
                return true
            }
        }
        if error is MediaGuardError {
            return false
        }
        return true
    }

    /// Consumes a retry attempt if the error is recoverable and attempts remain.
    /// Returns the delay in nanoseconds before executing the retry (`0` for attempt 1, `1.2s` for attempt 2),
    /// or `nil` when retries are exhausted or the error is non-recoverable.
    public mutating func nextRetryDelayNanoseconds(
        for error: Error?,
        now: TimeInterval = Date().timeIntervalSince1970
    ) -> UInt64? {
        guard Self.isRecoverableError(error) else { return nil }
        guard attemptCount < Self.maxAutoRetries else { return nil }
        attemptCount += 1
        lastRetryAt = now
        return attemptCount == 1 ? 0 : Self.secondAttemptDelayNanoseconds
    }

    /// Resets the retry budget once playback has remained healthy past the cooldown window.
    public mutating func markPlaybackHealthy(at now: TimeInterval = Date().timeIntervalSince1970) {
        guard attemptCount > 0 else { return }
        guard let last = lastRetryAt else {
            attemptCount = 0
            return
        }
        if now - last >= Self.healthyPlaybackResetSeconds {
            attemptCount = 0
            lastRetryAt = nil
        }
    }

    public mutating func reset() {
        attemptCount = 0
        lastRetryAt = nil
    }
}
