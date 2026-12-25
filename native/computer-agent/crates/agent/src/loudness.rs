//! How loud the user is, piece by piece (each about 0.1 s of the microphone's 16-bit samples), for AnywhereComputer's mark to show
//! them being heard: the same scale as the Mac's Loudness.swift. The microphone also picks up what the computer plays; the
//! host, which takes that out before it listens, says when it is the user who speaks (heed).

use std::sync::Mutex;

const QUIET: f64 = -50.0;                           // dB of full scale
const LOUD: f64 = -12.0;

/// The latest piece's loudness, from 0 (quieter than QUIET) to 1 (as loud as LOUD or more).
#[derive(Default)]
pub struct Loudness {
    level: Mutex<f64>,
    silent: Mutex<bool>,             // the host says the user is not speaking
    told: Mutex<Option<Box<dyn Fn(f64) + Send + Sync>>>,
}

impl Loudness {
    /// A piece of 16-bit little-endian samples heard, the microphone's the first of every `channels` (duplex.rs puts
    /// what the computer plays beside it).
    pub fn put(&self, piece: &[u8], channels: usize) {
        let squares: Vec<f64> =
            piece.chunks_exact(2 * channels).map(|b| (i16::from_le_bytes([b[0], b[1]]) as f64).powi(2)).collect();
        if squares.is_empty() {
            return;
        }
        let rms = (squares.iter().sum::<f64>() / squares.len() as f64).sqrt();
        let db = 20.0 * (rms.max(1.0) / 32768.0).log10();
        let level = if *self.silent.lock().unwrap() { 0.0 } else { ((db - QUIET) / (LOUD - QUIET)).clamp(0.0, 1.0) };
        *self.level.lock().unwrap() = level;
        if let Some(tell) = self.told.lock().unwrap().as_ref() {
            tell(level);
        }
    }

    pub fn now(&self) -> f64 {
        *self.level.lock().unwrap()
    }

    /// Whether the user is speaking, from a host that can tell; one that never says leaves every sound to count.
    pub fn heed(&self, speaking: bool) {
        *self.silent.lock().unwrap() = !speaking;
    }

    /// No more pieces come: nothing is heard, and the next host may be one that does not say.
    pub fn end(&self) {
        *self.level.lock().unwrap() = 0.0;
        self.heed(true);
    }

    /// Have `tell` called with each piece's loudness, on the thread that puts it: the mark sleeps while nothing is
    /// said, and a voice wakes it.
    pub fn heard(&self, tell: Box<dyn Fn(f64) + Send + Sync>) {
        *self.told.lock().unwrap() = Some(tell);
    }
}
