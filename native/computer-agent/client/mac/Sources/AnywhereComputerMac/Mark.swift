#if os(macOS)
import AppKit
import AnywhereComputerCore

/// AnywhereComputer's mark, the mascot, as the menu bar shows it: a template image, which the bar gives its colour, the body
/// solid, its shadow under it faint, its eyes cut out of it; in a Pose (AnywhereComputerCore.Mascot): while the user is heard it
/// looks about and blinks, and hops with the user's voice, always as wide as it is at rest.
/// The outlines are the mascot's own (AnywhereComputer's mark, drawn in an 800 by 404 box), each an SVG path's d.
enum Mark {
    static let box = CGSize(width: 800, height: 404)
    static let shadow = [
        """
        M89.48 382.89C131.67 398.03 183.04 388.03 222.15 366.67C240.2 356.81 256.56 343.91 272.06 330.48C278.8
        324.65 289.17 315.77 296.47 311.05C299.97 308.78 305.81 305.83 309.79 304.63C314.38 303.26 320.87 303.68
        325.28 303.77C219.55 153.42 143.49 276.47 89.48 382.89Z
        """,
        """
        M477.33 341.68C483.21 346.84 482.96 346.79 490.02 351.7C494.01 354.48 498.45 357.39 502.6 359.92C511.47
        365.33 519.45 369.29 529.1 373.11C548.67 380.86 568.51 383.63 589.44 381.19C624.8 377.07 659.83 360.42
        684.08 334.5C596.44 255.15 538.31 223.66 477.33 341.68Z
        """,
    ]
    static let body = """
        M13.9 304.08C13.9 267.68 45.66 238.71 79.87 238.71C109.74 238.71 121.51 262.38 140.76 262.38C161.65
        262.38 178.53 225.03 187.17 208.52C198.62 186.66 209.98 162.86 221.67 141.62C257.2 77.05 309.94 13.9
        390.07 13.9C480.01 13.9 521.81 95.34 552.99 166.73C564.38 192.82 594.07 265.79 626.62 265.79C649.03
        265.79 660.18 223.51 672.93 201.84C686.45 178.84 706.39 157.39 735.17 157.39C761.18 157.39 786.1 178.59
        786.1 205.86C786.1 239.13 755.74 244.97 733.84 270.95C720.64 286.63 698.4 323.88 684.08 334.5C675.49
        340.86 662.46 344.29 651.8 344.29C603.74 344.29 583.41 291.49 541.91 291.49C509.91 291.49 493.29 320.06
        477.33 341.68C462.72 361.48 444.32 378.2 418.16 378.2C377.85 378.2 349.27 332.57 325.28 303.77C309.96
        285.38 287.83 269.24 262.93 269.24C195.15 269.24 170.09 389.32 89.48 382.89C74.21 381.67 50.54 368.04
        39.41 357.2C23.93 342.13 13.9 326.22 13.9 304.08Z
        """
    static let eyes = [
        """
        M323.11 125.93C326.81 112.41 340.77 104.45 354.29 108.16C367.81 111.86 375.77 125.83 372.06
        139.34L355.39 200.17C351.69 213.69 337.72 221.64 324.2 217.94C310.69 214.23 302.73 200.27 306.44
        186.75L323.11 125.93Z
        """,
        """
        M426.98 108.03C430.5 94.46 444.35 86.32 457.92 89.84C471.48 93.36 479.62 107.21 476.1 120.78L460.15
        182.22C456.63 195.78 442.78 203.93 429.22 200.41C415.65 196.88 407.51 183.03 411.03 169.47L426.98
        108.03Z
        """,
    ]
    static let high: CGFloat = 15                 // as high as the menu bar's icons
    static let hop: CGFloat = 3.5                 // points the mark rises at the top of a hop (room kept above and
                                                  // below: as tall as the bar's icons may be)

    /// How the mark is drawn, in box units.
    struct Style {
        var shadow = true                         // the shadow under its feet
        var eyes: CGFloat = 1                     // how big its eyes are, against the outlines'
        var set = CGPoint.zero                    // how far they are set from the outlines'
        var glance = (left: CGFloat(36), right: CGFloat(24), up: CGFloat(30))    // how far they move looking all the
                                                  // way aside, up or down, a point or so in the bar: less to the right,
                                                  // where the head slopes away beside them
    }

    /// The mark with no shadow and its eyes half as big again: a look to choose or not (Sample), shown nowhere else.
    /// Such eyes sit a little lower and further left, to keep clear of the head's edge.
    static let bold = Style(shadow: false, eyes: 1.5, set: CGPoint(x: -11, y: 11), glance: (left: 36, right: 8, up: 26))
    /// The mark as the menu bar shows it at rest (its width as the mark has it).
    static let icon = image(height: high)
    private static let outlines = (shadow: shadow.map(path), body: path(body), eyes: eyes.map(path))

    /// The mark `height` points high in `pose`, in an image `hop` points taller above and below for the hops.
    static func image(height: CGFloat, pose: Pose = Pose(), style: Style = Style()) -> NSImage {
        let s = height / high
        let wide = (height * box.width / box.height).rounded()
        let size = NSSize(width: wide, height: height + 2 * hop * s)
        let made = NSImage(size: size, flipped: true) { rect in
            guard let g = NSGraphicsContext.current?.cgContext else {
                return false
            }
            let up = CGFloat(pose.up)
            g.translateBy(x: 0, y: hop * s * (1 - up) + 0.06 * up * height)   // risen, its stretched top inside
            g.scaleBy(x: wide / box.width, y: height / box.height)
            g.setFillColor(NSColor.black.withAlphaComponent(0.45 * (1 - 0.6 * up)).cgColor)   // its shadow left below
            for p in outlines.shadow where style.shadow {
                g.addPath(p)
            }
            g.fillPath()
            // up in the air it stretches a little, from the middle of its foot
            g.translateBy(x: box.width / 2, y: box.height)
            g.scaleBy(x: 1 - 0.03 * up, y: 1 + 0.06 * up)
            g.translateBy(x: -box.width / 2, y: -box.height)
            g.setFillColor(NSColor.black.cgColor)
            g.addPath(outlines.body)
            g.fillPath()
            g.setBlendMode(.clear)
            for p in outlines.eyes {
                let c = CGPoint(x: p.boundingBox.midX, y: p.boundingBox.midY)
                let aside = pose.lookX < 0 ? style.glance.left : style.glance.right
                var t = CGAffineTransform(translationX: c.x + style.set.x + aside * CGFloat(pose.lookX),
                                          y: c.y + style.set.y + style.glance.up * CGFloat(pose.lookY))
                t = t.scaledBy(x: style.eyes, y: style.eyes * (1 - 0.86 * CGFloat(pose.blink)))
                    .translatedBy(x: -c.x, y: -c.y)
                g.addPath(p.copy(using: &t) ?? p)
            }
            g.fillPath()
            return true
        }
        made.isTemplate = true
        made.accessibilityDescription = "AnywhereComputer"
        return made
    }

    /// An outline (an SVG path's d) as a path to draw.
    static func path(_ d: String) -> CGPath {
        let p = CGMutablePath()
        for s in outline(d) {
            switch s {
            case .move(let a):
                p.move(to: a)
            case .line(let a):
                p.addLine(to: a)
            case .curve(let a, let b, let c):
                p.addCurve(to: c, control1: a, control2: b)
            case .close:
                p.closeSubpath()
            }
        }
        return p
    }

    /// A template image in one colour, as the menu bar draws it in its own.
    static func tinted(_ image: NSImage, _ colour: NSColor) -> NSImage {
        NSImage(size: image.size, flipped: false) { rect in
            image.draw(in: rect)
            colour.set()
            rect.fill(using: .sourceAtop)
            return true
        }
    }
}
#endif
