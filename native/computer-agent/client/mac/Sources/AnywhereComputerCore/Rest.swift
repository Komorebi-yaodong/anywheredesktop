import Foundation

/// How long the agent watches the screen after an action; the same numbers as linux/agent.py.
public enum Timing {
    public static let poll = 0.02          // settle without redraws: how often the screen is looked at
    public static let rest = 0.15          // settle: unchanged this long after a change counts as at rest
    public static let noChange = 0.4       // settle: give up waiting for a change after this long
    public static let longest = 1.5        // settle: answer by then whatever the screen does
    public static let lookRest = 0.05      // look: unchanged this long after a change, the screen is shown before
                                           // it has come to rest
    public static let lookNoChange = 0.1   // look: no change this long, the screen is shown as it is
    public static let afterLookNoChange = 0.8  // after a look: no change this long counts as at rest
    public static let small = 32 * 32      // a change inside a smaller box is not a change
    // A box redrawn over and over on its own before an action (a video playing, a spinner) is busy: redraws and
    // changes inside it do not keep the screen from resting, nor end a wait: with a video playing, every action would
    // wait for `longest`. Busy: redrawn at least busyLeast times in the busyWithin seconds before the
    // action, in a box of at most busyMost of the screen; with one, the screen is not taken to be at rest before
    // busyRest, so that a change inside it (the video paused, its time moved on) has that long to show.
    public static let busyWithin = 0.6
    public static let busyLeast = 6
    public static let busyMost = 0.5
    public static let busyRest = 0.4
    public static let pushEvery = 0.25     // /watch: a screen still being redrawn is pushed this often at most
}

/// The screen's redraws as the capture reports them, the Mac's counterpart of X's DAMAGE: how many so far and when
/// the latest came. Waiting on them costs nothing, where looking at the screen costs a grab and a comparison, so
/// settling looks only once the screen has stopped being redrawn.
public final class Redraws {
    public static let kept = 512               // redraws remembered with where they were, some seconds' worth
    private let cond = NSCondition()
    private var count = 0
    private var at = monotonic()
    private var recent: [(seq: Int, at: Double, box: Region?)] = []
    private var strip: Region?
    private var icon: Region?

    public init() {}

    /// The agent's own icon in the menu bar, covered in every frame (Frame.cover): moving while the user is heard, it
    /// is no redraw at all, or a host watching would have the whole screen grabbed, shrunk and compared to find nothing.
    /// In the frame's own points, nil when not on it.
    public var own: Region? {
        get {
            cond.lock()
            defer { cond.unlock() }
            return icon
        }
        set {
            cond.lock()
            icon = newValue
            cond.unlock()
        }
    }

    /// The strip whose redraws are not the screen moving: the menu bar, with its clock and the icons that move on
    /// their own, AnywhereComputer's while it listens among them.
    /// Redraws inside it keep no settling waiting and make nothing busy; what they changed is still looked at once
    /// the wait ends. In the frame's own points, nil for none.
    public var quiet: Region? {
        get {
            cond.lock()
            defer { cond.unlock() }
            return strip
        }
        set {
            cond.lock()
            strip = newValue
            cond.unlock()
        }
    }

    /// Whether a redraw of `box` (nil: the capture did not say where) is inside the quiet strip; under the lock.
    private func hushed(_ box: Region?) -> Bool {
        guard let box, let strip else {
            return false
        }
        return strip.contains(box)
    }

    /// Whether a redraw of `box` can keep the screen from resting: beyond a small box and outside the quiet strip;
    /// under the lock.
    private func moves(_ box: Region?) -> Bool {
        (box.map { $0.area >= Timing.small } ?? true) && !hushed(box)
    }

    /// How many redraws so far and when the latest that can keep the screen from resting came (a smaller one, a
    /// blinking caret, or one in the menu bar, keeps no settling waiting for the screen to go quiet). Read before a
    /// grab: the grab shows at least these.
    public var now: (count: Int, at: Double) {
        cond.lock()
        defer { cond.unlock() }
        return (count, at)
    }

    /// The capture saw a redraw of `rects` (none: it did not say where): its box is theirs, less those inside the
    /// agent's own icon (or a point or two over its edge, as a redraw is rounded out), and less those inside the quiet
    /// strip when there are others (the menu bar's clock and a page loading below it are the page loading).
    public func note(rects: [CGRect], at time: Double = monotonic()) {
        let strip = quiet, icon = own.map { Region($0.x0 - 2, $0.y0 - 2, $0.x1 + 2, $0.y1 + 2) }
        let outside = { (r: CGRect, of: Region?) in of.map { !$0.contains(redrawBox([r])!) } ?? true }
        let others = rects.filter { outside($0, icon) }
        guard rects.isEmpty || !others.isEmpty else {
            return
        }
        let below = others.filter { outside($0, strip) }
        note(at: time, box: redrawBox(below.isEmpty ? others : below))
    }

    /// The capture saw `n` more redraws, all inside `box` (nil: it did not say where).
    public func note(_ n: Int = 1, at time: Double = monotonic(), box: Region? = nil) {
        cond.lock()
        count += n
        if moves(box) {
            at = time
        }
        recent.append((count, time, box))
        if recent.count > Redraws.kept {
            recent.removeFirst(recent.count - Redraws.kept)
        }
        cond.broadcast()
        cond.unlock()
    }

    /// The box redrawn over and over on its own up to `t` (Timing.busyWithin): the redraws beyond a small box in the
    /// `within` seconds before it, when there are at least `least` and the capture said where each was; else nil.
    public func busy(at t: Double, within: Double = Timing.busyWithin, least: Int = Timing.busyLeast) -> Region? {
        cond.lock()
        defer { cond.unlock() }
        let window = recent.filter { $0.at > t - within && $0.at <= t && !hushed($0.box) }
        guard window.count >= least, window.allSatisfy({ $0.box != nil }) else {
            return nil
        }
        let boxes = window.compactMap(\.box).filter { $0.area >= Timing.small }
        guard let first = boxes.first else {
            return nil
        }
        return boxes.dropFirst().reduce(first) { $0.union($1) }
    }

    /// Since redraw `seen`: how many redraws so far, whether any came outside `busy` and the quiet strip (any at all
    /// without either), and when the latest that counts came: beyond a small box, outside `busy` and the strip.
    public func since(_ seen: Int, outside busy: Region?) -> (count: Int, fresh: Bool, at: Double) {
        cond.lock()
        defer { cond.unlock() }
        guard busy != nil || strip != nil else {
            return (count, count != seen, at)
        }
        let aside = { (box: Region?) in self.hushed(box) || (box.flatMap { b in busy.map { $0.contains(b) } } ?? false) }
        let lost = recent.first.map { $0.seq > seen + 1 } ?? (count != seen)     // older than those kept
        let fresh = lost || recent.contains { $0.seq > seen && !aside($0.box) }
        let counts = recent.last { r in !aside(r.box) && (r.box.map { $0.area >= Timing.small } ?? true) }
        return (count, fresh, counts?.at ?? -Double.infinity)
    }

    /// Until a redraw beyond the first `count`, or `timeout` seconds.
    public func wait(after count: Int, timeout: Double) {
        let deadline = Date(timeIntervalSinceNow: max(timeout, 0))
        cond.lock()
        while self.count == count {
            if !cond.wait(until: deadline) {
                break
            }
        }
        cond.unlock()
    }
}

/// The screen after an action, watched from `before` (a frame showing `seen` redraws) until it comes to rest.
/// until() can be asked twice: first with short bounds (a look before the screen has come to rest), then with the
/// usual ones, going on from there. With redraws the screen is looked at only once it has gone `rest` without a
/// redraw (and when the time is up while it is still being redrawn); without, every Timing.poll.
public final class Rest {
    private let grab: () throws -> Frame
    private let redraws: Redraws?
    private let small: Int
    public let busy: Region?                        // busy on its own before the action (Timing.busyWithin)
    public let t0: Double
    public private(set) var last: Frame          // the last frame that changed from the one before it
    public private(set) var latest: Frame        // the last frame grabbed: what a look shows, small changes and all
    private var since: Double
    public private(set) var changed = false
    public private(set) var seen: Int
    public private(set) var grabs = 0

    /// `busy`: Redraws.busy just before the action; one beyond Timing.busyMost of the screen is not used.
    public init(before: Frame, seen: Int, redraws: Redraws?, small: Int = Timing.small, busy: Region? = nil,
                grab: @escaping () throws -> Frame) {
        self.grab = grab
        self.redraws = redraws
        self.small = small
        self.busy = busy.flatMap {
            Double($0.area) <= Timing.busyMost * Double(before.width * before.height) ? $0 : nil
        }
        self.t0 = monotonic()
        self.last = before
        self.latest = before
        self.since = t0
        self.seen = seen
    }

    private func look(count: Int, at: Double) throws {
        let now = try grab()
        seen = count
        grabs += 1
        latest = now
        if AnywhereComputerCore.changed(now, last, small: small, skip: busy) {
            last = now
            since = at
            changed = true
        }
    }

    /// Seconds waited, once the screen has changed and held still for `rest`, or not changed for `noChange`, or
    /// `longest` is up.
    public func until(rest: Double, noChange: Double, longest: Double) throws -> Double {
        guard let redraws else {
            return try polled(rest: rest, noChange: noChange, longest: longest)
        }
        let quiet = busy == nil ? noChange : max(noChange, Timing.busyRest)
        while true {
            let t = monotonic()
            let waited = t - t0
            let (count, fresh, at) = redraws.since(seen, outside: busy)
            if waited >= longest {
                if fresh {
                    try look(count: count, at: at)
                }
                return rounded(waited)
            }
            if fresh {                              // redrawn since the last look at it, outside the busy box
                if t - at >= rest {
                    try look(count: count, at: at)
                } else {
                    redraws.wait(after: count, timeout: min(at + rest, t0 + longest) - t)
                }
                continue
            }
            if (changed && t - since >= rest) || (!changed && waited >= quiet) {
                if count != seen {                  // redrawn only in the quiet strip: the picture shows it
                    try look(count: count, at: at)
                }
                return rounded(waited)
            }
            redraws.wait(after: count, timeout: min(changed ? since + rest : t0 + quiet, t0 + longest) - t)
        }
    }

    private func polled(rest: Double, noChange: Double, longest: Double) throws -> Double {
        while true {
            Thread.sleep(forTimeInterval: Timing.poll)
            let now = try grab()
            let t = monotonic()
            grabs += 1
            latest = now
            if AnywhereComputerCore.changed(now, last, small: small) {
                last = now
                since = t
                changed = true
            }
            let waited = t - t0
            if (changed && t - since >= rest) || (!changed && waited >= noChange) || waited >= longest {
                return rounded(waited)
            }
        }
    }
}

/// Seconds to the millisecond, as the agent reports them.
public func rounded(_ seconds: Double) -> Double {
    (seconds * 1000).rounded() / 1000
}
