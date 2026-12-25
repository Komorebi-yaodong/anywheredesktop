#if os(macOS)
import AppKit
import AnywhereComputerCore

/// Pictures of what the agent shows, drawn by the code that shows it, to see how it looks without a screen of its own
/// (anywhere-computer-agent --draw-chat FILE). FILE is the conversation panel; beside it FILE-menu.png is the menu's status card,
/// FILE-mark.png the mark in its poses, FILE-choice.png the mark beside another look of it, FILE-bar.png the icon and
/// the status line in menu bars of several kinds, and FILE-overlay.png the subtitle and a hint. The screens they lie on
/// are made up; the words are the agent's, in the user's language.
public enum Sample {
    public static func draw(to path: String) throws {
        _ = NSApplication.shared
        let base = path.hasSuffix(".png") ? String(path.dropLast(4)) : path
        try ChatPanel.drawSample(to: path)
        try MenuCard.drawSample(to: base + "-menu.png")
        try Picture.write(marks(), to: base + "-mark.png")
        try Picture.write(choice(), to: base + "-choice.png")
        try Picture.write(bars(), to: base + "-bar.png")
        try Picture.write(overlays(), to: base + "-overlay.png")
    }

    // ------------------------------------------------------------------------------------------------ the mark

    /// The mark four times as big as in the bar, on a light bar and on a dark one, in its poses and grey with no core;
    /// and under them twice as big, alive: a frame each twentieth of a second, quiet for `quiet` of them, then spoken
    /// to.
    private static func marks() -> NSView {
        let poses = [Pose(), Pose(lookX: -1), Pose(lookX: 1), Pose(lookX: 0.7, lookY: -0.6), Pose(lookY: 0.6),
                     Pose(blink: 0.5), Pose(blink: 1)]
        let mascot = Mascot(seed: 71), quiet = 96          // glances both ways and a blink in them
        let film = (0..<128).map {
            mascot.step(at: Double($0) / Mascot.fps, hears: true, loudness: $0 < quiet ? 0 : 0.8).drawn
        }
        var rows = [Look.light, .dark].map { look in
            row(look, 4, poses.map { ($0, Mark.Style(), look.ink) } + [(Pose(), Mark.Style(), look.grey)])
        }
        rows += stride(from: 0, to: film.count, by: 16).map { k in
            let look = k < quiet ? Look.light : .dark
            return row(look, 2, film[k..<(k + 16)].map { ($0, Mark.Style(), look.ink) })
        }
        return stacked(rows, apart: 0)
    }

    /// Two looks of the mark to choose between, on a light bar and on a dark one, big and as big as in the bar: on the
    /// left as it is, on the right with no shadow and bigger eyes (Mark.bold), in the same poses.
    private static func choice() -> NSView {
        let poses = [Pose(), Pose(lookX: -1), Pose(lookY: -0.6, up: 1), Pose(blink: 1)]
        return stacked([CGFloat(4), 1].flatMap { big in
            [Look.light, .dark].map { look in
                row(look, big, [Mark.Style(), Mark.bold].flatMap { style in poses.map { ($0, style, look.ink) } })
            }
        }, apart: 0)
    }

    /// A stretch of menu bar with the mark on it in several poses, `big` times its size in the bar, evenly along it.
    private static func row(_ look: Look, _ big: CGFloat, _ marks: [(pose: Pose, style: Mark.Style, ink: NSColor)])
        -> NSView {
        let across = 8 * (Mark.icon.size.width * 4 + 12), tall = Mark.icon.size.height * big + 6 * big
        return Drawn(NSSize(width: across, height: tall)) { rect in
            look.bar.setFill()
            rect.fill()
            for (n, one) in marks.enumerated() {
                let image = Mark.image(height: Mark.high * big, pose: one.pose, style: one.style)
                let middle = (CGFloat(n) + 0.5) * across / CGFloat(marks.count)
                Mark.tinted(image, one.ink)
                    .draw(at: NSPoint(x: middle - image.size.width / 2, y: (tall - image.size.height) / 2), from: .zero,
                          operation: .sourceOver, fraction: 1)
            }
        }
    }

    // ------------------------------------------------------------------------------------------- the menu bar

    /// A made-up screen's menu bar: light or dark, beside a notch or not, with the menus of the app in front and the
    /// icons of others.
    private struct Desk {
        var look = Look.light
        var size = NSSize(width: 1470, height: 80)
        var tall: CGFloat = 24                              // the bar's height; 0: hidden
        var notch: CGFloat = 0                              // the camera housing's width; 0: none
        var menus = ["Finder", "File", "Edit", "View", "Go", "Window", "Help"]
        var icons = ["magnifyingglass", "wifi", "battery.75percent", "switch.2"]
        var pose = Pose()                                   // the mark's
    }

    private static let browser = ["Browser", "File", "Edit", "View", "History", "Bookmarks", "Profiles", "Tab",
                                  "Window", "Help"]
    private static let crowd = ["cloud", "lock.shield", "headphones", "keyboard", "display", "bolt.horizontal", "drop",
                                "calendar", "paperclip", "moon"]

    /// Menu bars one under the other, each with the icon in it and the status line where there is room for it.
    private static func bars() -> NSView {
        let click = Lang.tr("{did} “{name}”", ["did": Lang.tr("Click"), "name": Lang.tr("Stop listening")])
        let long = Lang.tr("Writing what to type: {lines} lines so far. What you say meanwhile I'll take once this "
                           + "step is done.", ["lines": "12"])
        let acting = { (label: String) in
            ["state": CoreState.acting.rawValue, "status": Lang.tr("Acting"), "label": label] as [String: Any]
        }
        let crowded = Desk().icons + crowd
        return stacked([
            desk(Desk(), [acting(click)]),                                             // the middle is free
            desk(Desk(look: .dark, pose: Pose(lookY: -0.6, up: 1)), [acting(long)]),
            desk(Desk(menus: browser + ["Extras", "Debug", "Tools"], pose: Pose(lookX: -1)), [acting(click)]),   // not
            desk(Desk(tall: 37, notch: 188, icons: crowded, pose: Pose(lookX: 1)), [acting(click)]),   // left of it
            desk(Desk(look: .dark, tall: 37, notch: 188, menus: browser), [acting(long)]),             // right of it
            desk(Desk(look: .dark, tall: 37, notch: 188, menus: browser, icons: crowded), [acting(click)]),   // no room
            desk(Desk(look: .dark, tall: 0), [acting(long)]),                          // hidden by a full-screen app
            desk(Desk(pose: Pose(blink: 1)), [["state": CoreState.done.rawValue, "status": Lang.tr("Done")]]),
        ])
    }

    /// One made-up screen with the overlay on it, shown each of `what`.
    private static func desk(_ d: Desk, _ what: [[String: Any]], hint: String = "") -> NSView {
        let font = NSFont.menuBarFont(ofSize: 0), wide = Double(d.size.width)
        let bold = NSFontManager.shared.convert(font, toHaveTrait: .boldFontMask)
        var x: CGFloat = 44
        let menus = d.menus.enumerated().map { n, name -> (NSAttributedString, CGFloat) in
            let word = NSAttributedString(string: name, attributes: [.font: n == 0 ? bold : font,
                                                                     .foregroundColor: d.look.ink])
            defer { x += ceil(word.size().width) + 20 }
            return (word, x)
        }
        let clock = NSAttributedString(string: "Tue 22 Dec  9:41",
                                       attributes: [.font: font, .foregroundColor: d.look.ink])
        var icons = [(image: NSImage?.none, at: Stretch(wide - Double(clock.size().width) - 20, wide - 6))]
        for name in d.icons {
            let image = NSImage(systemSymbolName: name, accessibilityDescription: nil), to = icons.last!.at.from
            icons.append((image, Stretch(to - Double(image?.size.width ?? 0) - 16, to)))
        }
        let mark = Mark.image(height: Mark.high, pose: d.pose), end = icons.last!.at.from
        icons.append((mark, Stretch(end - Double(Mark.icon.size.width), end)))        // MenuBar: no wider than the mark
        let notch = d.notch > 0 ? Stretch((wide - Double(d.notch)) / 2, (wide + Double(d.notch)) / 2) : nil
        let bar = d.tall == 0 ? Bar.Reading()
            : Bar.Reading(strip: Region(0, 0, Int(wide), Int(d.tall)), middle: Double(d.tall / 2),
                          room: BarRoom(width: wide, menus: Double(x) - 10, notch: notch, icons: icons.map(\.at)))
        let view = Drawn(d.size) { rect in
            NSGradient(colors: d.look.wall)?.draw(in: rect, angle: -20)
            guard d.tall > 0 else {
                return
            }
            let strip = NSRect(x: 0, y: rect.maxY - d.tall, width: rect.width, height: d.tall)
            d.look.bar.withAlphaComponent(0.82).setFill()
            strip.fill(using: .sourceOver)
            let middle = { (h: CGFloat) in strip.midY - h / 2 }
            NSImage(systemSymbolName: "apple.logo", accessibilityDescription: nil).map { Mark.tinted($0, d.look.ink) }?
                .draw(at: NSPoint(x: 16, y: middle(16)), from: .zero, operation: .sourceOver, fraction: 1)
            for (word, x) in menus {
                word.draw(at: NSPoint(x: x, y: middle(word.size().height)))
            }
            clock.draw(at: NSPoint(x: CGFloat(icons[0].at.from) + 7, y: middle(clock.size().height)))
            for (image, at) in icons {
                guard let image else {
                    continue
                }
                let x = CGFloat(at.from + at.to) / 2 - image.size.width / 2
                Mark.tinted(image, d.look.ink).draw(at: NSPoint(x: x, y: middle(image.size.height)), from: .zero,
                                                    operation: .sourceOver, fraction: 1)
            }
            if let notch {
                NSColor.black.setFill()
                let housing = NSRect(x: notch.from, y: Double(rect.maxY) - 32, width: notch.width, height: 48)
                NSBezierPath(roundedRect: housing, xRadius: 9, yRadius: 9).fill()
            }
        }
        view.addSubview(Overlay.sample(d.size, bar: bar, look: NSAppearance(named: d.look.name), what, hint: hint))
        return view
    }

    // -------------------------------------------------------------------------------------------- the overlay

    /// The bottom of the screen: words heard, short and too long for a small screen, after the sound-wave sign; and a
    /// hint from the menu bar with none.
    private static func overlays() -> NSView {
        let heard = { (words: String) in [["caption": words]] as [[String: Any]] }
        let long = Lang.tr("Tap {keys} to start speaking and again to stop, twice quickly to be heard all the time",
                           ["keys": TriggerKey.name(TriggerKey.rightCommand)])
        let small = NSSize(width: 900, height: 150)
        return stacked([
            desk(Desk(size: small, tall: 0), heard(Lang.tr("Stop what is under way"))),
            desk(Desk(look: .dark, size: small, tall: 0), heard(long + " " + long)),
            desk(Desk(look: .dark, size: small, tall: 0), [],
                 hint: Lang.tr("Shortcut: {keys}", ["keys": TriggerKey.name(TriggerKey.rightCommand)])),
        ])
    }

    /// Views one under the other, the first at the top.
    private static func stacked(_ views: [NSView], apart gap: CGFloat = 10) -> NSView {
        let size = NSSize(width: views.map(\.frame.width).max() ?? 0,
                          height: views.reduce(-gap) { $0 + $1.frame.height + gap })
        let all = Drawn(size) { rect in
            NSColor.white.setFill()
            rect.fill()
        }
        var y = size.height
        for v in views {
            y -= v.frame.height
            v.setFrameOrigin(NSPoint(x: 0, y: y))
            all.addSubview(v)
            y -= gap
        }
        return all
    }
}

/// A light menu bar or a dark one: its look as AppKit names it, its colour, what is written on it, an icon of a program
/// that is not there, and the picture behind it.
private enum Look {
    case light, dark

    var name: NSAppearance.Name { self == .light ? .vibrantLight : .vibrantDark }
    var bar: NSColor { NSColor(white: self == .light ? 0.93 : 0.16, alpha: 1) }
    var ink: NSColor { self == .light ? .black : .white }
    var grey: NSColor { NSColor(white: self == .light ? 0.62 : 0.45, alpha: 1) }
    var wall: [NSColor] {
        self == .light ? [NSColor(srgbRed: 0.62, green: 0.78, blue: 0.95, alpha: 1),
                          NSColor(srgbRed: 0.96, green: 0.85, blue: 0.75, alpha: 1)]
            : [NSColor(srgbRed: 0.10, green: 0.14, blue: 0.30, alpha: 1),
               NSColor(srgbRed: 0.35, green: 0.20, blue: 0.38, alpha: 1)]
    }
}

/// A view that draws what it is told to, clipped to itself.
private final class Drawn: NSView {
    private let paint: (NSRect) -> Void

    init(_ size: NSSize, _ paint: @escaping (NSRect) -> Void) {
        self.paint = paint
        super.init(frame: NSRect(origin: .zero, size: size))
        clipsToBounds = true
    }

    required init?(coder: NSCoder) {
        return nil
    }

    override func draw(_ dirtyRect: NSRect) {
        paint(bounds)
    }
}
#endif
