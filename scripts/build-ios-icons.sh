#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-only
# Generates iOS AppIcon (1024x1024 opaque PNG) and color sets into ios/HongguoPlayer/Resources/Assets.xcassets.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC_ICON="$ROOT_DIR/build/icon.png"
if [[ ! -f "$SRC_ICON" ]]; then
  SRC_ICON="$ROOT_DIR/src/client/assets/app-icon.png"
fi

ASSETS_DIR="$ROOT_DIR/ios/HongguoPlayer/Resources/Assets.xcassets"
ICONSET_DIR="$ASSETS_DIR/AppIcon.appiconset"
ACCENT_DIR="$ASSETS_DIR/AccentColor.colorset"
LAUNCH_DIR="$ASSETS_DIR/LaunchBackground.colorset"

mkdir -p "$ICONSET_DIR" "$ACCENT_DIR" "$LAUNCH_DIR"

# Flatten alpha channel onto cinema dark background (#0B0B0F) and resize to 1024x1024
OUT_ICON="$ICONSET_DIR/AppIcon-1024.png"
swift - "$SRC_ICON" "$OUT_ICON" <<'SWIFT'
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

let args = CommandLine.arguments
let srcURL = URL(fileURLWithPath: args[1])
let dstURL = URL(fileURLWithPath: args[2])

guard let src = CGImageSourceCreateWithURL(srcURL as CFURL, nil),
      let img = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
    fputs("Failed to load source icon: \(args[1])\n", stderr)
    exit(1)
}

let size = 1024
let colorSpace = CGColorSpaceCreateDeviceRGB()
guard let ctx = CGContext(
    data: nil,
    width: size,
    height: size,
    bitsPerComponent: 8,
    bytesPerRow: size * 4,
    space: colorSpace,
    bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
) else {
    fputs("Failed to create CGContext\n", stderr)
    exit(1)
}

ctx.interpolationQuality = .high
ctx.setFillColor(red: 11.0 / 255.0, green: 11.0 / 255.0, blue: 15.0 / 255.0, alpha: 1.0)
ctx.fill(CGRect(x: 0, y: 0, width: size, height: size))
ctx.draw(img, in: CGRect(x: 0, y: 0, width: size, height: size))

guard let outImage = ctx.makeImage(),
      let dest = CGImageDestinationCreateWithURL(dstURL as CFURL, UTType.png.identifier as CFString, 1, nil) else {
    fputs("Failed to create PNG destination\n", stderr)
    exit(1)
}
CGImageDestinationAddImage(dest, outImage, nil)
guard CGImageDestinationFinalize(dest) else {
    fputs("Failed to finalize PNG\n", stderr)
    exit(1)
}
SWIFT

cat > "$ASSETS_DIR/Contents.json" <<'JSON'
{
  "info" : {
    "author" : "xcode",
    "version" : 1
  }
}
JSON

cat > "$ICONSET_DIR/Contents.json" <<'JSON'
{
  "images" : [
    {
      "filename" : "AppIcon-1024.png",
      "idiom" : "universal",
      "platform" : "ios",
      "size" : "1024x1024"
    }
  ],
  "info" : {
    "author" : "xcode",
    "version" : 1
  }
}
JSON

cat > "$ACCENT_DIR/Contents.json" <<'JSON'
{
  "colors" : [
    {
      "color" : {
        "color-space" : "srgb",
        "components" : {
          "alpha" : "1.000",
          "blue" : "0.314",
          "green" : "0.239",
          "red" : "0.941"
        }
      },
      "idiom" : "universal"
    }
  ],
  "info" : {
    "author" : "xcode",
    "version" : 1
  }
}
JSON

cat > "$LAUNCH_DIR/Contents.json" <<'JSON'
{
  "colors" : [
    {
      "color" : {
        "color-space" : "srgb",
        "components" : {
          "alpha" : "1.000",
          "blue" : "0.059",
          "green" : "0.043",
          "red" : "0.043"
        }
      },
      "idiom" : "universal"
    }
  ],
  "info" : {
    "author" : "xcode",
    "version" : 1
  }
}
JSON

echo "Generated iOS Assets.xcassets at $ASSETS_DIR"
