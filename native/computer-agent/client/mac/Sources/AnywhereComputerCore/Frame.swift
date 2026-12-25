import Foundation
#if canImport(Glibc)
import Glibc
#elseif canImport(Darwin)
import CoreGraphics
import Darwin
#endif

/// Seconds on a clock that only goes forward, as Python's time.monotonic.
public func monotonic() -> Double {
    var ts = timespec()
    clock_gettime(CLOCK_MONOTONIC, &ts)
    return Double(ts.tv_sec) + Double(ts.tv_nsec) / 1e9
}

/// A picture of the screen: four bytes a pixel (BGRA, as ScreenCaptureKit delivers it), rows `bytesPerRow` apart.
/// A frame is never changed once handed over, so the agent can keep the one it last showed the host.
public struct Frame {
    public let width: Int
    public let height: Int
    public let bytesPerRow: Int
    public private(set) var pixels: [UInt8]

    public init(width: Int, height: Int, bytesPerRow: Int? = nil, pixels: [UInt8]) {
        let row = bytesPerRow ?? width * 4
        precondition(width > 0 && height > 0 && row >= width * 4 && pixels.count >= row * height,
                     "a frame needs \(row * height) bytes")
        self.width = width
        self.height = height
        self.bytesPerRow = row
        self.pixels = pixels
    }
}

/// A box of the screen in pixels, x1 and y1 one past its last column and row.
public struct Region: Equatable {
    public let x0: Int, y0: Int, x1: Int, y1: Int

    public init(_ x0: Int, _ y0: Int, _ x1: Int, _ y1: Int) {
        (self.x0, self.y0, self.x1, self.y1) = (x0, y0, x1, y1)
    }

    public var area: Int { max(0, x1 - x0) * max(0, y1 - y0) }

    public func contains(_ b: Region) -> Bool {
        b.x0 >= x0 && b.y0 >= y0 && b.x1 <= x1 && b.y1 <= y1
    }

    public func union(_ b: Region) -> Region {
        Region(min(x0, b.x0), min(y0, b.y0), max(x1, b.x1), max(y1, b.y1))
    }
}

/// The smallest box holding every pixel that differs between two frames of one size, x1 and y1 one past its last
/// column and row, pixels inside `skip` left out; nil when the frames are the same there. Rows that are the same are
/// skipped with one memcmp each.
public func differingBox(_ a: Frame, _ b: Frame, skip: Region? = nil) -> (x0: Int, y0: Int, x1: Int, y1: Int)? {
    precondition(a.width == b.width && a.height == b.height, "frames of different sizes")
    let width = a.width
    var x0 = Int.max, y0 = -1, x1 = -1, y1 = -1
    a.pixels.withUnsafeBytes { pa in
        b.pixels.withUnsafeBytes { pb in
            for y in 0..<a.height {
                let ra = pa.baseAddress! + y * a.bytesPerRow
                let rb = pb.baseAddress! + y * b.bytesPerRow
                func scan(_ lo: Int, _ hi: Int) {        // columns lo..<hi of this row
                    guard hi > lo, memcmp(ra + lo * 4, rb + lo * 4, (hi - lo) * 4) != 0 else {
                        return
                    }
                    var first = lo
                    while ra.loadUnaligned(fromByteOffset: first * 4, as: UInt32.self)
                            == rb.loadUnaligned(fromByteOffset: first * 4, as: UInt32.self) {
                        first += 1
                    }
                    var last = hi - 1
                    while ra.loadUnaligned(fromByteOffset: last * 4, as: UInt32.self)
                            == rb.loadUnaligned(fromByteOffset: last * 4, as: UInt32.self) {
                        last -= 1
                    }
                    x0 = min(x0, first)
                    x1 = max(x1, last + 1)
                    if y0 < 0 {
                        y0 = y
                    }
                    y1 = y + 1
                }
                if let s = skip, y >= s.y0, y < s.y1 {
                    scan(0, min(max(s.x0, 0), width))
                    scan(min(max(s.x1, 0), width), width)
                } else {
                    scan(0, width)
                }
            }
        }
    }
    return x1 < 0 ? nil : (x0, y0, x1, y1)
}

extension Frame {
    /// Paint over `r`, each row of it in the colour just beside it (left of it, or right at the screen's left edge):
    /// the agent's own icon in the menu bar, left out of the picture as its other windows are. In place, before the
    /// frame is handed over: a copy would be the whole screen again.
    public mutating func cover(_ r: Region) {
        let x0 = max(0, r.x0), x1 = min(width, r.x1), y0 = max(0, r.y0), y1 = min(height, r.y1)
        guard x1 > x0, y1 > y0, x0 > 0 || x1 < width else {
            return
        }
        let row = bytesPerRow, from = x0 > 0 ? x0 - 1 : x1
        pixels.withUnsafeMutableBytes { p in
            for y in y0..<y1 {
                let colour = p.loadUnaligned(fromByteOffset: y * row + from * 4, as: UInt32.self)
                for x in x0..<x1 {
                    p.storeBytes(of: colour, toByteOffset: y * row + x * 4, as: UInt32.self)
                }
            }
        }
    }
}

/// The box holding the parts of a frame the capture says were redrawn; nil when it says none (then it is not known).
public func redrawBox(_ rects: [CGRect]) -> Region? {
    guard let first = rects.first else {
        return nil
    }
    let u = rects.dropFirst().reduce(first) { $0.union($1) }
    return Region(Int(u.minX.rounded(.down)), Int(u.minY.rounded(.down)), Int(u.maxX.rounded(.up)),
               Int(u.maxY.rounded(.up)))
}

/// Whether the screen changed from one frame to the other: a change inside a box smaller than `small` pixels does
/// not count (a blinking caret, the clock's digits), nor one inside `skip` (a box busy on its own, Redraws.busy), and
/// frames of different sizes always differ.
public func changed(_ a: Frame, _ b: Frame, small: Int, skip: Region? = nil) -> Bool {
    if a.width != b.width || a.height != b.height {
        return true
    }
    guard let box = differingBox(a, b, skip: skip) else {
        return false
    }
    return (box.x1 - box.x0) * (box.y1 - box.y0) >= small
}

private let crcTable: [UInt32] = (0..<256).map { n in
    var c = UInt32(n)
    for _ in 0..<8 {
        c = c & 1 != 0 ? 0xEDB8_8320 ^ (c >> 1) : c >> 1
    }
    return c
}

/// CRC-32 as zlib computes it, carried on from `crc` (the sum of the bytes before), as Python's zlib.crc32.
public func crc32(_ bytes: [UInt8], _ crc: UInt32 = 0) -> UInt32 {
    var c = ~crc
    for b in bytes {
        c = crcTable[Int((c ^ UInt32(b)) & 0xFF)] ^ (c >> 8)
    }
    return ~c
}
