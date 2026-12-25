import Foundation

/// The microphone and what the computer plays meanwhile, side by side (GET /mic?played=1), for whoever hears the user
/// to take the one out of the other: crates/agent's duplex.rs, the same numbers and the same rules. Two sound
/// cards, or one card's two halves, never run at quite the same rate and start at different moments; here both go on
/// the microphone's clock: as many samples of the one as of the other, what was played always a little ahead of its
/// echo.
public enum Duplex {
    static let rate = 16000
    /// How long the microphone is held back, in samples (80 ms): what was played has to stand before its echo, however
    /// much later its recording comes. Short of that, the echo cannot be taken out at all.
    static let hold = 1280
    /// How much of what was played stays waiting (40 ms), for a piece of it that comes late.
    static let cushion = 640
    /// How long the queue is watched to learn how much usually waits in it, and over how long that is averaged (10 s).
    static let watch = 10.0 * Double(rate)
    /// How far from the usual it may stand, on average, with nothing done about it (6 ms): pieces do not come evenly.
    static let ease = 96.0
    /// What was played is read quicker or slower by a part in this many for each sample past `ease`: clocks 100 ppm
    /// apart are followed at 9 ms from the usual.
    static let follow = 32.0 * Double(rate)
    /// How far past the usual the queue may stand all through a second before the oldest is let go at once (60 ms):
    /// one of the recordings has lost a piece.
    static let lost = 960
    /// What waits when the microphone does not come (2 s): the oldest goes past it.
    static let most = 2 * rate
    /// Seconds before a recording that ended is started again; twice as long each time it ends at once, up to `latest`.
    static let again = 1.0, latest = 30.0

    public typealias Recording = (_ take: ([UInt8]) -> Bool) throws -> Void

    /// Both as 16 kHz stereo 16-bit little-endian samples, left the microphone and right what the computer plays, in
    /// the microphone's pieces, until `take` answers false. A recording of what plays that ends is started again;
    /// until it is there, the right is silence.
    public static func stream(_ microphone: @escaping Recording, _ playing: @escaping Recording,
                              _ take: ([UInt8]) -> Bool) throws {
        let lane = Lane()
        Thread.detachNewThread {
            var wait = again
            while !lane.closed {
                let began = Date()
                try? playing { lane.put($0) }
                wait = Date().timeIntervalSince(began) > latest ? again : wait
                if !lane.closed {
                    Thread.sleep(forTimeInterval: wait)
                }
                wait = min(2 * wait, latest)
            }
        }
        defer { lane.close() }
        var pair = Pair()
        try microphone { mic in take(lane.with { pair.join(mic, &$0) }) }
    }

    static func samples(_ piece: [UInt8]) -> [Int16] {
        (0..<piece.count / 2).map { Int16(bitPattern: UInt16(piece[2 * $0]) | UInt16(piece[2 * $0 + 1]) << 8) }
    }
}

/// A recording made whole. While nothing plays the system may hand over nothing at all, and what then comes would
/// stand where the silence was; each piece carries the time its first sample was recorded at, so the silence between
/// two is put back as long as it was. Times are in seconds, on any clock that only goes forward.
public struct Whole {
    /// A gap shorter than this is the clock's own unsteadiness.
    static let gap = 0.01
    /// Silence is handed over this much behind the clock, for a piece still on its way.
    static let behind = 0.05
    private var next: Double?                       // when the next sample is due

    public init() {}

    /// A piece recorded from the time `at` on, the silence before it first.
    public mutating func piece(at: Double, _ piece: [UInt8]) -> [UInt8] {
        let gap = next.map { at - $0 } ?? 0
        let silent = gap > Whole.gap ? Int((gap * Double(Duplex.rate)).rounded()) : 0
        next = at + Double(piece.count / 2) / Double(Duplex.rate)
        return [UInt8](repeating: 0, count: 2 * silent) + piece
    }

    /// The silence up to `now` (a little less), when no piece has come.
    public mutating func silence(now: Double) -> [UInt8] {
        let from = next ?? now
        let n = Int(max(0, ((now - Whole.behind - from) * Double(Duplex.rate)).rounded()))
        next = from + Double(n) / Double(Duplex.rate)
        return [UInt8](repeating: 0, count: 2 * n)
    }
}

/// What the computer plays, from the thread that records it to the one that sends the microphone.
private final class Lane: @unchecked Sendable {
    private let lock = NSLock()
    private var waiting: [Int16] = []
    private var done = false                        // nobody wants more

    var closed: Bool {
        lock.withLock { done }
    }

    func close() {
        lock.withLock { done = true }
    }

    /// A piece as recorded; whether more is wanted.
    func put(_ piece: [UInt8]) -> Bool {
        lock.withLock {
            waiting += Duplex.samples(piece)
            waiting.removeFirst(max(0, waiting.count - Duplex.most))
            return !done
        }
    }

    func with<T>(_ body: (inout [Int16]) -> T) -> T {
        lock.withLock { body(&waiting) }
    }
}

/// Puts the two side by side, a piece of the microphone at a time.
struct Pair {
    private var heard = [Int16](repeating: 0, count: Duplex.hold)        // the microphone held back
    private var dry = true          // what was played ran out (or has not begun): it waits until cushion is there again
    private var at = 0.0            // where between two samples it is read
    private var pace = 0.0          // how much quicker than the microphone, a part of 1
    private var level = 0.0         // how much of it stays waiting, averaged
    private var usual = 0.0         // the same as learned at first
    private var watched = 0.0       // samples since it began
    private var least = (waited: Duplex.most, over: 0)                   // the least that waited in this second

    init() {}

    /// As many samples as `mic` has, left the microphone and right what was played, silence where there is none.
    mutating func join(_ mic: [UInt8], _ played: inout [Int16]) -> [UInt8] {
        heard += Duplex.samples(mic)
        let n = mic.count / 2
        let far = next(n, &played)
        var out = [UInt8]()
        out.reserveCapacity(4 * n)
        for i in 0..<n {
            for v in [heard[i], far[i]] {
                out.append(UInt8(truncatingIfNeeded: v))
                out.append(UInt8(truncatingIfNeeded: v >> 8))
            }
        }
        heard.removeFirst(n)
        return out
    }

    /// The next `n` samples of what was played, on the microphone's clock.
    private mutating func next(_ n: Int, _ played: inout [Int16]) -> [Int16] {
        if dry {
            guard played.count >= n + Duplex.cushion else {
                return [Int16](repeating: 0, count: n)
            }
            played.removeFirst(played.count - n - Duplex.cushion)
            let mic = heard
            self = Pair()
            (heard, dry) = (mic, false)
        }
        let step = 1 + pace
        let end = at + Double(n) * step
        guard played.count >= Int(end) + 3 else {
            dry = true
            let rest = Array(played.prefix(n))
            played.removeAll(keepingCapacity: true)
            return rest + [Int16](repeating: 0, count: n - rest.count)
        }
        let out = end == Double(n) ? Array(played[..<n])
            : (0..<n).map { Pair.between(played, at + Double($0) * step) }
        played.removeFirst(Int(end))
        at = end - end.rounded(.down)
        watch(n, &played)
        return out
    }

    /// Whether the two keep together: slowly apart, one is read at another pace; far apart at once, a piece was lost.
    private mutating func watch(_ n: Int, _ played: inout [Int16]) {
        let waiting = played.count
        watched += Double(n)
        level += (Double(waiting) - level) * Double(n) / min(watched, Duplex.watch)
        if watched <= Duplex.watch {
            usual = level
        }
        let off = level - usual
        let past = abs(off) > Duplex.ease ? off - (off < 0 ? -1 : 1) * Duplex.ease : 0
        pace = min(max(past / Duplex.follow, -0.001), 0.001)
        least = (min(least.waited, waiting), least.over + n)
        if least.over >= Duplex.rate {
            let known = watched > Duplex.watch
            let extra = Double(least.waited) - (known ? usual : Double(Duplex.cushion))
            if extra > Double(Duplex.lost) {
                played.removeFirst(Int(extra))
                (level, watched) = (usual, known ? watched : 0)
            }
            least = (Duplex.most, 0)
        }
    }

    /// `x` between its samples: the cubic through the two on either side.
    static func between(_ x: [Int16], _ at: Double) -> Int16 {
        let k = Int(at), t = at - Double(k)
        let a = Double(x[max(0, k - 1)]), b = Double(x[k]), c = Double(x[k + 1]), d = Double(x[k + 2])
        let curve = 2 * a - 5 * b + 4 * c - d + t * (3 * (b - c) + d - a)
        return Int16(min(32767, max(-32768, (b + 0.5 * t * (c - a + t * curve)).rounded())))
    }
}
