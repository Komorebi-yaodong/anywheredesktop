#if os(macOS)
import AppKit
import CoreGraphics
import Foundation
import ImageIO
import AnywhereComputerCore
import UniformTypeIdentifiers
import libwebp

/// A frame as the host gets it: the pointer drawn in where it is (the stream leaves it out, so moving it is no
/// change), shrunk to the width asked for (composed), then written as JPEG (quality 0.95, as the Linux agent writes
/// it) or PNG (encode).
enum Picture {
    static let jpegQuality = 0.95
    static let space = CGColorSpace(name: CGColorSpace.sRGB)!
    static let bgra = CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedFirst.rawValue
                                   | CGBitmapInfo.byteOrder32Little.rawValue)

    static func composed(_ f: Frame, width: Int, screenWidth: Double) throws -> Frame {
        let image = try cgImage(f, alpha: true)
        let w = 0 < width && width < f.width ? width : f.width
        let h = w == f.width ? f.height : max(1, Int((Double(f.height) * Double(w) / Double(f.width)).rounded()))
        let cursor = onMain { Picture.cursor() }
        var pixels = [UInt8](repeating: 0, count: w * h * 4)
        let drawn = pixels.withUnsafeMutableBytes { buf -> Bool in
            guard let ctx = CGContext(data: buf.baseAddress, width: w, height: h, bitsPerComponent: 8,
                                      bytesPerRow: w * 4, space: space, bitmapInfo: bgra.rawValue) else {
                return false
            }
            ctx.interpolationQuality = .high
            ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
            if let cursor {
                let s = Double(w) / screenWidth                // points to the picture's pixels
                let p = Input.pointer()
                let size = cursor.size
                // A bitmap context counts y from the bottom.
                ctx.draw(cursor.image, in: CGRect(x: (p.x - cursor.hot.x) * s,
                                                  y: Double(h) - (p.y - cursor.hot.y + size.height) * s,
                                                  width: size.width * s, height: size.height * s))
            }
            return true
        }
        guard drawn else {
            throw AgentError.unable("no room to draw the picture")
        }
        return Frame(width: w, height: h, pixels: pixels)
    }

    /// A view, on no window, drawn into a PNG file, two pixels a point as on a Retina screen (Sample).
    static func write(_ view: NSView, to path: String) throws {
        view.layoutSubtreeIfNeeded()
        let size = view.bounds.size, scale: CGFloat = 2
        guard let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(size.width * scale),
                                         pixelsHigh: Int(size.height * scale), bitsPerSample: 8, samplesPerPixel: 4,
                                         hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0,
                                         bitsPerPixel: 0) else {
            throw CocoaError(.fileWriteUnknown)
        }
        rep.size = size
        view.cacheDisplay(in: view.bounds, to: rep)
        guard let png = rep.representation(using: .png, properties: [:]) else {
            throw CocoaError(.fileWriteUnknown)
        }
        try png.write(to: URL(fileURLWithPath: path))
    }

    /// A picture as JPEG or PNG. Its pixels are opaque, so it is written as RGB: no alpha in the PNG.
    static func encode(_ f: Frame, jpeg: Bool) throws -> [UInt8] {
        let image = try cgImage(f, alpha: false)
        let data = NSMutableData()
        let type = (jpeg ? UTType.jpeg : UTType.png).identifier as CFString
        guard let dest = CGImageDestinationCreateWithData(data as CFMutableData, type, 1, nil) else {
            throw AgentError.unable("no \(jpeg ? "JPEG" : "PNG") writer")
        }
        let options = jpeg ? [kCGImageDestinationLossyCompressionQuality: jpegQuality] as CFDictionary : nil
        CGImageDestinationAddImage(dest, image, options)
        guard CGImageDestinationFinalize(dest) else {
            throw AgentError.unable("the picture could not be written")
        }
        return [UInt8](data as Data)
    }

    /// A picture as lossless WebP (libwebp, method 1: about half the bytes of a PNG of screen squares, and quick).
    static func webp(_ f: Frame) throws -> [UInt8] {
        var config = WebPConfig()
        var pic = WebPPicture()
        guard WebPConfigInit(&config) != 0, WebPPictureInit(&pic) != 0 else {
            throw AgentError.unable("libwebp does not match its headers")
        }
        config.lossless = 1
        config.method = 1
        config.quality = 50
        pic.use_argb = 1
        pic.width = Int32(f.width)
        pic.height = Int32(f.height)
        var writer = WebPMemoryWriter()
        WebPMemoryWriterInit(&writer)
        defer {
            WebPMemoryWriterClear(&writer)
            WebPPictureFree(&pic)
        }
        let imported = f.pixels.withUnsafeBytes { px in
            WebPPictureImportBGRX(&pic, px.baseAddress!.assumingMemoryBound(to: UInt8.self), Int32(f.bytesPerRow))
        }
        guard imported != 0 else {
            throw AgentError.unable("no room for the WebP picture")
        }
        let written = withUnsafeMutablePointer(to: &writer) { w -> Int32 in
            pic.writer = WebPMemoryWrite
            pic.custom_ptr = UnsafeMutableRawPointer(w)
            return WebPEncode(&config, &pic)
        }
        guard written != 0, let mem = writer.mem else {
            throw AgentError.unable("the WebP picture could not be written (error \(pic.error_code.rawValue))")
        }
        return Array(UnsafeBufferPointer(start: mem, count: writer.size))
    }

    /// A frame's pixels as an image (BGRA; with `alpha` false the fourth byte is passed over).
    static func cgImage(_ f: Frame, alpha: Bool) throws -> CGImage {
        let info = alpha ? bgra : CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipFirst.rawValue
                                                       | CGBitmapInfo.byteOrder32Little.rawValue)
        guard let provider = CGDataProvider(data: Data(f.pixels) as CFData),
              let image = CGImage(width: f.width, height: f.height, bitsPerComponent: 8, bitsPerPixel: 32,
                                  bytesPerRow: f.bytesPerRow, space: space, bitmapInfo: info, provider: provider,
                                  decode: nil, shouldInterpolate: true, intent: .defaultIntent) else {
            throw AgentError.unable("the frame cannot be made into a picture")
        }
        return image
    }

    /// The pointer's image as the system shows it now, its hot spot and its size in points.
    static func cursor() -> (image: CGImage, hot: CGPoint, size: CGSize)? {
        guard let c = NSCursor.currentSystem,
              let image = c.image.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
            return nil
        }
        return (image, c.hotSpot, c.image.size)
    }
}
#endif
