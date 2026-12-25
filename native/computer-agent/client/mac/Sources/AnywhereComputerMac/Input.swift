#if os(macOS)
import AppKit
import Carbon.HIToolbox
import CoreGraphics
import Foundation
import AnywhereComputerCore

/// The agent's hands: mouse, keyboard and scroll events posted as the user's own would come (CGEvent), each marked
/// so the watch on the user's hand can tell them from the user's. Posting needs the Accessibility permission.
final class Input {
    /// Set on every event the agent posts (the event's source user data).
    static let mark: Int64 = 0x05D_0A6E
    /// Lines a scroll of one moves, as one notch of a wheel moves a page on Linux.
    static let linesPerNotch: Int32 = 3
    static let keyGap = 0.002                    // seconds between keys typed, as a fast hand leaves
    private let source = CGEventSource(stateID: .hidSystemState)
    private let lock = NSLock()
    private var left = CGPoint.zero                      // where the last action left the pointer
    private var held = false                             // the left button, down by press()

    init() {
        source?.localEventsSuppressionInterval = 0       // the user's own mouse is never held back after ours
    }

    /// Where the last action left the pointer.
    var placed: CGPoint {
        lock.lock()
        defer { lock.unlock() }
        return left
    }

    static func pointer() -> CGPoint {
        CGEvent(source: nil)?.location ?? .zero
    }

    private func post(_ event: CGEvent?) {
        guard let event else {
            return
        }
        event.setIntegerValueField(.eventSourceUserData, value: Input.mark)
        event.post(tap: .cghidEventTap)
    }

    private func leave(_ p: CGPoint) {
        lock.lock()
        left = p
        lock.unlock()
    }

    static func flags(_ mods: [Modifier]) -> CGEventFlags {
        var f = CGEventFlags()
        for m in mods {
            switch m {
            case .command: f.insert(.maskCommand)
            case .shift: f.insert(.maskShift)
            case .option: f.insert(.maskAlternate)
            case .control: f.insert(.maskControl)
            case .function: f.insert(.maskSecondaryFn)
            }
        }
        return f
    }

    /// A mouse event at `p`; moved `from` a point (a move or a drag), it carries how far, as a hand's does (an app
    /// following the deltas, a game or a mirrored phone, sees the pointer move).
    private func mouse(_ type: CGEventType, at p: CGPoint, button: CGMouseButton, clicks: Int = 1,
                       flags: CGEventFlags = [], from: CGPoint? = nil) {
        let e = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: p, mouseButton: button)
        e?.setIntegerValueField(.mouseEventClickState, value: Int64(clicks))
        if let from {
            e?.setIntegerValueField(.mouseEventDeltaX, value: Int64((p.x - from.x).rounded()))
            e?.setIntegerValueField(.mouseEventDeltaY, value: Int64((p.y - from.y).rounded()))
        }
        if !flags.isEmpty {
            e?.flags = flags
        }
        post(e)
    }

    private func key(_ code: UInt16, down: Bool, flags: CGEventFlags) {
        let e = CGEvent(keyboardEventSource: source, virtualKey: CGKeyCode(code), keyDown: down)
        e?.flags = flags
        post(e)
    }

    /// Modifier keys pressed in order, or released in the reverse order, each event carrying the modifiers still
    /// down; those in `right` on their key on the right of the keyboard.
    private func modifiers(_ mods: [Modifier], down: Bool, right: Set<Modifier> = []) {
        let code = { (m: Modifier) in right.contains(m) ? m.right ?? m.code : m.code }
        if down {
            for i in mods.indices {
                key(code(mods[i]), down: true, flags: Input.flags(Array(mods[...i])))
            }
        } else {
            for i in mods.indices.reversed() {
                key(code(mods[i]), down: false, flags: Input.flags(Array(mods[..<i])))
            }
        }
    }

    private static func button(_ name: String) -> (down: CGEventType, up: CGEventType, button: CGMouseButton) {
        switch name {
        case "right": return (.rightMouseDown, .rightMouseUp, .right)
        case "middle": return (.otherMouseDown, .otherMouseUp, .center)
        default: return (.leftMouseDown, .leftMouseUp, .left)
        }
    }

    func click(at p: CGPoint, button name: String, count: Int, hold: [Modifier]) {
        let b = Input.button(name)
        let f = Input.flags(hold)
        modifiers(hold, down: true)
        mouse(.mouseMoved, at: p, button: .left, flags: f)          // hover first, as a hand would
        for n in 1...max(1, min(3, count)) {
            if n > 1 {
                Thread.sleep(forTimeInterval: 0.02)
            }
            mouse(b.down, at: p, button: b.button, clicks: n, flags: f)   // the click state makes it a double
            mouse(b.up, at: p, button: b.button, clicks: n, flags: f)
        }
        modifiers(hold, down: false)
        leave(p)
    }

    func press(at p: CGPoint, down: Bool) {
        mouse(down ? .leftMouseDown : .leftMouseUp, at: p, button: .left)
        held = down
        leave(p)
    }

    /// The pointer to `p`; with the left button held (press), what is under it is dragged along.
    func move(to p: CGPoint, duration: Double = 0.15) {
        let start = Input.pointer()
        let steps = max(1, Int(duration / 0.016))
        var was = start
        for i in 1...steps {
            let t = Double(i) / Double(steps)
            let at = CGPoint(x: start.x + (p.x - start.x) * t, y: start.y + (p.y - start.y) * t)
            mouse(held ? .leftMouseDragged : .mouseMoved, at: at, button: .left, from: was)
            was = at
            if i < steps {
                Thread.sleep(forTimeInterval: duration / Double(steps))
            }
        }
        leave(p)
    }

    /// Hold the left button from where the pointer is and move to `p`.
    func drag(to p: CGPoint, duration: Double = 0.5) {
        let start = Input.pointer()
        mouse(.leftMouseDown, at: start, button: .left)
        let steps = max(5, Int(duration / 0.016))
        var was = start
        for i in 1...steps {
            let t = Double(i) / Double(steps)
            Thread.sleep(forTimeInterval: duration / Double(steps))
            let at = CGPoint(x: start.x + (p.x - start.x) * t, y: start.y + (p.y - start.y) * t)
            mouse(.leftMouseDragged, at: at, button: .left, from: was)
            was = at
        }
        mouse(.leftMouseUp, at: p, button: .left)
        leave(p)
    }

    /// `amount` notches, up (or right) when positive, at `p` or where the pointer is.
    func scroll(at p: CGPoint?, amount: Int, horizontal: Bool, hold: [Modifier]) {
        if let p {
            mouse(.mouseMoved, at: p, button: .left)
            leave(p)
        }
        let f = Input.flags(hold)
        modifiers(hold, down: true)
        let step = (amount > 0 ? 1 : -1) * Input.linesPerNotch
        for _ in 0..<abs(amount) {
            let e = horizontal
                ? CGEvent(scrollWheelEvent2Source: source, units: .line, wheelCount: 2, wheel1: 0, wheel2: -step,
                          wheel3: 0)
                : CGEvent(scrollWheelEvent2Source: source, units: .line, wheelCount: 1, wheel1: step, wheel2: 0,
                          wheel3: 0)
            if !f.isEmpty {
                e?.flags = f
            }
            post(e)
        }
        modifiers(hold, down: false)
    }

    /// A combo such as "cmd+shift+k": the modifiers down, the keys pressed and released, the modifiers up.
    func combo(_ text: String) throws {
        let (mods, names, right) = Keys.combo(text)
        let keys = try names.map { name -> (code: UInt16, shift: Bool) in
            guard let k = Keys.key(name, layout: Layout.code) else {
                throw AgentError.bad("no key named \(name)")
            }
            return k
        }
        let all = mods + (keys.contains { $0.shift } && !mods.contains(.shift) ? [.shift] : [])
        let f = Input.flags(all)
        modifiers(all, down: true, right: right)
        for k in keys {
            key(k.code, down: true, flags: f)
        }
        for k in keys.reversed() {
            key(k.code, down: false, flags: f)
        }
        modifiers(all, down: false, right: right)
    }

    /// One key down or up, a modifier or not.
    func key(_ name: String, down: Bool) throws {
        if let m = Keys.modifier(name) {
            key(m.code, down: down, flags: down ? Input.flags([m]) : [])
            return
        }
        guard let k = Keys.key(name, layout: Layout.code) else {
            throw AgentError.bad("no key named \(name)")
        }
        key(k.code, down: down, flags: k.shift ? .maskShift : [])
    }

    /// Text typed at the focus. Plain ASCII under an input source that types it goes as typed characters (a line
    /// break as the return key); anything else is pasted, so an input method (Pinyin, say) cannot catch the keys.
    func type(_ text: String) throws {
        guard text.allSatisfy(\.isASCII), Layout.typesASCII() else {
            try paste(text)
            return
        }
        for part in Keys.typing(text) {
            switch part {
            case .key(let name):
                try key(name, down: true)
                try key(name, down: false)
            case .text(let s):
                for stroke in Keys.strokes(s, layout: Layout.typed) {
                    switch stroke {
                    case .key(let code, let shift):
                        key(code, down: true, flags: shift ? .maskShift : [])
                        key(code, down: false, flags: shift ? .maskShift : [])
                        Thread.sleep(forTimeInterval: Input.keyGap)
                    case .text(let rest):
                        characters(rest)
                    }
                }
            }
        }
    }

    /// Characters the keyboard has no key for, as typed characters (an event carries at most about 20).
    private func characters(_ text: String) {
        for piece in Keys.pieces(text) {
            let units = Array(piece.utf16)
            for down in [true, false] {
                let e = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down)
                units.withUnsafeBufferPointer {
                    e?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: $0.baseAddress)
                }
                post(e)
            }
        }
    }

    /// What clipboard managers know a copy by that only passes through, and keep out of their history (nspasteboard.org).
    private static let passing = NSPasteboard.PasteboardType("org.nspasteboard.TransientType")

    /// The text through the clipboard and cmd+v; what the clipboard held comes back half a second later, unless
    /// something else was copied meanwhile.
    func paste(_ text: String) throws {
        let (saved, mine) = onMain { () -> ([NSPasteboardItem], Int) in
            let pb = NSPasteboard.general
            let saved = (pb.pasteboardItems ?? []).map { item -> NSPasteboardItem in
                let copy = NSPasteboardItem()
                for t in item.types {
                    if let d = item.data(forType: t) {
                        copy.setData(d, forType: t)
                    }
                }
                return copy
            }
            pb.clearContents()
            pb.setString(text, forType: .string)
            pb.setData(Data(), forType: Input.passing)
            return (saved, pb.changeCount)
        }
        try combo("cmd+v")
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
            let pb = NSPasteboard.general
            guard pb.changeCount == mine else {
                return
            }
            pb.clearContents()
            if !saved.isEmpty {
                pb.writeObjects(saved)
            }
        }
    }
}

/// The keyboard layout in use: which key types which character, so a shortcut lands on the key that types its
/// letter (cmd+z on a French keyboard is not the key in QWERTY's z place). Read on the main thread, as the Text
/// Input Sources calls want, and kept for a few seconds.
enum Layout {
    private static let lock = NSLock()
    private static var table: [Character: UInt16] = [:]
    private static var typing: [Character: (code: UInt16, shift: Bool)] = [:]
    private static var read = 0.0
    static let keypad: ClosedRange<UInt16> = 0x41...0x5C     // the number pad's keys: the main ones type the same

    /// The key whose cap shows `ch` (a letter in lower case).
    static func code(_ ch: Character) -> UInt16? {
        fresh { table[ch] }
    }

    /// The key that types `ch`, and whether with shift ("A", "@"); nil when the layout has none.
    static func typed(_ ch: Character) -> (code: UInt16, shift: Bool)? {
        fresh { typing[ch] }
    }

    private static func fresh<T>(_ look: () -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        if monotonic() - read > 5 {
            (table, typing) = onMain { load() }
            read = monotonic()
        }
        return look()
    }

    private static func load() -> ([Character: UInt16], [Character: (code: UInt16, shift: Bool)]) {
        guard let source = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue(),
              let raw = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData) else {
            return ([:], [:])
        }
        let data = Unmanaged<CFData>.fromOpaque(raw).takeUnretainedValue() as Data
        var caps: [Character: UInt16] = [:]
        var typed: [Character: (code: UInt16, shift: Bool)] = [:]
        data.withUnsafeBytes { bytes in
            guard let layout = bytes.baseAddress?.assumingMemoryBound(to: UCKeyboardLayout.self) else {
                return
            }
            func char(_ code: Int, _ action: Int, _ state: UInt32) -> Character? {
                var dead: UInt32 = 0
                var chars = [UniChar](repeating: 0, count: 4)
                var n = 0
                let status = UCKeyTranslate(layout, UInt16(code), UInt16(action), state, UInt32(LMGetKbdType()),
                                            OptionBits(kUCKeyTranslateNoDeadKeysMask), &dead, 4, &n, &chars)
                return status == noErr && n == 1 ? String(utf16CodeUnits: chars, count: n).first : nil
            }
            for code in 0..<128 {
                if let ch = char(code, kUCKeyActionDisplay, 0)?.lowercased().first, caps[ch] == nil {
                    caps[ch] = UInt16(code)
                }
                guard !keypad.contains(UInt16(code)) else {
                    continue
                }
                for shift in [false, true] {             // shift's bit in the modifier state UCKeyTranslate takes
                    if let ch = char(code, kUCKeyActionDown, shift ? UInt32(shiftKey >> 8) & 0xFF : 0),
                       ch.isASCII, !ch.isNewline, ch != "\t", typed[ch] == nil {
                        typed[ch] = (UInt16(code), shift)
                    }
                }
            }
        }
        return (caps, typed)
    }

    /// Whether the input source in use types ASCII as it is (an input method such as Pinyin does not).
    static func typesASCII() -> Bool {
        onMain {
            guard let source = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue(),
                  let raw = TISGetInputSourceProperty(source, kTISPropertyInputSourceIsASCIICapable) else {
                return true
            }
            let capable = CFBooleanGetValue(Unmanaged<CFBoolean>.fromOpaque(raw).takeUnretainedValue())
            guard capable, let kind = TISGetInputSourceProperty(source, kTISPropertyInputSourceType) else {
                return capable
            }
            let type = Unmanaged<CFString>.fromOpaque(kind).takeUnretainedValue() as String
            return type == (kTISTypeKeyboardLayout as String)        // an input mode composes even when capable
        }
    }
}

/// Run on the main thread and wait for it (at once when already there).
func onMain<T>(_ body: () throws -> T) rethrows -> T {
    if Thread.isMainThread {
        return try body()
    }
    return try DispatchQueue.main.sync(execute: body)
}
#endif
