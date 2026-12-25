//! The microphone and what the computer plays meanwhile, side by side (GET /mic?played=1), for whoever hears the
//! user to take the one out of the other (crates/voice's echo). Two sound cards, or one card's two halves, never run
//! at quite the same rate and start at different moments; here both go on the microphone's clock: as many samples of
//! the one as of the other, what was played always a little ahead of its echo.

use crate::desktop::Desktop;
use crate::wire::Error;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const RATE: usize = 16000;
/// How long the microphone is held back, in samples (80 ms): what was played has to stand before its echo, however
/// much later its recording comes. Short of that, the echo cannot be taken out at all.
pub const HOLD: usize = 1280;
/// How much of what was played stays waiting (40 ms), for a piece of it that comes late.
pub const CUSHION: usize = 640;
/// How long the queue is watched to learn how much usually waits in it, and over how long that is averaged (10 s).
const WATCH: f64 = 10.0 * RATE as f64;
/// How far from the usual it may stand, on average, with nothing done about it (6 ms): pieces do not come evenly.
const EASE: f64 = 96.0;
/// What was played is read quicker or slower by a part in this many for each sample past EASE: clocks 100 ppm apart
/// are followed at 9 ms from the usual.
const FOLLOW: f64 = 32.0 * RATE as f64;
/// How far past the usual the queue may stand all through a second before the oldest is let go at once (60 ms): one
/// of the recordings has lost a piece.
const LOST: usize = 960;
/// What waits when the microphone does not come (2 s): the oldest goes past it.
const MOST: usize = 2 * RATE;
/// Before a recording that ended is started again; twice as long each time it ends at once, up to LATEST.
const AGAIN: Duration = Duration::from_secs(1);
const LATEST: Duration = Duration::from_secs(30);

/// A recording made whole. While nothing plays some systems hand over nothing at all, and what then comes would stand
/// where the silence was; each piece carries the time its first sample was recorded at, so the silence between two is
/// put back as long as it was. Times are in seconds, on any clock that only goes forward.
#[derive(Default)]
pub struct Whole {
    next: Option<f64>,          // when the next sample is due
}

impl Whole {
    /// A gap shorter than this is the clock's own unsteadiness.
    const GAP: f64 = 0.01;
    /// Silence is handed over this much behind the clock, for a piece still on its way.
    const BEHIND: f64 = 0.05;

    /// A piece recorded from the time `at` on, the silence before it first.
    pub fn piece(&mut self, at: f64, piece: &[u8]) -> Vec<u8> {
        let gap = self.next.map_or(0.0, |next| at - next);
        let silent = if gap > Whole::GAP { (gap * RATE as f64).round() as usize } else { 0 };
        self.next = Some(at + (piece.len() / 2) as f64 / RATE as f64);
        let mut out = vec![0; 2 * silent];
        out.extend_from_slice(piece);
        out
    }

    /// The silence up to `now` (a little less), when no piece has come.
    pub fn silence(&mut self, now: f64) -> Vec<u8> {
        let next = *self.next.get_or_insert(now);
        let n = ((now - Whole::BEHIND - next) * RATE as f64).round().max(0.0) as usize;
        self.next = Some(next + n as f64 / RATE as f64);
        vec![0; 2 * n]
    }
}

/// What the computer plays, from the thread that records it to the one that sends the microphone.
#[derive(Default)]
struct Lane {
    state: Mutex<(VecDeque<i16>, bool)>,            // the samples waiting, and whether nobody wants more
}

impl Lane {
    /// A piece as recorded; whether more is wanted.
    fn put(&self, piece: &[u8]) -> bool {
        let mut s = self.state.lock().unwrap();
        s.0.extend(samples(piece));
        let over = s.0.len().saturating_sub(MOST);
        s.0.drain(..over);
        !s.1
    }

    fn close(&self) {
        self.state.lock().unwrap().1 = true;
    }

    fn closed(&self) -> bool {
        self.state.lock().unwrap().1
    }
}

/// Whole 16-bit little-endian samples.
fn samples(piece: &[u8]) -> impl Iterator<Item = i16> + '_ {
    piece.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]))
}

/// Puts the two side by side, a piece of the microphone at a time.
struct Pair {
    heard: VecDeque<i16>,       // the microphone held back
    dry: bool,                  // what was played ran out (or has not begun): it waits until CUSHION is there again
    at: f64,                    // where between two samples it is read
    pace: f64,                  // how much quicker than the microphone, a part of 1
    level: f64,                 // how much of it stays waiting, averaged
    usual: f64,                 // the same as learned at first
    watched: f64,               // samples since it began
    least: (usize, usize),      // the least that waited in this second, and its samples so far
}

impl Pair {
    fn new() -> Pair {
        Pair { heard: VecDeque::from(vec![0; HOLD]), dry: true, at: 0.0, pace: 0.0, level: 0.0, usual: 0.0,
               watched: 0.0, least: (MOST, 0) }
    }

    /// As many samples as `mic` has, left the microphone and right what was played, silence where there is none.
    fn join(&mut self, mic: &[u8], played: &mut VecDeque<i16>) -> Vec<u8> {
        self.heard.extend(samples(mic));
        let n = mic.len() / 2;
        let far = self.take(n, played);
        let mut out = Vec::with_capacity(4 * n);
        for (near, far) in self.heard.drain(..n).zip(far) {
            out.extend(near.to_le_bytes());
            out.extend(far.to_le_bytes());
        }
        out
    }

    /// The next `n` samples of what was played, on the microphone's clock.
    fn take(&mut self, n: usize, played: &mut VecDeque<i16>) -> Vec<i16> {
        if self.dry {
            if played.len() < n + CUSHION {
                return vec![0; n];
            }
            played.drain(..played.len() - n - CUSHION);
            *self = Pair { heard: std::mem::take(&mut self.heard), dry: false, ..Pair::new() };
        }
        let step = 1.0 + self.pace;
        let next = self.at + n as f64 * step;
        if played.len() < next as usize + 3 {
            self.dry = true;
            let mut rest: Vec<i16> = played.drain(..).take(n).collect();
            rest.resize(n, 0);
            return rest;
        }
        let x = &played.make_contiguous()[..next as usize + 3];
        let out = if next == n as f64 { x[..n].to_vec() } else {
            (0..n).map(|i| between(x, self.at + i as f64 * step)).collect()
        };
        played.drain(..next as usize);
        self.at = next.fract();
        self.watch(n, played);
        out
    }

    /// Whether the two keep together: slowly apart, one is read at another pace; far apart at once, a piece was lost.
    fn watch(&mut self, n: usize, played: &mut VecDeque<i16>) {
        let waiting = played.len();
        self.watched += n as f64;
        self.level += (waiting as f64 - self.level) * n as f64 / self.watched.min(WATCH);
        if self.watched <= WATCH {
            self.usual = self.level;
        }
        let off = self.level - self.usual;
        self.pace = if off.abs() > EASE { ((off - off.signum() * EASE) / FOLLOW).clamp(-0.001, 0.001) } else { 0.0 };
        self.least = (self.least.0.min(waiting), self.least.1 + n);
        if self.least.1 >= RATE {
            let known = self.watched > WATCH;
            let over = self.least.0 as f64 - if known { self.usual } else { CUSHION as f64 };
            if over > LOST as f64 {
                played.drain(..over as usize);
                (self.level, self.watched) = (self.usual, if known { self.watched } else { 0.0 });
            }
            self.least = (MOST, 0);
        }
    }
}

/// `x` between its samples: the cubic through the two on either side.
fn between(x: &[i16], at: f64) -> i16 {
    let (k, t) = (at as usize, at.fract());
    let [a, b, c, d] = [k.saturating_sub(1), k, k + 1, k + 2].map(|k| x[k] as f64);
    let v = b + 0.5 * t * (c - a + t * (2.0 * a - 5.0 * b + 4.0 * c - d + t * (3.0 * (b - c) + d - a)));
    v.round().clamp(-32768.0, 32767.0) as i16
}

/// Both as 16 kHz stereo 16-bit little-endian samples, left the microphone and right what the computer plays, in the
/// microphone's pieces, until `take` answers false. A recording of what plays that ends (another output became the
/// default, say) is started again; until it is there, the right is silence.
pub fn stream(desktop: &Arc<dyn Desktop>, take: &mut dyn FnMut(&[u8]) -> bool) -> Result<(), Error> {
    let lane = Arc::new(Lane::default());
    let (d, l) = (desktop.clone(), lane.clone());
    std::thread::spawn(move || {
        let mut wait = AGAIN;
        while !l.closed() {
            let began = Instant::now();
            let _ = d.playing(&mut |piece| l.put(piece));
            wait = if began.elapsed() > LATEST { AGAIN } else { wait };
            if !l.closed() {
                std::thread::sleep(wait);
            }
            wait = (2 * wait).min(LATEST);
        }
    });
    let mut pair = Pair::new();
    let done = desktop.microphone(&mut |mic| {
        let both = pair.join(mic, &mut lane.state.lock().unwrap().0);
        take(&both)
    });
    lane.close();
    done
}
