/// Key names as the model and the protocol write them, and the Mac's virtual key codes (Carbon's kVK_ values, the
/// positions on an ANSI keyboard). The Mac side looks letters and signs up in the keyboard layout in use first,
/// so a shortcut lands on the key that types its letter; these codes are the fallback.
public enum Modifier: String, CaseIterable {
    case command, shift, option, control, function

    /// The modifier key's own code, pressed and released around what it modifies.
    public var code: UInt16 {
        switch self {
        case .command: return 0x37
        case .shift: return 0x38
        case .option: return 0x3A
        case .control: return 0x3B
        case .function: return 0x3F
        }
    }

    /// Its key on the right of the keyboard, which apps can tell from the left one (an app's shortcut set to the
    /// right Command alone); fn has none.
    public var right: UInt16? {
        switch self {
        case .command: return 0x36
        case .shift: return 0x3C
        case .option: return 0x3D
        case .control: return 0x3E
        case .function: return nil
        }
    }
}

public enum Keys {
    /// Names that mean a modifier. Linux names (win, super, alt) mean the Mac's keys in the same place.
    static let modifiers: [String: Modifier] = [
        "cmd": .command, "command": .command, "super": .command, "meta": .command, "win": .command,
        "shift": .shift,
        "opt": .option, "option": .option, "alt": .option,
        "ctrl": .control, "control": .control,
        "fn": .function,
    ]

    /// Other spellings of one key, as the core's KEY_NAMES and xdotool write them.
    static let aliases: [String: String] = [
        "enter": "return", "esc": "escape", "del": "delete", "forwarddelete": "delete", "back_space": "backspace",
        "pgup": "pageup", "pgdn": "pagedown", "page_up": "pageup", "page_down": "pagedown", "prior": "pageup",
        "next": "pagedown", "arrowup": "up", "arrowdown": "down", "arrowleft": "left", "arrowright": "right",
        "spacebar": "space", " ": "space", "kp_enter": "return",
    ]

    /// Keys by name. "backspace" is the Mac's delete key (erases to the left) and "delete" the forward delete, as
    /// on Linux, where the model learned them.
    public static let named: [String: UInt16] = [
        "return": 0x24, "tab": 0x30, "space": 0x31, "backspace": 0x33, "escape": 0x35, "delete": 0x75,
        "home": 0x73, "end": 0x77, "pageup": 0x74, "pagedown": 0x79,
        "left": 0x7B, "right": 0x7C, "down": 0x7D, "up": 0x7E,
        "capslock": 0x39, "help": 0x72,
        "f1": 0x7A, "f2": 0x78, "f3": 0x63, "f4": 0x76, "f5": 0x60, "f6": 0x61, "f7": 0x62, "f8": 0x64,
        "f9": 0x65, "f10": 0x6D, "f11": 0x67, "f12": 0x6F, "f13": 0x69, "f14": 0x6B, "f15": 0x71, "f16": 0x6A,
        "f17": 0x40, "f18": 0x4F, "f19": 0x50, "f20": 0x5A,
        "volumeup": 0x48, "volumedown": 0x49, "mute": 0x4A,
    ]

    /// Letters, digits and signs at their ANSI positions.
    public static let ansi: [Character: UInt16] = [
        "a": 0x00, "s": 0x01, "d": 0x02, "f": 0x03, "h": 0x04, "g": 0x05, "z": 0x06, "x": 0x07, "c": 0x08,
        "v": 0x09, "b": 0x0B, "q": 0x0C, "w": 0x0D, "e": 0x0E, "r": 0x0F, "y": 0x10, "t": 0x11, "1": 0x12,
        "2": 0x13, "3": 0x14, "4": 0x15, "6": 0x16, "5": 0x17, "=": 0x18, "9": 0x19, "7": 0x1A, "-": 0x1B,
        "8": 0x1C, "0": 0x1D, "]": 0x1E, "o": 0x1F, "u": 0x20, "[": 0x21, "i": 0x22, "p": 0x23, "l": 0x25,
        "j": 0x26, "'": 0x27, "k": 0x28, ";": 0x29, "\\": 0x2A, ",": 0x2B, "/": 0x2C, "n": 0x2D, "m": 0x2E,
        ".": 0x2F, "`": 0x32,
    ]

    /// Signs typed with shift on an ANSI keyboard, and the key under them.
    public static let shifted: [Character: Character] = [
        "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0",
        "_": "-", "+": "=", "{": "[", "}": "]", "|": "\\", ":": ";", "\"": "'", "<": ",", ">": ".", "?": "/",
        "~": "`",
    ]

    public static func canonical(_ name: String) -> String {
        let k = name.trimmingCharacters(in: .whitespaces).lowercased()
        return aliases[k] ?? (k.isEmpty && name.contains(" ") ? "space" : k)
    }

    public static func modifier(_ name: String) -> Modifier? {
        modifiers[canonical(name)]
    }

    /// A modifier named for its key on the right ("rightcmd", "right_option", "ralt", "cmd_r"); nil for any other name
    /// (the model once pressed "rightcmd" to set an app's shortcut, and there was no key by that name).
    public static func right(_ name: String) -> Modifier? {
        let k = canonical(name).replacingOccurrences(of: "_", with: "")
        let base = k.hasPrefix("right") ? k.dropFirst(5) : k.hasPrefix("r") ? k.dropFirst() : k.hasSuffix("r") ? k.dropLast() : nil
        guard let b = base, let m = modifiers[String(b)], m.right != nil else {
            return nil
        }
        return m
    }

    /// A key that is not a modifier: its code, and whether it needs shift (an upper-case letter, a shifted sign),
    /// looking letters and signs up with `layout` first (the keyboard in use; nil keeps the ANSI positions).
    public static func key(_ name: String, layout: ((Character) -> UInt16?)? = nil) -> (code: UInt16, shift: Bool)? {
        let k = canonical(name)
        if let code = named[k] {
            return (code, false)
        }
        guard name.count == 1 || k.count == 1, let raw = (name.count == 1 ? name : k).first else {
            return nil
        }
        let lower = Character(raw.lowercased())
        let shift = raw.isUppercase || shifted[raw] != nil
        let base = shifted[raw] ?? lower
        if let code = layout?(base) ?? ansi[base] {
            return (code, shift)
        }
        return nil
    }

    /// A combo such as "cmd+shift+k" or "ctrl+a": its modifiers and its keys, in the order written, and the modifiers
    /// named for their key on the right (see right). A "+" alone is the plus key ("cmd++" is cmd and plus).
    public static func combo(_ combo: String) -> (modifiers: [Modifier], keys: [String], right: Set<Modifier>) {
        var parts: [String] = []
        var piece = ""
        for ch in combo {
            if ch == "+" && !piece.isEmpty {
                parts.append(piece)
                piece = ""
            } else {
                piece.append(ch)
            }
        }
        if !piece.isEmpty {
            parts.append(piece)
        }
        var mods: [Modifier] = []
        var keys: [String] = []
        var right: Set<Modifier> = []
        for p in parts {
            if let m = modifier(p) ?? Keys.right(p) {
                if !mods.contains(m) {
                    mods.append(m)
                }
                if modifier(p) == nil {
                    right.insert(m)
                }
            } else {
                keys.append(p.count == 1 ? p : canonical(p))
            }
        }
        return (mods, keys, right)
    }

    /// A key equivalent as macOS writes one in NSUserKeyEquivalents (the shortcuts a user sets for a menu item in
    /// System Settings): "@" command, "^" control, "~" option, "$" shift, then its key ("@l" is command-L); its
    /// modifiers and its key as press() compares them. nil for one that is not a modifier or more and one character.
    public static func equivalent(_ written: String) -> (modifiers: Set<Modifier>, key: Character)? {
        let marks: [Character: Modifier] = ["@": .command, "^": .control, "~": .option, "$": .shift]
        var mods: Set<Modifier> = []
        var rest = Substring(written)
        while let c = rest.first, let m = marks[c], rest.count > 1 {
            mods.insert(m)
            rest = rest.dropFirst()
        }
        guard rest.count == 1, let k = rest.first, !mods.isEmpty else {
            return nil
        }
        return pressed(k, mods)
    }

    /// A key equivalent as NSUserKeyEquivalents writes it ("@l") in the core's form of a combo ("cmd+l"): its modifiers
    /// in the core's order (cmd, ctrl, alt, shift), then its key, lower case; nil where `equivalent` reads none.
    public static func written(_ equivalent: String) -> String? {
        guard let eq = Keys.equivalent(equivalent) else {
            return nil
        }
        let order: [(Modifier, String)] = [(.command, "cmd"), (.control, "ctrl"), (.option, "alt"), (.shift, "shift")]
        let held = order.filter { eq.modifiers.contains($0.0) }.map(\.1)
        return (held + [String(eq.key).lowercased()]).joined(separator: "+")
    }

    /// Whether a combo presses a key equivalent (`written` as in NSUserKeyEquivalents): the same modifiers and the
    /// same key, an upper-case letter or a shifted sign counting as shift, as combo() presses them.
    public static func presses(_ text: String, _ written: String) -> Bool {
        let c = combo(text)
        guard let eq = equivalent(written), c.keys.count == 1, c.keys[0].count == 1, let k = c.keys[0].first else {
            return false
        }
        let mine = pressed(k, Set(c.modifiers))
        return mine.modifiers == eq.modifiers && mine.key == eq.key
    }

    /// A character with its modifiers as the keyboard presses it: shift added for an upper-case letter or a shifted
    /// sign, and the key under it.
    static func pressed(_ k: Character, _ mods: Set<Modifier>) -> (modifiers: Set<Modifier>, key: Character) {
        if let under = shifted[k] {
            return (mods.union([.shift]), under)
        }
        return k.isUppercase ? (mods.union([.shift]), Character(k.lowercased())) : (mods, k)
    }

    /// Text to type, cut into what goes as typed characters and the keys that go as keys: a line break is the
    /// return key and a tab the tab key, as typed on a keyboard.
    public static func typing(_ text: String) -> [Typed] {
        var out: [Typed] = []
        var run = ""
        for ch in text {
            let key: String? = ch == "\n" || ch == "\r\n" || ch == "\r" ? "return" : ch == "\t" ? "tab" : nil
            if let key {
                if !run.isEmpty {
                    out.append(.text(run))
                    run = ""
                }
                out.append(.key(key))
            } else {
                run.append(ch)
            }
        }
        if !run.isEmpty {
            out.append(.text(run))
        }
        return out
    }

    /// Text cut into pieces of at most `limit` UTF-16 units, never inside a character: a key event carries at
    /// most about 20.
    public static func pieces(_ text: String, limit: Int = 20) -> [String] {
        var out: [String] = []
        var piece = ""
        var units = 0
        for ch in text {
            let n = String(ch).utf16.count
            if units + n > limit && !piece.isEmpty {
                out.append(piece)
                piece = ""
                units = 0
            }
            piece.append(ch)
            units += n
        }
        if !piece.isEmpty {
            out.append(piece)
        }
        return out
    }
}

/// A part of the text to type: characters, or one key.
public enum Typed: Equatable {
    case text(String)
    case key(String)
}

/// A part of the text as the keyboard types it: a key pressed, with shift or not, or characters the keyboard has no
/// key for, which go as typed characters.
public enum KeyStroke: Equatable {
    case key(UInt16, shift: Bool)
    case text(String)
}

extension Keys {
    /// `text` as the keyboard types it: each character `layout` has a key for goes as that key, so that an app
    /// reading keys rather than characters (iPhone Mirroring) gets it too; runs of the others go as characters.
    public static func strokes(_ text: String, layout: (Character) -> (code: UInt16, shift: Bool)?) -> [KeyStroke] {
        var out: [KeyStroke] = []
        var run = ""
        for ch in text {
            if let k = layout(ch) {
                if !run.isEmpty {
                    out.append(.text(run))
                    run = ""
                }
                out.append(.key(k.code, shift: k.shift))
            } else {
                run.append(ch)
            }
        }
        if !run.isEmpty {
            out.append(.text(run))
        }
        return out
    }
}
