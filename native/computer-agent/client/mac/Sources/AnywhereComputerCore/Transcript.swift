import Foundation

/// The user's words as the conversation shows them: one stretch of talk in one line, rewritten as more words come,
/// however many pieces the recognizer cut it into (each piece comes with a key of its own, its words so far again
/// with each word more it hears). Anything else in the conversation (the assistant's reply, how things stand) ends
/// the stretch: the user's words after it go in a new line, and the words of a piece that the lines above already
/// show stay there, the new line taking only the rest.
public struct Transcript {
    /// What comes off the start of the rest of a piece: spaces and the punctuation it was cut at.
    static let edges = CharacterSet.whitespaces.union(.punctuationCharacters)
    private var heard: [String: String] = [:]     // each piece's words heard so far, by key
    private var before: [String: String] = [:]    // ...and those of them shown in lines above the last
    private var pieces: [(key: String, words: String)] = []    // the last line's, while it is the user's

    public init() {}

    /// Something other than the user's words came in the conversation: the stretch of talk is over.
    public mutating func broken() {
        pieces = []
    }

    /// A piece's words so far (`key` empty: a piece that comes once): the text of the line they go in, and whether
    /// that is the last line, rewritten, or a new one under it; nil when there is nothing new to show.
    public mutating func hear(_ text: String, key: String) -> (text: String, last: Bool)? {
        let at = key.isEmpty ? nil : pieces.firstIndex { $0.key == key }
        if !key.isEmpty {
            if at == nil, let said = heard[key] {
                before[key] = said
            }
            heard[key] = text
        }
        let earlier = key.isEmpty ? "" : before[key] ?? ""
        let words = earlier.isEmpty || !text.hasPrefix(earlier) ? text
            : String(text.dropFirst(earlier.count).drop { $0.unicodeScalars.allSatisfy(Transcript.edges.contains) })
        guard !words.isEmpty else {
            return nil
        }
        let last = !pieces.isEmpty
        if let at {
            pieces[at].words = words
        } else {
            pieces.append((key, words))
        }
        return (Transcript.joined(pieces.map(\.words)), last)
    }

    /// Pieces of talk one after the other: a space between two, none where the end of one or the start of the next
    /// is Chinese, Japanese or Korean (their own punctuation included).
    public static func joined(_ parts: [String]) -> String {
        parts.filter { !$0.isEmpty }.reduce("") { out, p in
            out.isEmpty ? p : out + (wide(out.last) || wide(p.first) ? "" : " ") + p
        }
    }

    /// Whether a character is Chinese, Japanese or Korean, a full-width form, or their punctuation.
    static func wide(_ c: Character?) -> Bool {
        guard let v = c?.unicodeScalars.first?.value else {
            return false
        }
        return [0x1100...0x11FF, 0x2E80...0x9FFF, 0xAC00...0xD7AF, 0xF900...0xFAFF, 0xFE30...0xFE4F,
                0xFF00...0xFFEF, 0x20000...0x3FFFF].contains { $0.contains(v) }
    }
}
