// SPDX-License-Identifier: GPL-3.0-only

import AVFoundation
import SwiftUI
#if os(iOS)
import UIKit

final class DualSlotPlayerUIView: UIView {
    let layerA = AVPlayerLayer()
    let layerB = AVPlayerLayer()

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .black
        layer.addSublayer(layerA)
        layer.addSublayer(layerB)
        layerB.isHidden = true
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        layerA.frame = bounds
        layerB.frame = bounds
        CATransaction.commit()
    }

    func configure(slotA: AVPlayer, slotB: AVPlayer, activeSlot: Int, fitMode: String) {
        if layerA.player !== slotA { layerA.player = slotA }
        if layerB.player !== slotB { layerB.player = slotB }

        let gravity: AVLayerVideoGravity = (fitMode == "contain") ? .resizeAspect : .resizeAspectFill
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        layerA.videoGravity = gravity
        layerB.videoGravity = gravity
        layerA.isHidden = (activeSlot != 0)
        layerB.isHidden = (activeSlot != 1)
        CATransaction.commit()
    }
}

struct DualSlotVideoSurface: UIViewRepresentable {
    let slotA: AVPlayer
    let slotB: AVPlayer
    let activeSlot: Int
    let fitMode: String

    func makeUIView(context: Context) -> DualSlotPlayerUIView {
        let view = DualSlotPlayerUIView()
        view.configure(slotA: slotA, slotB: slotB, activeSlot: activeSlot, fitMode: fitMode)
        return view
    }

    func updateUIView(_ uiView: DualSlotPlayerUIView, context: Context) {
        uiView.configure(slotA: slotA, slotB: slotB, activeSlot: activeSlot, fitMode: fitMode)
    }
}
#endif
