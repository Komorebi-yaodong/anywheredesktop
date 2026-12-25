#if os(macOS)
import ApplicationServices
import AVFoundation
import CoreGraphics
import Foundation
import IOKit.hid
import AnywhereComputerCore

/// The four permissions the agent works under, each granted to the app that runs it (Terminal, when started from
/// Terminal) in System Settings > Privacy & Security. What each is for, so a missing one is named with its use.
public enum Permissions {
    public static let uses: [(key: String, name: String, use: String)] = [
        ("screen", "Screen Recording", "to see the screen"),
        ("accessibility", "Accessibility", "to click, type and read the focused window"),
        ("input", "Input Monitoring", "to notice the user's own typing and Esc"),
        ("microphone", "Microphone", "to hear the user"),
    ]

    static func screenAllowed() -> Bool {
        CGPreflightScreenCaptureAccess()
    }

    public static func state() -> [String: Bool] {
        ["screen": CGPreflightScreenCaptureAccess(),
         "accessibility": AXIsProcessTrusted(),
         "input": IOHIDCheckAccess(kIOHIDRequestTypeListenEvent) == kIOHIDAccessTypeGranted,
         "microphone": AVCaptureDevice.authorizationStatus(for: .audio) == .authorized]
    }

    public static func missing(_ s: [String: Bool]) -> [String] {
        uses.filter { s[$0.key] != true }.map(\.key)
    }

    /// The names System Settings gives these permissions, in the user's language.
    public static func names(_ keys: [String]) -> [String] {
        uses.filter { keys.contains($0.key) }.map { Lang.tr($0.name) }
    }

    /// Ask for these (keys of `uses`): the system shows its prompts (or System Settings) for them.
    public static func request(_ keys: [String]) {
        if keys.contains("screen") {
            _ = CGRequestScreenCaptureAccess()
        }
        if keys.contains("accessibility") {
            _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue(): true] as CFDictionary)
        }
        if keys.contains("input") {
            _ = IOHIDRequestAccess(kIOHIDRequestTypeListenEvent)
        }
        if keys.contains("microphone") {
            AVCaptureDevice.requestAccess(for: .audio) { _ in }
        }
    }

    /// Print each permission and whether it is granted; true when all are. It asks for none: what waits for them looks
    /// again and again.
    @discardableResult
    public static func report() -> Bool {
        let s = state()
        for u in uses {
            print("\(s[u.key] == true ? "✓" : "✗") \(Lang.tr(u.name)): \(Lang.tr(u.use))")
        }
        let gaps = missing(s)
        if !gaps.isEmpty {
            print(Lang.tr("Missing: grant them in System Settings > Privacy & Security, then start anywhere-computer-agent again."))
        }
        return gaps.isEmpty
    }
}
#endif
