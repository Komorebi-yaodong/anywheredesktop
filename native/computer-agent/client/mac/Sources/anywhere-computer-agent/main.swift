// anywhere-computer-agent: the Mac's hands and eyes for the AnywhereComputer core, a small HTTP server on the loopback address.
//
//     anywhere-computer-agent [--port 28765] [--token-file PATH | --token T | --no-token] [--fake] [--check]
//                   [--draw-chat FILE] [--apps]
//
// --check prints which permissions are missing and exits (1 when any is). --apps prints the apps the agent names to
// the recognizer (a JSON list, in the user's language) and exits. --draw-chat draws what the agent shows into PNGs
// (the conversation panel with a made-up conversation into FILE, and beside it the menu's status card, the mark, the
// menu bar and the overlay: Sample) and exits, to see how they look. --fake serves a stand-in desktop
// (AnywhereComputerCore.FakeDesktop), the only one a Linux build has. The token guards the port: any program on the Mac could
// otherwise move the mouse through it. Without --token, a token is read from the token file, made there (mode 600)
// the first time. Started with ANYWHERE_COMPUTER_PARENT=<pid> in its environment (anywhere-computer start does), it ends when that
// process does.
import Foundation
import AnywhereComputerCore
#if os(macOS)
import AnywhereComputerMac
#endif

func fail(_ why: String) -> Never {
    FileHandle.standardError.write(Data((why + "\n").utf8))
    exit(2)
}

var port: UInt16 = 28765                  // the core's AGENT_PORT (crates/base/src/places.rs)
var token: String?
var tokenFile = (ProcessInfo.processInfo.environment["XDG_CONFIG_HOME"].flatMap { $0.isEmpty ? nil : $0 }
                 ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".config").path)
    + "/anywhere-computer/agent.token"                // where the core looks for it (agent_token in crates/base/src/places.rs)
var fake = false
var check = false
var drawChat: String?
var apps = false
var shortcuts = false
var args = CommandLine.arguments.dropFirst().makeIterator()
while let a = args.next() {
    switch a {
    case "--port":
        guard let v = args.next(), let p = UInt16(v) else { fail("--port needs a number") }
        port = p
    case "--token":
        guard let v = args.next(), !v.isEmpty else { fail("--token needs a value") }
        token = v
    case "--no-token":
        token = ""
    case "--token-file":
        guard let v = args.next() else { fail("--token-file needs a path") }
        tokenFile = v
    case "--fake":
        fake = true
    case "--check":
        check = true
    case "--shortcuts":                     // the user's own shortcuts as /health tells them (UserShortcuts.told)
        shortcuts = true
    case "--apps":
        apps = true
    case "--draw-chat":
        guard let v = args.next() else { fail("--draw-chat needs a file") }
        drawChat = v
    case "-h", "--help":
        print("anywhere-computer-agent [--port 28765] [--token-file PATH | --token T | --no-token] [--fake] [--check] "
              + "[--draw-chat FILE] [--apps]")
        exit(0)
    default:
        fail("unknown argument \(a)")
    }
}

/// The token from the file, or a new one written there that only this user can read.
func readOrMakeToken(_ path: String) -> String {
    if let t = try? String(contentsOfFile: path, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines),
       !t.isEmpty {
        return t
    }
    var bytes = [UInt8](repeating: 0, count: 24)
    for i in bytes.indices {
        bytes[i] = UInt8.random(in: 0...255)
    }
    let t = bytes.map { String(format: "%02x", $0) }.joined()
    let url = URL(fileURLWithPath: path)
    try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true,
                                             attributes: [.posixPermissions: 0o700])
    guard FileManager.default.createFile(atPath: path, contents: Data((t + "\n").utf8),
                                         attributes: [.posixPermissions: 0o600]) else {
        fail("cannot write the token to \(path)")
    }
    return t
}

#if os(macOS)
if check {
    exit(Permissions.report() ? 0 : 1)
}
if shortcuts {
    let told = (try? JSONSerialization.data(withJSONObject: MacDesktop.shortcutsTold())) ?? Data("[]".utf8)
    print(String(decoding: told, as: UTF8.self))
    exit(0)
}
if apps {
    let names = (try? JSONSerialization.data(withJSONObject: MacDesktop.dock())) ?? Data("[]".utf8)
    print(String(decoding: names, as: UTF8.self))
    exit(0)
}
if let drawChat {
    do {
        try Sample.draw(to: drawChat)
        exit(0)
    } catch {
        fail("cannot draw the pictures: \(error)")
    }
}
#else
if check || drawChat != nil || apps {
    fail("--check, --draw-chat and --apps are for a Mac")
}
if !fake {
    fail("this build has no Mac desktop: run it with --fake")
}
#endif

let secret = token ?? readOrMakeToken(tokenFile)
let desktop: Desktop
#if os(macOS)
desktop = fake ? FakeDesktop() as Desktop : MacDesktop()
#else
desktop = FakeDesktop()
#endif
let agent = Agent(desktop: desktop)
let server = HTTPServer(port: port, token: secret, handler: agent.handle)
do {
    let got = try server.listen()
    print("anywhere-computer-agent \(Agent.version) on 127.0.0.1:\(got)\(fake ? " (fake desktop)" : "")"
          + (secret.isEmpty ? ", no token" : token == nil ? ", token in \(tokenFile)" : ""))
    fflush(stdout)
} catch {
    fail("\(error) (another port: --port N, and the same port in the core's --computer URL)")
}
#if os(macOS)
/// Started by anywhere-computer start: gone with it, however it ends (the core names itself in ANYWHERE_COMPUTER_PARENT).
let parentWatch: DispatchSourceProcess? = ProcessInfo.processInfo.environment["ANYWHERE_COMPUTER_PARENT"]
    .flatMap { pid_t($0) }.flatMap { parent in
        guard parent > 1 else { return nil }
        let source = DispatchSource.makeProcessSource(identifier: parent, eventMask: .exit, queue: .global())
        source.setEventHandler { exit(0) }
        source.resume()
        if getppid() != parent {                    // gone before the watch began
            exit(0)
        }
        return source
    }
if let mac = desktop as? MacDesktop {
    mac.run(agent: agent, server: server)    // AppKit's loop on the main thread: overlay, Esc, the user's hand
}
#endif
server.serveForever()
