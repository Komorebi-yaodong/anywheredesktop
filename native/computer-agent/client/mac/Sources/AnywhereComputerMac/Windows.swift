#if os(macOS)
import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import AnywhereComputerCore

/// The window server's id of the window an accessibility element stands for. Private, and used by window managers
/// for years; without it the focused window is matched by its app and its place instead.
@_silgen_name("_AXUIElementGetWindow")
@discardableResult
func _AXUIElementGetWindow(_ element: AXUIElement, _ id: inout CGWindowID) -> AXError

/// Windows, focus, controls and apps, read from the window server and the Accessibility API.
final class Windows {
    private let lock = NSLock()
    private var refs: [String: AXUIElement] = [:]     // the controls of the last observation that read them

    static func hex(_ id: CGWindowID) -> String {
        id == 0 ? "" : String(format: "0x%08x", id)
    }

    /// The windows on the screen, front to back, as the window server describes them, each with its level and its box
    /// in points from the top left of the main display.
    private func onScreen() -> [(window: [String: Any], level: Int, box: CGRect)] {
        let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
            as? [[String: Any]] ?? []
        return all.compactMap { w in
            guard let level = w[kCGWindowLayer as String] as? Int,
                  let bounds = w[kCGWindowBounds as String] as? [String: Any],
                  let box = CGRect(dictionaryRepresentation: bounds as CFDictionary),
                  (w[kCGWindowAlpha as String] as? Double ?? 1) > 0 else {
                return nil
            }
            return (w, level, box)
        }
    }

    /// Ordinary windows on screen, front to back, in points from the top left of the main display.
    func list() -> [[String: Any]] {
        onScreen().compactMap { w, level, box in
            guard level == 0, let number = w[kCGWindowNumber as String] as? Int, box.width > 1, box.height > 1 else {
                return nil
            }
            return ["id": Windows.hex(CGWindowID(number)), "app": w[kCGWindowOwnerName as String] as? String ?? "",
                    "title": w[kCGWindowName as String] as? String ?? "", "x": box.minX, "y": box.minY,
                    "w": box.width, "h": box.height, "pid": w[kCGWindowOwnerPID as String] as? Int ?? 0]
        }
    }

    // ----------------------------------------------------------------------------------------------- menu bar

    /// The menu bar in `strip` (points from the top left of the main display) as the window server has it: its own
    /// window (nil: it is not on the screen, hidden) and its icons', each with the process it belongs to. The icons'
    /// own up to macOS 15, Control Center's on 26; on 27 the bar is one window and no icon is listed. A window wider
    /// than the bar holds no icon: with one, the apps that tidy the bar push icons off its end.
    func menuBar(in strip: CGRect) -> (bar: CGRect?, icons: [(owner: pid_t, box: CGRect)]) {
        let bar = Int(CGWindowLevelForKey(.mainMenuWindow)), icon = Int(CGWindowLevelForKey(.statusWindow))
        let here = onScreen().filter { _, level, box in
            (level == bar || level == icon) && (strip.minY...strip.maxY).contains(box.midY)
                && box.height <= strip.height + 8 && box.minX >= strip.minX && box.maxX <= strip.maxX + 1
        }
        return (here.first { $0.level == bar && $0.box.width >= strip.width - 1 }?.box,
                here.filter { $0.level == icon && $0.box.width > 1 && $0.box.width < strip.width }
                    .map { (pid_t($0.window[kCGWindowOwnerPID as String] as? Int ?? 0), $0.box) })
    }

    /// Where the menus of the app `pid` end in the main display's menu bar, in points from its left; nil when the app
    /// does not say, or has them on another display.
    func menusEnd(_ pid: pid_t) -> Double? {
        let read = { (el: AXUIElement, name: String) -> CFTypeRef? in
            AXUIElementSetMessagingTimeout(el, 0.25)                 // each element's own: one app may hang half way
            var value: CFTypeRef?
            return AXUIElementCopyAttributeValue(el, name as CFString, &value) == .success ? value : nil
        }
        guard let bar = read(AXUIElementCreateApplication(pid), kAXMenuBarAttribute),
              CFGetTypeID(bar) == AXUIElementGetTypeID() else {
            return nil
        }
        let corner = read(bar as! AXUIElement, kAXPositionAttribute).flatMap { point($0) } ?? .zero
        guard abs(corner.x) < 1, abs(corner.y) < 50 else {           // the main display's top left is (0, 0)
            return nil
        }
        let menus = read(bar as! AXUIElement, kAXChildrenAttribute) as? [AXUIElement] ?? []
        for menu in menus.suffix(3).reversed() {
            if let at = read(menu, kAXPositionAttribute).flatMap({ point($0) }),
               let extent = read(menu, kAXSizeAttribute).flatMap({ size($0) }), extent.width > 0 {   // the last shown
                return at.x + extent.width
            }
        }
        return nil
    }

    /// The app with the keyboard focus and its focused window.
    private func focusedApp() -> (pid: pid_t, name: String)? {
        let system = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(system, 0.25)
        var value: CFTypeRef?
        if AXUIElementCopyAttributeValue(system, kAXFocusedApplicationAttribute as CFString, &value) == .success,
           let v = value, CFGetTypeID(v) == AXUIElementGetTypeID() {
            var pid: pid_t = 0
            if AXUIElementGetPid(v as! AXUIElement, &pid) == .success {
                return (pid, NSRunningApplication(processIdentifier: pid)?.localizedName ?? "")
            }
        }
        guard let app = NSWorkspace.shared.frontmostApplication else {
            return nil
        }
        return (app.processIdentifier, app.localizedName ?? "")
    }

    private func focusedWindowElement(_ pid: pid_t) -> AXUIElement? {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.25)
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &value) == .success,
              let v = value, CFGetTypeID(v) == AXUIElementGetTypeID() else {
            return nil
        }
        return (v as! AXUIElement)
    }

    /// The focused window's id ("" when none) and the focused app's name.
    func focus() -> (window: String, app: String) {
        guard let app = focusedApp() else {
            return ("", "")
        }
        if let win = focusedWindowElement(app.pid) {
            var id: CGWindowID = 0
            if _AXUIElementGetWindow(win, &id) == .success, id != 0 {
                return (Windows.hex(id), app.name)
            }
        }
        // Without Accessibility: the app's frontmost window.
        let front = list().first { ($0["pid"] as? Int) == Int(app.pid) }
        return (front?["id"] as? String ?? "", app.name)
    }

    // ---------------------------------------------------------------------------------------------- controls

    private static let wanted: [String] = [kAXRoleAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
                                           kAXValueAttribute, kAXPositionAttribute, kAXSizeAttribute,
                                           kAXSelectedAttribute, kAXChildrenAttribute]
    private static let acting: Set<String> = ["AXButton", "AXCheckBox", "AXRadioButton", "AXPopUpButton",
                                              "AXMenuButton", "AXTextField", "AXTextArea", "AXComboBox", "AXRow",
                                              "AXCell", "AXLink", "AXMenuItem", "AXTab", "AXDisclosureTriangle",
                                              "AXSlider", "AXIncrementor", "AXSearchField"]

    /// The focused window's controls, breadth first, at most `limit` and for at most `budget` seconds: the ones
    /// that act or say something, each with a ref that stays good until the next reading of them.
    func elements(limit: Int = 300, budget: Double = 0.08) -> [[String: Any]] {
        guard let app = focusedApp(), let window = focusedWindowElement(app.pid) else {
            return []
        }
        let t0 = monotonic()
        var queue: [AXUIElement] = [window]
        var out: [[String: Any]] = []
        var found: [String: AXUIElement] = [:]
        while !queue.isEmpty && out.count < limit && monotonic() - t0 < budget {
            let el = queue.removeFirst()
            var values: CFArray?
            guard AXUIElementCopyMultipleAttributeValues(el, Windows.wanted as CFArray, AXCopyMultipleAttributeOptions(),
                                                         &values) == .success,
                  let v = values as? [Any], v.count == Windows.wanted.count else {
                continue
            }
            let role = v[0] as? String ?? ""
            let label = labelOf(v)
            let value = text(v[3])
            if let children = v[7] as? [AXUIElement] {
                queue.append(contentsOf: children)
            }
            guard let frame = frameOf(v),
                  Windows.acting.contains(role) || !label.isEmpty || (!value.isEmpty && role == "AXStaticText") else {
                continue
            }
            let ref = "e\(out.count + 1)"
            found[ref] = el
            var names: CFArray?
            let actions = Windows.acting.contains(role) && AXUIElementCopyActionNames(el, &names) == .success
                ? (names as? [String] ?? []) : []
            out.append(["ref": ref, "role": role, "label": label, "value": value, "actions": actions,
                        "selected": (v[6] as? Bool) ?? false,
                        "frame": box(frame)])
        }
        lock.lock()
        refs = found
        lock.unlock()
        return out
    }

    private static let upward: [String] = [kAXRoleAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
                                           kAXValueAttribute, kAXParentAttribute]

    /// The controls at a point of the screen (in points), the deepest first, up to their window: [[role, name]],
    /// the name being the title, else the description, else the value. Our own windows are looked through: when the
    /// point hits one, the app of the frontmost other window there is asked.
    func controls(x: Double, y: Double) -> [[String]] {
        var at = under(x, y)
        var path: [[String]] = []
        while let el = at, path.count < 12 {
            var values: CFArray?
            guard AXUIElementCopyMultipleAttributeValues(el, Windows.upward as CFArray, AXCopyMultipleAttributeOptions(),
                                                         &values) == .success,
                  let v = values as? [Any], v.count == Windows.upward.count else {
                break
            }
            let role = v[0] as? String ?? ""
            path.append([role, [v[1], v[2]].compactMap { $0 as? String }.first { !$0.isEmpty } ?? text(v[3])])
            let parent = v[4] as CFTypeRef
            at = role == kAXWindowRole || CFGetTypeID(parent) != AXUIElementGetTypeID() ? nil : (parent as! AXUIElement)
        }
        return path
    }

    private static let framing: [String] = [kAXRoleAttribute, kAXPositionAttribute, kAXSizeAttribute,
                                            kAXParentAttribute]

    /// What says something within reach of a point on the main display (in points): [{"role", "label", "value",
    /// "frame"}], the label being the title, else the description, read as Nearby.read reads (breadth first, what
    /// shows on the screen, at most ask.limit elements and for at most ask.budget seconds). Read under the smallest
    /// element at the point that holds the whole reach (its window or web page at most); when the reach holds the
    /// whole screen, under what the app in front shows (Nearby.front: its open menus and popovers first, then its
    /// focused window, read whole, its web page with it).
    func near(_ ask: NearAsk) -> Nearby {
        let start = monotonic()
        let screen = CGDisplayBounds(CGMainDisplayID())
        guard let area = ask.area(on: screen) else {
            return Nearby()
        }
        let roots = (ask.whole(screen) ? front(on: screen) : nil).flatMap { $0.isEmpty ? nil : $0 }
            ?? holder(of: area, at: ask.x, ask.y).map { [$0] } ?? []
        return Nearby.read(from: roots, in: area, screen: screen, limit: ask.limit, budget: ask.budget,
                           start: start) { seen($0) }
    }

    /// An element as Nearby reads it: its role, label, value and frame, whether it is selected, what it holds.
    private func seen(_ el: AXUIElement) -> Nearby.Element<AXUIElement>? {
        var values: CFArray?
        guard AXUIElementCopyMultipleAttributeValues(el, Windows.wanted as CFArray, AXCopyMultipleAttributeOptions(),
                                                     &values) == .success,
              let v = values as? [Any], v.count == Windows.wanted.count else {
            return nil
        }
        return Nearby.Element(role: v[0] as? String ?? "", label: labelOf(v), value: text(v[3]), frame: frameOf(v),
                              selected: (v[6] as? Bool) ?? false, children: v[7] as? [AXUIElement] ?? [])
    }

    private static let holding: [String] = [kAXMenuBarAttribute, kAXChildrenAttribute, kAXWindowsAttribute]

    /// Where a reading of the whole front window starts (Nearby.front), in the app with the keyboard focus: its open
    /// menus and popovers, then its focused window when some of it shows on `screen`. Nil when no app has the focus,
    /// or this one has.
    private func front(on screen: CGRect) -> [AXUIElement]? {
        guard let app = focusedApp(), app.pid != ProcessInfo.processInfo.processIdentifier else {
            return nil
        }
        let el = AXUIElementCreateApplication(app.pid)
        AXUIElementSetMessagingTimeout(el, 0.25)
        var values: CFArray?
        var held: [AXUIElement] = []
        if AXUIElementCopyMultipleAttributeValues(el, Windows.holding as CFArray, AXCopyMultipleAttributeOptions(),
                                                  &values) == .success,
           let v = values as? [Any], v.count == Windows.holding.count {
            let bar = v[0] as CFTypeRef
            if CFGetTypeID(bar) == AXUIElementGetTypeID() {
                held.append(bar as! AXUIElement)
            }
            held += (v[1] as? [AXUIElement] ?? []) + (v[2] as? [AXUIElement] ?? [])
        }
        return Nearby.front(app: held, window: shownWindow(of: app.pid, on: screen), same: { CFEqual($0, $1) }) {
            seen($0)
        }
    }

    private static let placing: [String] = [kAXPositionAttribute, kAXSizeAttribute]

    /// The focused window of the app `pid`, when some of it shows on `screen`.
    private func shownWindow(of pid: pid_t, on screen: CGRect) -> AXUIElement? {
        guard let window = focusedWindowElement(pid) else {
            return nil
        }
        var values: CFArray?
        guard AXUIElementCopyMultipleAttributeValues(window, Windows.placing as CFArray, AXCopyMultipleAttributeOptions(),
                                                     &values) == .success,
              let v = values as? [Any], v.count == 2, let o = point(v[0]), let s = size(v[1]),
              overlap(CGRect(origin: o, size: s), screen) != nil else {
            return nil
        }
        return window
    }

    /// The smallest element at a point (in points) that holds the whole of `area`: its window or web page at most.
    private func holder(of area: CGRect, at x: Double, _ y: Double) -> AXUIElement? {
        var root = under(x, y)
        for _ in 0..<40 {
            var values: CFArray?
            guard let el = root,
                  AXUIElementCopyMultipleAttributeValues(el, Windows.framing as CFArray, AXCopyMultipleAttributeOptions(),
                                                         &values) == .success,
                  let v = values as? [Any], v.count == Windows.framing.count else {
                break
            }
            let role = v[0] as? String ?? ""
            let parent = v[3] as CFTypeRef
            if role == kAXWindowRole || role == "AXWebArea" || CFGetTypeID(parent) != AXUIElementGetTypeID() {
                break
            }
            if let o = point(v[1]), let s = size(v[2]), CGRect(origin: o, size: s).contains(area) {
                break
            }
            root = (parent as! AXUIElement)
        }
        return root
    }

    /// The deepest element at a point of the screen. Our own windows are looked through: when the point hits one,
    /// the app of the frontmost other window there is asked.
    private func under(_ x: Double, _ y: Double) -> AXUIElement? {
        let me = ProcessInfo.processInfo.processIdentifier
        let at = hit(AXUIElementCreateSystemWide(), x, y)
        var pid: pid_t = 0
        guard let el = at, AXUIElementGetPid(el, &pid) == .success, pid == me else {
            return at
        }
        let other = list().first { w in
            guard let owner = w["pid"] as? Int, pid_t(owner) != me, let wx = w["x"] as? CGFloat,
                  let wy = w["y"] as? CGFloat, let ww = w["w"] as? CGFloat, let wh = w["h"] as? CGFloat else {
                return false
            }
            return CGRect(x: wx, y: wy, width: ww, height: wh).contains(CGPoint(x: x, y: y))
        }
        return (other?["pid"] as? Int).flatMap { hit(AXUIElementCreateApplication(pid_t($0)), x, y) }
    }

    /// An element's label from its values read as Windows.wanted lists them: the title, else the description.
    private func labelOf(_ v: [Any]) -> String {
        (v[1] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? v[2] as? String ?? ""
    }

    /// An element's frame from its values read as Windows.wanted lists them; nil when it has no extent.
    private func frameOf(_ v: [Any]) -> CGRect? {
        guard let o = point(v[4]), let s = size(v[5]), s.width > 0, s.height > 0 else {
            return nil
        }
        return CGRect(origin: o, size: s)
    }

    private func box(_ f: CGRect) -> [String: Any] {
        ["x": f.minX, "y": f.minY, "w": f.width, "h": f.height]
    }

    /// The deepest element at a point under `root` (the whole screen, or one app).
    private func hit(_ root: AXUIElement, _ x: Double, _ y: Double) -> AXUIElement? {
        AXUIElementSetMessagingTimeout(root, 0.25)
        var el: AXUIElement?
        return AXUIElementCopyElementAtPosition(root, Float(x), Float(y), &el) == .success ? el : nil
    }

    private func text(_ v: Any) -> String {
        if let s = v as? String {
            return String(s.prefix(200))
        }
        if let n = v as? NSNumber {
            return n.stringValue
        }
        return ""
    }

    private func point(_ v: Any) -> CGPoint? {
        guard CFGetTypeID(v as CFTypeRef) == AXValueGetTypeID() else {
            return nil
        }
        var p = CGPoint.zero
        return AXValueGetValue(v as! AXValue, .cgPoint, &p) ? p : nil
    }

    private func size(_ v: Any) -> CGSize? {
        guard CFGetTypeID(v as CFTypeRef) == AXValueGetTypeID() else {
            return nil
        }
        var s = CGSize.zero
        return AXValueGetValue(v as! AXValue, .cgSize, &s) ? s : nil
    }

    private func element(_ ref: String) throws -> AXUIElement {
        lock.lock()
        defer { lock.unlock() }
        guard let el = refs[ref] else {
            throw AgentError.unable("no element \(ref) in the last observation")
        }
        return el
    }

    func press(_ ref: String) throws {
        let status = AXUIElementPerformAction(try element(ref), kAXPressAction as CFString)
        guard status == .success else {
            throw AgentError.unable("pressing \(ref) failed (\(status.rawValue))")
        }
    }

    func select(_ ref: String) throws {
        let el = try element(ref)
        if AXUIElementSetAttributeValue(el, kAXSelectedAttribute as CFString, kCFBooleanTrue) != .success {
            try press(ref)
        }
    }

    func setValue(_ ref: String, _ value: String) throws {
        let status = AXUIElementSetAttributeValue(try element(ref), kAXValueAttribute as CFString, value as CFString)
        guard status == .success else {
            throw AgentError.unable("setting the value of \(ref) failed (\(status.rawValue))")
        }
    }

    // -------------------------------------------------------------------------------------------------- apps

    static func appURL(_ name: String) throws -> URL {
        if let u = NSWorkspace.shared.urlForApplication(withBundleIdentifier: name) {
            return u
        }
        if let running = NSWorkspace.shared.runningApplications.first(where: { $0.localizedName == name }),
           let u = running.bundleURL {
            return u
        }
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        let paths = ["/Applications", "/System/Applications", "/System/Applications/Utilities", "/Applications/Utilities",
                     "/System/Library/CoreServices", home + "/Applications"].flatMap { dir in
            ((try? FileManager.default.contentsOfDirectory(atPath: dir)) ?? []).filter { $0.hasSuffix(".app") }
                .sorted().map { dir + "/" + $0 }
        }
        switch AppName.pick(name, among: paths.map { [($0 as NSString).lastPathComponent, MacDesktop.shownName($0)] }) {
        case .one(let at):
            return URL(fileURLWithPath: paths[at])
        case .several(let fits):
            throw AgentError.unable("several apps are named so: " + fits.map { MacDesktop.shownName(paths[$0]) }
                .joined(separator: ", "))
        case .none:
            throw AgentError.unable("no app named \(name)")
        }
    }

    /// Bring forward the window a click at `point` would land in, where it is an app's window behind the one in front:
    /// a click on a window behind brings it forward and goes no further in many apps (Chrome's pages among them), and
    /// would be lost (a run of 12-25: Gmail on a Google page behind Finder came forward and did not open). Nothing
    /// where the first thing at the point, front to back, is the window in front, a menu, a popover or anything else
    /// above the apps' windows, or one of this agent's own. True where that window is in front within `within` s; the
    /// click goes either way.
    @discardableResult
    func bringForward(at point: CGPoint, within: Double = 0.5) -> Bool {
        let me = Int(ProcessInfo.processInfo.processIdentifier)
        guard let hit = onScreen().first(where: { w, _, box in
            box.contains(point) && (w[kCGWindowOwnerPID as String] as? Int) != me
        }), hit.level == 0, let number = hit.window[kCGWindowNumber as String] as? Int,
              let owner = hit.window[kCGWindowOwnerPID as String] as? Int else {
            return false
        }
        let id = Windows.hex(CGWindowID(number))
        if focus().window == id {
            return true
        }
        let pid = pid_t(owner)
        NSRunningApplication(processIdentifier: pid)?.activate()
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetAttributeValue(app, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
        var value: CFTypeRef?
        if AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &value) == .success,
           let windows = value as? [AXUIElement] {
            for w in windows {
                var wid: CGWindowID = 0
                if _AXUIElementGetWindow(w, &wid) == .success && wid == CGWindowID(number) {
                    AXUIElementPerformAction(w, kAXRaiseAction as CFString)
                    AXUIElementSetAttributeValue(w, kAXMainAttribute as CFString, kCFBooleanTrue)
                    break
                }
            }
        }
        let until = monotonic() + within
        while monotonic() < until {
            if focus().window == id {
                return true
            }
            Thread.sleep(forTimeInterval: 0.02)
        }
        return false
    }

    /// Bring an app to the front, opening it if it is not running, as clicking its Dock icon does.
    func activate(_ name: String) throws {
        let url = try Windows.appURL(name)
        try wait { done in
            let config = NSWorkspace.OpenConfiguration()
            config.activates = true
            NSWorkspace.shared.openApplication(at: url, configuration: config) { _, error in done(error) }
        }
        // Cooperative activation may leave it behind; the Accessibility API brings it forward then.
        let bundle = Bundle(url: url)?.bundleIdentifier ?? ""
        if let app = NSRunningApplication.runningApplications(withBundleIdentifier: bundle).first, !app.isActive {
            AXUIElementSetAttributeValue(AXUIElementCreateApplication(app.processIdentifier),
                                         kAXFrontmostAttribute as CFString, kCFBooleanTrue)
        }
    }

    /// Open a file with the named app.
    func open(_ path: String, with name: String) throws {
        let app = try Windows.appURL(name)
        let file = URL(fileURLWithPath: (path as NSString).expandingTildeInPath)
        guard FileManager.default.fileExists(atPath: file.path) else {
            throw AgentError.unable("no file at \(path)")
        }
        try wait { done in
            let config = NSWorkspace.OpenConfiguration()
            config.activates = true
            NSWorkspace.shared.open([file], withApplicationAt: app, configuration: config) { _, error in done(error) }
        }
    }

    /// Start something that answers through a callback and wait for it (at most 10 s).
    private func wait(_ start: (@escaping (Error?) -> Void) -> Void) throws {
        let sem = DispatchSemaphore(value: 0)
        let box = ErrorBox()
        start { error in
            box.error = error
            sem.signal()
        }
        guard sem.wait(timeout: .now() + 10) == .success else {
            throw AgentError.unable("no answer in 10 s")
        }
        if let e = box.error {
            throw AgentError.unable("\(e.localizedDescription)")
        }
    }
}

private final class ErrorBox: @unchecked Sendable {
    var error: Error?
}
#endif
