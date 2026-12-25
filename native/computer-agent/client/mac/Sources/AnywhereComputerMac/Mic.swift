#if os(macOS)
import AVFoundation
import Foundation
import AnywhereComputerCore

/// The microphone as the recognizer wants it: 16 kHz mono 16-bit little-endian samples, handed over in 0.1 s
/// pieces as they are recorded, until the taker says stop. The hardware's own format is converted on the way. How
/// loud each piece is goes to Loudness.shared, for the menu bar.
final class Mic {
    static let piece = 3200                         // bytes in 0.1 s
    private let lock = NSLock()
    private var busy = false

    func stream(_ take: ([UInt8]) -> Bool) throws {
        lock.lock()
        guard !busy else {
            lock.unlock()
            throw AgentError.unable("the microphone is already being streamed")
        }
        busy = true
        lock.unlock()
        defer {
            lock.lock()
            busy = false
            lock.unlock()
        }
        let engine = AVAudioEngine()
        let input = engine.inputNode
        let hardware = input.outputFormat(forBus: 0)
        guard hardware.sampleRate > 0, let sound = Resampled(from: hardware) else {
            throw AgentError.unable("no microphone to record from (is Microphone allowed?)")
        }
        let pieces = Pieces()
        input.installTap(onBus: 0, bufferSize: AVAudioFrameCount(hardware.sampleRate / 10), format: hardware) { buf, _ in
            if let bytes = sound.bytes(buf) {
                pieces.put(bytes)
            }
        }
        engine.prepare()
        try engine.start()
        defer {
            input.removeTap(onBus: 0)
            engine.stop()
        }
        var pending: [UInt8] = []
        while let bytes = pieces.take(timeout: 2) {
            pending += bytes
            while pending.count >= Mic.piece {
                let piece = Array(pending[0..<Mic.piece])
                Loudness.shared.put(piece)
                if !take(piece) {
                    return
                }
                pending.removeFirst(Mic.piece)
            }
        }
        throw AgentError.unable("the microphone stopped sending sound")
    }
}

/// Sound of any format as 16 kHz mono 16-bit little-endian samples, a buffer at a time.
final class Resampled {
    let from: AVAudioFormat
    private let want: AVAudioFormat
    private let converter: AVAudioConverter

    init?(from: AVAudioFormat) {
        guard let want = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true),
              let converter = AVAudioConverter(from: from, to: want) else {
            return nil
        }
        (self.from, self.want, self.converter) = (from, want, converter)
    }

    func bytes(_ buf: AVAudioPCMBuffer) -> [UInt8]? {
        let room = AVAudioFrameCount(Double(buf.frameLength) * want.sampleRate / from.sampleRate) + 32
        guard let out = AVAudioPCMBuffer(pcmFormat: want, frameCapacity: room) else {
            return nil
        }
        var given = false
        var error: NSError?
        _ = converter.convert(to: out, error: &error) { _, status in
            if given {
                status.pointee = .noDataNow
                return nil
            }
            given = true
            status.pointee = .haveData
            return buf
        }
        guard error == nil, let samples = out.int16ChannelData else {
            return nil
        }
        return [UInt8](UnsafeRawBufferPointer(start: samples[0], count: Int(out.frameLength) * 2))
    }
}

/// Recorded pieces between the audio thread and the one sending them.
final class Pieces: @unchecked Sendable {
    private let cond = NSCondition()
    private var queue: [[UInt8]] = []

    func put(_ p: [UInt8]) {
        cond.lock()
        queue.append(p)
        cond.signal()
        cond.unlock()
    }

    func take(timeout: Double) -> [UInt8]? {
        let deadline = Date(timeIntervalSinceNow: timeout)
        cond.lock()
        defer { cond.unlock() }
        while queue.isEmpty {
            if !cond.wait(until: deadline) {
                return nil
            }
        }
        return queue.removeFirst()
    }
}
#endif
