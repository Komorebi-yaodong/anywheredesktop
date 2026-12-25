import Foundation
#if canImport(Glibc)
import Glibc
#elseif canImport(Darwin)
import Darwin
#endif

/// A picture sent as the squares that changed since the one the host has (/observe?tiles=1, a look with "tiles"),
/// on the grid the model reads pictures in: TILE in crates/agent/src/frame.rs; Canvas in crates/base/src/frames.rs puts
/// the squares back. A partial last row or column of the picture counts as a square.
public let tileSide = 32

/// The grid's columns and rows for a picture of this size.
public func tileGrid(_ width: Int, _ height: Int) -> (columns: Int, rows: Int) {
    ((width + tileSide - 1) / tileSide, (height + tileSide - 1) / tileSide)
}

/// The squares of `b` that differ from `a` in any pixel, as indices row by row (row * columns + column). A row of
/// pixels that is the same in both is passed over with one memcmp; only a row that differs is looked at square by
/// square.
public func changedTiles(_ a: Frame, _ b: Frame) -> [Int] {
    precondition(a.width == b.width && a.height == b.height, "frames of different sizes")
    let (columns, rows) = tileGrid(b.width, b.height)
    let used = b.width * 4
    var out = [Int]()
    var hit = [Bool](repeating: false, count: columns)
    a.pixels.withUnsafeBytes { pa in
        b.pixels.withUnsafeBytes { pb in
            for ty in 0..<rows {
                for i in 0..<columns {
                    hit[i] = false
                }
                var left = columns
                for y in (ty * tileSide)..<min(b.height, (ty + 1) * tileSide) {
                    let ra = pa.baseAddress! + y * a.bytesPerRow, rb = pb.baseAddress! + y * b.bytesPerRow
                    if memcmp(ra, rb, used) == 0 {
                        continue
                    }
                    for tx in 0..<columns where !hit[tx] {
                        let x0 = tx * tileSide * 4
                        if memcmp(ra + x0, rb + x0, min(tileSide * 4, used - x0)) != 0 {
                            hit[tx] = true
                            left -= 1
                        }
                    }
                    if left == 0 {
                        break
                    }
                }
                for tx in 0..<columns where hit[tx] {
                    out.append(ty * columns + tx)
                }
            }
        }
    }
    return out
}

/// The squares `tiles` of `f`, in the order given, side by side in a picture of their own: as many to a row as the
/// picture has columns (fewer when there are fewer squares), so all of them make the picture itself. The part of a
/// partial square past the picture's edge is black.
public func strip(_ f: Frame, _ tiles: [Int]) -> Frame {
    let (columns, _) = tileGrid(f.width, f.height)
    let per = max(1, min(tiles.count, columns))
    let rows = max(1, (tiles.count + per - 1) / per)
    let row = per * tileSide * 4
    var out = [UInt8](repeating: 0, count: row * rows * tileSide)
    f.pixels.withUnsafeBytes { src in
        out.withUnsafeMutableBytes { dst in
            for (k, t) in tiles.enumerated() {
                let sx = (t % columns) * tileSide, sy = (t / columns) * tileSide
                let dx = (k % per) * tileSide, dy = (k / per) * tileSide
                let n = min(tileSide, f.width - sx) * 4
                for r in 0..<min(tileSide, f.height - sy) {
                    memcpy(dst.baseAddress! + (dy + r) * row + dx * 4,
                           src.baseAddress! + (sy + r) * f.bytesPerRow + sx * 4, n)
                }
            }
        }
    }
    return Frame(width: per * tileSide, height: rows * tileSide, pixels: out)
}

/// How many bands a strip of `rows` rows of squares is cut across into, to be written on that many cores at once:
/// two rows of squares at least to a band, one band a core at most.
public func bandCount(_ rows: Int, cores: Int = ProcessInfo.processInfo.activeProcessorCount) -> Int {
    max(1, min(cores, rows / 2))
}

/// A strip written by `write` as bands across it, each a run of whole rows of squares, all at once on as many
/// cores: the bands' bytes one after another, and how many bytes each took (the host cuts them apart by these,
/// reads each and stacks them).
public func written(_ s: Frame, cores: Int = ProcessInfo.processInfo.activeProcessorCount,
                    _ write: (Frame) throws -> [UInt8]) throws -> (bytes: [UInt8], parts: [Int]) {
    let rows = s.height / tileSide
    let k = bandCount(rows, cores: cores)
    if k == 1 {
        let b = try write(s)
        return (b, [b.count])
    }
    var out = [Result<[UInt8], Error>](repeating: .success([]), count: k)
    out.withUnsafeMutableBufferPointer { o in
        DispatchQueue.concurrentPerform(iterations: k) { i in
            let from = rows * i / k * tileSide * s.bytesPerRow, to = rows * (i + 1) / k * tileSide * s.bytesPerRow
            let band = Frame(width: s.width, height: (to - from) / s.bytesPerRow, bytesPerRow: s.bytesPerRow,
                             pixels: Array(s.pixels[from..<to]))
            o[i] = Result { try write(band) }
        }
    }
    let parts = try out.map { try $0.get() }
    return (parts.flatMap { $0 }, parts.map(\.count))
}

/// CRC-32 of a frame's pixels as RGB, row by row: what zlib.crc32 gives for the host's RGB array of the same
/// picture, so the host can check that the squares it put back make the picture the agent has.
public func rgbSum(_ f: Frame) -> UInt32 {
    var c: UInt32 = 0
    var rgb = [UInt8](repeating: 0, count: f.width * 3)
    for y in 0..<f.height {
        let at = y * f.bytesPerRow
        for x in 0..<f.width {
            rgb[x * 3] = f.pixels[at + x * 4 + 2]
            rgb[x * 3 + 1] = f.pixels[at + x * 4 + 1]
            rgb[x * 3 + 2] = f.pixels[at + x * 4]
        }
        c = crc32(rgb, c)
    }
    return c
}
