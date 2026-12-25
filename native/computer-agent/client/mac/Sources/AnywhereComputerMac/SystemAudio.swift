#if os(macOS)
import AVFoundation
import CoreMedia
import Foundation
import AnywhereComputerCore
import ScreenCaptureKit

/// What the computer plays: every app's sound mixed, before the volume and the speakers, through ScreenCaptureKit.
/// The Screen Recording permission the pictures need covers it (macOS 13 or later), and the agent's own sounds are
/// left out. Handed over as the microphone is, 16 kHz mono 16-bit little-endian samples as they are played, until the
/// taker says stop. One of these records once.
final class SystemAudio: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    private static let quiet = 0.05                 // seconds without a piece before silence is put in
    private let queue = DispatchQueue(label: "anywhere-computer.playing", qos: .userInteractive)
    private let pieces = Pieces()
    private let lock = NSLock()
    private var whole = Whole()
    private var ended: Error?
    private var sound: Resampled?                   // on `queue` only

    func stream(_ take: ([UInt8]) -> Bool) throws {
        let begun = DispatchSemaphore(value: 0)
        let made = Box<Result<SCStream, Error>>(.failure(AgentError.unable("what the computer plays did not begin")))
        Task {
            do {
                made.value = .success(try await start())
            } catch {
                made.value = .failure(error)
            }
            begun.signal()
        }
        begun.wait()
        let recording = try made.value.get()
        defer { Task { try? await recording.stopCapture() } }
        while true {
            let piece = pieces.take(timeout: SystemAudio.quiet) ?? lock.withLock { whole.silence(now: SystemAudio.now) }
            if let ended = lock.withLock({ ended }) {
                throw ended
            }
            if !take(piece) {
                return
            }
        }
    }

    /// Seconds on the host clock, the one the pieces' times are on.
    private static var now: Double {
        CMClockGetTime(CMClockGetHostTimeClock()).seconds
    }

    private func start() async throws -> SCStream {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        guard let display = content.displays.first else {
            throw AgentError.unable("no display to record the sound with")
        }
        let config = SCStreamConfiguration()
        config.capturesAudio = true
        config.excludesCurrentProcessAudio = true
        config.sampleRate = 16000
        config.channelCount = 1
        config.width = 2                            // a picture has to come too: the smallest, once a second, unread
        config.height = 2
        config.minimumFrameInterval = CMTime(value: 1, timescale: 1)
        let filter = SCContentFilter(display: display, excludingApplications: [], exceptingWindows: [])
        let s = SCStream(filter: filter, configuration: config, delegate: self)
        try s.addStreamOutput(self, type: .audio, sampleHandlerQueue: queue)
        try s.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
        try await s.startCapture()
        return s
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
                of type: SCStreamOutputType) {
        guard type == .audio, sampleBuffer.isValid,
              var kind = sampleBuffer.formatDescription?.audioStreamBasicDescription,
              let format = AVAudioFormat(streamDescription: &kind) else {
            return
        }
        if sound?.from != format {
            sound = Resampled(from: format)
        }
        let at = sampleBuffer.presentationTimeStamp.seconds
        try? sampleBuffer.withAudioBufferList { list, _ in
            guard let buffer = AVAudioPCMBuffer(pcmFormat: format, bufferListNoCopy: list.unsafePointer),
                  let bytes = sound?.bytes(buffer) else {
                return
            }
            pieces.put(lock.withLock { whole.piece(at: at, bytes) })
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        lock.withLock { ended = error }
    }
}
#endif
