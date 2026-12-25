#if os(macOS)
import AppKit
import AnywhereComputerCore

/// The model providers in the menu bar's menu, drawn from what the core says about them (POST /show {"providers"}):
/// the model in use on top, then each kind of provider (a sign-in, an API with a key, a server of one's own, another
/// API) with its providers, and for each "Use this" (signing in first where it needs that) and its settings. What the user picks or types goes
/// to the core through the agent's inbox; a secret typed here goes there once and is never shown again (the core says
/// only whether one is set). The core alone knows which providers there are and what each needs.
final class ModelMenu: NSObject {
    private let inbox: Inbox
    private var status: [String: Any] = [:]

    init(inbox: Inbox) {
        self.inbox = inbox
    }

    /// What the core says now; on the main thread.
    func update(_ s: [String: Any]) {
        status = s
    }

    /// The first line about the model: the one in use, or that no core has said.
    var line: String {
        let name = status["name"] as? String ?? ""
        return name.isEmpty ? Lang.tr("Model: the core is not connected yet") : Lang.tr("Model: {name}", ["name": name])
    }

    /// The model's part of the menu, put in `menu`: a card with the model in use, the ChatGPT account and the last
    /// word on what happened, each in its colour; then picking a model, and the ways to connect one.
    func add(to menu: NSMenu) {
        let use = status["use"] as? String ?? ""
        let account = status["account"] as? [String: Any] ?? [:]
        let signedIn = account["signed_in"] as? Bool == true
        let waiting = account["waiting"] as? Bool == true
        var rows = [MenuCard.Row(symbol: "cpu", color: use.isEmpty ? .systemOrange : .systemGreen, text: line, bold: true)]
        if signedIn {
            let email = account["email"] as? String ?? ""
            rows.append(MenuCard.Row(symbol: "person.crop.circle.badge.checkmark", color: .systemGreen,
                                     text: Lang.tr("Signed in to ChatGPT as {email}", ["email": email])))
        } else if waiting {
            rows.append(MenuCard.Row(symbol: "hourglass", color: .systemOrange,
                                     text: Lang.tr("Waiting for you to sign in in the browser…")))
        }
        if let note = status["note"] as? String, !note.isEmpty {
            let tone = Tone(status["tone"])
            rows.append(MenuCard.Row(symbol: tone.symbol, color: tone.color, text: note, small: true))
        }
        menu.addItem(MenuCard.item(rows))
        guard let groups = status["groups"] as? [[String: Any]] else {
            return
        }
        menu.addItem(pickMenu())
        let more = NSMenuItem(title: Lang.tr("Connect a model"), action: nil, keyEquivalent: "")
        more.image = Tone.icon("powerplug", .systemBlue)
        let sub = NSMenu()
        for g in groups {
            sub.addItem(NSMenuItem.sectionHeader(title: g["title"] as? String ?? ""))
            for b in g["providers"] as? [[String: Any]] ?? [] {
                let id = b["id"] as? String ?? ""
                let detail = b["detail"] as? String ?? ""
                let title = b["title"] as? String ?? id
                let item = NSMenuItem(title: detail.isEmpty ? title : Lang.tr("{title} ({detail})",
                                                                              ["title": title, "detail": detail]),
                                      action: nil, keyEquivalent: "")
                item.state = id == use ? .on : .off
                let ready = b["ready"] as? Bool == true
                item.image = Tone.icon(ready ? "checkmark.circle.fill" : "circle", ready ? .systemGreen : .tertiaryLabelColor,
                                       size: 12)
                item.submenu = providerMenu(b)
                sub.addItem(item)
            }
        }
        more.submenu = sub
        menu.addItem(more)
    }

    /// Pick a model: those the core lists (the provider in use, then the ChatGPT plan's once signed in), each under
    /// its provider, the one in use ticked; picking one uses it from the next request on.
    private func pickMenu() -> NSMenuItem {
        let pick = NSMenuItem(title: Lang.tr("Pick a model"), action: nil, keyEquivalent: "")
        pick.image = Tone.icon("square.stack.3d.up.fill", .systemBlue)
        let sub = NSMenu()
        let models = status["models"] as? [[String: Any]] ?? []
        var under = ""
        for m in models {
            let provider = m["provider"] as? String ?? ""
            if provider != under {
                sub.addItem(NSMenuItem.sectionHeader(title: m["title"] as? String ?? provider))
                under = provider
            }
            let name = m["model"] as? String ?? ""
            let i = item(name, #selector(pickModel(_:)), ["provider": provider, "model": name])
            i.state = m["on"] as? Bool == true ? .on : .off
            sub.addItem(i)
        }
        if models.isEmpty {
            let none = NSMenuItem(title: Lang.tr("Sign in or add an API key first; the models show here"), action: nil,
                                  keyEquivalent: "")
            none.isEnabled = false
            sub.addItem(none)
        }
        pick.submenu = sub
        return pick
    }

    @objc private func pickModel(_ sender: NSMenuItem) {
        let w = what(sender)
        inbox.post(["kind": "use", "provider": w["provider"] as? String ?? "",
                    "set": ["model": w["model"] as? String ?? ""]])
    }

    /// One provider's submenu: use it (named as its sign-in while it needs one), and each of its settings.
    private func providerMenu(_ b: [String: Any]) -> NSMenu {
        let m = NSMenu()
        let id = b["id"] as? String ?? ""
        let login = (b["needs"] as? [String] ?? []).contains("login") ? b["login"] as? String : nil
        m.addItem(item(login ?? Lang.tr("Use this"), #selector(useIt(_:)), ["provider": b]))
        m.addItem(.separator())
        for f in b["fields"] as? [[String: Any]] ?? [] {
            let title = f["title"] as? String ?? ""
            if let choices = f["choices"] as? [String], !choices.isEmpty {
                let pick = NSMenuItem(title: title, action: nil, keyEquivalent: "")
                let list = NSMenu()
                for c in choices {
                    let i = item(c, #selector(choose(_:)), ["provider": id, "name": f["name"] as? String ?? "", "value": c])
                    i.state = c == f["value"] as? String ? .on : .off
                    list.addItem(i)
                }
                pick.submenu = list
                m.addItem(pick)
            } else if f["secret"] as? Bool == true {
                m.addItem(item(Lang.tr(f["set"] as? Bool == true ? "{field} (set)…" : "{field} (not set)…", ["field": title]),
                               #selector(edit(_:)),
                               ["provider": id, "field": f]))
            } else {
                let value = f["value"] as? String ?? ""
                m.addItem(item(Lang.tr("{field}: {value}…", ["field": title, "value": value.isEmpty ? Lang.tr("not set") : value]),
                               #selector(edit(_:)),
                               ["provider": id, "field": f]))
            }
        }
        return m
    }

    private func item(_ title: String, _ action: Selector, _ what: [String: Any]) -> NSMenuItem {
        let i = NSMenuItem(title: title, action: action, keyEquivalent: "")
        i.target = self
        i.representedObject = what
        return i
    }

    private func what(_ sender: NSMenuItem) -> [String: Any] {
        sender.representedObject as? [String: Any] ?? [:]
    }

    /// Use this provider: what it still needs is asked for first (a sign-in before anything else).
    @objc private func useIt(_ sender: NSMenuItem) {
        let b = what(sender)["provider"] as? [String: Any] ?? [:]
        let id = b["id"] as? String ?? ""
        let fields = b["fields"] as? [[String: Any]] ?? []
        if (b["needs"] as? [String] ?? []).contains("login") {
            inbox.post(["kind": "login", "provider": id])
            return
        }
        var given: [String: String] = [:]
        for f in fields where f["missing"] as? Bool == true {
            guard let v = ask(b["title"] as? String ?? id, f), !v.isEmpty else {
                return
            }
            given[f["name"] as? String ?? ""] = v
        }
        inbox.post(["kind": "use", "provider": id, "set": given])
    }

    @objc private func choose(_ sender: NSMenuItem) {
        let w = what(sender)
        inbox.post(["kind": "set", "provider": w["provider"] as? String ?? "",
                    "set": [w["name"] as? String ?? "": w["value"] as? String ?? ""]])
    }

    @objc private func edit(_ sender: NSMenuItem) {
        let w = what(sender)
        let id = w["provider"] as? String ?? ""
        let f = w["field"] as? [String: Any] ?? [:]
        let providers = (status["groups"] as? [[String: Any]] ?? []).flatMap { $0["providers"] as? [[String: Any]] ?? [] }
        let title = providers.first { $0["id"] as? String == id }?["title"] as? String ?? id
        guard let v = ask(title, f) else {
            return
        }
        inbox.post(["kind": "set", "provider": id, "set": [f["name"] as? String ?? "": v]])
    }

    /// A small box asking for one setting: a secret in a field that hides it, a list as a pop-up, else plain text
    /// with what is there now. nil when the user cancels.
    private func ask(_ provider: String, _ f: [String: Any]) -> String? {
        NSApp.activate(ignoringOtherApps: true)            // the box comes to the front, over the user's app
        let alert = NSAlert()
        alert.messageText = provider + Lang.tr(": ") + (f["title"] as? String ?? "")
        alert.addButton(withTitle: Lang.tr("OK"))
        alert.addButton(withTitle: Lang.tr("Cancel"))
        let frame = NSRect(x: 0, y: 0, width: 320, height: 24)
        if let choices = f["choices"] as? [String], !choices.isEmpty {
            let pop = NSPopUpButton(frame: frame, pullsDown: false)
            pop.addItems(withTitles: choices)
            if let now = f["value"] as? String, choices.contains(now) {
                pop.selectItem(withTitle: now)
            }
            alert.accessoryView = pop
            return alert.runModal() == .alertFirstButtonReturn ? pop.titleOfSelectedItem : nil
        }
        let secret = f["secret"] as? Bool == true
        let input = secret ? NSSecureTextField(frame: frame) : NSTextField(frame: frame)
        if secret {
            alert.informativeText = Lang.tr("Kept on this computer only, readable by you alone.")
            input.placeholderString = f["set"] as? Bool == true ? Lang.tr("Already set; a new one replaces it") : ""
        } else {
            input.stringValue = f["value"] as? String ?? ""
        }
        alert.accessoryView = input
        alert.window.initialFirstResponder = input
        guard alert.runModal() == .alertFirstButtonReturn else {
            return nil
        }
        let v = input.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        return secret && v.isEmpty ? nil : v
    }
}
#endif
