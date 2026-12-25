import Foundation

/// The permissions the agent asks the user for when it starts: those still missing, the microphone's only when the user
/// is to be heard. AnywhereComputer started typing only (anywhere-computer --no-mic) starts its agent with ANYWHERE_COMPUTER_NO_MIC=1, and none is asked
/// for then, as the core asks for none (the core's lacks, in crates/desktop/src/agent.rs).
public enum Needed {
    /// The variable the core starts the agent with when the session is typed only.
    public static let typedOnly = "ANYWHERE_COMPUTER_NO_MIC"

    /// Whether the user is to be heard, by the environment the agent was started with.
    public static func heard(_ environment: [String: String]) -> Bool {
        environment[typedOnly] != "1"
    }

    /// Of the permissions missing (Permissions' keys), those the agent asks the user for.
    public static func asked(missing: [String], heard: Bool) -> [String] {
        missing.filter { heard || $0 != "microphone" }
    }
}
