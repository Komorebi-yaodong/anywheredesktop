//! Read the control path or nearby clickable targets on the dedicated accessibility bus.
use anywhere_computer_core::controls;
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    sync::Mutex,
    time::{Duration, Instant},
};
use zbus::{
    blocking::{connection::Builder, Connection, Proxy},
    zvariant::OwnedObjectPath,
    Result,
};

type Node = (String, OwnedObjectPath);
const ROOT: &str = "/org/a11y/atspi/accessible/root";
const ACC: &str = "org.a11y.atspi.Accessible";
const COMPONENT: &str = "org.a11y.atspi.Component";
const TIMEOUT: Duration = Duration::from_millis(200);

fn bus() -> Result<Connection> {
    let session = Builder::session()?.method_timeout(TIMEOUT).build()?;
    let address: String = Proxy::new(&session, "org.a11y.Bus", "/org/a11y/bus", "org.a11y.Bus")?
        .call("GetAddress", &())?;
    Builder::address(address.as_str())?
        .method_timeout(TIMEOUT)
        .build()
}

fn proxy<'a>(c: &Connection, n: &'a Node, interface: &'static str) -> Result<Proxy<'a>> {
    Proxy::new(c, n.0.as_str(), n.1.as_str(), interface)
}
fn window(c: &Connection, x: i32, y: i32, title: &str, start: Instant) -> Result<Option<Node>> {
    Ok(window_of(c, x, y, title, start)?.map(|(_, w)| w))
}

/// The window of that title at (x, y), with the application it is of.
fn window_of(c: &Connection, x: i32, y: i32, title: &str, start: Instant) -> Result<Option<(Node, Node)>> {
    let desktop = Proxy::new(c, "org.a11y.atspi.Registry", ROOT, ACC)?;
    let apps: Vec<Node> = desktop.call("GetChildren", &())?;
    let mut chosen = None;
    'apps: for app in apps {
        if start.elapsed() > TIMEOUT {
            break;
        }
        let Ok(windows) = proxy(c, &app, ACC)?.call::<_, _, Vec<Node>>("GetChildren", &()) else {
            continue;
        };
        for w in windows {
            if start.elapsed() > TIMEOUT {
                break 'apps;
            }
            let name: String = proxy(c, &w, ACC)?.get_property("Name").unwrap_or_default();
            if !title.is_empty() && name != title {
                continue;
            }
            if proxy(c, &w, COMPONENT)?
                .call::<_, _, bool>("Contains", &(x, y, 0u32))
                .unwrap_or(false)
            {
                chosen = Some((app.clone(), w));
                break 'apps;
            }
        }
    }
    Ok(chosen)
}

fn path(c: &Connection, x: i32, y: i32, title: &str) -> Result<Vec<(String, String)>> {
    let start = Instant::now();
    let mut chosen = window(c, x, y, title, start)?;
    let mut chain = Vec::new();
    while let Some(node) = chosen.take() {
        if chain.len() >= 40 || start.elapsed() > TIMEOUT * 3 {
            break;
        }
        let a = proxy(c, &node, ACC)?;
        let role: String = a.call("GetRoleName", &())?;
        let name: String = a.get_property("Name").unwrap_or_default();
        chain.push((role, name));
        chosen = proxy(c, &node, COMPONENT)?
            .call::<_, _, Node>("GetAccessibleAtPoint", &(x, y, 0u32))
            .ok()
            .filter(|n| !n.0.is_empty() && n != &node && !n.1.ends_with("/null"));
    }
    chain.reverse();
    Ok(chain)
}

// Walk the hit-test path at the intended landing point. An overlapping sibling can hide
// a control whose bounding rectangle and state still look usable.
fn hits(
    c: &Connection,
    root: &Node,
    target: &Node,
    x: i32,
    y: i32,
    start: Instant,
    limit: Duration,
) -> Result<bool> {
    let mut n = root.clone();
    for _ in 0..40 {
        if n == *target {
            return Ok(true);
        }
        if start.elapsed() > limit {
            return Ok(false);
        }
        let child: Node = proxy(c, &n, COMPONENT)?.call("GetAccessibleAtPoint", &(x, y, 0u32))?;
        if child == n || child.0.is_empty() || child.1.ends_with("/null") {
            break;
        }
        n = child;
    }
    Ok(false)
}

/// What GET /near asks: how far round the point, for how long at most (controls::budget_of; without
/// a budget as 0.2.0 read, MOST objects in 600 ms, and nothing where it could not read all of
/// them), the screen it is on, which frames are cut to, and whether the window is read whole:
/// then with its application's open menus and popups (popups).
pub struct Near {
    pub reach: i32,
    pub budget: Option<Duration>,
    pub screen: (i32, i32),
    pub whole: bool,
}

/// The most objects read round a point without a budget, as 0.2.0 read them.
const MOST: usize = 256;

/// The most open menus and popups read with a window whole.
const POPUPS: usize = 8;

/// The application's open menus and popups beside its window: the other windows it shows (a menu
/// that dropped down, a list, a tooltip), its other frames left out; POPUPS of them at most.
fn popups(c: &Connection, app: &Node, window: &Node, start: Instant, limit: Duration) -> Result<Vec<Node>> {
    let all: Vec<Node> = proxy(c, app, ACC)?.call("GetChildren", &())?;
    let mut out = Vec::new();
    for n in all {
        if out.len() == POPUPS || start.elapsed() > limit {
            break;
        }
        if n == *window || n.0.is_empty() || n.1.ends_with("/null") {
            continue;
        }
        let (states, role): (Vec<u32>, String) = {
            let a = proxy(c, &n, ACC)?;
            (a.call("GetState", &())?, a.call("GetRoleName", &())?)
        };
        let state = states.first().copied().unwrap_or_default();
        // AT-SPI state bits SHOWING and VISIBLE
        if state & (1 << 25) != 0 && state & (1 << 30) != 0 && role != "frame" {
            out.push(n);
        }
    }
    Ok(out)
}

/// Marks an item of the answer that lies in one of the application's popups, which are no client
/// windows of X: the agent checks no window in front of it, and takes the mark off.
pub const POPUP: &str = "popup";

/// Roles whose objects scroll what they hold: what lies in them shows within them alone.
const SCROLLS: [&str; 7] = ["scroll pane", "viewport", "list", "tree", "table", "document frame", "document web"];

/// A box as (left, top, width, height), cut to the part of it within another; None where none is.
fn cut((l, t, w, h): (i32, i32, i32, i32), (cl, ct, cw, ch): (i32, i32, i32, i32)) -> Option<(i32, i32, i32, i32)> {
    let (x0, y0) = (l.max(cl), t.max(ct));
    let x1 = l.saturating_add(w).min(cl.saturating_add(cw));
    let y1 = t.saturating_add(h).min(ct.saturating_add(ch));
    (x1 > x0 && y1 > y0).then(|| (x0, y0, x1 - x0, y1 - y0))
}

// Read level by level, so that a reading the budget cuts short keeps what is highest (tool bars,
// headings): what was read by then is returned, said to be partial where objects were left.
// Without a budget, only a complete neighbourhood is returned, as in 0.2.0: a partial list could
// turn two identical buttons into an apparently unique match. Each frame is the part of the object
// that shows: within the screen, the window and what scrolls round it; what shows nowhere within
// reach is skipped with all it holds.
fn nearby(
    c: &Connection,
    x: i32,
    y: i32,
    title: &str,
    ask: &Near,
    start: Instant,
) -> Result<(Vec<Value>, bool)> {
    let Some((app, window)) = window_of(c, x, y, title, start)? else {
        return Ok((vec![], false));
    };
    let (reach, limit) = (ask.reach, ask.budget.unwrap_or(TIMEOUT * 3));
    let ended = |result: Vec<Value>| Ok(if ask.budget.is_some() { (result, true) } else { (vec![], false) });
    let mut roots = vec![window.clone()];
    if ask.whole {
        roots.extend(popups(c, &app, &window, start, limit)?);
    }
    let screen = (0, 0, ask.screen.0, ask.screen.1);
    let mut pending: VecDeque<(Node, (i32, i32, i32, i32), bool, usize)> =
        roots.iter().enumerate().map(|(i, r)| (r.clone(), screen, true, i)).collect();
    let mut result = Vec::new();
    let mut left = ask.budget.map_or(MOST, controls::most);
    while let Some((node, shown, first, from)) = pending.pop_front() {
        if start.elapsed() > limit || left == 0 {
            return ended(result);
        }
        left -= 1;
        let a = proxy(c, &node, ACC)?;
        let component = proxy(c, &node, COMPONENT)?;
        let extents: (i32, i32, i32, i32) = component.call("GetExtents", &(0u32,))?;
        let Some((l, t, w, h)) = cut(extents, shown) else {
            continue;
        };
        let dx = x.abs_diff(x.clamp(l, l.saturating_add(w)));
        let dy = y.abs_diff(y.clamp(t, t.saturating_add(h)));
        if f64::from(dx).hypot(f64::from(dy)) > f64::from(reach) {
            continue;
        }
        let states: Vec<u32> = a.call("GetState", &())?;
        // AT-SPI state bits ENABLED, SENSITIVE, SHOWING and VISIBLE.
        let state = states.first().copied().unwrap_or_default();
        if state & (1 << 25) == 0 || state & (1 << 30) == 0 {
            continue;
        }
        let role: String = a.call("GetRoleName", &())?;
        if matches!(
            role.as_str(),
            "push button"
                | "button"
                | "toggle button"
                | "radio button"
                | "check box"
                | "menu item"
                | "page tab"
                | "link"
                | "list item"
                | "entry"
                | "combo box"
                | "tree item"
                | "table cell"
        ) {
            if state & (1 << 8) != 0 && state & (1 << 24) != 0 {
                let name: String = a.get_property("Name")?;
                let center = |offset: i32, length: i32| {
                    (f64::from(offset) + f64::from(length) * 0.5).round_ties_even() as i32
                };
                if !name.trim().is_empty()
                    && hits(c, &roots[from], &node, center(l, w), center(t, h), start, limit)?
                {
                    let mut item = json!({"role":role,"label":name,"frame":{"x":l,"y":t,"w":w,"h":h}});
                    if from > 0 {
                        item[POPUP] = json!(true);
                    }
                    result.push(item);
                }
            }
            continue;
        }
        let count: i32 = a.get_property("ChildCount")?;
        if count < 0 || count as usize + pending.len() > left {
            return ended(result);
        }
        if count > 0 {
            let children: Vec<Node> = a.call("GetChildren", &())?;
            if children.len() != count as usize && ask.budget.is_none() {
                return ended(result);
            }
            let inside = if first || SCROLLS.contains(&role.as_str()) { (l, t, w, h) } else { shown };
            pending.extend(children.into_iter().map(|n| (n, inside, false, from)))
        }
    }
    if start.elapsed() > limit {
        return ended(result);
    }
    Ok((result, false))
}

#[derive(Default)]
pub struct Access(Mutex<Option<Connection>>);
impl Access {
    /// GET /element's answer at (x, y) in the window of that title, or with `near`, GET /near's.
    pub fn read(&self, x: i32, y: i32, title: &str, near: Option<Near>) -> Value {
        let start = Instant::now();
        let mut conn = self.0.lock().unwrap();
        if conn.is_none() {
            *conn = bus().ok()
        }
        let mut partial = false;
        let result = conn.as_ref().and_then(|c| match &near {
            Some(ask) => nearby(c, x, y, title, ask, start)
                .map(|(items, cut)| {
                    partial = cut;
                    json!(items)
                })
                .ok(),
            None => path(c, x, y, title).map(|items| json!(items)).ok(),
        });
        if result.is_none() {
            *conn = None
        }
        let mut answer = json!({(if near.is_some() {"near"} else {"path"}):result.unwrap_or(json!([])),"ms":start.elapsed().as_secs_f64()*1000.0});
        if partial {
            answer[controls::PARTIAL] = json!(true);
        }
        answer
    }
}
