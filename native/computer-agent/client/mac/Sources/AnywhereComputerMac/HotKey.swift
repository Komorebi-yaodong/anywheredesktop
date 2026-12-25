#if os(macOS)
import AppKit
import Carbon.HIToolbox

/// A letter with modifiers, held down together.
struct Shortcut {
    let letter: String                        // as a menu item's key equivalent
    let code: Int                             // the letter's virtual key code
    let flags: NSEvent.ModifierFlags

    /// Shows or hides the conversation, from any app.
    static let conversation = Shortcut(letter: "o", code: kVK_ANSI_O, flags: [.option, .command])

    private static let modifiers: [(NSEvent.ModifierFlags, CGEventFlags, Int, String)] = [
        (.control, .maskControl, controlKey, "⌃"), (.option, .maskAlternate, optionKey, "⌥"),
        (.shift, .maskShift, shiftKey, "⇧"), (.command, .maskCommand, cmdKey, "⌘"),
    ]

    /// As a Mac writes it: ⌥⌘O.
    var name: String {
        Shortcut.modifiers.filter { flags.contains($0.0) }.map(\.3).joined() + letter.uppercased()
    }

    /// The modifiers as Carbon counts them.
    var carbon: UInt32 {
        UInt32(Shortcut.modifiers.filter { flags.contains($0.0) }.reduce(0) { $0 | $1.2 })
    }

    /// Whether a key press is this shortcut, its modifiers exactly.
    func pressed(code: Int64, flags raw: CGEventFlags) -> Bool {
        code == Int64(self.code) && Shortcut.modifiers.allSatisfy { flags.contains($0.0) == raw.contains($0.1) }
    }
}

/// A shortcut that works from any app (a Carbon hot key: no permission needed, and the app in front does not get
/// the key). On the main thread.
final class HotKey {
    private static var actions: [UInt32: () -> Void] = [:]
    private static var handler: EventHandlerRef?
    private static let signature: OSType = 0x4F53_4B59  // "OSKY"
    private var ref: EventHotKeyRef?
    private let id: UInt32

    /// nil when another app holds the same keys.
    init?(_ shortcut: Shortcut, action: @escaping () -> Void) {
        HotKey.listen()
        id = UInt32(HotKey.actions.count + 1)
        let made = RegisterEventHotKey(UInt32(shortcut.code), shortcut.carbon,
                                       EventHotKeyID(signature: HotKey.signature, id: id),
                                       GetApplicationEventTarget(), 0, &ref)
        guard made == noErr else {
            return nil
        }
        HotKey.actions[id] = action
    }

    deinit {
        if let ref {
            UnregisterEventHotKey(ref)
        }
        HotKey.actions[id] = nil
    }

    /// One handler for every hot key of the app: the pressed one's action.
    private static func listen() {
        guard handler == nil else {
            return
        }
        var pressed = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        InstallEventHandler(GetApplicationEventTarget(), { _, event, _ in
            var hit = EventHotKeyID()
            let got = GetEventParameter(event, EventParamName(kEventParamDirectObject),
                                        EventParamType(typeEventHotKeyID), nil, MemoryLayout<EventHotKeyID>.size,
                                        nil, &hit)
            if got == noErr, hit.signature == HotKey.signature {
                HotKey.actions[hit.id]?()
            }
            return noErr
        }, 1, &pressed, nil, &handler)
    }
}
#endif
