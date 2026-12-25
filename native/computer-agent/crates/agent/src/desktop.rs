//! What the agent needs from a desktop: a platform adapter or a stand-in.

use crate::action::Action;
use crate::frame::{Frame, Region};
use crate::picture::Format;
use crate::rest::Redraws;
use crate::wire::{unable, Error, Json};
use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;

pub trait Desktop: Send + Sync {
    /// Platforms with an input monitor invalidate actions on takeover until a fresh observation.
    fn generation(&self) -> u64 { 0 }
    fn observed(&self, _generation: u64) {}
    fn check_input(&self, _generation: u64) -> Result<(), Error> { Ok(()) }
    /// Whether near() and element_at() read this desktop's controls (GET /near and /element are listed only then).
    fn reads_controls(&self) -> bool { false }
    /// GET /near's answer (controls::BUDGET, controls::PARTIAL): what bears a name within `reach` of (x, y), read for
    /// no longer than `budget` (without one, as 0.2.0 read it); the window with the keyboard's focus, whole, with its
    /// app's open menus and popups, where the reach covers the screen (controls::covers).
    fn near(&self, _x: i32, _y: i32, _reach: i32, _budget: Option<Duration>) -> Option<Value> { None }
    fn element_at(&self, _x: i32, _y: i32) -> Option<Value> { None }

    /// The screen's redraws; None when the desktop cannot report them (then settling looks every rest::POLL).
    fn redraws(&self) -> Option<Arc<Redraws>>;
    /// The strip along an edge of the screen whose changes are not the screen moving (Redraws::set_quiet), as it is now.
    fn quiet(&self) -> Option<Region> { None }
    /// The screen now, without the pointer.
    fn grab(&self) -> Result<Frame, Error>;
    /// Run one action. Never a seq or a wait: the agent runs those itself.
    fn perform(&self, action: &Action) -> Result<(), Error>;
    /// A frame as the host sees it: one pixel a logical unit, the pointer drawn in where it is, shrunk to `width`
    /// pixels wide when that is narrower.
    fn composed(&self, frame: &Frame, width: usize) -> Result<Frame, Error>;
    /// A picture written as JPEG or PNG.
    fn encode(&self, picture: &Frame, format: Format) -> Result<Vec<u8>, Error>;
    /// The windows front to back: [{"id", "app", "title", "x", "y", "w", "h", "pid"}], in logical units.
    fn windows(&self) -> Vec<Value>;
    /// The focused window's id ("" when no window has the focus) and its app's name.
    fn focus(&self) -> (String, String);
    /// The focused window's controls: [{"ref", "role", "label", "value", "frame", "actions", "selected"}].
    fn elements(&self) -> Vec<Value>;
    /// The screen's size in logical units (the space actions are in) and how many pixels make one.
    fn screen(&self) -> (f64, f64, f64);
    /// What the desktop can and may do, for /health.
    fn health(&self) -> Json;
    /// The overlay: {"status", "label", "ring": [x, y], "box": [x, y, w, h]}, or {} to clear it; {"caption"} the
    /// subtitle; {"chat": {...}} a line of the conversation.
    fn show(&self, what: &Json);
    /// Open a web page in the user's browser (a sign-in); whether it went.
    fn open(&self, url: &str) -> bool;
    /// Whether there is a microphone to stream.
    fn has_microphone(&self) -> bool;
    /// The microphone as 16 kHz mono 16-bit little-endian samples, handed over in about 0.1 s pieces until `take`
    /// answers false.
    fn microphone(&self, take: &mut dyn FnMut(&[u8]) -> bool) -> Result<(), Error>;
    /// Whether playing() can record what the computer plays (GET /mic?played=1 gives it beside the microphone).
    fn has_playing(&self) -> bool { false }
    /// What the computer plays, all of it together before it reaches the speakers, in samples like the microphone's
    /// but pieces of about 0.02 s (duplex::CUSHION covers one that comes late); silence while nothing plays. It ends
    /// when `take` answers false, or when it cannot go on (the output went away): then it is started again.
    fn playing(&self, _take: &mut dyn FnMut(&[u8]) -> bool) -> Result<(), Error> {
        unable("what the computer plays cannot be recorded here")
    }
}
