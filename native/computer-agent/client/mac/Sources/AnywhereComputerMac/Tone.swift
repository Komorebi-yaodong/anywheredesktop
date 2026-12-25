#if os(macOS)
import AppKit
import AnywhereComputerCore

/// How a note reads, as the core tags it (protocol.TONES): how to do something, done, under way, went wrong; plain
/// for how things stand. Each has its colour and its icon, the same in the menu and in the conversation.
enum Tone: String {
    case tip, ok, wait, error, plain = ""

    init(_ s: Any?) {
        self = Tone(rawValue: s as? String ?? "") ?? .plain
    }

    var color: NSColor {
        switch self {
        case .tip: .systemBlue
        case .ok: .systemGreen
        case .wait: .systemOrange
        case .error: .systemRed
        case .plain: .secondaryLabelColor
        }
    }

    var symbol: String {
        switch self {
        case .tip: "lightbulb.fill"
        case .ok: "checkmark.circle.fill"
        case .wait: "hourglass"
        case .error: "exclamationmark.triangle.fill"
        case .plain: "info.circle"
        }
    }

    /// An SF Symbol in `color`, `size` points; a filled circle or triangle with its mark in white on it.
    static func icon(_ name: String, _ color: NSColor, size: CGFloat = 14) -> NSImage? {
        let filled = name.hasSuffix("circle.fill") || name.hasSuffix("triangle.fill")
        let config = NSImage.SymbolConfiguration(pointSize: size, weight: .medium)
            .applying(NSImage.SymbolConfiguration(paletteColors: filled ? [.white, color] : [color]))
        return NSImage(systemSymbolName: name, accessibilityDescription: nil)?.withSymbolConfiguration(config)
    }
}

/// Lines at the top of a menu that say how things stand: each an icon in its colour and words beside it, drawn as a
/// view (a menu item's own title comes out grey when it does nothing, and does not wrap).
enum MenuCard {
    static let width: CGFloat = 330

    struct Row {
        var symbol: String
        var color: NSColor
        var text: String
        var bold = false
        var small = false
    }

    static func item(_ rows: [Row]) -> NSMenuItem {
        let stack = NSStackView()
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 7
        stack.edgeInsets = NSEdgeInsets(top: 6, left: 14, bottom: 6, right: 14)
        stack.translatesAutoresizingMaskIntoConstraints = false
        for r in rows {
            let icon = NSImageView()
            icon.image = Tone.icon(r.symbol, r.color, size: r.small ? 12 : 14)
            icon.translatesAutoresizingMaskIntoConstraints = false
            icon.setContentHuggingPriority(.required, for: .horizontal)
            let words = NSTextField(wrappingLabelWithString: r.text)
            words.font = r.bold ? .systemFont(ofSize: 13, weight: .semibold) : .systemFont(ofSize: r.small ? 11.5 : 12.5)
            words.textColor = r.small ? .secondaryLabelColor : .labelColor
            words.preferredMaxLayoutWidth = width - 28 - 26
            words.translatesAutoresizingMaskIntoConstraints = false
            let line = NSStackView(views: [icon, words])
            line.orientation = .horizontal
            line.alignment = .top
            line.spacing = 8
            NSLayoutConstraint.activate([
                icon.widthAnchor.constraint(equalToConstant: 18),
                words.widthAnchor.constraint(equalToConstant: width - 28 - 26),
            ])
            stack.addArrangedSubview(line)
        }
        let box = NSView()
        box.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: box.topAnchor),
            stack.leadingAnchor.constraint(equalTo: box.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: box.trailingAnchor),
            stack.bottomAnchor.constraint(equalTo: box.bottomAnchor),
            box.widthAnchor.constraint(equalToConstant: width),
        ])
        box.frame = NSRect(x: 0, y: 0, width: width, height: box.fittingSize.height)
        let item = NSMenuItem()
        item.view = box
        return item
    }

    /// The card with made-up rows in it, drawn into a PNG on the menu's light grey (anywhere-computer-agent --draw-chat draws
    /// it beside the conversation panel).
    static func drawSample(to path: String) throws {
        let rows = [
            Row(symbol: "cpu", color: .systemGreen, text: Lang.tr("Model: {name}", ["name": "ChatGPT gpt-6.2-sol"]),
                bold: true),
            Row(symbol: "person.crop.circle.badge.checkmark", color: .systemGreen,
                text: Lang.tr("Signed in to ChatGPT as {email}", ["email": "you@example.com"])),
            Row(symbol: Tone.ok.symbol, color: Tone.ok.color, text: Lang.tr(
                "Signed in as {email}. The model is now {name}; Pick a model in the menu changes it",
                ["email": "you@example.com", "name": "ChatGPT gpt-6.2-sol"]), small: true),
            Row(symbol: "hourglass", color: .systemOrange, text: Lang.tr("Waiting for you to sign in in the browser…")),
        ]
        guard let view = item(rows).view else {
            throw CocoaError(.fileWriteUnknown)
        }
        let back = NSView(frame: view.frame.insetBy(dx: 0, dy: -8).offsetBy(dx: 0, dy: 8))
        back.wantsLayer = true
        back.layer?.backgroundColor = NSColor(srgbRed: 0.93, green: 0.93, blue: 0.93, alpha: 1).cgColor
        back.appearance = NSAppearance(named: .aqua)
        view.setFrameOrigin(NSPoint(x: 0, y: 8))
        back.addSubview(view)
        try Picture.write(back, to: path)
    }
}
#endif
