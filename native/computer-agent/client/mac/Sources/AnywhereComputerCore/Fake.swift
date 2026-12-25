import Foundation

/// A stand-in desktop for tests and for `anywhere-computer-agent --fake`: a 640 by 400 screen that answers actions the way an
/// app would, a little later and in two redraws (a click draws a square where it landed, typing draws a line of
/// text, a key draws a mark in the corner), two windows, and a microphone playing a tone. It lets the host's side
/// (crates/desktop/src/agent.rs) be tested against the real agent without a Mac.
public final class FakeDesktop: Desktop {
    public let redraws: Redraws? = Redraws()
    public let width = 640, height = 400
    public var delay = 0.03                       // how long an app takes to redraw after an action
    private let lock = NSLock()
    private var pixels: [UInt8]
    private var focused = 1
    private var caret = 0
    public private(set) var performed: [Action] = []
    public private(set) var shown: [[String: Any]] = []
    private let queue = DispatchQueue(label: "fake.redraws")

    public init() {
        pixels = [UInt8](repeating: 40, count: 640 * 400 * 4)
    }

    public func grab() throws -> Frame {
        lock.lock()
        defer { lock.unlock() }
        return Frame(width: width, height: height, pixels: pixels)
    }

    /// A box of one grey drawn by "the app": now, or after `delay` and again a moment later, each a redraw.
    func draw(x: Int, y: Int, w: Int, h: Int, grey: UInt8, later: Bool = true) {
        let paint = { [self] in
            lock.lock()
            for row in 0..<height where y..<y + h ~= row {
                for col in 0..<width where x..<x + w ~= col {
                    let i = (row * width + col) * 4
                    pixels[i] = grey
                    pixels[i + 1] = grey
                    pixels[i + 2] = grey
                    pixels[i + 3] = 255
                }
            }
            lock.unlock()
            redraws?.note(box: Region(x, y, x + w, y + h))
        }
        guard later else {
            paint()
            return
        }
        queue.asyncAfter(deadline: .now() + delay) {
            paint()
        }
        queue.asyncAfter(deadline: .now() + delay * 2) {
            paint()
        }
    }

    public var during: ((Action) -> Void)?        // what happens meanwhile, as each action runs (tests)

    public func perform(_ a: Action) throws {
        lock.lock()
        performed.append(a)
        lock.unlock()
        during?(a)
        switch a.kind {
        case "click":
            guard let x = a.int("x"), let y = a.int("y") else {
                return
            }
            draw(x: x - 24, y: y - 24, w: 48, h: 48, grey: 250)
        case "type":
            let n = (a.string("text") ?? "").count
            draw(x: 20 + caret * 8, y: 300, w: n * 8, h: 16, grey: 200)
            caret += n
        case "keys":
            if Keys.combo(a.string("combo") ?? "").keys != ["escape"] {
                draw(x: width - 48, y: 0, w: 48, h: 48, grey: 120)
            }
        case "scroll":
            draw(x: 100, y: 100, w: 200, h: 100, grey: 90)
        case "activate_app":
            let app = a.string("app") ?? ""
            guard let i = ["Finder", "Preview"].firstIndex(of: app) else {
                throw AgentError.unable("no app named \(app)")
            }
            lock.lock()
            focused = i + 1
            lock.unlock()
            draw(x: 0, y: 0, w: width, h: 20, grey: 60 + UInt8(i) * 40)
        case "press", "select", "set_value":
            guard a.target.hasPrefix("e") else {
                throw AgentError.unable("no element \(a.target) in the last observation")
            }
            draw(x: 300, y: 200, w: 40, h: 40, grey: 180)
        default:
            break                                // move, drag, mouse and key down or up: nothing to see
        }
    }

    public func composed(_ frame: Frame, width: Int) throws -> Frame {
        shrunk(frame, width: width)
    }

    public func encode(_ picture: Frame, as format: PictureFormat) throws -> [UInt8] {
        png(picture)                             // every format as PNG: the host reads what it gets
    }

    public func windows() -> [[String: Any]] {
        lock.lock()
        let f = focused
        lock.unlock()
        let all: [[String: Any]] = [
            ["id": "0x00000001", "app": "Finder", "title": "Downloads", "x": 20, "y": 40, "w": 400, "h": 300, "pid": 101],
            ["id": "0x00000002", "app": "Preview", "title": "a.pdf", "x": 200, "y": 60, "w": 400, "h": 300,
             "pid": 102],
        ]
        let id = String(format: "0x%08x", f)
        return all.filter { $0["id"] as? String == id } + all.filter { $0["id"] as? String != id }
    }

    public func focus() -> (window: String, app: String) {
        lock.lock()
        defer { lock.unlock() }
        return (String(format: "0x%08x", focused), focused == 1 ? "Finder" : "Preview")
    }

    public func elements() -> [[String: Any]] {
        [["ref": "e1", "role": "AXButton", "label": "Open", "value": "", "actions": ["AXPress"], "selected": false,
          "frame": ["x": 300, "y": 200, "w": 40, "h": 20]]]
    }

    public func controls(x: Double, y: Double) -> [[String]] {
        elements().compactMap { e in
            guard let r = FakeDesktop.rect(e), r.x0 <= x, x < r.x1, r.y0 <= y, y < r.y1 else {
                return nil
            }
            return [e["role"] as? String ?? "", e["label"] as? String ?? ""]
        } + [["AXWindow", focus().app]]
    }

    /// Read as a Mac reads it (Nearby.read), from a stand-in tree: the front window, its title left out, holding the
    /// controls elements() lists.
    public func near(_ ask: NearAsk) -> Nearby {
        let start = monotonic()
        let screen = CGRect(x: 0, y: 0, width: width, height: height)
        guard let area = ask.area(on: screen) else {
            return Nearby()
        }
        let controls = elements(), front = windows()[0]
        let box = { (f: [String: Any]) in
            CGRect(x: f["x"] as? Int ?? 0, y: f["y"] as? Int ?? 0, width: f["w"] as? Int ?? 0, height: f["h"] as? Int ?? 0)
        }
        return Nearby.read(from: [-1], in: area, screen: screen, limit: ask.limit, budget: ask.budget, start: start) { i in
            guard i >= 0 else {
                return Nearby.Element(role: "AXWindow", frame: box(front), children: Array(controls.indices))
            }
            let e = controls[i]
            return Nearby.Element(role: e["role"] as? String ?? "", label: e["label"] as? String ?? "",
                                  value: e["value"] as? String ?? "", frame: box(e["frame"] as? [String: Any] ?? [:]))
        }
    }

    /// A control's frame, from its {"x", "y", "w", "h"}.
    private static func rect(_ e: [String: Any]) -> (x0: Double, y0: Double, x1: Double, y1: Double)? {
        guard let f = e["frame"] as? [String: Int], let x = f["x"], let y = f["y"], let w = f["w"], let h = f["h"] else {
            return nil
        }
        return (Double(x), Double(y), Double(x + w), Double(y + h))
    }

    public func screen() -> (width: Double, height: Double, scale: Double) {
        (Double(width), Double(height), 1)
    }

    public func health() -> [String: Any] {
        ["fake": true, "permissions": ["screen": true, "accessibility": true, "input": true, "microphone": true],
         "missing": [String](), "mic": true]
    }

    public func show(_ what: [String: Any]) {
        lock.lock()
        shown.append(what)
        lock.unlock()
    }

    public private(set) var opened: [String] = []

    public func open(_ url: String) -> Bool {
        lock.lock()
        opened.append(url)
        lock.unlock()
        return true
    }

    /// A 440 Hz tone, 0.1 s a piece, on the wall clock.
    public var microphone: ((([UInt8]) -> Bool) throws -> Void)? {
        { FakeDesktop.tone(440, 1600, $0) }
    }

    /// A tone an octave above the microphone's, 0.02 s a piece.
    public var playing: ((([UInt8]) -> Bool) throws -> Void)? {
        { FakeDesktop.tone(880, 320, $0) }
    }

    private static func tone(_ hz: Double, _ samples: Int, _ take: ([UInt8]) -> Bool) {
        var n = 0
        let start = monotonic()
        while true {
            var piece = [UInt8]()
            piece.reserveCapacity(2 * samples)
            for _ in 0..<samples {
                let v = Int16(8000 * sin(2 * Double.pi * hz * Double(n) / 16000))
                piece.append(UInt8(truncatingIfNeeded: v))
                piece.append(UInt8(truncatingIfNeeded: v >> 8))
                n += 1
            }
            let due = start + Double(n) / 16000 - monotonic()
            if due > 0 {
                Thread.sleep(forTimeInterval: due)
            }
            if !take(piece) {
                return
            }
        }
    }
}

/// A frame shrunk by nearest pixel to `width` when that is narrower, as it is otherwise.
public func shrunk(_ f: Frame, width: Int) -> Frame {
    guard 0 < width && width < f.width else {
        return f
    }
    let h = max(1, Int((Double(f.height) * Double(width) / Double(f.width)).rounded()))
    var px = [UInt8](repeating: 0, count: width * h * 4)
    for y in 0..<h {
        let sy = y * f.height / h
        for x in 0..<width {
            let i = sy * f.bytesPerRow + (x * f.width / width) * 4, o = (y * width + x) * 4
            px[o..<(o + 4)] = f.pixels[i..<(i + 4)]
        }
    }
    return Frame(width: width, height: h, pixels: px)
}

/// A frame as a PNG: RGB, rows unfiltered, deflate's stored blocks. Shrunk by nearest pixel to `width` when that
/// is narrower. Plain and quick enough for tests, where the Mac writes its pictures with ImageIO.
public func png(_ f: Frame, width: Int = 0) -> [UInt8] {
    let f = shrunk(f, width: width)
    let (w, h) = (f.width, f.height)
    var raw = [UInt8]()
    raw.reserveCapacity((w * 3 + 1) * h)
    for y in 0..<h {
        raw.append(0)
        for x in 0..<w {
            let i = y * f.bytesPerRow + x * 4
            raw.append(f.pixels[i + 2])
            raw.append(f.pixels[i + 1])
            raw.append(f.pixels[i])
        }
    }
    var z: [UInt8] = [0x78, 0x01]
    var at = 0
    repeat {
        let n = min(65535, raw.count - at)
        let last: UInt8 = at + n == raw.count ? 1 : 0
        z += [last, UInt8(n & 0xFF), UInt8(n >> 8), UInt8(~n & 0xFF), UInt8((~n >> 8) & 0xFF)]
        z += raw[at..<(at + n)]
        at += n
    } while at < raw.count
    z += bigEndian(adler32(raw))
    var out: [UInt8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]
    out += chunk("IHDR", bigEndian(UInt32(w)) + bigEndian(UInt32(h)) + [8, 2, 0, 0, 0])
    out += chunk("IDAT", z)
    out += chunk("IEND", [])
    return out
}

private func chunk(_ kind: String, _ data: [UInt8]) -> [UInt8] {
    let body = Array(kind.utf8) + data
    return bigEndian(UInt32(data.count)) + body + bigEndian(crc32(body))
}

private func bigEndian(_ v: UInt32) -> [UInt8] {
    [UInt8(v >> 24), UInt8((v >> 16) & 0xFF), UInt8((v >> 8) & 0xFF), UInt8(v & 0xFF)]
}

private func adler32(_ bytes: [UInt8]) -> UInt32 {
    var a: UInt32 = 1, b: UInt32 = 0
    for x in bytes {
        a = (a + UInt32(x)) % 65521
        b = (b + a) % 65521
    }
    return (b << 16) | a
}
