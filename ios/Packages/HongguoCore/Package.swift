// swift-tools-version: 5.9
// SPDX-License-Identifier: GPL-3.0-only

import PackageDescription

let package = Package(
    name: "HongguoCore",
    platforms: [
        .iOS(.v16),
        .macOS(.v14),
    ],
    products: [
        .library(
            name: "HongguoCore",
            targets: ["HongguoCore"]
        ),
    ],
    targets: [
        .target(
            name: "HongguoCore",
            path: "Sources/HongguoCore"
        ),
        .testTarget(
            name: "HongguoCoreTests",
            dependencies: ["HongguoCore"],
            path: "Tests/HongguoCoreTests",
            resources: [
                .copy("Fixtures"),
            ]
        ),
    ]
)
