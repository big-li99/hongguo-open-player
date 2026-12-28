// SPDX-License-Identifier: GPL-3.0-only

import HongguoCore
import SwiftUI

struct DanmakuOverlayView: View {
    let items: [DanmakuItem]
    let currentTime: Double
    let isPlaying: Bool
    let enabled: Bool
    let rows: Int
    let speed: String
    let opacity: Double
    let revision: Int

    private var travelDuration: Double {
        switch speed {
        case "fast": return 5.0
        case "slow": return 9.5
        default: return 7.0
        }
    }

    private var safeRowCount: Int {
        max(1, min(5, rows))
    }

    var body: some View {
        if !enabled || items.isEmpty {
            EmptyView()
        } else {
            GeometryReader { geo in
                TimelineView(.animation(minimumInterval: 1.0 / 60.0, paused: !isPlaying)) { _ in
                    let now = currentTime
                    let active = visibleItems(at: now)
                    ZStack(alignment: .topLeading) {
                        ForEach(active, id: \.key) { entry in
                            let progress = (now - entry.item.time) / travelDuration
                            let estWidth = CGFloat(min(entry.item.text.count, 32)) * 15.0 + 36.0
                            let x = geo.size.width - CGFloat(progress) * (geo.size.width + estWidth)
                            let y = CGFloat(entry.lane) * 30.0 + 8.0

                            Text(entry.item.text)
                                .font(.system(size: 15, weight: .semibold))
                                .foregroundColor(Color(hexString: entry.item.color))
                                .lineLimit(1)
                                .fixedSize()
                                .shadow(color: .black.opacity(0.9), radius: 1.5, x: 1, y: 1)
                                .position(x: x + estWidth * 0.5, y: y + 12)
                        }
                    }
                    .frame(width: geo.size.width, height: CGFloat(safeRowCount) * 30.0 + 16.0, alignment: .topLeading)
                    .clipped()
                    .opacity(max(0.1, min(1.0, opacity)))
                }
            }
            .id(revision)
            .allowsHitTesting(false)
        }
    }

    private struct PositionedDanmaku {
        let key: String
        let item: DanmakuItem
        let lane: Int
    }

    private func visibleItems(at now: Double) -> [PositionedDanmaku] {
        let minTime = now - travelDuration
        let maxTime = now
        let laneCount = safeRowCount

        // Binary search for first item >= minTime (items are sorted by time ascending)
        var lo = 0
        var hi = items.count
        while lo < hi {
            let mid = (lo + hi) >> 1
            if items[mid].time < minTime {
                lo = mid + 1
            } else {
                hi = mid
            }
        }

        var result: [PositionedDanmaku] = []
        result.reserveCapacity(min(24, laneCount * 4))
        var laneLastStart = [Double](repeating: -999, count: laneCount)

        var idx = lo
        while idx < items.count && items[idx].time <= maxTime {
            let item = items[idx]
            let lane = idx % laneCount
            // Prevent crowding on the exact same lane
            if item.time - laneLastStart[lane] >= 1.15 {
                laneLastStart[lane] = item.time
                result.append(PositionedDanmaku(key: "\(idx)-\(item.id)", item: item, lane: lane))
                if result.count >= laneCount * 5 {
                    break
                }
            }
            idx += 1
        }
        return result
    }
}
