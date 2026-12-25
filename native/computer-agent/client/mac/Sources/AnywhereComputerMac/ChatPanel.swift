#if os(macOS)
import AppKit
import Foundation
import AnywhereComputerCore

/// The conversation on the right of the screen, laid out as a chat: a light grey panel, a little translucent, the user
/// can drag, and resize by the grip at its bottom left (where a double click brings back the size and place it opens
/// with, the same each time); what the user said in blue bubbles, white words, on the right (one stretch of talk in one
/// bubble, rewritten as more words come, until the assistant or a note comes between: see Transcript), what the
/// assistant did or said in white bubbles on the left (the model's own words under it in small grey print), each beside
/// its avatar; how things stand (Done, Paused, Stuck) small and grey in the middle. Dark
/// text on light bubbles, whatever the desktop behind. It never takes the focus from the user's app, and the agent's
/// own picture leaves it out, as it leaves out all of this app's windows. The × at its top right hides it; the menu and
/// its shortcut (Shortcut.conversation, from any app) show and hide it.
public final class ChatPanel {
    static let batch = 100                    // lines shown at first, and loaded at a time as the user scrolls up
    static let most = 300                     // rows kept while the user reads the end; older ones load again higher up
    static let width: CGFloat = 360
    static let avatar: CGFloat = 32
    static let ink = NSColor(srgbRed: 0.10, green: 0.10, blue: 0.10, alpha: 1)
    static let faint = NSColor(srgbRed: 0.50, green: 0.50, blue: 0.50, alpha: 1)
    static let paper = NSColor(srgbRed: 0.929, green: 0.929, blue: 0.929, alpha: 0.93)
    static let blue = NSColor(srgbRed: 0.0, green: 0.478, blue: 1.0, alpha: 1)             // the system blue
    private var panel: NSPanel?
    private let stack = NSStackView()
    private let scroll = NSScrollView()
    private var history: [[String: Any]] = [] // every line of the session in order, a rewritten one in its place
    private var talk = Transcript()           // what the user said, as the lines show it
    private var talking: NSView?              // the last row while it is the user's, rewritten as more words come
    private var keyed: [String: (at: Int, row: NSView?)] = [:]   // the assistant's lines with a key: where each is in
                                              // history, and its row while it has one, to rewrite it in place
    private var first = 0                     // history's first line with a row; the ones before load on scrolling up
    private var loading = false
    private var wraps: [Wrap] = []            // the words in it, each as wide as it takes, up to what its row leaves
    private var across: CGFloat = 0           // the conversation's width, the words wrap to
    private var key: HotKey?                  // Shortcut.conversation from any app; nil if another app holds it
    var menu: NSMenu?                         // the menu bar item's menu, opened by the ⋯ at the panel's top left

    public init() {}

    /// The panel's content: a title with the × beside it, a line under them, the conversation, scrolled, and the grip
    /// in the bottom left corner.
    private func content() -> NSView {
        let back = Fill(ChatPanel.paper, radius: 12)
        let title = NSTextField(labelWithString: "AnywhereComputer")
        title.font = .systemFont(ofSize: 13, weight: .semibold)
        title.textColor = ChatPanel.ink
        let keys = shortcut.map { " (\($0.name))" } ?? ""
        let close = CloseButton(label: ChatPanel.switching(hide: true).title + keys) { [weak self] in
            self?.show(false)
        }
        let more = MenuButton(label: Lang.tr("Menu")) { [weak self] button in
            self?.menu?.popUp(positioning: nil, at: NSPoint(x: 0, y: button.bounds.height + 4), in: button)
        }
        let grip = Grip(label: Lang.tr("Drag to resize; double-click for the size it opens with")) { [weak self] in
            self?.goHome()
        }
        let rule = Fill(NSColor(srgbRed: 0.84, green: 0.84, blue: 0.84, alpha: 1))
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 14
        stack.edgeInsets = NSEdgeInsets(top: 12, left: 10, bottom: 12, right: 10)
        stack.translatesAutoresizingMaskIntoConstraints = false
        let doc = FlippedView()
        doc.resized = { [weak self] w in self?.fit(w) }
        doc.translatesAutoresizingMaskIntoConstraints = false
        doc.addSubview(stack)
        scroll.documentView = doc
        scroll.contentView.postsBoundsChangedNotifications = true
        NotificationCenter.default.addObserver(forName: NSView.boundsDidChangeNotification, object: scroll.contentView,
                                               queue: .main) { [weak self] _ in self?.scrolled() }
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.drawsBackground = false
        for v in [title, more, close, rule, scroll, grip] as [NSView] {
            v.translatesAutoresizingMaskIntoConstraints = false
            back.addSubview(v)
        }
        NSLayoutConstraint.activate([
            title.topAnchor.constraint(equalTo: back.topAnchor, constant: 9),
            title.centerXAnchor.constraint(equalTo: back.centerXAnchor),
            more.centerYAnchor.constraint(equalTo: title.centerYAnchor),
            more.leadingAnchor.constraint(equalTo: back.leadingAnchor, constant: 10),
            more.widthAnchor.constraint(equalToConstant: MenuButton.size),
            more.heightAnchor.constraint(equalToConstant: CloseButton.size),
            close.centerYAnchor.constraint(equalTo: title.centerYAnchor),
            close.trailingAnchor.constraint(equalTo: back.trailingAnchor, constant: -10),
            close.widthAnchor.constraint(equalToConstant: CloseButton.size),
            close.heightAnchor.constraint(equalToConstant: CloseButton.size),
            rule.topAnchor.constraint(equalTo: title.bottomAnchor, constant: 8),
            rule.leadingAnchor.constraint(equalTo: back.leadingAnchor),
            rule.trailingAnchor.constraint(equalTo: back.trailingAnchor),
            rule.heightAnchor.constraint(equalToConstant: 1),
            scroll.topAnchor.constraint(equalTo: rule.bottomAnchor),
            scroll.leadingAnchor.constraint(equalTo: back.leadingAnchor),
            scroll.trailingAnchor.constraint(equalTo: back.trailingAnchor),
            scroll.bottomAnchor.constraint(equalTo: back.bottomAnchor, constant: -6),
            grip.leadingAnchor.constraint(equalTo: back.leadingAnchor),
            grip.bottomAnchor.constraint(equalTo: back.bottomAnchor),
            grip.widthAnchor.constraint(equalToConstant: Grip.size),
            grip.heightAnchor.constraint(equalToConstant: Grip.size),
            doc.leadingAnchor.constraint(equalTo: scroll.contentView.leadingAnchor),
            doc.trailingAnchor.constraint(equalTo: scroll.contentView.trailingAnchor),
            doc.topAnchor.constraint(equalTo: scroll.contentView.topAnchor),
            stack.leadingAnchor.constraint(equalTo: doc.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: doc.trailingAnchor),
            stack.topAnchor.constraint(equalTo: doc.topAnchor),
            stack.bottomAnchor.constraint(equalTo: doc.bottomAnchor),
        ])
        return back
    }

    /// Where the panel opens, the same each time: at the right of the main screen, `width` wide and seven tenths of
    /// the screen high.
    private static func home() -> NSRect? {
        guard let screen = NSScreen.screens.first else {
            return nil
        }
        let v = screen.visibleFrame
        return NSRect(x: v.maxX - width - 16, y: v.minY + v.height * 0.2, width: width, height: v.height * 0.7)
    }

    /// The panel back where and as big as it opens.
    private func goHome() {
        if let panel, let frame = ChatPanel.home() {
            panel.setFrame(frame, display: true, animate: true)
        }
    }

    /// Make the panel where it opens (home); on the main thread.
    func setUp() {
        guard let frame = ChatPanel.home() else {
            return
        }
        key = HotKey(.conversation) { [weak self] in self?.toggle() }
        let p = NSPanel(contentRect: frame, styleMask: [.borderless, .nonactivatingPanel, .resizable],
                        backing: .buffered, defer: false)
        p.appearance = NSAppearance(named: .aqua)   // light, as the colours are, in dark mode too
        p.isFloatingPanel = true
        p.level = .floating
        p.becomesKeyOnlyIfNeeded = true
        p.hidesOnDeactivate = false
        p.isMovableByWindowBackground = true
        p.backgroundColor = .clear
        p.isOpaque = false
        p.hasShadow = true
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        p.sharingType = .none
        p.minSize = NSSize(width: 240, height: 160)
        p.contentView = content()
        panel = p
        p.orderFrontRegardless()
    }

    var shown: Bool {
        panel?.isVisible ?? false
    }

    /// The keys that show and hide the panel from any app, if it has them.
    var shortcut: Shortcut? {
        key == nil ? nil : .conversation
    }

    /// What showing or hiding the panel is called, and its icon.
    static func switching(hide: Bool) -> (title: String, symbol: String) {
        hide ? (Lang.tr("Hide the conversation"), "eye.slash")
            : (Lang.tr("Show the conversation"), "bubble.left.and.bubble.right")
    }

    func toggle() {
        show(!shown)
    }

    /// Show the panel or hide it.
    func show(_ on: Bool) {
        guard let panel, panel.isVisible != on else {
            return
        }
        if on {
            panel.orderFrontRegardless()
        } else {
            panel.orderOut(nil)
        }
    }

    /// The agent's own pointer goes through the panel from now until the user's pointer comes back onto it. The
    /// panel is left out of the model's picture, so a click the model aims at what lies under the panel must land
    /// there (a Gmail draft docked at the bottom right took none of the model's clicks while the panel sat on it).
    /// Any thread but the main one; waits at most a fifth of a second for the main thread to make it so.
    func standAside() {
        let done = DispatchSemaphore(value: 0)
        DispatchQueue.main.async { [self] in
            panel?.ignoresMouseEvents = true
            done.signal()
        }
        _ = done.wait(timeout: .now() + 0.2)
    }

    /// The user's pointer is on the panel: it takes the user's clicks, drags and scrolls again; on the main thread.
    func handBack() {
        if let panel, panel.ignoresMouseEvents {
            panel.ignoresMouseEvents = false
        }
    }

    /// Whether a point in event coordinates (from the top left of the main screen) is on the panel: the user moving
    /// or scrolling it is not the user's hand on what the agent is doing.
    func contains(_ p: CGPoint) -> Bool {
        guard let panel, panel.isVisible, let screen = NSScreen.screens.first else {
            return false
        }
        return panel.frame.contains(NSPoint(x: p.x, y: screen.frame.height - p.y))
    }

    /// A line: {"who": "user" | "assistant" | "note", "text", "key"?, "detail"?}; on the main thread. Every line of
    /// the session is kept: rows for the latest, and the ones before them made again as the user scrolls up to them.
    /// The user's words (each piece of talk with its key, its words so far again as more come) go in the last line
    /// while it is the user's, rewritten in place; after anything else, in a new one (Transcript). Any other line
    /// with the key of an earlier one rewrites that one where it is (how far a long reply has come). The conversation
    /// follows a new line only while the user is at its end.
    func add(_ line: [String: Any]) {
        guard let text = line["text"] as? String, !text.isEmpty else {
            return
        }
        let following = atEnd()
        if line["who"] as? String == "user" {
            guard let (words, last) = talk.hear(text, key: line["key"] as? String ?? "") else {
                return
            }
            var shown = line
            shown["text"] = words
            let old = last ? talking : nil
            let at = old.flatMap { stack.arrangedSubviews.firstIndex(of: $0) } ?? stack.arrangedSubviews.count
            if last {
                history[history.count - 1] = shown
            } else {
                history.append(shown)
            }
            if let old, at < stack.arrangedSubviews.count {
                stack.removeArrangedSubview(old)
                old.removeFromSuperview()
            }
            talking = row(shown, at: at)
        } else if let key = line["key"] as? String, !key.isEmpty, let k = keyed[key] {
            history[k.at] = line
            if let old = k.row, let i = stack.arrangedSubviews.firstIndex(of: old) {
                stack.removeArrangedSubview(old)
                old.removeFromSuperview()
                keyed[key] = (k.at, row(line, at: i))
            }
        } else {
            talk.broken()
            talking = nil
            history.append(line)
            let made = row(line, at: stack.arrangedSubviews.count)
            if let key = line["key"] as? String, !key.isEmpty {
                keyed[key] = (history.count - 1, made)
            }
        }
        if following {
            while stack.arrangedSubviews.count > ChatPanel.most, let top = stack.arrangedSubviews.first {
                stack.removeArrangedSubview(top)
                top.removeFromSuperview()
                for (key, k) in keyed where k.row === top {
                    keyed[key] = (k.at, nil)
                }
                first += 1
            }
        }
        wraps = wraps.filter { $0.label.isDescendant(of: stack) }
        scroll.layoutSubtreeIfNeeded()               // the document's height too, before scrolling to its end
        if following, let doc = scroll.documentView {
            doc.scroll(NSPoint(x: 0, y: max(0, doc.bounds.height - scroll.contentView.bounds.height)))
        }
    }

    /// A line's row, put in the conversation at `index`.
    @discardableResult
    private func row(_ line: [String: Any], at index: Int) -> NSView {
        let text = line["text"] as? String ?? ""
        let who = line["who"] as? String ?? "note"
        let tone = Tone(line["tone"])
        let made = who != "note" ? bubble(user: who == "user", text: text, detail: line["detail"] as? String ?? "")
            : tone == .plain ? note(text) : card(text, tone)
        stack.insertArrangedSubview(made, at: index)
        made.widthAnchor.constraint(equalTo: stack.widthAnchor, constant: -20).isActive = true
        return made
    }

    /// Whether the user is at the end of the conversation (or near it).
    private func atEnd() -> Bool {
        guard let doc = scroll.documentView else {
            return true
        }
        return scroll.contentView.bounds.maxY >= doc.bounds.height - 40
    }

    /// The user scrolled: near the top, the lines before the first row come in above it, and what the user was
    /// looking at stays where it was.
    private func scrolled() {
        guard !loading, first > 0, scroll.contentView.bounds.minY < 60, let doc = scroll.documentView else {
            return
        }
        loading = true
        defer { loading = false }
        let from = max(0, first - ChatPanel.batch)
        let before = doc.bounds.height, y = scroll.contentView.bounds.minY
        for (k, line) in history[from..<first].enumerated() {
            let made = row(line, at: k)
            if let key = line["key"] as? String, keyed[key]?.at == from + k {
                keyed[key] = (from + k, made)
            }
        }
        first = from
        scroll.layoutSubtreeIfNeeded()
        scroll.contentView.scroll(to: NSPoint(x: 0, y: y + doc.bounds.height - before))
        scroll.reflectScrolledClipView(scroll.contentView)
    }

    /// Words as wide as they take, up to the width the row leaves them (`room` being the rest of the row), and
    /// wrapped there; measured here, in their font, and again as the panel is resized (fit).
    private func wrapping(_ text: String, size: CGFloat, room: CGFloat) -> NSTextField {
        let t = NSTextField(wrappingLabelWithString: text)
        t.font = .systemFont(ofSize: size)
        let w = Wrap(label: t, room: room, width: t.widthAnchor.constraint(equalToConstant: 40))
        w.width.isActive = true
        w.fit(across)
        wraps.append(w)
        return t
    }

    /// The conversation is `width` wide now: the words wrap to it.
    private func fit(_ width: CGFloat) {
        guard abs(width - across) >= 1 else {
            return
        }
        across = width
        for w in wraps {
            w.fit(width)
        }
    }

    /// The room beside the words in a row: the stack's edges and, for a bubble, both avatars, the tail and the
    /// bubble's padding; for a note, its margins.
    private static let bubbleRoom = 20 + 2 * (avatar + 8) + 22
    private static let noteRoom: CGFloat = 20 + 40 + 16

    /// How things stand: small grey words on a pale pill, in the middle.
    private func note(_ text: String) -> NSView {
        let row = NSView()
        let pill = Fill(NSColor(srgbRed: 0.85, green: 0.85, blue: 0.85, alpha: 1), radius: 4)
        let words = wrapping(text, size: 11, room: ChatPanel.noteRoom)
        words.textColor = NSColor(srgbRed: 0.40, green: 0.40, blue: 0.40, alpha: 1)
        words.alignment = .center
        for v in [row, pill, words] {
            v.translatesAutoresizingMaskIntoConstraints = false
        }
        pill.addSubview(words)
        row.addSubview(pill)
        NSLayoutConstraint.activate([
            words.topAnchor.constraint(equalTo: pill.topAnchor, constant: 3),
            words.bottomAnchor.constraint(equalTo: pill.bottomAnchor, constant: -3),
            words.leadingAnchor.constraint(equalTo: pill.leadingAnchor, constant: 8),
            words.trailingAnchor.constraint(equalTo: pill.trailingAnchor, constant: -8),
            pill.topAnchor.constraint(equalTo: row.topAnchor),
            pill.bottomAnchor.constraint(equalTo: row.bottomAnchor),
            pill.centerXAnchor.constraint(equalTo: row.centerXAnchor),
            pill.widthAnchor.constraint(lessThanOrEqualTo: row.widthAnchor, constant: -40),
        ])
        return row
    }

    /// A note with a tone (how to, done, under way, went wrong): across the conversation, on a tint of its colour,
    /// its icon in that colour on the left and dark words beside it.
    private func card(_ text: String, _ tone: Tone) -> NSView {
        let box = Fill(tone.color.withAlphaComponent(0.13), radius: 9)
        let bar = Fill(tone.color, radius: 1.5)
        let icon = NSImageView()
        icon.image = Tone.icon(tone.symbol, tone.color, size: 15)
        let words = wrapping(text, size: 12.5, room: ChatPanel.cardRoom)
        words.textColor = ChatPanel.ink
        for v in [box, bar, icon, words] as [NSView] {
            v.translatesAutoresizingMaskIntoConstraints = false
        }
        for v in [bar, icon, words] as [NSView] {
            box.addSubview(v)
        }
        NSLayoutConstraint.activate([
            bar.leadingAnchor.constraint(equalTo: box.leadingAnchor, constant: 4),
            bar.topAnchor.constraint(equalTo: box.topAnchor, constant: 6),
            bar.bottomAnchor.constraint(equalTo: box.bottomAnchor, constant: -6),
            bar.widthAnchor.constraint(equalToConstant: 3),
            icon.leadingAnchor.constraint(equalTo: bar.trailingAnchor, constant: 8),
            icon.topAnchor.constraint(equalTo: words.topAnchor, constant: 0),
            icon.widthAnchor.constraint(equalToConstant: 18),
            words.leadingAnchor.constraint(equalTo: icon.trailingAnchor, constant: 7),
            words.trailingAnchor.constraint(lessThanOrEqualTo: box.trailingAnchor, constant: -10),
            words.topAnchor.constraint(equalTo: box.topAnchor, constant: 8),
            words.bottomAnchor.constraint(equalTo: box.bottomAnchor, constant: -8),
        ])
        return box
    }

    private static let cardRoom: CGFloat = 20 + 4 + 3 + 8 + 18 + 7 + 10

    /// The user's words in a blue bubble on the right, by the user's avatar; the assistant's in a white one on the
    /// left, by its own, with the model's words under them in small grey print.
    private func bubble(user: Bool, text: String, detail: String) -> NSView {
        let row = NSView()
        let face = Avatar(user: user)
        let box = Bubble(fill: user ? ChatPanel.blue : .white, right: user)
        let words = wrapping(text, size: 14, room: ChatPanel.bubbleRoom)
        words.textColor = user ? .white : ChatPanel.ink
        words.isSelectable = true
        let inner = NSStackView(views: [words])
        inner.orientation = .vertical
        inner.alignment = .leading
        inner.spacing = 3
        if !detail.isEmpty {
            let small = wrapping(detail, size: 11, room: ChatPanel.bubbleRoom)
            small.textColor = ChatPanel.faint
            inner.addArrangedSubview(small)
        }
        for v in [row, face, box, inner] {
            v.translatesAutoresizingMaskIntoConstraints = false
        }
        box.addSubview(inner)
        row.addSubview(face)
        row.addSubview(box)
        let t = Bubble.tail, a = ChatPanel.avatar
        let height = row.bottomAnchor.constraint(equalTo: box.bottomAnchor)
        height.priority = .defaultLow
        NSLayoutConstraint.activate([
            face.widthAnchor.constraint(equalToConstant: a),
            face.heightAnchor.constraint(equalToConstant: a),
            face.topAnchor.constraint(equalTo: row.topAnchor),
            box.topAnchor.constraint(equalTo: row.topAnchor),
            box.heightAnchor.constraint(greaterThanOrEqualToConstant: a + 4),
            row.bottomAnchor.constraint(greaterThanOrEqualTo: box.bottomAnchor),
            row.bottomAnchor.constraint(greaterThanOrEqualTo: face.bottomAnchor),
            height,
            inner.topAnchor.constraint(equalTo: box.topAnchor, constant: 9),
            inner.bottomAnchor.constraint(lessThanOrEqualTo: box.bottomAnchor, constant: -9),
            inner.centerYAnchor.constraint(equalTo: box.centerYAnchor).withPriority(.defaultLow),
            inner.leadingAnchor.constraint(equalTo: box.leadingAnchor, constant: user ? 11 : 11 + t),
            inner.trailingAnchor.constraint(equalTo: box.trailingAnchor, constant: user ? -(11 + t) : -11),
            box.widthAnchor.constraint(lessThanOrEqualTo: row.widthAnchor, constant: -2 * (a + 8) + t),
        ] + (user ? [
            face.trailingAnchor.constraint(equalTo: row.trailingAnchor),
            box.trailingAnchor.constraint(equalTo: face.leadingAnchor, constant: -4),
        ] : [
            face.leadingAnchor.constraint(equalTo: row.leadingAnchor),
            box.leadingAnchor.constraint(equalTo: face.trailingAnchor, constant: 4),
        ]))
        return row
    }

    /// The panel as it looks with a short made-up conversation in it, drawn into a PNG (Sample).
    static func drawSample(to path: String) throws {
        let c = ChatPanel()
        let view = c.content()
        view.appearance = NSAppearance(named: .aqua)
        view.frame = NSRect(x: 0, y: 0, width: width, height: 860)
        view.layoutSubtreeIfNeeded()
        for line: [String: Any] in [
            ["who": "note", "text": "Tap Right Command to start speaking and again to stop; Esc stops what is under way",
             "tone": "tip"],
            ["who": "note", "text": "Sign in to ChatGPT in the browser, allow it, then come back here", "tone": "wait"],
            ["who": "note", "text": "Signed in as you@example.com. The model is now ChatGPT gpt-6.2-sol; Pick a model in "
                + "the menu changes it", "tone": "ok"],
            ["who": "user", "text": "Open Google", "key": "u1"],
            ["who": "user", "text": "Open Google Chrome and go to my Gmail", "key": "u1"],
            ["who": "assistant", "text": "Press cmd+space", "detail": "I'll use Spotlight search to find and open Google Chrome."],
            ["who": "assistant", "text": "Type “gmail.com”, press enter"],
            ["who": "assistant", "text": "Gmail is open; the inbox has 152 emails."],
            ["who": "note", "text": "Done"],
            ["who": "user", "text": "Mark the first one read.", "key": "u2"],
            ["who": "user", "text": "Then move the ones", "key": "u3"],
            ["who": "user", "text": "Then move the ones from the bank into the Bills folder and tell me how many", "key": "u3"],
            ["who": "assistant", "text": "Click Move to", "detail": "Selecting the bank emails, then the Move to button."],
            ["who": "user", "text": "Then put the totals in a chart", "key": "u4"],
            ["who": "assistant", "text": "Writing what to type: 4 lines so far. What you say meanwhile I'll take once "
                + "this step is done.", "key": "p9", "detail": "import pandas as pd\nrows = pd.read_csv(\"bills.csv\")"],
            ["who": "user", "text": "In blue", "key": "u5"],
            ["who": "assistant", "text": "Wrote what to type: 12 lines.", "key": "p9",
             "detail": "plt.bar(t.index, t.values, color=\"tab:blue\")\nplt.savefig(\"bills.png\")"],
            ["who": "note", "text": "Paused"],
            ["who": "note", "text": "Sign-in failed: the browser did not come back in time", "tone": "error"],
        ] {
            c.add(line)
        }
        view.layoutSubtreeIfNeeded()
        try Picture.write(view, to: path)
    }
}

/// A label in the conversation, its width set from its words.
private struct Wrap {
    let label: NSTextField
    let room: CGFloat
    let width: NSLayoutConstraint

    func fit(_ across: CGFloat) {
        let most = max(40, across - room)
        let pad: CGFloat = 5                         // the label's own margins, and a hair for rounding
        let words = (label.stringValue as NSString).boundingRect(
            with: NSSize(width: most - pad, height: .greatestFiniteMagnitude),
            options: [.usesLineFragmentOrigin, .usesFontLeading],
            attributes: [.font: label.font ?? NSFont.systemFont(ofSize: 13)])
        let w = min(most, ceil(words.width) + pad)
        width.constant = w
        label.preferredMaxLayoutWidth = w
        label.invalidateIntrinsicContentSize()
    }
}

private extension NSLayoutConstraint {
    func withPriority(_ p: NSLayoutConstraint.Priority) -> NSLayoutConstraint {
        priority = p
        return self
    }
}

/// A plain colour, its corners rounded; drawn, so it shows in a picture of the view too.
private final class Fill: NSView {
    let colour: NSColor
    let radius: CGFloat

    init(_ colour: NSColor, radius: CGFloat = 0) {
        self.colour = colour
        self.radius = radius
        super.init(frame: .zero)
    }

    required init?(coder: NSCoder) {
        return nil
    }

    override func draw(_ dirtyRect: NSRect) {
        colour.setFill()
        NSBezierPath(roundedRect: bounds, xRadius: radius, yRadius: radius).fill()
    }
}

/// A small control on the panel, its words shown under the pointer: it takes the first click, a drag on it is not a
/// drag of the panel, and it is drawn afresh as the pointer comes onto it (over) and leaves.
private class Knob: NSView {
    var over = false {
        didSet { needsDisplay = true }
    }

    init(label: String) {
        super.init(frame: .zero)
        toolTip = label
        setAccessibilityElement(true)
        setAccessibilityLabel(label)
    }

    required init?(coder: NSCoder) {
        return nil
    }

    override var mouseDownCanMoveWindow: Bool { false }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
                                       owner: self, userInfo: nil))
    }

    override func mouseEntered(with event: NSEvent) { over = true }

    override func mouseExited(with event: NSEvent) { over = false }

    /// Of a control's two looks, the one for now: `hot` under the pointer, `idle` otherwise.
    func look<T>(_ idle: T, _ hot: T) -> T {
        over ? hot : idle
    }
}

/// The ⋯ at the panel's top left: the menu bar item's menu, for when the item does not fit a full menu bar.
private final class MenuButton: Knob {
    static let size: CGFloat = 22
    private let action: (NSView) -> Void

    init(label: String, action: @escaping (NSView) -> Void) {
        self.action = action
        super.init(label: label)
        setAccessibilityRole(.menuButton)
    }

    required init?(coder: NSCoder) {
        return nil
    }

    override func mouseDown(with event: NSEvent) {
        action(self)
    }

    override func accessibilityPerformPress() -> Bool {
        action(self)
        return true
    }

    override func draw(_ dirtyRect: NSRect) {
        let (back, dots) = look((NSColor.clear, ChatPanel.faint),
                                (NSColor(srgbRed: 0.84, green: 0.84, blue: 0.84, alpha: 1), ChatPanel.ink))
        back.setFill()
        NSBezierPath(roundedRect: bounds, xRadius: 4, yRadius: 4).fill()
        dots.setFill()
        let r: CGFloat = 1.6
        for dx in [-5.0, 0.0, 5.0] as [CGFloat] {
            NSBezierPath(ovalIn: NSRect(x: bounds.midX + dx - r, y: bounds.midY - r, width: 2 * r, height: 2 * r)).fill()
        }
    }
}

/// The panel's ×: a grey disc with a dark cross, red with a white one under the pointer, as a window's close button.
private final class CloseButton: Knob {
    static let size: CGFloat = 16
    private static let idle = (NSColor(srgbRed: 0.80, green: 0.80, blue: 0.80, alpha: 1),
                               NSColor(srgbRed: 0.36, green: 0.36, blue: 0.36, alpha: 1))  // the disc, the cross
    private static let hot = (NSColor.systemRed, NSColor.white)                             // under the pointer
    private let action: () -> Void

    init(label: String, action: @escaping () -> Void) {
        self.action = action
        super.init(label: label)
        setAccessibilityRole(.button)
    }

    required init?(coder: NSCoder) {
        return nil
    }

    override func mouseDown(with event: NSEvent) {}

    override func mouseUp(with event: NSEvent) {
        if bounds.contains(convert(event.locationInWindow, from: nil)) {
            over = false
            action()
        }
    }

    override func accessibilityPerformPress() -> Bool {
        action()
        return true
    }

    override func draw(_ dirtyRect: NSRect) {
        let (disc, mark) = look(CloseButton.idle, CloseButton.hot)
        disc.setFill()
        NSBezierPath(ovalIn: bounds.insetBy(dx: 0.5, dy: 0.5)).fill()
        let r = bounds.width * 0.19
        let cross = NSBezierPath()
        cross.move(to: NSPoint(x: bounds.midX - r, y: bounds.midY - r))
        cross.line(to: NSPoint(x: bounds.midX + r, y: bounds.midY + r))
        cross.move(to: NSPoint(x: bounds.midX - r, y: bounds.midY + r))
        cross.line(to: NSPoint(x: bounds.midX + r, y: bounds.midY - r))
        cross.lineWidth = 1.6
        cross.lineCapStyle = .round
        mark.setStroke()
        cross.stroke()
    }
}

/// The grip in the panel's bottom left corner, away from the screen's edge the panel sits by: three short slanted
/// lines, darker under the pointer, which shows the resizing arrows there. Dragging it resizes the panel, its top right
/// corner staying put; a double click on it brings back the size and place the panel opens with.
private final class Grip: Knob {
    static let size: CGFloat = 22
    private static let idle = NSColor(srgbRed: 0.62, green: 0.62, blue: 0.62, alpha: 1)
    private static let hot = NSColor(srgbRed: 0.30, green: 0.30, blue: 0.30, alpha: 1)
    private static let arrows = NSCursor.frameResize(position: .bottomLeft, directions: .all)
    private let home: () -> Void
    private var from: (mouse: NSPoint, frame: NSRect)?   // where the pointer and the panel were as the drag began

    override var over: Bool {
        didSet { (over || from != nil ? Grip.arrows : NSCursor.arrow).set() }
    }

    init(label: String, home: @escaping () -> Void) {
        self.home = home
        super.init(label: label)
    }

    required init?(coder: NSCoder) {
        return nil
    }

    override func resetCursorRects() {
        addCursorRect(bounds, cursor: Grip.arrows)
    }

    override func mouseDown(with event: NSEvent) {
        from = nil
        if event.clickCount == 2 {
            home()
        } else if let window {
            from = (NSEvent.mouseLocation, window.frame)
        }
    }

    override func mouseDragged(with event: NSEvent) {
        guard let window, let from else {
            return
        }
        let p = NSEvent.mouseLocation
        let w = min(max(from.frame.width - (p.x - from.mouse.x), window.minSize.width), window.maxSize.width)
        let h = min(max(from.frame.height - (p.y - from.mouse.y), window.minSize.height), window.maxSize.height)
        window.setFrame(NSRect(x: from.frame.maxX - w, y: from.frame.maxY - h, width: w, height: h), display: true)
    }

    override func mouseUp(with event: NSEvent) {
        from = nil
    }

    override func draw(_ dirtyRect: NSRect) {
        let lines = NSBezierPath()
        for k: CGFloat in [6, 10, 14] {
            lines.move(to: NSPoint(x: 5, y: 5 + k))
            lines.line(to: NSPoint(x: 5 + k, y: 5))
        }
        lines.lineWidth = 1.4
        lines.lineCapStyle = .round
        look(Grip.idle, Grip.hot).setStroke()
        lines.stroke()
    }
}

/// A chat bubble with its little tail pointing at the avatar, level with the avatar's middle.
private final class Bubble: NSView {
    static let tail: CGFloat = 6
    let fill: NSColor
    let right: Bool

    init(fill: NSColor, right: Bool) {
        self.fill = fill
        self.right = right
        super.init(frame: .zero)
    }

    required init?(coder: NSCoder) {
        return nil
    }

    override var isFlipped: Bool { true }

    override func draw(_ dirtyRect: NSRect) {
        let t = Bubble.tail, mid = ChatPanel.avatar / 2
        let body = NSRect(x: right ? 0 : t, y: 0, width: bounds.width - t, height: bounds.height)
        let tip = NSBezierPath()
        let edge = right ? body.maxX : body.minX, point = right ? bounds.maxX : bounds.minX
        tip.move(to: NSPoint(x: edge, y: mid - 5))
        tip.line(to: NSPoint(x: point, y: mid))
        tip.line(to: NSPoint(x: edge, y: mid + 5))
        tip.close()
        fill.setFill()
        NSBezierPath(roundedRect: body, xRadius: 5, yRadius: 5).fill()
        tip.fill()
    }
}

/// Who is speaking: the user (a person, on blue grey) or the assistant (AnywhereComputer's mark, on near black).
private final class Avatar: NSView {
    let user: Bool

    init(user: Bool) {
        self.user = user
        super.init(frame: .zero)
    }

    required init?(coder: NSCoder) {
        return nil
    }

    override func draw(_ dirtyRect: NSRect) {
        (user ? NSColor(srgbRed: 0.44, green: 0.57, blue: 0.74, alpha: 1)
              : NSColor(srgbRed: 0.19, green: 0.19, blue: 0.21, alpha: 1)).setFill()
        NSBezierPath(roundedRect: bounds, xRadius: 5, yRadius: 5).fill()
        let config = NSImage.SymbolConfiguration(pointSize: 15, weight: .medium)
            .applying(.init(paletteColors: [.white]))
        guard let face = user ? NSImage(systemSymbolName: "person.fill", accessibilityDescription: nil)?
            .withSymbolConfiguration(config) : Mark.tinted(Mark.image(height: 13), .white) else {
            return
        }
        let s = face.size
        face.draw(in: NSRect(x: (bounds.width - s.width) / 2, y: (bounds.height - s.height) / 2, width: s.width,
                             height: s.height))
    }
}

/// A document view whose y grows downwards, so the conversation reads from the top.
private final class FlippedView: NSView {
    var resized: ((CGFloat) -> Void)?

    override var isFlipped: Bool { true }

    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        resized?(newSize.width)
    }
}
#endif
