//! How AnywhereComputer's mark stands and moves while the user is heard: the same poses as the Mac's Pose.swift from the same
//! numbers, step for step. mark.rs draws them.

/// How the mark stands at a moment: where its eyes look (-1 to 1 each way, up negative), how high it has hopped (0 to 1)
/// and how far its eyes are shut (0 to 1).
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Pose {
    pub look_x: f64,
    pub look_y: f64,
    pub up: f64,
    pub blink: f64,
}

impl Pose {
    /// The pose in steps of about a third of a pixel at an icon's size: two the same at this look the same, so the icon
    /// is not drawn again for them.
    pub fn drawn(&self) -> Pose {
        let r = |v: f64, steps: f64| (v * steps).round() / steps;
        Pose { look_x: r(self.look_x, 8.0), look_y: r(self.look_y, 8.0), up: r(self.up, 12.0), blink: r(self.blink, 4.0) }
    }
}

/// The mark coming to life while the user is heard: quiet, it looks about and blinks now and then, less often once it
/// has been quiet a while; speaking, it hops again and again, the higher the louder (loudness.rs), looking up. Not
/// heard, it rests looking ahead. step() says how it stands and rest() when to ask next: FPS times a second while it
/// moves, not before its next glance or blink while it is still (a voice comes sooner: Loudness::heard).
pub struct Mascot {
    /// No hops, glances or blinks (the user asked for less motion): it only looks up while the user speaks.
    pub still: bool,
    pose: Pose,
    aim: (f64, f64),
    next_glance: f64,
    next_blink: f64,
    blink_from: f64,
    hop_from: f64,
    hop_high: f64,
    spoke_at: f64,                                  // when a voice was last heard, or hearing began
    seed: u64,
}

pub const FPS: f64 = 20.0;
pub const SPEAKING: f64 = 0.25;                     // loudness (0 to 1) from which the user is taken to speak
const GLANCES: [(f64, f64); 6] = [(0.0, 0.0), (-1.0, 0.0), (1.0, 0.0), (-0.7, -0.6), (0.7, -0.6), (0.0, 0.6)];
const GLANCE_EVERY: (f64, f64) = (1.2, 3.2);        // seconds between one glance and the next, at least and at most
const BLINK_EVERY: (f64, f64) = (2.5, 5.5);
const BLINK_FOR: f64 = 0.16;
const HOP_FOR: f64 = 0.4;                           // seconds a hop takes, up and down
const LOWEST: f64 = 0.4;                            // how high a hop is for the quietest voice (0 to 1)
const CALM_AFTER: f64 = 20.0;                       // quiet this many seconds, it glances and blinks
const CALM: f64 = 4.0;                              // this many times less often

impl Mascot {
    /// The same seed makes the same moves.
    pub fn new(seed: u64) -> Mascot {
        Mascot { still: false, pose: Pose::default(), aim: (0.0, 0.0), next_glance: -1.0, next_blink: -1.0,
                 blink_from: f64::NEG_INFINITY, hop_from: f64::NEG_INFINITY, hop_high: 0.0, spoke_at: 0.0, seed }
    }

    /// A number from `range.0` to `range.1`, the same ones for the same seed.
    fn draw(&mut self, range: (f64, f64)) -> f64 {
        self.seed = self.seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        range.0 + (range.1 - range.0) * (self.seed >> 11) as f64 / (1u64 << 53) as f64
    }

    /// When the next glance or blink comes, `every` seconds after `t` or, long quiet, later.
    fn next(&mut self, every: (f64, f64), t: f64) -> f64 {
        t + self.draw(every) * if t - self.spoke_at > CALM_AFTER { CALM } else { 1.0 }
    }

    /// The pose at `t` seconds, the user heard or not, the voice as loud as `loudness`.
    pub fn step(&mut self, t: f64, hears: bool, loudness: f64) -> Pose {
        if !hears {
            self.pose = Pose::default();
            self.next_glance = -1.0;
            self.hop_from = f64::NEG_INFINITY;
            self.blink_from = f64::NEG_INFINITY;
            return self.pose;
        }
        let speaks = loudness >= SPEAKING;
        if self.next_glance < 0.0 {                 // just started hearing: the first glance and blink to come
            self.spoke_at = t;
            self.next_glance = self.next(GLANCE_EVERY, t);
            self.next_blink = self.next(BLINK_EVERY, t);
            self.aim = (0.0, 0.0);
        }
        if speaks {
            if t - self.spoke_at > CALM_AFTER {     // lively again at once
                self.next_glance = t + self.draw(GLANCE_EVERY);
                self.next_blink = t + self.draw(BLINK_EVERY);
            }
            self.spoke_at = t;
            self.aim = (0.0, -0.6);                 // looking up as it hops
            self.next_glance = self.next_glance.max(t + 0.6);   // and a while after, before it looks about again
        } else if self.still {
            self.aim = (0.0, 0.0);
        } else if t >= self.next_glance {
            let choices: Vec<(f64, f64)> = GLANCES.into_iter().filter(|g| *g != self.aim).collect();
            let k = self.draw((0.0, choices.len() as f64)) as usize;
            self.aim = choices[k.min(choices.len() - 1)];
            self.next_glance = self.next(GLANCE_EVERY, t);
        }
        if t >= self.next_blink {
            self.blink_from = if self.still { f64::NEG_INFINITY } else { t };
            self.next_blink = self.next(BLINK_EVERY, t);
        }
        if speaks && !self.still && t - self.hop_from >= HOP_FOR {              // on its feet: the next hop
            self.hop_from = t;
            let voice = ((loudness - SPEAKING) / (1.0 - SPEAKING)).min(1.0);
            self.hop_high = LOWEST + (1.0 - LOWEST) * voice;
        }
        let (hop, shut) = ((t - self.hop_from) / HOP_FOR, (t - self.blink_from) / BLINK_FOR);
        self.pose = Pose {
            look_x: ease(self.pose.look_x, self.aim.0),
            look_y: ease(self.pose.look_y, self.aim.1),
            up: if hop < 1.0 { self.hop_high * 4.0 * hop * (1.0 - hop) } else { 0.0 },              // thrown up and falling back
            blink: if shut < 1.0 { (1.6 * (1.0 - (2.0 * shut - 1.0).abs())).min(1.0) } else { 0.0 },  // shut in the middle
        };
        self.pose
    }

    /// Seconds after a step at `t` until the next one can look different, but for a voice.
    pub fn rest(&self, t: f64) -> f64 {
        let moving = (self.pose.look_x, self.pose.look_y) != self.aim || t - self.hop_from < HOP_FOR
            || t - self.blink_from < BLINK_FOR;
        let next = if self.still { self.next_blink } else { self.next_glance.min(self.next_blink) };
        if moving { 1.0 / FPS } else { (next - t).max(1.0 / FPS) }
    }
}

/// The eyes on their way over, in about a third of a second.
fn ease(now: f64, to: f64) -> f64 {
    let left = (to - now) * 0.65;
    if left.abs() < 0.05 { to } else { to - left }
}
