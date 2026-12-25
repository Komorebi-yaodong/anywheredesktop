//! The default microphone through WASAPI in shared mode, Windows converting it to 16 kHz mono 16-bit samples.

use crate::wire::{unable, Error};
use std::time::Duration;
use windows::Win32::Media::Audio::*;
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_ALL, COINIT_MULTITHREADED};

const PIECE: usize = 3200;          // 0.1 s

fn failed<T>(what: &str, e: windows::core::Error) -> Result<T, Error> {
    unable(format!("the microphone: {what}: {e}"))
}

/// The microphone programs record from unless they choose another.
fn default() -> Result<IMMDevice, Error> {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let devices: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
            .or_else(|e| failed("no device list", e))?;
        devices.GetDefaultAudioEndpoint(eCapture, eConsole).or_else(|e| failed("none is set up", e))
    }
}

/// Whether there is one: many a desktop computer has none.
pub fn there() -> bool {
    default().is_ok()
}

/// The samples in about 0.1 s pieces until `take` answers false.
pub fn stream(take: &mut dyn FnMut(&[u8]) -> bool) -> Result<(), Error> {
    let device = default()?;
    unsafe {
        let client: IAudioClient = device.Activate(CLSCTX_ALL, None).or_else(|e| failed("cannot open it", e))?;
        let format = WAVEFORMATEX { wFormatTag: WAVE_FORMAT_PCM as u16, nChannels: 1, nSamplesPerSec: 16000,
                                    nAvgBytesPerSec: 32000, nBlockAlign: 2, wBitsPerSample: 16, cbSize: 0 };
        client.Initialize(AUDCLNT_SHAREMODE_SHARED,
                          AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
                          10_000_000, 0, &format, None).or_else(|e| failed("16 kHz is refused", e))?;
        let capture: IAudioCaptureClient = client.GetService().or_else(|e| failed("no capture", e))?;
        client.Start().or_else(|e| failed("cannot start", e))?;
        let mut held: Vec<u8> = Vec::with_capacity(PIECE * 4);
        loop {
            std::thread::sleep(Duration::from_millis(20));
            loop {
                let n = capture.GetNextPacketSize().or_else(|e| failed("lost", e))?;
                if n == 0 {
                    break;
                }
                let mut data = std::ptr::null_mut();
                let mut frames = 0u32;
                let mut flags = 0u32;
                capture.GetBuffer(&mut data, &mut frames, &mut flags, None, None).or_else(|e| failed("lost", e))?;
                let bytes = frames as usize * 2;
                if flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0 || data.is_null() {
                    held.resize(held.len() + bytes, 0);
                } else {
                    held.extend_from_slice(std::slice::from_raw_parts(data, bytes));
                }
                let _ = capture.ReleaseBuffer(frames);
            }
            while held.len() >= PIECE {
                let piece: Vec<u8> = held.drain(..PIECE).collect();
                if !take(&piece) {
                    let _ = client.Stop();
                    return Ok(());
                }
            }
        }
    }
}
