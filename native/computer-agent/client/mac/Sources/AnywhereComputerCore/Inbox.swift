import Foundation

/// What the user does in the agent's own window, for the core: a request typed in the conversation, a model picked
/// or set up in the settings, a new conversation, a sign-in asked for and the browser's answer to it. The core reads
/// them in order (GET /inbox?after=N, waiting a while for one); each carries its number, "seq", from 1.
public final class Inbox {
    static let most = 200                     // events kept; a core that reads them keeps up long before this
    private let cond = NSCondition()
    private var events: [[String: Any]] = []
    private var dropped = 0                   // events before the first one kept

    public init() {}

    public func post(_ event: [String: Any]) {
        cond.lock()
        var e = event
        e["seq"] = dropped + events.count + 1
        events.append(e)
        if events.count > Inbox.most {
            events.removeFirst()
            dropped += 1
        }
        cond.broadcast()
        cond.unlock()
    }

    /// The events after number `after`, waiting up to `timeout` seconds for one; with "seq" the number of the last.
    /// `after` below 0 answers at once with none, so a core that starts reads only what comes after it.
    public func wait(after: Int, timeout: Double) -> [String: Any] {
        let deadline = Date(timeIntervalSinceNow: timeout)
        cond.lock()
        defer { cond.unlock() }
        if after >= 0 {
            while dropped + events.count <= after {
                if !cond.wait(until: deadline) {
                    break
                }
            }
        }
        let from = after < 0 ? events.count : min(events.count, max(0, after - dropped))
        return ["seq": dropped + events.count, "events": Array(events[from...])]
    }
}
