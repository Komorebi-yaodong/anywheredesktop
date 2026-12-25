#if os(macOS)
import CoreGraphics
import Foundation
import AnywhereComputerCore

/// The user's hand. Between actions any mouse move, click, scroll or key press the agent did not post is the
/// user's, and the agent's /user answers; Esc is counted apart for /esc (Hand.escaped: one press, or two within
/// half a second; the core decides what they stop). A key held down counts once. Mouse events are watched with
/// no permission; keys need Input Monitoring.
final class Watch {
    static let escape: Int64 = 0x35
    static let moved = 3.0                    // points the pointer may be from where the last action left it
    static let every = 0.03                   // a moving pointer counts at most this often
    private let agent: Agent
    private let input: Input
    private var taps: [CFMachPort] = []
    private var lastMove = 0.0
    private(set) var keys = false             // whether key presses are watched (Input Monitoring is allowed)
    var menuBar: MenuBar?                     // its trigger key starts and stops the listening; Esc stops it
    var chat: ChatPanel?                      // the hand on the conversation panel is not on the agent's work

    init(agent: Agent, input: Input) {
        self.agent = agent
        self.input = input
    }

    private static func mask(_ types: [CGEventType]) -> CGEventMask {
        types.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << CGEventMask($1.rawValue)) }
    }

    /// Start watching, on the main run loop.
    func start() {
        let me = Unmanaged.passUnretained(self).toOpaque()
        let callback: CGEventTapCallBack = { _, type, event, refcon in
            if let refcon {
                Unmanaged<Watch>.fromOpaque(refcon).takeUnretainedValue().saw(type, event)
            }
            return Unmanaged.passUnretained(event)
        }
        let mouse = Watch.mask([.mouseMoved, .leftMouseDown, .rightMouseDown, .otherMouseDown, .leftMouseDragged,
                                .rightMouseDragged, .scrollWheel])
        let keyboard = Watch.mask([.keyDown, .flagsChanged])
        for (mask, isKeys) in [(mouse, false), (keyboard, true)] {
            guard let tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap,
                                              options: .listenOnly, eventsOfInterest: mask, callback: callback,
                                              userInfo: me) else {
                continue
            }
            let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
            CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
            CGEvent.tapEnable(tap: tap, enable: true)
            taps.append(tap)
            if isKeys {
                keys = true
                agent.hand.hearing()
            }
        }
    }

    private func saw(_ type: CGEventType, _ event: CGEvent) {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            for tap in taps {
                CGEvent.tapEnable(tap: tap, enable: true)
            }
            return
        }
        if event.getIntegerValueField(.eventSourceUserData) == Input.mark {
            return                                          // the agent's own
        }
        let now = monotonic()
        if type == .keyDown || type == .flagsChanged, let trigger = menuBar?.trigger, trigger.saw(type, event) {
            return                                          // the key that starts and stops the listening
        }
        if type == .flagsChanged {
            return                                          // a modifier alone changes nothing on the screen
        }
        if type != .keyDown, chat?.contains(event.location) == true {
            chat?.handBack()                                // the user's pointer on the panel: it is theirs again
            return                                          // moving, scrolling or resizing the conversation
        }
        if type == .keyDown {
            if event.getIntegerValueField(.keyboardEventAutorepeat) != 0 {
                return
            }
            let code = event.getIntegerValueField(.keyboardEventKeycode)
            if let keys = chat?.shortcut, keys.pressed(code: code, flags: event.flags) {
                return                                      // showing or hiding the conversation (HotKey)
            }
            if code == Watch.escape {
                agent.hand.escaped(at: now)
                menuBar?.escaped()
                return
            }
            agent.hand.moved(press: true)
            return
        }
        if type == .mouseMoved {
            let p = event.location, left = input.placed
            if now - lastMove < Watch.every || (abs(p.x - left.x) <= Watch.moved && abs(p.y - left.y) <= Watch.moved) {
                return
            }
            lastMove = now
        }
        agent.hand.moved(press: type != .mouseMoved)
    }
}
#endif
