#if os(macOS)
import AppKit
import AnywhereComputerCore

/// The main display's menu bar as it stands: the strip of the screen it takes, the room in it for the status line
/// (Overlay) and where the agent's own icon is (covered in the agent's picture: Capture). It is read when something may
/// have changed it (stirred: another app in front, another space, the displays, the icon pushed along as others come
/// and go), and as a line comes or a picture is taken once the last reading is a few seconds old. The windows and the
/// menus are asked for off the main thread, since the app in front may be slow to say where its menus end: nothing
/// waits for a reading, the last one holds until the new one is there. For the rest, on the main thread.
final class Bar {
    struct Reading: Equatable {
        var strip: Region?               // the bar's strip of the screen; nil while AppKit says it is hidden (a
                                         // full-screen app, a bar that hides itself): the top is then the app's own
        var middle = 0.0                 // points from the top of the screen down to the middle of what the bar shows
        var room: BarRoom?               // nil while the bar is not on the screen
        var icon: Region?                // the agent's own icon, as tall as the bar; nil when it does not show
    }

    static let good = 2.0                // seconds a reading holds when nothing is known to have changed
    static let settles = 0.7             // seconds the bar takes to come to rest: icons sliding along, the menus of an
                                         // app just started
    private let windows: Windows
    private let queue = DispatchQueue(label: "anywhere-computer.bar", qos: .userInitiated)
    private(set) var now = Reading()
    private var readAt = -Double.infinity
    private var reading = false
    private var again = false            // asked for while one was under way
    private var settled: DispatchWorkItem?
    var icon: (() -> NSWindow?)?         // the window AppKit has the agent's icon in (MenuBar)
    var changed: ((Reading) -> Void)?

    init(windows: Windows) {
        self.windows = windows
    }

    /// Something may have changed the bar: read it now, and once more when it has settled.
    func stirred() {
        look()
        settled?.cancel()
        let later = DispatchWorkItem { [weak self] in self?.look() }
        settled = later
        DispatchQueue.main.asyncAfter(deadline: .now() + Bar.settles, execute: later)
    }

    /// Read the bar once more, unless the last reading is at most `old` seconds old.
    func look(unless old: Double = 0) {
        guard monotonic() - readAt > old, let screen = NSScreen.screens.first else {
            return
        }
        guard !reading else {
            again = true
            return
        }
        reading = true
        let strip = Bar.strip(screen), wide = screen.frame.width
        var notch: Stretch?
        if let left = screen.auxiliaryTopLeftArea, let right = screen.auxiliaryTopRightArea, right.minX > left.maxX {
            notch = Stretch(left.maxX, right.minX)
        }
        // Each display has a bar with the same icons in the same places from its right end, and AppKit has ours in the
        // one in use, at the top of that display: as far from the right end of the main display's bar.
        let place = icon?().flatMap { w -> Stretch? in
            let its = (w.screen ?? screen).frame
            guard abs(its.maxY - w.frame.maxY) <= 8 else {          // above the screen, hidden with the bar
                return nil
            }
            return Stretch(wide - (its.maxX - w.frame.minX), wide - (its.maxX - w.frame.maxX))
        }
        let front = NSWorkspace.shared.menuBarOwningApplication?.processIdentifier
        queue.async { [self] in
            let r = read(strip, wide: wide, notch: notch, place: place, front: front)
            DispatchQueue.main.async { [self] in
                let first = readAt < 0
                reading = false
                readAt = monotonic()
                if again {
                    again = false
                    look()
                }
                if r != now || first {
                    now = r
                    changed?(r)
                }
            }
        }
    }

    /// The bar in `strip` as the window server and the app in front (`front`) have it, on a display `wide` points wide
    /// with this notch; `place`: where AppKit has the agent's own icon. Off the main thread.
    private func read(_ strip: Region?, wide: Double, notch: Stretch?, place: Stretch?, front: pid_t?) -> Reading {
        var r = Reading(strip: strip)
        guard let strip else {
            return r
        }
        let (bar, icons) = windows.menuBar(in: CGRect(x: 0, y: 0, width: strip.x1, height: strip.y1))
        let clock = icons.max { $0.box.maxX < $1.box.maxX }?.box                     // at the right end, always
        guard let shown = clock ?? bar else {
            return r
        }
        let on = icons.map { BarIcon(owner: $0.owner, at: Stretch($0.box.minX, $0.box.maxX)) }
        r.middle = shown.midY
        r.room = BarRoom(width: wide, menus: front.flatMap(windows.menusEnd), notch: notch,
                         icons: on.isEmpty ? nil : on.map(\.at))
        r.icon = (on.isEmpty ? place : BarIcon.own(on, me: getpid(), place: place)).map {
            Region(Int($0.from.rounded(.down)), strip.y0, Int($0.to.rounded(.up)), strip.y1)
        }
        return r
    }

    /// The strip of the screen the main display's bar takes, as tall as it is there (taller beside a notch); nil while
    /// an app in front has it hidden, or nothing is kept clear for it.
    private static func strip(_ screen: NSScreen) -> Region? {
        let hiding = !NSApp.currentSystemPresentationOptions.isDisjoint(with: [.hideMenuBar, .autoHideMenuBar])
        let drawn = screen.frame.maxY - screen.visibleFrame.maxY
        guard !hiding, drawn > 0 else {
            return nil
        }
        return Region(0, 0, Int(screen.frame.width), Int(max(drawn, screen.safeAreaInsets.top).rounded(.up)))
    }
}
#endif
