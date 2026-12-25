#if os(macOS)
import AppKit
import AnywhereComputerCore

/// The agent in the menu bar, at the top right, the way QVoice sits there: an icon, as wide as AnywhereComputer's mark and never
/// wider (the mark in the bar's own colour: looking about while the user is heard and hopping as the user speaks
/// (Mascot), grey with no core connected), and a menu: the key to press, how things stand, start and stop listening,
/// listen all the time, stop what is under way, show or hide the conversation panel (its own shortcut too), change the
/// key, quit. What it shows is the agent's MenuState. It starts hearing the user all the time (on a small screen the
/// icon may be hidden behind the notch, with no menu to turn listening on from), until the user taps the trigger key
/// (TriggerKey); then a tap starts hearing the user and a tap stops it, the core stopping it a few seconds after a
/// finished sentence, and tapped twice quickly the user is heard all the time again. Esc stops what is under way and
/// the listening. While the user is not heard the microphone reaches the core as silence (Agent.ear).
final class MenuBar: NSObject, NSMenuDelegate {
    static let triggerKey = "triggerKeys"
    private let agent: Agent
    private let overlay: Overlay
    private let chat: ChatPanel
    private var item: NSStatusItem?
    private let menu = NSMenu()
    private(set) var trigger: Trigger!
    private lazy var models = ModelMenu(inbox: agent.inbox)
    private var keysWatched = true               // Input Monitoring allowed: the trigger key and Esc are seen
    private var pulse: Timer?                    // while the user is heard: when the mark is looked at next
    private let mascot = Mascot()
    private var pose = Pose()                    // the mark as drawn now
    private var looks: NSKeyValueObservation?
    var moved: (() -> Void)?                     // the icon went elsewhere on the bar, as others came or went
    var seen = true {                            // the bar is on the screen: with it hidden, the mark keeps still
        didSet { move() }
    }

    init(agent: Agent, overlay: Overlay, chat: ChatPanel) {
        self.agent = agent
        self.overlay = overlay
        self.chat = chat
    }

    private var keys: [Int] {
        UserDefaults.standard.array(forKey: MenuBar.triggerKey) as? [Int] ?? [TriggerKey.rightCommand]
    }

    private var keyNames: String {
        keys.map { TriggerKey.name($0) }.joined(separator: Lang.tr(" or "))
    }

    private var hint: String {
        !keysWatched ? noKeys
            : agent.ear.always ? Lang.tr("Listening all the time; tap {keys} to stop listening", ["keys": keyNames])
            : Lang.tr("Tap {keys} to start speaking and again to stop, twice quickly to be heard all the time",
                      ["keys": keyNames])
    }

    private var noKeys: String {
        Lang.tr("The shortcut does not work: allow anywhere-computer-agent in System Settings → Privacy & Security → "
                + "Input Monitoring, then restart it. Meanwhile click Start listening in the menu")
    }

    /// The icon, the trigger and the first line of the conversation; on the main thread.
    func setUp() {
        agent.ear.always = true                          // each start, whatever was chosen the last time
        trigger = Trigger(codes: keys, fired: { [weak self] in
            guard let self else { return }
            if agent.ear.always {
                always(false)
            } else {
                listen(!agent.ear.listening)
            }
        }, twice: { [weak self] in self?.always(true) })
        chat.menu = menu                                 // the same menu from the panel: the item may not fit the bar
        let item = NSStatusBar.system.statusItem(withLength: Mark.icon.size.width)
        menu.delegate = self
        fill()
        item.menu = menu
        item.button?.imagePosition = .imageOnly
        item.button?.imageScaling = .scaleNone
        item.button?.image = Mark.icon
        self.item = item
        looks = item.button?.observe(\.effectiveAppearance, options: [.initial]) { [overlay] button, _ in
            overlay.barLook = button.effectiveAppearance
        }
        for name in [NSWindow.didMoveNotification, NSWindow.didResizeNotification] {
            NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                if let window = self?.window, note.object as? NSWindow === window {
                    self?.moved?()
                }
            }
        }
        Loudness.shared.heard { [weak self] loudness in      // a voice, on the microphone's thread: the mark wakes
            if loudness >= Mascot.speaking {
                DispatchQueue.main.async { self?.wake() }
            }
        }
        draw()
    }

    /// The window AppKit has the icon in, on the bar in use when there are several displays.
    var window: NSWindow? {
        item?.button?.window
    }

    /// Whether the user's keys are seen (Watch, with Input Monitoring): without them the trigger and Esc do nothing,
    /// and the menu and the conversation say so.
    func watching(keys: Bool) {
        keysWatched = keys
        chat.add(["who": "note", "text": hint, "tone": keys ? "tip" : "error"])
        draw()
    }

    /// What the core says about the model providers (POST /show {"providers"}); on the main thread.
    func providers(_ status: [String: Any]) {
        models.update(status)
    }

    /// Show the agent's state anew; from any thread.
    func refresh() {
        DispatchQueue.main.async { [self] in
            draw()
        }
    }

    /// Esc from the user (Watch): stop listening, as the core stops what is under way.
    func escaped() {
        if agent.ear.listening {
            listen(false)
        }
    }

    private func listen(_ on: Bool) {
        agent.ear.listening = on                         // the agent tells us to refresh
        let s = agent.menuState()
        let stop = keysWatched ? Lang.tr("tap {keys} again to stop", ["keys": keyNames])
            : Lang.tr("click Stop listening in the menu to stop")
        overlay.hint(on ? (s.connected ? Lang.tr("Listening… ({stop})", ["stop": stop])
                           : Lang.tr("Core not connected; nothing said is heard")) : "")
    }

    /// The icon as things stand; on the main thread. The menu is filled as it opens (menuNeedsUpdate): filled as each
    /// status came, it closed the submenu the user was in.
    private func draw() {
        let s = agent.menuState()
        if let button = item?.button {
            let says = "AnywhereComputer" + Lang.tr(": ") + s.line
            button.appearsDisabled = !s.connected
            button.toolTip = says
            button.setAccessibilityLabel(says)
        }
        mascot.still = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        move()
    }

    /// A voice while the mark keeps still until its next glance: it moves now.
    private func wake() {
        if let pulse, pulse.fireDate.timeIntervalSinceNow > 1 / Mascot.fps {
            move()
        }
    }

    /// The mark as it stands now, drawn only when it looks different, and looked at again when it next may
    /// (Mascot.rest). It is alive while someone hears the user: a core connected, the ear open; and while the bar is on
    /// the screen.
    private func move() {
        let s = agent.menuState(), now = monotonic()
        let alive = s.hears && s.connected && seen
        let next = mascot.step(at: now, hears: alive, loudness: Loudness.shared.recent.last ?? 0).drawn
        if next != pose {
            pose = next
            item?.button?.image = Mark.image(height: Mark.high, pose: next)
        }
        pulse?.invalidate()
        pulse = nil
        guard alive else {
            return
        }
        let rest = mascot.rest(after: now)
        let timer = Timer(timeInterval: rest, repeats: false) { [weak self] _ in self?.move() }
        timer.tolerance = rest / 10
        RunLoop.main.add(timer, forMode: .common)              // with a menu open too
        pulse = timer
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        fill()
    }

    /// The menu as things stand.
    private func fill() {
        let s = agent.menuState()
        menu.removeAllItems()
        models.add(to: menu)
        menu.addItem(.separator())
        menu.addItem(MenuCard.item([
            MenuCard.Row(symbol: s.symbol, color: s.hears ? .systemRed : s.connected ? .systemBlue : .systemOrange,
                         text: s.line),
            MenuCard.Row(symbol: keysWatched ? "keyboard" : "exclamationmark.triangle.fill",
                         color: keysWatched ? .secondaryLabelColor : .systemRed, text: hint, small: true),
        ]))
        add(s.listenTitle, #selector(toggleListening))
        add(Lang.tr("Always listen (no key)"), #selector(toggleAlways)).state = s.always ? .on : .off
        add(Lang.tr("Stop what is under way"), #selector(stopWork))
        menu.addItem(.separator())
        let switching = ChatPanel.switching(hide: chat.shown)
        let talk = add(switching.title, #selector(toggleChat))
        talk.image = NSImage(systemSymbolName: switching.symbol, accessibilityDescription: nil)
        if let keys = chat.shortcut {
            talk.keyEquivalent = keys.letter
            talk.keyEquivalentModifierMask = keys.flags
        }
        menu.addItem(.separator())
        add(Lang.tr("Change the shortcut…"), #selector(changeKey))
        add(Lang.tr("Reset the shortcut to Right Command"), #selector(resetKey))
        menu.addItem(.separator())
        add(Lang.tr("Quit AnywhereComputer"), #selector(quit))
    }

    @discardableResult
    private func add(_ title: String, _ action: Selector) -> NSMenuItem {
        let i = NSMenuItem(title: title, action: action, keyEquivalent: "")
        i.target = self
        menu.addItem(i)
        return i
    }

    @objc private func toggleListening() {
        listen(!agent.ear.listening)
    }

    @objc private func toggleAlways() {
        always(!agent.ear.always)
    }

    /// Heard all the time or not, kept for the next start; a tap's listening ends either way.
    private func always(_ on: Bool) {
        agent.ear.always = on
        agent.ear.listening = false
        overlay.hint(on ? Lang.tr("Always listening: on (tap {keys} to turn it off)", ["keys": keyNames])
                        : Lang.tr("Always listening: off"))
        draw()
    }

    @objc private func stopWork() {
        listen(false)
        agent.hand.escaped(at: monotonic())             // as Esc: the core stops what is under way
    }

    @objc private func toggleChat() {
        chat.toggle()
    }

    @objc private func changeKey() {
        overlay.hint(Lang.tr("Press the key you want to start speaking with (Esc gives up)"))
        trigger.capture { [weak self] code in
            self?.captured(code)
        }
    }

    private func captured(_ code: Int) {
        if code == Int(Keys.named["escape"] ?? 0) {
            overlay.hint("")
            return
        }
        if TriggerKey.typing(code) {
            overlay.hint(Lang.tr("{key} is a key for typing, not a good shortcut", ["key": TriggerKey.name(code)]))
            return
        }
        setKeys([code])
    }

    @objc private func resetKey() {
        setKeys([TriggerKey.rightCommand])
    }

    private func setKeys(_ codes: [Int]) {
        UserDefaults.standard.set(codes, forKey: MenuBar.triggerKey)
        trigger.codes = codes
        overlay.hint(Lang.tr("Shortcut: {keys}", ["keys": keyNames]))
    }

    @objc private func quit() {
        NSApp.terminate(nil)
    }
}
#endif
