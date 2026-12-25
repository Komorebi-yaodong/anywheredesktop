//! How long the agent watches the screen after an action, and the watching: until the screen has changed and then
//! held still, or has not changed at all for a while. The same numbers and rules as the Mac agent's Rest.swift, whose
//! capture reports each redraw; a desktop that reports none is looked at over and over instead (Eyes).

use crate::frame::{changed, changed_tiles, tile_region, Frame, Region};
use crate::wire::{monotonic, rounded, Error};
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

pub const POLL: f64 = 0.02;                  // settle without redraws: how often the screen is looked at
pub const REST: f64 = 0.15;                  // settle: unchanged this long after a change counts as at rest
pub const NO_CHANGE: f64 = 0.4;              // settle: give up waiting for a change after this long
pub const LONGEST: f64 = 1.5;                // settle: answer by then whatever the screen does
pub const LOOK_REST: f64 = 0.05;             // look: unchanged this long after a change, shown before it rests
pub const LOOK_NO_CHANGE: f64 = 0.1;         // look: no change this long, the screen is shown as it is
pub const AFTER_LOOK_NO_CHANGE: f64 = 0.8;   // after a look: no change this long counts as at rest
pub const SMALL: usize = 32 * 32;            // a change inside a smaller box is not a change
// A box redrawn over and over on its own before an action (a video playing, a spinner) is busy: redraws and changes
// inside it do not keep the screen from resting, nor end a wait (else every action beside a video waits LONGEST). Busy:
// redrawn at least BUSY_LEAST times in the BUSY_WITHIN seconds before the action, in a box of at most BUSY_MOST of the
// screen; with one, the screen is not taken to be at rest before BUSY_REST, so that a change inside it (the video
// paused, its time moved on) has that long to show.
pub const BUSY_WITHIN: f64 = 0.6;
pub const BUSY_LEAST: usize = 6;
pub const BUSY_MOST: f64 = 0.5;
pub const BUSY_REST: f64 = 0.4;
pub const PUSH_EVERY: f64 = 0.25;            // /watch: a screen still being redrawn is pushed this often at most

/// A redraw: which one it was, when it came and the box it was in (None: the capture did not say where).
struct Redraw {
    seq: usize,
    at: f64,
    area: Option<Region>,
}

struct History {
    count: usize,
    at: f64,
    recent: VecDeque<Redraw>,
    quiet: Option<Region>,
}

/// Whether a box is too small for a redraw of it to be the screen moving (a blinking caret).
fn small(area: &Option<Region>) -> bool {
    area.map_or(false, |a| a.area() < SMALL)
}

impl History {
    /// Whether a redraw is inside the quiet strip.
    fn hushed(&self, area: &Option<Region>) -> bool {
        matches!((self.quiet, area), (Some(strip), Some(a)) if strip.contains(a))
    }
}

/// The screen's redraws as the capture reports them: how many so far and when the latest came. Waiting on them
/// costs nothing, where looking at the screen costs a grab and a comparison.
pub struct Redraws {
    state: Mutex<History>,
    cond: Condvar,
}

/// Redraws remembered with where they were, some seconds' worth.
const KEPT: usize = 512;

impl Redraws {
    pub fn new() -> Redraws {
        Redraws { state: Mutex::new(History { count: 0, at: monotonic(), recent: VecDeque::new(), quiet: None }),
                  cond: Condvar::new() }
    }

    /// The strip whose redraws are not the screen moving (a menu bar, a taskbar: its clock, the icons that move on their
    /// own, AnywhereComputer's mark among them): they keep no settling waiting and make nothing busy, and what they changed is
    /// still looked at once the wait ends. None for none.
    pub fn set_quiet(&self, strip: Option<Region>) {
        self.state.lock().unwrap().quiet = strip;
    }

    /// How many redraws so far and when the latest that can keep the screen from resting came (a small one or one in the
    /// quiet strip cannot). Read before a grab: the grab shows at least these.
    pub fn now(&self) -> (usize, f64) {
        let s = self.state.lock().unwrap();
        (s.count, s.at)
    }

    /// One redraw of `areas` (none: it is not known where): its box is theirs, less those inside the quiet strip when
    /// there are others (a clock ticking and a page loading are the page loading).
    pub fn note(&self, areas: &[Region]) {
        let mut s = self.state.lock().unwrap();
        let at = monotonic();
        let round = |boxes: &mut dyn Iterator<Item = &Region>| boxes.copied().reduce(|a, b| a.union(&b));
        let area = round(&mut areas.iter().filter(|a| !s.hushed(&Some(**a)))).or_else(|| round(&mut areas.iter()));
        s.count += 1;
        if !small(&area) && !s.hushed(&area) {
            s.at = at;
        }
        let seq = s.count;
        s.recent.push_back(Redraw { seq, at, area });
        if s.recent.len() > KEPT {
            s.recent.pop_front();
        }
        self.cond.notify_all();
    }

    /// The box redrawn over and over up to `t`: the redraws beyond a small box in the BUSY_WITHIN seconds before it, when
    /// there are at least BUSY_LEAST and it is known where each was.
    pub fn busy(&self, t: f64) -> Option<Region> {
        let s = self.state.lock().unwrap();
        let window: Vec<&Redraw> =
            s.recent.iter().filter(|r| r.at > t - BUSY_WITHIN && r.at <= t && !s.hushed(&r.area)).collect();
        if window.len() < BUSY_LEAST || window.iter().any(|r| r.area.is_none()) {
            return None;
        }
        window.iter().filter(|r| !small(&r.area)).filter_map(|r| r.area).reduce(|a, b| a.union(&b))
    }

    /// Since redraw `seen`: how many redraws so far, whether any came outside `busy` and the quiet strip (any at all
    /// without either), and when the latest that counts came: beyond a small box, outside `busy` and the strip.
    pub fn since(&self, seen: usize, busy: Option<Region>) -> (usize, bool, f64) {
        let s = self.state.lock().unwrap();
        if busy.is_none() && s.quiet.is_none() {
            return (s.count, s.count != seen, s.at);
        }
        let aside = |a: &Option<Region>| s.hushed(a) || matches!((busy, a), (Some(b), Some(a)) if b.contains(a));
        let lost = s.recent.front().map_or(s.count != seen, |r| r.seq > seen + 1);     // older than those kept
        let fresh = lost || s.recent.iter().any(|r| r.seq > seen && !aside(&r.area));
        let counts = s.recent.iter().rev().find(|r| !aside(&r.area) && !small(&r.area));
        (s.count, fresh, counts.map_or(f64::NEG_INFINITY, |r| r.at))
    }

    /// Until a redraw beyond the first `count`, or `timeout` seconds.
    pub fn wait(&self, count: usize, timeout: f64) {
        let s = self.state.lock().unwrap();
        let _ = self.cond.wait_timeout_while(s, Duration::from_secs_f64(timeout.max(0.0)), |s| s.count == count);
    }
}

pub type Grab = Arc<dyn Fn() -> Result<Frame, Error> + Send + Sync>;

/// How the waits see the screen: grabbed, and told of its redraws by the desktop or, when it reports none, looked at
/// every POLL. Nothing looks between one wait and the next action, so what is busy cannot be read off the seconds before
/// the action, as redraws tell it: what a wait saw still moving as it ended is remembered here, and looked at again just
/// before the next action. The first action beside a video waits it out; those after it do not.
pub struct Eyes {
    grab: Grab,
    redraws: Option<Arc<Redraws>>,
    quiet: Mutex<Option<Region>>,            // none reported: the strip whose changes are not the screen moving
    moving: Mutex<Option<Region>>,           // none reported: the box still moving on its own as the last wait ended
}

impl Eyes {
    pub fn new(grab: Grab, redraws: Option<Arc<Redraws>>) -> Eyes {
        Eyes { grab, redraws, quiet: Mutex::new(None), moving: Mutex::new(None) }
    }

    /// See Redraws::set_quiet.
    pub fn set_quiet(&self, strip: Option<Region>) {
        match &self.redraws {
            Some(r) => r.set_quiet(strip),
            None => *self.quiet.lock().unwrap() = strip,
        }
    }

    /// The box busy on its own just before an action, for its Rest.
    pub fn busy(&self) -> Result<Option<Region>, Error> {
        if let Some(r) = &self.redraws {
            return Ok(r.busy(monotonic()));
        }
        let Some(b) = *self.moving.lock().unwrap() else { return Ok(None) };
        let (before, t0) = ((self.grab)()?, monotonic());
        while monotonic() - t0 < BUSY_WITHIN / BUSY_LEAST as f64 {       // it moves at least this often if it still does
            std::thread::sleep(Duration::from_secs_f64(POLL));
            if changed(&(self.grab)()?, &before, SMALL, &b.outside(&before)) {
                return Ok(Some(b));
            }
        }
        *self.moving.lock().unwrap() = None;
        Ok(None)
    }
}

/// A busy box that leaves enough of the screen to watch; one beyond BUSY_MOST of it is not used.
fn usable(busy: Option<Region>, screen: &Frame) -> Option<Region> {
    busy.filter(|b| b.area() as f64 <= BUSY_MOST * screen.whole().area() as f64)
}

/// The screen after an action, watched from `before` (a frame showing `seen` redraws) until it comes to rest.
/// until() can be asked twice: first with short bounds (a look before the screen has come to rest), then with the
/// usual ones, going on from there. With redraws the screen is looked at only once it has gone `rest` without one (and
/// when the time is up while it is still being redrawn); without, every POLL.
pub struct Rest {
    eyes: Arc<Eyes>,
    pub busy: Option<Region>,   // busy on its own before the action
    skip: Vec<Region>,          // the boxes whose changes are not the screen moving
    looks: VecDeque<(f64, Vec<usize>)>,     // none reported: the squares each late look showed changed, and when
    small: usize,
    pub t0: f64,
    pub last: Arc<Frame>,       // the last frame that changed from the one before it
    pub latest: Arc<Frame>,     // the last frame grabbed: what a look shows, small changes and all
    since: f64,
    pub changed: bool,
    pub seen: usize,
    pub grabs: usize,
}

impl Rest {
    /// `busy`: Eyes::busy just before the action.
    pub fn new(before: Arc<Frame>, seen: usize, busy: Option<Region>, eyes: Arc<Eyes>) -> Rest {
        let t0 = monotonic();
        let busy = usable(busy, &before);
        let skip = busy.into_iter().chain(*eyes.quiet.lock().unwrap()).collect();
        Rest { eyes, busy, skip, looks: VecDeque::new(), small: SMALL, t0, last: before.clone(), latest: before,
               since: t0, changed: false, seen, grabs: 0 }
    }

    /// Whether the screen moved from `from` to the last frame grabbed, what is busy on its own aside.
    pub fn moved_from(&self, from: &Frame) -> bool {
        changed(&self.latest, from, self.small, &self.skip)
    }

    /// The screen as it is now taken in, a change in it having come `at`.
    fn take(&mut self, now: Arc<Frame>, at: f64) {
        self.grabs += 1;
        self.latest = now;
        if self.moved_from(&self.last) {
            self.last = self.latest.clone();
            self.since = at;
            self.changed = true;
        }
    }

    fn look(&mut self, count: usize, at: f64) -> Result<(), Error> {
        let now = Arc::new((self.eyes.grab)()?);
        self.seen = count;
        self.take(now, at);
        Ok(())
    }

    /// Seconds waited, once the screen has changed and held still for `rest`, or not changed for `no_change`, or
    /// `longest` is up.
    pub fn until(&mut self, rest: f64, no_change: f64, longest: f64) -> Result<f64, Error> {
        let quiet = if self.busy.is_some() { no_change.max(BUSY_REST) } else { no_change };
        let Some(redraws) = self.eyes.redraws.clone() else {
            return self.polled(rest, quiet, longest);
        };
        loop {
            let t = monotonic();
            let waited = t - self.t0;
            let (count, fresh, at) = redraws.since(self.seen, self.busy);
            if waited >= longest {
                if fresh {
                    self.look(count, at)?;
                }
                return Ok(rounded(waited));
            }
            if fresh {                                  // redrawn since the last look at it, outside the busy box
                if t - at >= rest {
                    self.look(count, at)?;
                } else {
                    redraws.wait(count, (at + rest).min(self.t0 + longest) - t);
                }
                continue;
            }
            if (self.changed && t - self.since >= rest) || (!self.changed && waited >= quiet) {
                if count != self.seen {                 // redrawn only where it does not count: the picture shows it
                    self.look(count, at)?;
                }
                return Ok(rounded(waited));
            }
            let until = if self.changed { self.since + rest } else { self.t0 + quiet };
            redraws.wait(count, until.min(self.t0 + longest) - t);
        }
    }

    fn polled(&mut self, rest: f64, quiet: f64, longest: f64) -> Result<f64, Error> {
        let strip = *self.eyes.quiet.lock().unwrap();
        loop {
            std::thread::sleep(Duration::from_secs_f64(POLL));
            let now = Arc::new((self.eyes.grab)()?);
            let t = monotonic();
            if now.width == self.latest.width && now.height == self.latest.height {
                let beside = |s: Region| s.outside(&now).into_iter().max_by_key(Region::area);     // the strip is along an edge
                let squares = changed_tiles(&self.latest, &now, strip.and_then(beside).unwrap_or(now.whole()));
                if !squares.is_empty() {
                    self.looks.push_back((t, squares));
                }
            }
            self.looks.retain(|&(at, _)| at > t - BUSY_WITHIN);
            self.take(now, t);
            let waited = t - self.t0;
            if (self.changed && t - self.since >= rest) || (!self.changed && waited >= quiet) || waited >= longest {
                // At rest but for the busy box, that one is moving still; with the time up, what kept the wait going.
                let on = if waited >= longest { usable(self.over_and_over(), &self.latest) } else {
                    self.busy.filter(|_| !self.looks.is_empty())
                };
                *self.eyes.moving.lock().unwrap() = on;
                return Ok(rounded(waited));
            }
        }
    }

    /// The box of the squares that changed in at least BUSY_LEAST of the late looks: square by square, so that what
    /// changed once meanwhile, wherever it is (the action's own effect, a caret blinking), is no part of it.
    fn over_and_over(&self) -> Option<Region> {
        let mut times: HashMap<usize, usize> = HashMap::new();
        for &square in self.looks.iter().flat_map(|(_, squares)| squares) {
            *times.entry(square).or_default() += 1;
        }
        times.into_iter().filter(|&(_, n)| n >= BUSY_LEAST).map(|(square, _)| tile_region(square, &self.latest))
            .reduce(|a, b| a.union(&b))
    }
}
