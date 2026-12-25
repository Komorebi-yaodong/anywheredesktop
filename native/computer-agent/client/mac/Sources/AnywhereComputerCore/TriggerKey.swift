/// The key the user taps to start and stop being heard, as QVoice has it, decided from the key events alone (the
/// Mac side hands them over: AnywhereComputerMac's Trigger): a modifier tapped alone (pressed and let go within `tap`
/// seconds, nothing else held, its twin on the other side not held) or an ordinary key (an F-key, the Menu key)
/// pressed bare; tapped again within `again` seconds, twice. Codes are the Mac's virtual key codes (Keys), flags a
/// CGEvent's flags as their raw bits.
public struct TriggerKey {
    public static let tap = 0.45
    public static let again = 0.5
    public static let rightCommand = Int(Modifier.command.right!)   // the default: QVoice has the right Option
    public static let menuKey = 0x6E            // a PC keyboard's Menu key

    static let shift: UInt64 = 0x20000           // CGEventFlags: maskShift, maskControl, maskAlternate,
    static let control: UInt64 = 0x40000         // maskCommand, maskSecondaryFn
    static let option: UInt64 = 0x80000
    static let command: UInt64 = 0x100000
    static let fn: UInt64 = 0x800000
    static let chord = shift | control | option | command | fn
    static let withKey = shift | control | option | command   // with an ordinary key: the Mac sets Fn on F-keys

    /// A physical modifier key: its device bit in the flags, the flag it shares with its twin, the twin's bit.
    struct Side {
        let device: UInt64
        let shared: UInt64
        let twin: UInt64
        let name: String
    }

    static let sides: [Int: Side] = [
        Int(Modifier.option.right!): Side(device: 0x40, shared: option, twin: 0x20, name: "Right Option"),
        Int(Modifier.option.code): Side(device: 0x20, shared: option, twin: 0x40, name: "Left Option"),
        rightCommand: Side(device: 0x10, shared: command, twin: 0x08, name: "Right Command"),
        Int(Modifier.command.code): Side(device: 0x08, shared: command, twin: 0x10, name: "Left Command"),
        Int(Modifier.shift.right!): Side(device: 0x04, shared: shift, twin: 0x02, name: "Right Shift"),
        Int(Modifier.shift.code): Side(device: 0x02, shared: shift, twin: 0x04, name: "Left Shift"),
        Int(Modifier.control.right!): Side(device: 0x2000, shared: control, twin: 0x01, name: "Right Control"),
        Int(Modifier.control.code): Side(device: 0x01, shared: control, twin: 0x2000, name: "Left Control"),
        Int(Modifier.function.code): Side(device: fn, shared: fn, twin: 0, name: "Fn"),
    ]

    /// A key's name for the menu.
    public static func name(_ code: Int) -> String {
        if let s = sides[code] {
            return Lang.tr(s.name)
        }
        if code == menuKey {
            return Lang.tr("Menu key")
        }
        if let f = Keys.named.first(where: { Int($0.value) == code && $0.key.hasPrefix("f") }) {
            return f.key.uppercased()
        }
        return Lang.tr("Key code {code}", ["code": "\(code)"])
    }

    /// Keys typing needs, which make a poor trigger: letters, digits and signs, and the keys around them.
    public static func typing(_ code: Int) -> Bool {
        ["capslock", "escape", "return", "space", "tab", "backspace"].contains { Keys.named[$0].map(Int.init) == code }
            || (0...50).contains(code)
    }

    public enum Event {
        case modifier(code: Int, flags: UInt64, at: Double)   // a modifier key pressed or let go (flags changed)
        case key(code: Int, flags: UInt64, repeating: Bool, at: Double)   // any other key pressed
    }

    public enum Outcome: Equatable {
        case none             // not the trigger's: the user's hand, as before
        case mine             // the trigger's (a half of its tap, or the capture's): not the user's hand
        case fired            // tapped: start or stop being heard
        case twice            // tapped again right after: be heard all the time
        case captured(Int)    // the key pressed while capturing, to be the trigger from now on
    }

    public var codes: Set<Int>
    /// The next key pressed is captured instead of acting.
    public var capturing = false
    private var lastFlags: UInt64 = 0
    private var downCode: Int?                   // a trigger modifier held down alone
    private var downAt = 0.0
    private var firedAt = -Double.infinity       // the last tap, when it was not the second of two

    public init(codes: [Int]) {
        self.codes = Set(codes)
    }

    public mutating func see(_ e: Event) -> Outcome {
        switch e {
        case let .modifier(code, flags, at):
            defer { lastFlags = flags }
            if capturing {
                if flags & TriggerKey.chord & ~lastFlags != 0 {   // a modifier newly pressed
                    capturing = false
                    return .captured(code)
                }
                return .mine
            }
            guard codes.contains(code), let s = TriggerKey.sides[code] else {
                downCode = nil
                return .none
            }
            if flags & s.device != 0 {
                let others = TriggerKey.chord & ~s.shared
                downCode = flags & others == 0 && flags & s.twin == 0 ? code : nil
                downAt = at
                return .mine
            }
            let tapped = downCode == code && at - downAt < TriggerKey.tap
            downCode = nil
            return tapped ? fire(at: at) : .mine
        case let .key(code, flags, repeating, at):
            downCode = nil                       // a key pressed while the modifier is held: a chord, not a tap
            if capturing {
                capturing = false
                return .captured(code)
            }
            if codes.contains(code), TriggerKey.sides[code] == nil, !repeating, flags & TriggerKey.withKey == 0 {
                return fire(at: at)
            }
            return .none
        }
    }

    /// A tap at `at`: twice when it comes right after one, and the next tap starts over.
    private mutating func fire(at: Double) -> Outcome {
        let quick = at - firedAt < TriggerKey.again
        firedAt = quick ? -.infinity : at
        return quick ? .twice : .fired
    }
}

/// The core's states: the id /show sends with each status line (crates/base/src/protocol.rs, Overlay).
public enum CoreState: String, CaseIterable {
    case listening = "Listening"
    case acting = "Acting"
    case choosing = "Choose"
    case done = "Done"
    case paused = "Paused"
    case halted = "All paused"
    case resumed = "Resumed"
    case stopped = "Stopped"
    case stuck = "Stuck"
    case offline = "Offline, waiting to reconnect"
    case online = "Back online"

    /// Nothing under way: no state yet, or the core listening for a request (whether the user is heard is the menu
    /// bar's to say).
    public static func idle(_ id: String) -> Bool {
        id.isEmpty || CoreState(rawValue: id) == .listening
    }

    /// The core doing a step, or waiting for the user to choose.
    public static func acts(_ id: String) -> Bool {
        [.acting, .choosing].contains(CoreState(rawValue: id))
    }
}

/// What the menu bar shows, from where things stand: whether the user is heard (asked to be, or always), whether a
/// core is connected (it listens on /mic), and the core's last status (/show): its line, in the user's language,
/// and its state, the line's id (CoreState).
public struct MenuState {
    public var listening: Bool
    public var always: Bool
    public var connected: Bool
    public var status: String
    public var state: String

    public init(listening: Bool, always: Bool, connected: Bool, status: String, state: String = "") {
        self.listening = listening
        self.always = always
        self.connected = connected
        self.state = state
        self.status = CoreState.idle(state) ? "" : status
    }

    public var hears: Bool {
        listening || always
    }

    public var acting: Bool {
        CoreState.acts(state)
    }

    /// The SF Symbol for how things stand, at the top of the menu (red while the user is heard).
    public var symbol: String {
        switch CoreState(rawValue: state) {
        case .acting, .choosing:
            return "cursorarrow.click.2"
        case .paused, .halted:
            return "pause.circle"
        case .stuck, .offline:
            return "exclamationmark.triangle"
        default:
            return !connected ? "bolt.slash" : hears ? "waveform" : "cursorarrow.rays"
        }
    }

    /// The line at the top of the menu.
    public var line: String {
        let heard = Lang.tr(always ? "Always listening" : listening ? "Listening" : "Not listening")
        let parts = [connected ? "" : Lang.tr("Core not connected"), heard, status].filter { !$0.isEmpty }
        return parts.joined(separator: Lang.tr(", "))
    }

    public var listenTitle: String {
        Lang.tr(listening ? "Stop listening" : "Start listening")
    }

    public func dict() -> [String: Any] {
        ["listening": listening, "always": always, "connected": connected, "hears": hears, "status": status, "state": state,
         "symbol": symbol, "red": hears, "line": line]
    }
}
