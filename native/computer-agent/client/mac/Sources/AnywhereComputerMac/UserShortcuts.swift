#if os(macOS)
import AppKit
import Foundation
import AnywhereComputerCore

/// The shortcuts the user set for menu items (System Settings > Keyboard > Keyboard Shortcuts > App Shortcuts), for
/// every app and for the app in front. A combo that presses one of them runs that menu item, whatever the model
/// meant by it: command-L, for a browser's address bar, locks the screen where the user set it to Lock Screen. Such a
/// combo is not pressed; the model is told what it would have done.
enum UserShortcuts {
    /// Menu item titles by key equivalent ("@l"), read from the user's settings now.
    static func set(app: String?) -> [(title: String, keys: String)] {
        let domains = [UserDefaults.globalDomain] + (app.map { [$0] } ?? [])
        return domains.flatMap { domain -> [(title: String, keys: String)] in
            let d = UserDefaults.standard.persistentDomain(forName: domain)?["NSUserKeyEquivalents"] as? [String: String]
            return (d ?? [:]).map { (title: $0.key, keys: $0.value) }
        }
    }

    /// The system's own shortcuts a model presses, by their id in com.apple.symbolichotkeys: their keys as the core
    /// writes them, and what they do.
    static let system: [(id: String, keys: String, does: String)] = [
        ("64", "cmd+space", "Spotlight"), ("65", "cmd+alt+space", "a Finder search window"),
        ("60", "ctrl+space", "the previous input source"), ("61", "ctrl+alt+space", "the next input source"),
        ("28", "cmd+shift+3", "a screenshot"), ("30", "cmd+shift+4", "a screenshot of an area"),
        ("184", "cmd+shift+5", "the screenshot and recording tools"), ("32", "ctrl+up", "Mission Control"),
    ]

    /// What the model is told before it presses anything (the core's brief): the keys the user set for a menu item
    /// in every app (System Settings, Keyboard, App Shortcuts, All Applications), which the agent does not press
    /// (taken), by their keys alone (what the menu item is called is the user's own words, and stays on the Mac: the
    /// review of 12-25); and the system's own shortcuts a model presses that the user turned off, which do nothing,
    /// with what they do. [{"keys", "off"}, {"keys", "does", "off"}], 20 at most. A shortcut set for one app alone is
    /// caught when it is pressed.
    static func told() -> [[String: Any]] {
        var out: [[String: Any]] = []
        for (_, keys) in set(app: nil).sorted(by: { $0.keys < $1.keys }) {
            if let combo = Keys.written(keys) {
                out.append(["keys": combo, "off": false])
            }
        }
        let hot = UserDefaults.standard.persistentDomain(forName: "com.apple.symbolichotkeys")?["AppleSymbolicHotKeys"]
            as? [String: Any] ?? [:]
        for s in system {
            if let e = hot[s.id] as? [String: Any], (e["enabled"] as? NSNumber)?.boolValue == false {
                out.append(["keys": s.keys, "does": s.does, "off": true])
            }
        }
        return Array(out.prefix(20))
    }

    /// Whether a combo would run a menu item the user set it for, in place of its usual work.
    static func taken(_ combo: String) -> Bool {
        let app = NSWorkspace.shared.frontmostApplication?.bundleIdentifier
        return set(app: app).contains { Keys.presses(combo, $0.keys) }
    }
}
#endif
