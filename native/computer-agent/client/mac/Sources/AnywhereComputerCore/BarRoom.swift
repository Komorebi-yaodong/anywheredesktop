import Foundation

/// A stretch of the menu bar, in points from the left of its display.
public struct Stretch: Equatable, Sendable {
    public var from: Double
    public var to: Double

    public init(_ from: Double, _ to: Double) {
        (self.from, self.to) = (from, to)
    }

    public var width: Double { to - from }
}

/// An icon on the menu bar, as the window server has it: the process its window belongs to and where it is.
public struct BarIcon: Equatable, Sendable {
    public var owner: Int32
    public var at: Stretch

    public init(owner: Int32, at: Stretch) {
        (self.owner, self.at) = (owner, at)
    }

    /// The icon of process `me` among those on the bar; where another program draws every app's icon (Control Center,
    /// from macOS 26 on), the one at `place`, where AppKit has ours. nil when it is not on the bar: pushed off it, or
    /// under the notch.
    public static func own(_ icons: [BarIcon], me: Int32, place: Stretch?) -> Stretch? {
        let near = { (a: Double, b: Double) in abs(a - b) <= 2 }
        return (icons.first { $0.owner == me }
                ?? icons.first { i in place.map { near($0.from, i.at.from) && near($0.to, i.at.to) } ?? false })?.at
    }
}

/// The menu bar as what takes room on it: the menus of the app in front, the notch, the icons. The status line goes
/// where it is free, as near the middle of the display as it can, and pushes nothing aside.
public struct BarRoom: Equatable, Sendable {
    public static let apart = 12.0             // points between the line and what is beside it
    public static let least = 150.0            // a narrower stretch shows too little of a line to be of use
    public static let most = 420.0             // no line is wider, however much room there is
    public var width: Double                   // the display's
    public var taken: [Stretch]

    /// `menus`: where the menus end, nil when the app does not say; `icons`: nil when the system does not. What is not
    /// known may reach the notch, or the middle.
    public init(width: Double, menus: Double?, notch: Stretch?, icons: [Stretch]?) {
        self.width = width
        taken = [Stretch(0, menus ?? notch?.from ?? width / 2)] + (notch.map { [$0] } ?? [])
            + (icons ?? [Stretch(notch?.to ?? width / 2, width)])
    }

    /// The free stretches from left to right, each `apart` from what is beside it.
    public var free: [Stretch] {
        var out: [Stretch] = []
        var from = 0.0
        for t in (taken + [Stretch(width, width)]).sorted(by: { $0.from < $1.from }) {
            let s = Stretch(from + BarRoom.apart, t.from - BarRoom.apart)
            if s.width > 0 {
                out.append(s)
            }
            from = max(from, t.to)
        }
        return out
    }

    /// The stretch every line goes in, long or short, so that the next one does not jump elsewhere: the one that shows
    /// the most of a long line, less how far it is off the middle. nil when none is `least` wide.
    public var best: Stretch? {
        let worth = { (s: Stretch) in
            min(s.width, BarRoom.most) - max(0, s.from - width / 2, width / 2 - s.to)
        }
        return free.filter { $0.width >= BarRoom.least }.max { worth($0) < worth($1) }
    }

    /// Where a line `wide` points wide goes: in the middle of the display, or as near it as its stretch lets it be; a
    /// longer one than there is room for is given what there is. nil: no room for a line.
    public func place(_ wide: Double) -> Stretch? {
        best.map { s in
            let w = min(wide, s.width, BarRoom.most)
            let from = max(s.from, min(s.to - w, (width - w) / 2))
            return Stretch(from, from + w)
        }
    }
}
