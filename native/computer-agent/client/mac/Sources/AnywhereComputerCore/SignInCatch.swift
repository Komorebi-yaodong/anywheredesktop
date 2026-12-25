import Foundation

/// The browser's answer to a sign-in the core started (POST /signin {"url", "port", "path"}): the page opens in the
/// user's browser on this machine and its answer comes back to a listener here, on 127.0.0.1:port, wherever the core
/// runs; it goes on to the core through the inbox as {"kind": "signin", "query": {...}}. One sign-in at a time; the
/// listener is open until the answer comes or `wait` seconds have gone by, so the port is free again after.
final class SignInCatch {
    static let wait = 600.0
    static let page = "<!doctype html><meta charset=utf-8><title>AnywhereComputer</title>"
        + "<p style='font:16px -apple-system,sans-serif;margin:3em'>"
        + Lang.tr("AnywhereComputer has the sign-in; you can close this page.") + "</p>"
    private let lock = NSLock()
    private var server: HTTPServer?
    private var round = 0

    /// Listen for the answer on `port` at `path`, in place of a sign-in still waiting.
    func listen(port: UInt16, path: String, inbox: Inbox) throws {
        lock.lock()
        defer { lock.unlock() }
        server?.stop()
        server = nil
        round += 1
        let mine = round
        let s = HTTPServer(port: port, token: "") { [weak self] req in
            guard req.method == "GET", req.path == path else {
                return .json(["ok": false, "error": "not found"], status: 404)
            }
            inbox.post(["kind": "signin", "query": req.query])
            self?.end(mine, after: 0.5)                  // its page goes out first
            return .bytes(contentType: "text/html; charset=utf-8", Array(SignInCatch.page.utf8))
        }
        try s.listen()
        s.start()
        server = s
        end(mine, after: SignInCatch.wait)
    }

    /// Close sign-in `n`'s listener after `after` seconds, if it is still the one open.
    private func end(_ n: Int, after: Double) {
        DispatchQueue.global().asyncAfter(deadline: .now() + after) { [weak self] in
            guard let self else {
                return
            }
            lock.lock()
            defer { lock.unlock() }
            if round == n {
                server?.stop()
                server = nil
            }
        }
    }
}
