//! The tray icon as pixels: AnywhereComputer's mark in the taskbar's ink, alive while the user is heard: it looks about and
//! blinks, and hops as they speak (pose.rs). An icon is made and handed to the taskbar only when it looks different, and
//! nothing runs while the mark stands still (rest).

use crate::mark::shape;
use crate::pose::{Mascot, Pose};

/// How the icon is to look, but for its pose: its size in pixels, and what it is drawn on and for.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Look {
    pub size: i32,
    pub light: bool,                // the taskbar
    pub connected: bool,            // a core listens
    pub still: bool,                // the user asked for less motion
}

impl Look {
    /// White on a dark taskbar and near black on a light one, as Windows' own icons; grey with no core connected.
    fn ink(&self) -> u8 {
        match (self.light, self.connected) {
            (false, true) => 255,
            (true, true) => 26,
            (false, false) => 115,
            (true, false) => 158,
        }
    }
}

pub struct TrayMark {
    mascot: Mascot,
    drawn: Option<(Look, Pose)>,
    pixels: Vec<u8>,
}

impl TrayMark {
    pub fn new(seed: u64) -> TrayMark {
        TrayMark { mascot: Mascot::new(seed), drawn: None, pixels: Vec::new() }
    }

    /// The icon at `t` seconds, the voice as loud as `heard` (None: the user is not heard, and the mark rests): its
    /// pixels, BGRA with the colour not multiplied by the alpha, or None when it looks as it did.
    pub fn step(&mut self, t: f64, look: Look, heard: Option<f64>) -> Option<&[u8]> {
        self.mascot.still = look.still;
        let pose = self.mascot.step(t, heard.is_some(), heard.unwrap_or(0.0)).drawn();
        if self.drawn == Some((look, pose)) {
            return None;
        }
        self.drawn = Some((look, pose));
        let v = look.ink();
        let pixels: Vec<u8> = shape(look.size, look.size, &pose).cover.iter().flat_map(|&a| [v, v, v, a]).collect();
        if pixels == self.pixels {
            return None;                    // moved by less than shows
        }
        self.pixels = pixels;
        Some(&self.pixels)
    }

    /// Seconds after a step at `t` until the mark can look different, but for a voice; while the user is heard.
    pub fn rest(&self, t: f64) -> f64 {
        self.mascot.rest(t)
    }
}
