import Foundation

/// How AnywhereComputer's mark stands in the menu bar at a moment (the Mac's Mark draws it): where its eyes look (-1 to 1 each
/// way, up negative), how high it has hopped (0 to 1) and how far its eyes are shut (0 to 1).
public struct Pose: Equatable, Sendable {
    public var lookX = 0.0
    public var lookY = 0.0
    public var up = 0.0
    public var blink = 0.0

    public init(lookX: Double = 0, lookY: Double = 0, up: Double = 0, blink: Double = 0) {
        self.lookX = lookX
        self.lookY = lookY
        self.up = up
        self.blink = blink
    }

    /// The pose in steps of about a third of a pixel at the menu bar's size: two the same at this look the same, so the
    /// bar is not drawn again for them.
    public var drawn: Pose {
        let r = { (v: Double, steps: Double) in (v * steps).rounded() / steps }
        return Pose(lookX: r(lookX, 8), lookY: r(lookY, 8), up: r(up, 12), blink: r(blink, 4))
    }
}

/// The mark coming to life while the user is heard: quiet, it looks about and blinks now and then, less often once it
/// has been quiet a while; speaking, it hops again and again, the higher the louder (Loudness), looking up. Not heard,
/// it rests looking ahead. step() says how it stands and rest() when to ask next: `fps` times a second while it moves,
/// not before its next glance or blink while it is still (a voice comes sooner: Loudness.heard).
public final class Mascot {
    public static let fps = 20.0
    public static let speaking = 0.25                // loudness (0 to 1) from which the user is taken to speak
    static let glances: [(x: Double, y: Double)] = [(0, 0), (-1, 0), (1, 0), (-0.7, -0.6), (0.7, -0.6), (0, 0.6)]
    static let glanceEvery = (1.2, 3.2)             // seconds between one glance and the next, at least and at most
    static let blinkEvery = (2.5, 5.5)
    static let blinkFor = 0.16
    static let hopFor = 0.4                          // seconds a hop takes, up and down
    static let lowest = 0.4                          // how high a hop is for the quietest voice (0 to 1)
    static let calmAfter = 20.0                      // quiet this many seconds, it glances and blinks
    static let calm = 4.0                            // this many times less often
    public var still = false                         // no hops, glances or blinks (the user asked for less motion):
                                                     // it only looks up while the user speaks
    private var pose = Pose()
    private var aim = (x: 0.0, y: 0.0)
    private var nextGlance = -1.0
    private var nextBlink = -1.0
    private var blinkFrom = -Double.infinity
    private var hopFrom = -Double.infinity
    private var hopHigh = 0.0
    private var spokeAt = 0.0                        // when a voice was last heard, or hearing began
    private var seed: UInt64

    public init(seed: UInt64 = UInt64.random(in: 1...UInt64.max)) {
        self.seed = seed
    }

    /// A number from `range.0` to `range.1`, the same ones for the same seed.
    private func draw(_ range: (Double, Double)) -> Double {
        seed = seed &* 6364136223846793005 &+ 1442695040888963407
        return range.0 + (range.1 - range.0) * Double(seed >> 11) / Double(1 << 53)
    }

    /// When the next glance or blink comes, `every` seconds after `t` or, long quiet, later.
    private func next(_ every: (Double, Double), at t: Double) -> Double {
        t + draw(every) * (t - spokeAt > Mascot.calmAfter ? Mascot.calm : 1)
    }

    /// The pose at `t` seconds, the user heard or not, the voice as loud as `loudness`.
    public func step(at t: Double, hears: Bool, loudness: Double) -> Pose {
        guard hears else {
            pose = Pose()
            nextGlance = -1
            hopFrom = -.infinity
            blinkFrom = -.infinity
            return pose
        }
        let speaks = loudness >= Mascot.speaking
        if nextGlance < 0 {                          // just started hearing: the first glance and blink to come
            spokeAt = t
            nextGlance = next(Mascot.glanceEvery, at: t)
            nextBlink = next(Mascot.blinkEvery, at: t)
            aim = (0, 0)
        }
        if speaks {
            if t - spokeAt > Mascot.calmAfter {      // lively again at once
                (nextGlance, nextBlink) = (t + draw(Mascot.glanceEvery), t + draw(Mascot.blinkEvery))
            }
            spokeAt = t
            aim = (0, -0.6)                          // looking up as it hops
            nextGlance = max(nextGlance, t + 0.6)    // and a while after, before it looks about again
        } else if still {
            aim = (0, 0)
        } else if t >= nextGlance {
            let choices = Mascot.glances.indices.filter { Mascot.glances[$0] != aim }
            let k = choices[min(choices.count - 1, Int(draw((0, Double(choices.count)))))]
            aim = Mascot.glances[k]
            nextGlance = next(Mascot.glanceEvery, at: t)
        }
        if t >= nextBlink {
            blinkFrom = still ? -.infinity : t
            nextBlink = next(Mascot.blinkEvery, at: t)
        }
        if speaks && !still && t - hopFrom >= Mascot.hopFor {      // on its feet: the next hop
            hopFrom = t
            let voice = min(1, (loudness - Mascot.speaking) / (1 - Mascot.speaking))
            hopHigh = Mascot.lowest + (1 - Mascot.lowest) * voice
        }
        pose.lookX = ease(pose.lookX, aim.x)
        pose.lookY = ease(pose.lookY, aim.y)
        let hop = (t - hopFrom) / Mascot.hopFor, shut = (t - blinkFrom) / Mascot.blinkFor
        pose.up = hop < 1 ? hopHigh * 4 * hop * (1 - hop) : 0                   // thrown up and falling back
        pose.blink = shut < 1 ? min(1, 1.6 * (1 - abs(2 * shut - 1))) : 0     // shut in the middle
        return pose
    }

    /// The eyes on their way over, in about a third of a second.
    private func ease(_ now: Double, _ to: Double) -> Double {
        let left = (to - now) * 0.65
        return abs(left) < 0.05 ? to : to - left
    }

    /// Seconds after a step at `t` until the next one can look different, but for a voice.
    public func rest(after t: Double) -> Double {
        let moving = pose.lookX != aim.x || pose.lookY != aim.y || t - hopFrom < Mascot.hopFor
            || t - blinkFrom < Mascot.blinkFor
        return moving ? 1 / Mascot.fps : max(1 / Mascot.fps, (still ? nextBlink : min(nextGlance, nextBlink)) - t)
    }
}
