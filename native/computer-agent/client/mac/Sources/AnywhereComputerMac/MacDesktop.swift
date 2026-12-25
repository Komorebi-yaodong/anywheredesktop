#if os(macOS)
import AppKit
import CoreGraphics
import Foundation
import AnywhereComputerCore

/// The Mac as the agent's desktop: ScreenCaptureKit's frames, CGEvent's input, the Accessibility API's focus and
/// controls, the overlay and the microphone. Coordinates are global points from the main display's top left, as
/// the protocol has them; the picture is one pixel a point.
public final class MacDesktop: Desktop {
    private let capture = Capture()
    private let input = Input()
    private let windowsReader = Windows()
    private let overlay = Overlay()
    private let mic = Mic()
    private var watch: Watch?
    private var menuBar: MenuBar?
    private lazy var bar = Bar(windows: windowsReader)
    private var hiding: NSKeyValueObservation?         // an app in front hiding the menu bar, or showing it again
    private let chat = ChatPanel()

    /// The kinds that put the pointer somewhere on the screen.
    static let pointing: Set<String> = ["click", "move", "drag", "scroll", "mouse_down", "mouse_up", "seq"]

    public init() {}

    public var redraws: Redraws? {
        capture.redraws
    }

    public func grab() throws -> Frame {
        renewBar()
        return try capture.grab()
    }

    /// Have the menu bar read again once the last reading is old, for the next status line in it and the next picture,
    /// which leaves the agent's own icon out: icons come and go with no word to us. Any thread; nothing waits for it.
    private func renewBar() {
        DispatchQueue.main.async { [weak self] in self?.bar.look(unless: Bar.good) }
    }

    public func perform(_ a: Action) throws {
        guard AXIsProcessTrusted() || ["activate_app", "open_with"].contains(a.kind) else {
            throw AgentError.unable("Accessibility is not allowed for this app, so it cannot click or type")
        }
        if MacDesktop.pointing.contains(a.kind) {
            chat.standAside()                              // the panel is not in the picture: nor in the way
        }
        let at = a.point.map { CGPoint(x: $0.x, y: $0.y) }
        let hold = Keys.combo(a.string("hold") ?? "").modifiers
        switch a.kind {
        case "click":
            windowsReader.bringForward(at: at ?? Input.pointer())     // a window behind: forward first, else lost
            input.click(at: at ?? Input.pointer(), button: a.string("button") ?? "left", count: a.int("count") ?? 1,
                        hold: hold)
        case "mouse_down", "mouse_up":
            if a.kind == "mouse_down" {
                windowsReader.bringForward(at: at ?? Input.pointer())
            }
            input.press(at: at ?? Input.pointer(), down: a.kind == "mouse_down")
        case "move":
            input.move(to: at ?? Input.pointer())
        case "drag":
            input.drag(to: at ?? Input.pointer())
        case "keys":
            let combo = a.string("combo") ?? ""
            if UserShortcuts.taken(combo) {
                throw AgentError.unable("not pressed: on this Mac \(combo) is one of the user's own shortcuts")
            }
            try input.combo(combo)
        case "key_down", "key_up":
            try input.key(a.string("key") ?? "", down: a.kind == "key_down")
        case "type":
            try input.type(a.string("text") ?? "")
        case "scroll":
            input.scroll(at: at, amount: a.int("amount") ?? 0, horizontal: a.string("axis") == "h", hold: hold)
        case "activate_app":
            try windowsReader.activate(a.string("app") ?? "")
        case "open_with":
            try windowsReader.open(a.target, with: a.string("app") ?? "")
        case "press":
            try windowsReader.press(a.target)
        case "select":
            try windowsReader.select(a.target)
        case "set_value":
            try windowsReader.setValue(a.target, a.string("value") ?? "")
        default:
            throw AgentError.bad("this desktop does not run \(a.kind)")
        }
    }

    public func composed(_ frame: Frame, width: Int) throws -> Frame {
        try Picture.composed(frame, width: width, screenWidth: screen().width)
    }

    public func encode(_ picture: Frame, as format: PictureFormat) throws -> [UInt8] {
        format == .webp ? try Picture.webp(picture) : try Picture.encode(picture, jpeg: format == .jpeg)
    }

    public func windows() -> [[String: Any]] {
        windowsReader.list()
    }

    public func focus() -> (window: String, app: String) {
        windowsReader.focus()
    }

    public func elements() -> [[String: Any]] {
        windowsReader.elements()
    }

    public func controls(x: Double, y: Double) -> [[String]] {
        windowsReader.controls(x: x, y: y)
    }

    public func near(_ ask: NearAsk) -> Nearby {
        windowsReader.near(ask)
    }

    public func screen() -> (width: Double, height: Double, scale: Double) {
        let id = CGMainDisplayID()
        let bounds = CGDisplayBounds(id)
        var scale = 1.0
        if let mode = CGDisplayCopyDisplayMode(id), mode.width > 0 {
            scale = Double(mode.pixelWidth) / Double(mode.width)
        }
        return (Double(bounds.width), Double(bounds.height), scale)
    }

    public func health() -> [String: Any] {
        let p = Permissions.state()
        let missing = Permissions.missing(p)
        return ["platform": "macOS", "apps": true, "permissions": p, "missing": missing, "missing_names": Permissions.names(missing),
                "capturing": capture.running,
                "capture_error": capture.failure ?? "", "keys_watched": watch?.keys ?? false, "input": "cgevent",
                "mic": true, "dock": Self.dock(), "shortcuts": UserShortcuts.told()]
    }

    /// The user's own shortcuts as health tells them (anywhere-computer-agent --shortcuts).
    public static func shortcutsTold() -> [[String: Any]] {
        UserShortcuts.told()
    }

    /// Apps every Mac has that people name to find or open their files, wherever the Dock keeps them: Finder (always
    /// in the Dock, though not among the apps it keeps), Preview and TextEdit. With a Dock that lacks Preview, the
    /// recognizer misheard its name in 86 of 480 test requests that said it; with these three named first, in 13
    /// (character errors 2.24% to 1.03%; 1.68% to 1.62% in the requests that do not say it).
    static let standing = ["/System/Library/CoreServices/Finder.app", "/System/Applications/Preview.app",
                           "/System/Applications/TextEdit.app"]

    /// The apps worth naming to the recognizer, by the names the Mac shows the user (in the user's language): the
    /// standing ones, then those the Dock keeps.
    public static func dock() -> [String] {
        let tiles = UserDefaults(suiteName: "com.apple.dock")?.array(forKey: "persistent-apps") as? [[String: Any]]
        let kept: [String] = (tiles ?? []).compactMap { tile in
            guard let data = tile["tile-data"] as? [String: Any], let file = data["file-data"] as? [String: Any],
                  let link = file["_CFURLString"] as? String, let url = URL(string: link), url.isFileURL else {
                return nil
            }
            return url.path
        }
        var seen = Set<String>()
        return (standing.filter { FileManager.default.fileExists(atPath: $0) } + kept).compactMap { path in
            let name = shownName(path)
            return seen.insert(name).inserted ? name : nil
        }
    }

    /// An app's name as the Mac shows it, in the user's language. This program has no bundle of its own, so
    /// Foundation localizes it as English and gives every app its English name (Preview, Mail on a Mac set to
    /// Chinese); the name comes from the app's own tables instead, in the language the user prefers among the app's:
    /// InfoPlist.loctable for the Mac's own apps, <language>.lproj/InfoPlist.strings for others. The English name when
    /// the app has neither.
    static func shownName(_ path: String) -> String {
        let english = FileManager.default.displayName(atPath: path)
        let plain = english.hasSuffix(".app") ? String(english.dropLast(4)) : english
        guard let bundle = Bundle(path: path),
              let language = Bundle.preferredLocalizations(from: bundle.localizations,
                                                           forPreferences: Locale.preferredLanguages).first else {
            return plain
        }
        let resources = URL(fileURLWithPath: path).appendingPathComponent("Contents/Resources")
        var table: [String: Any] = [:]
        if let data = try? Data(contentsOf: resources.appendingPathComponent("InfoPlist.loctable")),
           let all = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any] {
            table = all[language] as? [String: Any] ?? [:]
        } else if let data = try? Data(contentsOf: resources.appendingPathComponent(language + ".lproj")
                                                .appendingPathComponent("InfoPlist.strings")),
                  let strings = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any] {
            table = strings
        }
        return (table["CFBundleDisplayName"] ?? table["CFBundleName"]) as? String ?? plain
    }

    public func show(_ what: [String: Any]) {
        if let line = what["chat"] as? [String: Any] {
            DispatchQueue.main.async { [chat] in chat.add(line) }
            return
        }
        if let providers = what["providers"] as? [String: Any] {     // the model providers, for the menu
            DispatchQueue.main.async { [weak self] in self?.menuBar?.providers(providers) }
            return
        }
        overlay.show(what)
        renewBar()                                         // the line shows at once, and moves if the bar has changed
    }

    /// A page in the user's browser (a sign-in the core started); false when the Mac would not open it.
    public func open(_ url: String) -> Bool {
        guard let u = URL(string: url) else {
            return false
        }
        let done = DispatchSemaphore(value: 0)
        let opened = Box(false)
        DispatchQueue.main.async {
            opened.value = NSWorkspace.shared.open(u)
            done.signal()
        }
        return done.wait(timeout: .now() + 5) == .success && opened.value
    }

    public var microphone: ((([UInt8]) -> Bool) throws -> Void)? {
        { [mic] take in try mic.stream(take) }
    }

    public var playing: ((([UInt8]) -> Bool) throws -> Void)? {
        { take in try SystemAudio().stream(take) }
    }

    /// Serve, and run AppKit's loop on the main thread for the overlay and the watch on the user's hand. Never
    /// returns.
    public func run(agent: Agent, server: HTTPServer) -> Never {
        server.start()
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let w = Watch(agent: agent, input: input)
        w.start()
        watch = w
        capture.follow()
        let asked = Needed.asked(missing: Permissions.missing(Permissions.state()),
                                 heard: Needed.heard(ProcessInfo.processInfo.environment))
        if !asked.isEmpty {
            print("missing permissions: \(asked.joined(separator: ", ")) (anywhere-computer-agent --check names them)")
            fflush(stdout)
            Permissions.request(asked)
        }
        app.run()
        exit(0)
    }
}
#endif
