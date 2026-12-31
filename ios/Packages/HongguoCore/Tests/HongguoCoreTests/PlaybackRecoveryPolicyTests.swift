// SPDX-License-Identifier: GPL-3.0-only

import Foundation
import Testing
@testable import HongguoCore

@Suite("Playback Recovery Policy")
struct PlaybackRecoveryPolicyTests {
    @Test("ForegroundRecoveryPolicy keeps hot buffer on short healthy background return")
    func foregroundPolicyShortHealthyBackground() {
        let decision = ForegroundRecoveryPolicy.decide(
            ForegroundRecoveryContext(
                backgroundDuration: 25,
                serverRestarted: false,
                portChanged: false,
                currentServerPort: 54321,
                activeStreamPort: 54321,
                activeItemFailed: false,
                hasVisibleError: false,
                standbyStreamPort: 54321,
                standbyItemFailed: false,
                hasActiveEpisode: true
            )
        )
        #expect(!decision.rebuildActiveItem)
        #expect(!decision.forceRefreshSource)
        #expect(!decision.refreshStandbyPreload)
    }

    @Test("ForegroundRecoveryPolicy refreshes standby only when server restarted on the same port")
    func foregroundPolicySamePortRestartRefreshesStandbyOnly() {
        let decision = ForegroundRecoveryPolicy.decide(
            ForegroundRecoveryContext(
                backgroundDuration: 45,
                serverRestarted: true,
                portChanged: false,
                currentServerPort: 54321,
                activeStreamPort: 54321,
                activeItemFailed: false,
                hasVisibleError: false,
                standbyStreamPort: 54321,
                standbyItemFailed: false,
                hasActiveEpisode: true
            )
        )
        #expect(!decision.rebuildActiveItem)
        #expect(!decision.forceRefreshSource)
        #expect(decision.refreshStandbyPreload)
    }

    @Test("ForegroundRecoveryPolicy rebuilds active and standby on port change, port mismatch, long background, or failure")
    func foregroundPolicyRebuildsWhenStaleOrBroken() {
        // 1. Port changed
        let portChanged = ForegroundRecoveryPolicy.decide(
            ForegroundRecoveryContext(
                backgroundDuration: 15,
                serverRestarted: true,
                portChanged: true,
                currentServerPort: 59876,
                activeStreamPort: 54321,
                activeItemFailed: false,
                hasVisibleError: false,
                standbyStreamPort: 54321,
                standbyItemFailed: false,
                hasActiveEpisode: true
            )
        )
        #expect(portChanged.rebuildActiveItem)
        #expect(portChanged.forceRefreshSource)
        #expect(portChanged.refreshStandbyPreload)

        // 2. Long background (>= 120s) even when server stayed alive on same port
        let longBg = ForegroundRecoveryPolicy.decide(
            ForegroundRecoveryContext(
                backgroundDuration: 120,
                serverRestarted: false,
                portChanged: false,
                currentServerPort: 54321,
                activeStreamPort: 54321,
                activeItemFailed: false,
                hasVisibleError: false,
                standbyStreamPort: 54321,
                standbyItemFailed: false,
                hasActiveEpisode: true
            )
        )
        #expect(longBg.rebuildActiveItem)
        #expect(longBg.forceRefreshSource)
        #expect(longBg.refreshStandbyPreload)

        // 3. Active item already failed
        let activeFailed = ForegroundRecoveryPolicy.decide(
            ForegroundRecoveryContext(
                backgroundDuration: 10,
                serverRestarted: false,
                portChanged: false,
                currentServerPort: 54321,
                activeStreamPort: 54321,
                activeItemFailed: true,
                hasVisibleError: false,
                standbyStreamPort: 54321,
                standbyItemFailed: false,
                hasActiveEpisode: true
            )
        )
        #expect(activeFailed.rebuildActiveItem)
        #expect(activeFailed.forceRefreshSource)
        #expect(activeFailed.refreshStandbyPreload)

        // 4. Standby failed only -> keep active item, refresh standby
        let standbyFailed = ForegroundRecoveryPolicy.decide(
            ForegroundRecoveryContext(
                backgroundDuration: 10,
                serverRestarted: false,
                portChanged: false,
                currentServerPort: 54321,
                activeStreamPort: 54321,
                activeItemFailed: false,
                hasVisibleError: false,
                standbyStreamPort: 54321,
                standbyItemFailed: true,
                hasActiveEpisode: true
            )
        )
        #expect(!standbyFailed.rebuildActiveItem)
        #expect(standbyFailed.refreshStandbyPreload)

        // 5. No active episode -> no-op
        let noEpisode = ForegroundRecoveryPolicy.decide(
            ForegroundRecoveryContext(
                backgroundDuration: 300,
                serverRestarted: true,
                portChanged: true,
                currentServerPort: 59876,
                activeStreamPort: nil,
                activeItemFailed: true,
                hasVisibleError: true,
                standbyStreamPort: nil,
                standbyItemFailed: true,
                hasActiveEpisode: false
            )
        )
        #expect(!noEpisode.rebuildActiveItem)
        #expect(!noEpisode.refreshStandbyPreload)
    }

    @Test("PlaybackAutoRetryState allows 2 retries with backoff and resets after healthy playback")
    func autoRetryBudgetAndHealthyReset() {
        var state = PlaybackAutoRetryState()
        let connectErr = URLError(.cannotConnectToHost)

        // Attempt 1: immediate
        let delay1 = state.nextRetryDelayNanoseconds(for: connectErr, now: 100.0)
        #expect(delay1 == 0)
        #expect(state.attemptCount == 1)

        // Still within 5s healthy window -> does NOT reset
        state.markPlaybackHealthy(at: 103.0)
        #expect(state.attemptCount == 1)

        // Attempt 2: 1.2s backoff
        let delay2 = state.nextRetryDelayNanoseconds(for: RangeMediaError.invalidRangeResponse("403"), now: 104.0)
        #expect(delay2 == PlaybackAutoRetryState.secondAttemptDelayNanoseconds)
        #expect(state.attemptCount == 2)

        // Attempt 3: exhausted -> nil (show modal)
        let delay3 = state.nextRetryDelayNanoseconds(for: connectErr, now: 106.0)
        #expect(delay3 == nil)
        #expect(state.attemptCount == 2)

        // After >= 5s of continuous healthy playback since last retry -> resets budget
        state.markPlaybackHealthy(at: 109.0)
        #expect(state.attemptCount == 0)

        let afterReset = state.nextRetryDelayNanoseconds(for: nil, now: 120.0)
        #expect(afterReset == 0)
        #expect(state.attemptCount == 1)

        // Explicit reset (e.g. episode switch or manual retry)
        state.reset()
        #expect(state.attemptCount == 0)
    }

    @Test("PlaybackAutoRetryState fails fast on non-recoverable errors")
    func autoRetryNonRecoverableErrorsFailFast() {
        var state = PlaybackAutoRetryState()

        let nonRecoverable: [Error] = [
            AppSourceError.unsupportedByteVC2,
            AppSourceError.unsupportedCodec("bvc2"),
            AppSourceError.emptyResponse(cooldown: true),
            AppSourceError.invalidInput("bad vid"),
            AppSourceError.securityBlocked("blocked"),
            AppSourceError.businessRejected("rejected"),
            MediaGuardError.securityBlocked("private host"),
        ]

        for err in nonRecoverable {
            #expect(!PlaybackAutoRetryState.isRecoverableError(err))
            #expect(state.nextRetryDelayNanoseconds(for: err, now: 100.0) == nil)
            #expect(state.attemptCount == 0)
        }

        // Recoverable AppSourceError variants remain eligible
        #expect(PlaybackAutoRetryState.isRecoverableError(AppSourceError.networkError("timeout")))
        #expect(PlaybackAutoRetryState.isRecoverableError(AppSourceError.emptyResponse(cooldown: false)))
        #expect(PlaybackAutoRetryState.isRecoverableError(LoopbackServerError.notRunning))
    }
}
