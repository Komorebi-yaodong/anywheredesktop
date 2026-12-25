import Foundation

/// The host watching the screen (GET /watch): the pictures in squares go to it on that one stream, in order, each
/// against the one before, so it always holds the picture the agent last sent. A message is four bytes of length
/// (big-endian), then the JSON, a newline and the squares' PNG; a length of 0 is a heartbeat.
public final class Viewer {
    public let width: Int          // the pictures shrunk to this width, as /observe's width
    public let check: Bool         // each with "sum" (rgbSum)
    public let webp: Bool          // the squares as lossless WebP, when the desktop writes it
    private let cond = NSCondition()
    private var queue: [[UInt8]] = []
    private var writing = false
    public private(set) var open = true

    public init(width: Int, check: Bool, webp: Bool = false) {
        self.width = width
        self.check = check
        self.webp = webp
    }

    /// A message for the stream, in the order sent.
    public func send(head: [String: Any], squares: [UInt8]) {
        let body = Wire.encode(head) + [10] + squares
        let n = UInt32(body.count)
        cond.lock()
        queue.append([UInt8(n >> 24), UInt8((n >> 16) & 0xFF), UInt8((n >> 8) & 0xFF), UInt8(n & 0xFF)] + body)
        cond.broadcast()
        cond.unlock()
    }

    /// The next message, or nil after `timeout` seconds with none (or once closed). The stream's writer takes it
    /// and says done() once it is written.
    func take(timeout: Double) -> [UInt8]? {
        let deadline = Date(timeIntervalSinceNow: timeout)
        cond.lock()
        defer { cond.unlock() }
        while queue.isEmpty && open {
            if !cond.wait(until: deadline) {
                return nil
            }
        }
        guard open, !queue.isEmpty else {
            return nil
        }
        writing = true
        return queue.removeFirst()
    }

    func done() {
        cond.lock()
        writing = false
        cond.broadcast()
        cond.unlock()
    }

    /// Until every message sent so far has been written (or `timeout`): a picture pushed on its own waits for the
    /// last one to be through, so a slow link gets one picture of all the changes since rather than each in turn.
    func drained(timeout: Double) {
        let deadline = Date(timeIntervalSinceNow: timeout)
        cond.lock()
        while (!queue.isEmpty || writing) && open {
            if !cond.wait(until: deadline) {
                break
            }
        }
        cond.unlock()
    }

    public func close() {
        cond.lock()
        open = false
        cond.broadcast()
        cond.unlock()
    }
}
