//! What the computer plays, through WASAPI's loopback of the default output: every program's sound mixed, before the
//! speakers, Windows converting it to 16 kHz mono 16-bit samples. It needs no permission. Loopback hands over nothing
//! while nothing plays; the time each packet was recorded at puts the silence back.

use crate::duplex::Whole;
use crate::wire::{unable, Error};
use std::time::{Duration, Instant};
use windows::Win32::Media::Audio::*;
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_ALL, COINIT_MULTITHREADED};
use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};

const LOOK: Duration = Duration::from_millis(10);           // how often packets are asked for
const DEFAULT: Duration = Duration::from_secs(1);           // how often the default output is looked up

fn failed<T>(what: &str, e: windows::core::Error) -> Result<T, Error> {
    unable(format!("what the computer plays: {what}: {e}"))
}

/// Seconds on the performance counter, the clock the packets' times are on.
fn now() -> f64 {
    let (mut count, mut rate) = (0i64, 1i64);
    unsafe {
        let _ = QueryPerformanceCounter(&mut count);
        let _ = QueryPerformanceFrequency(&mut rate);
    }
    count as f64 / rate as f64
}

/// The output programs play to unless they choose another, and its id.
unsafe fn output(devices: &IMMDeviceEnumerator) -> Result<(IMMDevice, Vec<u16>), Error> {
    let device = devices.GetDefaultAudioEndpoint(eRender, eConsole).or_else(|e| failed("no output is set up", e))?;
    let id = device.GetId().or_else(|e| failed("no id", e))?;
    let name = id.as_wide().to_vec();
    CoTaskMemFree(Some(id.0 as *const _));
    Ok((device, name))
}

/// The samples as they are played until `take` answers false; ends too once another output has become the default.
pub fn stream(take: &mut dyn FnMut(&[u8]) -> bool) -> Result<(), Error> {
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let devices: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
            .or_else(|e| failed("no device list", e))?;
        let (device, name) = output(&devices)?;
        let client: IAudioClient = device.Activate(CLSCTX_ALL, None).or_else(|e| failed("cannot open it", e))?;
        let format = WAVEFORMATEX { wFormatTag: WAVE_FORMAT_PCM as u16, nChannels: 1, nSamplesPerSec: 16000,
                                    nAvgBytesPerSec: 32000, nBlockAlign: 2, wBitsPerSample: 16, cbSize: 0 };
        client.Initialize(AUDCLNT_SHAREMODE_SHARED,
                          AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
                              | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
                          10_000_000, 0, &format, None).or_else(|e| failed("16 kHz is refused", e))?;
        let capture: IAudioCaptureClient = client.GetService().or_else(|e| failed("no capture", e))?;
        client.Start().or_else(|e| failed("cannot start", e))?;
        let mut whole = Whole::default();
        let mut looked = Instant::now();
        loop {
            std::thread::sleep(LOOK);
            let mut held = Vec::new();
            loop {
                let n = capture.GetNextPacketSize().or_else(|e| failed("lost", e))?;
                if n == 0 {
                    break;
                }
                let mut data = std::ptr::null_mut();
                let (mut frames, mut flags, mut at) = (0u32, 0u32, 0u64);
                capture.GetBuffer(&mut data, &mut frames, &mut flags, None, Some(&mut at))
                    .or_else(|e| failed("lost", e))?;
                let bytes = frames as usize * 2;
                let unsure = flags & AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR.0 as u32 != 0;
                let at = if unsure { now() } else { at as f64 / 1e7 };
                if flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0 || data.is_null() {
                    held.extend(whole.piece(at, &vec![0; bytes]));
                } else {
                    held.extend(whole.piece(at, std::slice::from_raw_parts(data, bytes)));
                }
                let _ = capture.ReleaseBuffer(frames);
            }
            if held.is_empty() {
                held = whole.silence(now());
            }
            let moved = looked.elapsed() >= DEFAULT && {
                looked = Instant::now();
                output(&devices).map_or(true, |(_, other)| other != name)
            };
            if moved || !take(&held) {
                let _ = client.Stop();
                return Ok(());
            }
        }
    }
}
