//! The controls under and round a point of the screen, read off the tree a system keeps of a window's (UI Automation's
//! on Windows): what a click is about to land on, and what bears the name it was given when it lands beside it. The
//! walk is here; how a tree is read is the platform's (Tree).

use serde_json::{json, Value};
use std::collections::VecDeque;
use std::time::{Duration, Instant};

/// A box on the screen, in logical units.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Area {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl Area {
    fn holds(&self, b: &Area) -> bool {
        b.x >= self.x && b.y >= self.y && b.x + b.w <= self.x + self.w && b.y + b.h <= self.y + self.h
    }

    fn meets(&self, b: &Area) -> bool {
        b.x < self.x + self.w && self.x < b.x + b.w && b.y < self.y + self.h && self.y < b.y + b.h
    }

    /// The part of it within `b`; one of no size where none is.
    pub fn within(&self, b: &Area) -> Area {
        let (x, y) = (self.x.max(b.x), self.y.max(b.y));
        Area { x, y, w: ((self.x + self.w).min(b.x + b.w) - x).max(0.0), h: ((self.y + self.h).min(b.y + b.h) - y).max(0.0) }
    }
}

/// What a control is, by the name AT-SPI has for it, whatever the system calls it: the core knows by these which ones
/// do something when clicked, and asks the user about a button that sends or deletes (CONTROL_ROLES in
/// crates/judge/src/safety.rs). One it does not know would go by without a question.
pub mod role {
    pub const BUTTON: &str = "push button";
    pub const MENU_ITEM: &str = "menu item";
    pub const LINK: &str = "link";
    pub const MENU: &str = "menu";
    pub const WINDOW: &str = "frame";
    pub const PAGE: &str = "document frame";
    pub const PANEL: &str = "panel";
}

/// Roles whose name is that of a place, not of a thing in it to click.
const PLACES: [&str; 13] = [role::WINDOW, role::PAGE, role::PANEL, role::MENU, "menu bar", "tool bar", "status bar", "list",
                            "tree", "table", "page tab list", "scroll bar", "separator"];

/// A control as its tree describes it.
#[derive(Clone, Debug, PartialEq)]
pub struct Control {
    pub role: &'static str,
    pub label: String,
    pub area: Option<Area>,         // None: it has none of its own, and what it holds may be anywhere
    pub live: bool,                 // it shows and can be used
}

pub trait Tree {
    type Node;
    fn read(&self, node: &Self::Node) -> Control;
    /// What holds it; None for the topmost.
    fn parent(&self, node: &Self::Node) -> Option<Self::Node>;
    /// What it holds; None when the app does not say in time.
    fn children(&self, node: &Self::Node) -> Option<Vec<Self::Node>>;
    /// Whether no other window lies over the middle of a control.
    fn clear(&self, area: &Area) -> bool;
}

const DEEPEST: usize = 12;          // controls read from the one at the point up to its window
const HIGHEST: usize = 40;          // steps up to the one that holds the whole reach
/// The most controls read round a point without a budget (GET /near as 0.2.0 read it), and at a point (/element).
pub const MOST: usize = 600;

/// GET /near's query names the point (x, y) and how far round it to read (reach), in logical units, and `budget`: the
/// milliseconds the agent may spend reading (budget_of). Without one, an agent reads as 0.2.0 did: all that lies within
/// reach in its own time, or nothing where it could not read all of it (the Mac's agent reads for 150 ms then).
pub const BUDGET: &str = "budget";
/// GET /near's answer is {"near": [...], "ms": n}, and `partial`: true besides where controls were still to be read when
/// the budget, or the limit on how many are read (most), ended the reading; the answer then has what was read. The key
/// is left out otherwise.
pub const PARTIAL: &str = "partial";
/// The longest budget GET /near takes, in milliseconds.
pub const LONGEST_BUDGET_MS: f64 = 5000.0;
/// How many controls a reading may take for each millisecond of its budget: 600 at the default 150 ms, 4000 at 1 s. For a
/// whole window the time ends the reading, not the count.
pub const PER_MS: f64 = 4.0;
/// The point GET /near is asked at for a click that gives none: with a reach that covers the screen (window_reach), the
/// window with the keyboard's focus is read whole.
pub const NO_POINT: i32 = -1;

/// GET /near's budget as the query gives it: milliseconds, decimals taken; one below 0 is 0 (nothing is read, and the
/// answer is partial), and none is longer than LONGEST_BUDGET_MS. None where it gives none, or none that is a number.
pub fn budget_of(asked: Option<&str>) -> Option<Duration> {
    let ms = asked.and_then(|s| s.trim().parse::<f64>().ok()).filter(|ms| !ms.is_nan())?;
    Some(Duration::from_secs_f64(ms.clamp(0.0, LONGEST_BUDGET_MS) / 1000.0))
}

/// How many controls a reading with this budget may take (PER_MS).
pub fn most(budget: Duration) -> usize {
    (budget.as_secs_f64() * 1000.0 * PER_MS).round() as usize
}

/// The reach that covers the whole screen from any point of it and from NO_POINT: the screen's diagonal, rounded up.
pub fn window_reach(width: f64, height: f64) -> f64 {
    width.hypot(height).ceil()
}

/// Whether a reach round (x, y) takes in the whole window: its square covers the whole screen, `width` by `height`. The
/// window read is then the one with the keyboard's focus, never one of the agent's own; elsewise the one at the point.
pub fn covers(x: f64, y: f64, reach: f64, width: f64, height: f64) -> bool {
    x - reach <= 0.0 && y - reach <= 0.0 && x + reach >= width && y + reach >= height
}

/// The controls at (x, y), [role, label], from the deepest, `at`, up to their window. Where the system's answer is a bare
/// panel (over a title bar the app draws), what lies there is looked for in the whole window, the smallest first. None
/// when nothing but the window and its panels is read by `until`, as of an app that draws its own controls: the core goes
/// by the model's words then.
pub fn path<T: Tree>(tree: &T, at: T::Node, (x, y): (f64, f64), until: Instant) -> Vec<[String; 2]> {
    let mut out = Vec::new();
    let mut top = at;
    loop {
        let c = tree.read(&top);
        let on = c.role != role::WINDOW && out.len() + 1 < DEEPEST;
        out.push([c.role.to_string(), c.label]);
        match if on { tree.parent(&top) } else { None } {
            Some(p) => top = p,
            None => break,
        }
    }
    if out.iter().any(|[r, _]| r != role::WINDOW && r != role::PANEL) {
        return out;
    }
    let everywhere = Area { x: f64::MIN / 4.0, y: f64::MIN / 4.0, w: f64::MAX / 2.0, h: f64::MAX / 2.0 };
    let (mut there, all) = within(tree, vec![top], &Area { x, y, w: 0.0, h: 0.0 }, until, MOST, everywhere);
    if !all {
        there.clear();
    }
    let size = |c: &Control| c.area.map_or(0.0, |a| a.w * a.h);
    there.sort_by(|a, b| size(a).total_cmp(&size(b)));
    there.into_iter().map(|c| [c.role.to_string(), c.label]).collect()
}

/// How a reading round a point goes: how far (reach), until when and over how many controls at most (budget_of, most),
/// and the screen it is on, which its frames are cut to.
pub struct Reading {
    pub reach: f64,
    pub until: Instant,
    pub most: usize,
    pub screen: Area,
}

/// What bears a name within the reach of (x, y), where `at` is the deepest control (or, for a reading that covers the
/// screen, the window read whole): looked for in the smallest one above it that holds the whole reach (its window or
/// page at most). What was read before the reading ended, and whether that was all of it.
pub fn near<T: Tree>(tree: &T, at: T::Node, (x, y): (f64, f64), how: &Reading) -> (Vec<Control>, bool) {
    let reach = how.reach;
    let round = Area { x: x - reach, y: y - reach, w: 2.0 * reach, h: 2.0 * reach };
    let mut top = at;
    for _ in 0..HIGHEST {
        let c = tree.read(&top);
        if c.role == role::WINDOW || c.role == role::PAGE || c.area.map_or(false, |a| a.holds(&round)) {
            break;
        }
        match tree.parent(&top) {
            Some(p) => top = p,
            None => break,
        }
    }
    within(tree, vec![top], &round, how.until, how.most, how.screen)
}

/// What bears a name in a whole window and in its app's open menus and popups (`tops`, the window first), all that
/// shows on the screen, read level by level from all of them together within one reading's limits: the window in front
/// as GET /near reads it where the reach covers the screen (covers). What was read, and whether that was all of it.
pub fn in_whole<T: Tree>(tree: &T, tops: Vec<T::Node>, how: &Reading) -> (Vec<Control>, bool) {
    within(tree, tops, &how.screen, how.until, how.most, how.screen)
}

/// Roles whose controls scroll what they hold: what lies in them shows within them alone.
const SCROLLS: [&str; 6] = [role::PAGE, "list", "tree", "table", "scroll pane", "viewport"];

/// What bears a name in a box, read breadth first from `tops` (level by level, so a reading cut short keeps what is
/// highest), into what comes into the box only; each frame cut to the part of it that shows (within the screen, its top
/// and what scrolls round it), and what shows nowhere in the box skipped with all it holds. Whether all of it was read
/// (by `until`, within `most` controls, and with every one saying what it holds).
fn within<T: Tree>(tree: &T, tops: Vec<T::Node>, round: &Area, until: Instant, most: usize, screen: Area)
    -> (Vec<Control>, bool) {
    let mut queue: VecDeque<(T::Node, Area, bool)> = tops.into_iter().map(|top| (top, screen, true)).collect();
    let mut out = Vec::new();
    let mut read = 0;
    while let Some((node, shown, first)) = queue.pop_front() {
        if read >= most || Instant::now() >= until {
            return (out, false);
        }
        read += 1;
        let mut c = tree.read(&node);
        c.area = c.area.map(|a| a.within(&shown));
        if c.area.map_or(false, |a| a.w <= 0.0 || a.h <= 0.0 || !a.meets(round)) {
            continue;                       // nor what it holds
        }
        let Some(held) = tree.children(&node) else { return (out, false) };
        let inside = match c.area {
            Some(a) if first || SCROLLS.contains(&c.role) => a,
            _ => shown,
        };
        queue.extend(held.into_iter().map(|n| (n, inside, false)));
        let named = !c.label.trim().is_empty() && !PLACES.contains(&c.role);
        if c.live && named && c.area.map_or(false, |a| tree.clear(&a)) {
            out.push(c);
        }
    }
    (out, true)
}

/// GET /near's answer, and /element's, `ms` milliseconds after they were asked for; `partial` where the reading ended
/// before all of the reach was read (PARTIAL).
pub fn near_json(found: &[Control], ms: f64, partial: bool) -> Value {
    let one = |c: &Control| c.area.map(|a| json!({"role": c.role, "label": c.label,
                                                  "frame": {"x": a.x, "y": a.y, "w": a.w, "h": a.h}}));
    let mut out = json!({"near": found.iter().filter_map(one).collect::<Vec<_>>(), "ms": ms});
    if partial {
        out[PARTIAL] = json!(true);
    }
    out
}

pub fn path_json(path: &[[String; 2]], ms: f64) -> Value {
    json!({"path": path, "ms": ms})
}
