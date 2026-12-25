#if os(macOS)
/// A value set on one thread and read on another once a semaphore says it is set.
final class Box<T>: @unchecked Sendable {
    var value: T

    init(_ value: T) {
        self.value = value
    }
}
#endif
