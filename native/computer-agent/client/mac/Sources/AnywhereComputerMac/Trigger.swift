#if os(macOS)
import CoreGraphics
import Foundation
import AnywhereComputerCore
import QuartzCore

/// The trigger key on a Mac: the key events Watch's keyboard tap sees, the user's own, handed to TriggerKey (which
/// decides) and its outcome acted on. On the main thread.
final class Trigger {
    private var key: TriggerKey
    /// The key code the next key press gives, while capturing.
    private var captured: ((Int) -> Void)?
    private let fired: () -> Void
    private let twice: () -> Void

    init(codes: [Int], fired: @escaping () -> Void, twice: @escaping () -> Void) {
        key = TriggerKey(codes: codes)
        self.fired = fired
        self.twice = twice
    }

    var codes: [Int] {
        get { Array(key.codes) }
        set { key.codes = Set(newValue) }
    }

    /// The next key pressed goes to `then` (its code) instead of acting.
    func capture(then: @escaping (Int) -> Void) {
        captured = then
        key.capturing = true
    }

    /// A key press or modifier change the user made; true when it was the trigger's (not the user's hand).
    func saw(_ type: CGEventType, _ event: CGEvent) -> Bool {
        let code = Int(event.getIntegerValueField(.keyboardEventKeycode))
        let at = CACurrentMediaTime()
        let e: TriggerKey.Event = type == .flagsChanged
            ? .modifier(code: code, flags: event.flags.rawValue, at: at)
            : .key(code: code, flags: event.flags.rawValue,
                   repeating: event.getIntegerValueField(.keyboardEventAutorepeat) != 0, at: at)
        switch key.see(e) {
        case .none:
            return false
        case .mine:
            return true
        case .fired:
            fired()
            return true
        case .twice:
            twice()
            return true
        case let .captured(code):
            let then = captured
            captured = nil
            then?(code)
            return true
        }
    }
}
#endif
