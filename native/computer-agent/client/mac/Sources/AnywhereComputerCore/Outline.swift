import Foundation

/// A piece of an SVG path's outline.
public enum Stroke: Equatable {
    case move(CGPoint)
    case line(CGPoint)
    case curve(CGPoint, CGPoint, CGPoint)    // two control points, then where it ends
    case close

    public static func == (a: Stroke, b: Stroke) -> Bool {     // by hand: CGPoint is not Equatable here
        let same = { (p: CGPoint, q: CGPoint) in p.x == q.x && p.y == q.y }
        switch (a, b) {
        case let (.move(p), .move(q)), let (.line(p), .line(q)):
            return same(p, q)
        case let (.curve(p1, p2, p3), .curve(q1, q2, q3)):
            return same(p1, q1) && same(p2, q2) && same(p3, q3)
        case (.close, .close):
            return true
        default:
            return false
        }
    }
}

/// An SVG path's outline (its d attribute) in absolute commands: M, L, C and Z, the ones AnywhereComputer's mark is drawn
/// with; numbers after a command's own go on with it (after M, as L). Anything else ends the outline there.
public func outline(_ d: String) -> [Stroke] {
    var out: [Stroke] = []
    var numbers: [CGFloat] = []
    var command: Character = " "
    var word = ""
    func flush() {
        if let v = Double(word) {
            numbers.append(CGFloat(v))
        }
        word = ""
    }
    func take() -> Bool {                     // the numbers so far make the command's pieces; false: an unknown one
        let need = ["M": 2, "L": 2, "C": 6][command] ?? 0
        if command == "Z" {
            out.append(.close)
        } else if need == 0 {
            return numbers.isEmpty && command == " "
        }
        var i = 0
        while need > 0 && i + need <= numbers.count {
            let p = (0..<need / 2).map { CGPoint(x: numbers[i + 2 * $0], y: numbers[i + 2 * $0 + 1]) }
            out.append(command == "C" ? .curve(p[0], p[1], p[2]) : command == "M" && i == 0 ? .move(p[0]) : .line(p[0]))
            i += need
        }
        numbers = []
        return true
    }
    for c in d {
        if c.isLetter && c != "e" && c != "E" {
            flush()
            guard take() else {
                return out
            }
            command = c
        } else if c == "-" && !word.isEmpty && !word.hasSuffix("e") && !word.hasSuffix("E") {
            flush()
            word = "-"
        } else if c.isWhitespace || c == "," {
            flush()
        } else {
            word.append(c)
        }
    }
    flush()
    _ = take()
    return out
}
