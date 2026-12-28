// SPDX-License-Identifier: GPL-3.0-only

import Foundation
import HongguoCore
#if os(iOS)
import UIKit
#endif

@MainActor
final class OrientationManager {
    static let shared = OrientationManager()

    private var stateMachine = PlayerOrientationStateMachine()
    private var deviceOrientationObserver: NSObjectProtocol?
    private var isMonitoringDeviceOrientation = false

    private init() {}

    var isPhone: Bool {
        #if os(iOS)
        UIDevice.current.userInterfaceIdiom == .phone
        #else
        false
        #endif
    }

    #if os(iOS)
    var supportedInterfaceOrientations: UIInterfaceOrientationMask {
        guard isPhone else {
            return .all
        }
        switch stateMachine.allowedOrientations {
        case .portraitOnly:
            return .portrait
        case .landscapeOnly:
            return .landscape
        case .portraitAndLandscape:
            return .allButUpsideDown
        }
    }
    #endif

    func enterPlayer(isLandscapeVideo: Bool) {
        guard isPhone else { return }
        startMonitoringDeviceOrientation()
        let decision = stateMachine.enterPlayer(isLandscapeVideo: isLandscapeVideo)
        apply(decision)
    }

    func exitPlayer() {
        guard isPhone else { return }
        stopMonitoringDeviceOrientation()
        let decision = stateMachine.exitPlayer()
        apply(decision)
    }

    func updateVideoIsLandscape(_ isLandscape: Bool) {
        guard isPhone else { return }
        let previousAllowed = stateMachine.allowedOrientations
        let decision = stateMachine.updateVideoIsLandscape(isLandscape)
        if decision.allowed != previousAllowed || decision.request != nil {
            apply(decision)
        }
    }

    func enterManualFullscreen() {
        guard isPhone else { return }
        let decision = stateMachine.enterManualFullscreen(physicalOrientation: currentPhysicalOrientation())
        apply(decision)
    }

    func exitFullscreenToPortrait() {
        guard isPhone else { return }
        let decision = stateMachine.exitFullscreenToPortrait(physicalOrientation: currentPhysicalOrientation())
        apply(decision)
    }

    // MARK: - Device Orientation Monitoring

    private func startMonitoringDeviceOrientation() {
        #if os(iOS)
        guard !isMonitoringDeviceOrientation else { return }
        isMonitoringDeviceOrientation = true
        UIDevice.current.beginGeneratingDeviceOrientationNotifications()
        deviceOrientationObserver = NotificationCenter.default.addObserver(
            forName: UIDevice.orientationDidChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                self?.handleDeviceOrientationDidChange()
            }
        }
        #endif
    }

    private func stopMonitoringDeviceOrientation() {
        #if os(iOS)
        guard isMonitoringDeviceOrientation else { return }
        isMonitoringDeviceOrientation = false
        if let observer = deviceOrientationObserver {
            NotificationCenter.default.removeObserver(observer)
            deviceOrientationObserver = nil
        }
        UIDevice.current.endGeneratingDeviceOrientationNotifications()
        #endif
    }

    private func handleDeviceOrientationDidChange() {
        guard isPhone else { return }
        if let decision = stateMachine.handlePhysicalOrientationChange(currentPhysicalOrientation()) {
            apply(decision)
        }
    }

    private func currentPhysicalOrientation() -> PlayerPhysicalOrientation {
        #if os(iOS)
        // Note: UIDeviceOrientation.landscapeLeft corresponds to UIInterfaceOrientation.landscapeRight
        // and vice versa in UIKit.
        switch UIDevice.current.orientation {
        case .portrait:
            return .portrait
        case .landscapeLeft:
            return .landscapeRight
        case .landscapeRight:
            return .landscapeLeft
        default:
            return .other
        }
        #else
        return .other
        #endif
    }

    // MARK: - UIKit Geometry Application

    private func apply(_ decision: PlayerOrientationDecision) {
        #if os(iOS)
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        guard let windowScene = scenes.first(where: { $0.activationState == .foregroundActive }) ?? scenes.first else {
            return
        }

        for window in windowScene.windows {
            if let root = window.rootViewController {
                root.setNeedsUpdateOfSupportedInterfaceOrientations()
                var presented = root.presentedViewController
                while let vc = presented {
                    vc.setNeedsUpdateOfSupportedInterfaceOrientations()
                    presented = vc.presentedViewController
                }
            }
        }

        guard let request = decision.request else { return }
        let targetMask: UIInterfaceOrientationMask
        switch request {
        case .portrait:
            targetMask = .portrait
        case .landscapeRight:
            targetMask = .landscapeRight
        case .landscapeLeft:
            targetMask = .landscapeLeft
        }
        let preferences = UIWindowScene.GeometryPreferences.iOS(interfaceOrientations: targetMask)
        windowScene.requestGeometryUpdate(preferences) { error in
            CoreLogger.shared.debug("Orientation", "屏幕方向切换回调: \(error.localizedDescription)")
        }
        #endif
    }
}
