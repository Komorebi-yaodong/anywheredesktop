import Foundation

/// How loud the user has been, piece by piece (each 0.1 s of the microphone's 16-bit samples), for the menu bar to show
/// them being heard: the last few, each from 0 (quieter than QUIET dB) to 1 (as loud as LOUD dB or more). The microphone
/// also picks up what the computer plays; the host, which takes that out before it listens, says when it is the user who
/// speaks (heed).
public final class Loudness: @unchecked Sendable {
    public static let shared = Loudness()
    static let quiet = -50.0, loud = -12.0           // dB of full scale
    public static let kept = 4
    private let lock = NSLock()
    private var last: [Double] = []
    private var silent = false                       // the host says the user is not speaking
    private var told: ((Double) -> Void)?

    public init() {}

    /// A piece of 16-bit little-endian samples heard.
    public func put(_ bytes: [UInt8]) {
        let n = bytes.count / 2
        guard n > 0 else {
            return
        }
        var sum = 0.0
        for i in 0..<n {
            let v = Double(Int16(bitPattern: UInt16(bytes[2 * i]) | UInt16(bytes[2 * i + 1]) << 8))
            sum += v * v
        }
        let db = 20 * log10(max(sqrt(sum / Double(n)), 1) / 32768)
        let loud = min(1, max(0, (db - Loudness.quiet) / (Loudness.loud - Loudness.quiet)))
        let (level, tell) = lock.withLock { () -> (Double, ((Double) -> Void)?) in
            let level = silent ? 0 : loud
            last = Array((last + [level]).suffix(Loudness.kept))
            return (level, told)
        }
        tell?(level)
    }

    /// Whether the user is speaking, from a host that can tell; one that never says leaves every sound to count.
    public func heed(_ speaking: Bool) {
        lock.withLock { silent = !speaking }
    }

    /// Have `tell` called with each piece's loudness, on the thread that puts it: the mark sleeps while nothing is
    /// said, and a voice wakes it.
    public func heard(_ tell: ((Double) -> Void)?) {
        lock.withLock { told = tell }
    }

    /// The last `kept` pieces' loudness, the latest last (fewer at first).
    public var recent: [Double] {
        lock.withLock { last }
    }
}
