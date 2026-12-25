import Foundation

/// Which of the apps installed a name means: people and models say "Chrome" for Google Chrome, or the first half of a
/// name written without spaces. The Linux agent goes by the same rule (crates/agent's app_name.rs), held to the same
/// cases.
public enum AppName: Equatable {
    case one(Int)                                // its place among the apps given
    case several([Int])                          // it fits these alike
    case none

    /// `said` against the names each app goes by (its file's, the one the Mac shows): one said whole decides; else
    /// the apps that have all its words, or, written without spaces, the whole of it, in a name of theirs.
    public static func pick(_ said: String, among apps: [[String]]) -> AppName {
        let name = plain(said)
        guard !name.isEmpty else {
            return .none
        }
        let named = apps.map { $0.map(plain) }
        if let whole = named.firstIndex(where: { $0.contains(name) }) {
            return .one(whole)
        }
        let words = Set(name.split(separator: " "))
        let fits = named.indices.filter { i in
            named[i].contains { full in
                words.isSubset(of: full.split(separator: " "))
                    || (name.count >= 2 && !name.allSatisfy(\.isASCII) && full.contains(name))
            }
        }
        return fits.count == 1 ? .one(fits[0]) : fits.isEmpty ? .none : .several(fits)
    }

    private static func plain(_ name: String) -> String {
        let n = name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return n.hasSuffix(".app") ? String(n.dropLast(4)) : n
    }
}
