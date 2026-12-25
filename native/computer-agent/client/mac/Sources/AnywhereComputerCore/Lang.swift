import Foundation

/// The user's language and the agent's own lines in it. The code is written in English; every line in another
/// language is in the core's languages file (crates/languages.json), under that language and keyed by its
/// English, and the core names the file in ANYWHERE_COMPUTER_TEXTS when it starts the agent (without one the agent speaks English). The language is
/// ANYWHERE_COMPUTER_LANG (the core's, which it starts the agent with) when the file has it, else English. The core's lines (its
/// status, the conversation, the models in the menu) come already in the user's language; only the agent's own are put
/// through here.
public struct Lang {
    public static let source = "en"                    // the language the code is written in, the file's keys
    public static let shared = Lang(file: ProcessInfo.processInfo.environment["ANYWHERE_COMPUTER_TEXTS"] ?? "")
    public static let code = shared.pick(ProcessInfo.processInfo.environment["ANYWHERE_COMPUTER_LANG"] ?? "")

    private struct Language: Decodable {             // a language's part of the file: the agent reads its lines
        var lines: [String: String]?
    }

    public let languages: Set<String>
    private let lines: [String: [String: String]]      // language -> English line -> the line in that language

    /// The languages file at `path`: English alone when there is none there.
    public init(file path: String) {
        let file = FileManager.default.contents(atPath: path)
            .flatMap { try? JSONDecoder().decode([String: Language].self, from: $0) } ?? [:]
        languages = Set([Lang.source] + file.keys)
        lines = file.mapValues { $0.lines ?? [:] }
    }

    /// The language of the first setting that names one the file has ("zh" of "zh-Hans-CN" or "zh_CN.UTF-8").
    public func pick(_ settings: String...) -> String {
        settings.lazy.map { String($0.lowercased().split(whereSeparator: { "_.-@".contains($0) }).first ?? "") }
            .first { languages.contains($0) } ?? Lang.source
    }

    /// A line in the language `code` names, its {names} filled in.
    public func tr(in code: String, _ line: String, _ values: [String: String] = [:]) -> String {
        var out = lines[code]?[line] ?? line
        for (name, value) in values {
            out = out.replacingOccurrences(of: "{\(name)}", with: value)
        }
        return out
    }

    /// A line in the user's language, its {names} filled in.
    public static func tr(_ line: String, _ values: [String: String] = [:]) -> String {
        shared.tr(in: code, line, values)
    }
}
