// Run from the repository root: swift app/scripts/generate-mac-icon.swift
import AppKit

let source = NSImage(contentsOfFile: "app/build/icons/icon.png")!
let size = 512
let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size,
    bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
    colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
NSGraphicsContext.current!.imageInterpolation = .high
// The original rounded tile spans about 468 px. Scale it to about 412 px
// (80% of the canvas), matching the optical size of macOS app icons.
source.draw(in: NSRect(x: 31, y: 31, width: 450, height: 450),
    from: .zero, operation: .copy, fraction: 1)
NSGraphicsContext.restoreGraphicsState()
try bitmap.representation(using: .png, properties: [:])!
    .write(to: URL(fileURLWithPath: "app/build/icons/icon-mac.png"))
