//! The controls of the window at a point, through UI Automation. It is asked on a thread of its own, each call with a
//! limit: an app that has stopped answering holds up no click, which then goes by the model's words alone.

use super::screen::{logical, scale};
use crate::controls::{in_whole, most, near, near_json, path, path_json, role, Area, Control, Reading, Tree, MOST};
use crate::wire::monotonic;
use serde_json::Value;
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::mpsc::{channel, sync_channel, Sender, SyncSender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use windows::core::Interface;
use windows::Win32::Foundation::{HWND, POINT, RECT};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED};
use windows::Win32::UI::Accessibility::*;
use windows::Win32::UI::WindowsAndMessaging::{GetAncestor, GetForegroundWindow, GetWindowRect, WindowFromPoint, GA_ROOT};

const CALL_MS: u32 = 250;                                   // what an app is given to answer one call
const READ: Duration = Duration::from_millis(400);          // and what reading the controls at a point may take in all
const WAIT: Duration = Duration::from_millis(700);          // a click waits no longer than this for either
const START: Duration = Duration::from_secs(5);
const LONGEST: usize = 200;                                 // characters of a name

/// What a control type is by AT-SPI's name (controls::role).
fn named(kind: UIA_CONTROLTYPE_ID) -> &'static str {
    #[allow(non_upper_case_globals)]
    match kind {
        UIA_ButtonControlTypeId | UIA_SplitButtonControlTypeId => role::BUTTON,
        UIA_MenuItemControlTypeId => role::MENU_ITEM,
        UIA_HyperlinkControlTypeId => role::LINK,
        UIA_MenuControlTypeId => role::MENU,
        UIA_WindowControlTypeId => role::WINDOW,
        UIA_DocumentControlTypeId => role::PAGE,
        UIA_CheckBoxControlTypeId => "check box",
        UIA_RadioButtonControlTypeId => "radio button",
        UIA_ComboBoxControlTypeId => "combo box",
        UIA_EditControlTypeId => "entry",
        UIA_ListItemControlTypeId => "list item",
        UIA_TabItemControlTypeId => "page tab",
        UIA_TreeItemControlTypeId => "tree item",
        UIA_DataItemControlTypeId => "table cell",
        UIA_HeaderItemControlTypeId => "column header",
        UIA_TextControlTypeId => "label",
        UIA_ImageControlTypeId => "image",
        UIA_SliderControlTypeId => "slider",
        UIA_SpinnerControlTypeId => "spin button",
        UIA_ProgressBarControlTypeId => "progress bar",
        UIA_CalendarControlTypeId => "calendar",
        UIA_ToolTipControlTypeId => "tool tip",
        UIA_MenuBarControlTypeId => "menu bar",
        UIA_ToolBarControlTypeId | UIA_AppBarControlTypeId => "tool bar",
        UIA_StatusBarControlTypeId => "status bar",
        UIA_ListControlTypeId => "list",
        UIA_TreeControlTypeId => "tree",
        UIA_TableControlTypeId | UIA_DataGridControlTypeId | UIA_HeaderControlTypeId => "table",
        UIA_TabControlTypeId => "page tab list",
        UIA_ScrollBarControlTypeId | UIA_ThumbControlTypeId => "scroll bar",
        UIA_SeparatorControlTypeId => "separator",
        UIA_CustomControlTypeId => "unknown",               // an app's own: it may be something to click
        _ => role::PANEL,
    }
}

struct Uia {
    it: IUIAutomation,
    walker: IUIAutomationTreeWalker,
    every: IUIAutomationCondition,          // the control view: without what is there for the layout alone
    wanted: IUIAutomationCacheRequest,
    desktop: IUIAutomationElement,
}

impl Uia {
    unsafe fn new() -> windows::core::Result<Uia> {
        let it: IUIAutomation = CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)?;
        let limits: IUIAutomation2 = it.cast()?;
        limits.SetConnectionTimeout(CALL_MS)?;
        limits.SetTransactionTimeout(CALL_MS)?;
        let wanted = it.CreateCacheRequest()?;
        for p in [UIA_NamePropertyId, UIA_ControlTypePropertyId, UIA_BoundingRectanglePropertyId, UIA_IsOffscreenPropertyId,
                  UIA_IsEnabledPropertyId] {
            wanted.AddProperty(p)?;
        }
        Ok(Uia { walker: it.ControlViewWalker()?, every: it.ControlViewCondition()?, desktop: it.GetRootElement()?, wanted, it })
    }
}

/// The tree with the windows read in front: the one at the point, or one read whole with its app's open menus and
/// popups.
struct Window<'a> {
    uia: &'a Uia,
    tops: Vec<HWND>,
    scale: f64,
}

fn window_at(x: i32, y: i32) -> HWND {
    unsafe { GetAncestor(WindowFromPoint(POINT { x, y }), GA_ROOT) }
}

impl Tree for Window<'_> {
    type Node = IUIAutomationElement;

    fn read(&self, node: &IUIAutomationElement) -> Control {
        unsafe {
            let r = node.CachedBoundingRectangle().unwrap_or_default();
            let l = |v: i32| v as f64 / self.scale;
            let area = Area { x: l(r.left), y: l(r.top), w: l(r.right - r.left), h: l(r.bottom - r.top) };
            let yes = |b: windows::core::Result<windows::core::BOOL>| b.map_or(false, |b| b.as_bool());
            Control { role: node.CachedControlType().map_or(role::PANEL, named),
                      label: node.CachedName().map_or(String::new(), |n| String::from_utf16_lossy(&n).chars().take(LONGEST).collect()),
                      area: (area.w > 0.0 && area.h > 0.0).then_some(area),
                      live: yes(node.CachedIsEnabled()) && !yes(node.CachedIsOffscreen()) }
        }
    }

    fn parent(&self, node: &IUIAutomationElement) -> Option<IUIAutomationElement> {
        unsafe {
            let up = self.uia.walker.GetParentElementBuildCache(node, &self.uia.wanted).ok()?;
            let desktop = self.uia.it.CompareElements(&up, &self.uia.desktop).map_or(false, |b| b.as_bool());
            (!desktop).then_some(up)
        }
    }

    fn children(&self, node: &IUIAutomationElement) -> Option<Vec<IUIAutomationElement>> {
        unsafe {
            match node.FindAllBuildCache(TreeScope_Children, &self.uia.every, &self.uia.wanted) {
                Ok(all) => Some((0..all.Length().unwrap_or(0)).filter_map(|i| all.GetElement(i).ok()).collect()),
                Err(e) if e.code().0 as u32 == UIA_E_TIMEOUT => None,
                Err(_) => Some(Vec::new()),                 // gone meanwhile, or it holds none
            }
        }
    }

    fn clear(&self, area: &Area) -> bool {
        let to = |v: f64| (v * self.scale).round() as i32;
        self.tops.contains(&window_at(to(area.x + area.w / 2.0), to(area.y + area.h / 2.0)))
    }
}

/// A point in logical units and, for what is near it (GET /near), how far that reaches, for how long it may be read
/// (controls::budget_of; without a budget as 0.2.0 read it, controls::MOST in READ) and, for a reach that covers the
/// screen, the windows read whole (their handles: the focused window, then its app's open menus and popups).
type Asked = (i32, i32, Option<(i32, Option<Duration>, Option<Vec<isize>>)>);

/// The answer to one question; empty when nothing is read there. What is near a point is read for no longer than its
/// budget, over controls::most of them at most, and what was read by then is given (PARTIAL where some were left);
/// without a budget only all of it, as in 0.2.0.
fn answer(uia: &Uia, (x, y, reach): Asked) -> Value {
    let (t0, s) = (monotonic(), scale());
    let budget = reach.as_ref().and_then(|(_, budget, _)| *budget);
    let until = Instant::now() + budget.unwrap_or(READ);
    let (px, py) = ((x as f64 * s).round() as i32, (y as f64 * s).round() as i32);
    let ms = || (monotonic() - t0) * 1000.0;
    let pointed = || unsafe { uia.it.ElementFromPointBuildCache(POINT { x: px, y: py }, &uia.wanted) }.ok();
    let (w, h) = logical();
    let how = |reach: i32| Reading { reach: reach as f64, until, most: budget.map_or(MOST, most),
                                     screen: Area { x: 0.0, y: 0.0, w, h } };
    let said = |(found, all): (Vec<Control>, bool)| match (all, budget) {
        (false, None) => near_json(&[], ms(), false),
        _ => near_json(&found, ms(), !all),
    };
    match reach {
        Some((reach, _, Some(whole))) => {
            let tops: Vec<HWND> = whole.into_iter().map(|h| HWND(h as *mut core::ffi::c_void)).collect();
            let read: Vec<IUIAutomationElement> = tops.iter()
                .filter_map(|&top| unsafe { uia.it.ElementFromHandleBuildCache(top, &uia.wanted) }.ok()).collect();
            let tree = Window { uia, tops, scale: s };
            said(in_whole(&tree, read, &how(reach)))
        }
        Some((reach, _, None)) => {
            let tree = Window { uia, tops: vec![window_at(px, py)], scale: s };
            said(pointed().map_or((Vec::new(), true), |at| near(&tree, at, (x as f64, y as f64), &how(reach))))
        }
        None => {
            let tree = Window { uia, tops: vec![window_at(px, py)], scale: s };
            let found = pointed().map_or(Vec::new(), |at| path(&tree, at, (x as f64, y as f64), until));
            path_json(&found, ms())
        }
    }
}

pub struct Controls {
    asks: Mutex<Sender<(Asked, SyncSender<Value>)>>,
    busy: Arc<AtomicBool>,
    met: AtomicIsize,               // the window that was in front the last time
}

impl Controls {
    /// None where there is no UI Automation.
    pub fn new() -> Option<Controls> {
        let (asks, asked) = channel::<(Asked, SyncSender<Value>)>();
        let (up, started) = sync_channel(1);
        let busy = Arc::new(AtomicBool::new(false));
        let done = busy.clone();
        std::thread::spawn(move || {
            let made = unsafe {
                let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
                Uia::new()
            };
            let _ = up.send(made.is_ok());
            match made {
                Ok(uia) => for (what, to) in asked {
                    let said = answer(&uia, what);
                    done.store(false, Ordering::Release);
                    let _ = to.send(said);
                },
                Err(e) => crate::place::log(&format!("no UI Automation, so no control is read: {e}")),
            }
        });
        started.recv_timeout(START).unwrap_or(false).then(|| Controls { asks: Mutex::new(asks), busy, met: AtomicIsize::new(0) })
    }

    fn ask(&self, what: Asked) -> Value {
        let none = if what.2.is_some() { near_json(&[], 0.0, false) } else { path_json(&[], 0.0) };
        if self.busy.swap(true, Ordering::Acquire) {
            return none;                    // still with an app that does not answer
        }
        let wait = match &what.2 {
            Some((_, Some(budget), _)) => *budget + (WAIT - READ),
            _ => WAIT,
        };
        let (to, said) = sync_channel(1);
        let _ = self.asks.lock().unwrap().send((what, to));
        said.recv_timeout(wait).unwrap_or(none)
    }

    /// The window in front, asked for its controls as it comes there, its answer not waited for: a browser makes them
    /// only once someone asks, and would have none to read at the first click.
    pub fn meet(&self) {
        let (window, mut r) = unsafe { (GetForegroundWindow(), RECT::default()) };
        if window.0 as isize == self.met.load(Ordering::Relaxed) || unsafe { GetWindowRect(window, &mut r) }.is_err() {
            return;
        }
        let (w, h, s) = (r.right - r.left, r.bottom - r.top, scale());
        let on = |&(x, y): &(i32, i32)| window_at(r.left + w * x / 4, r.top + h * y / 4) == window;    // not under another
        let Some((x, y)) = [(2, 2), (1, 2), (1, 3), (2, 3), (3, 3), (2, 1)].into_iter().find(on) else { return };
        if !self.busy.swap(true, Ordering::Acquire) {
            self.met.store(window.0 as isize, Ordering::Relaxed);
            let l = |v: i32| (v as f64 / s) as i32;
            let _ = self.asks.lock().unwrap().send(((l(r.left + w * x / 4), l(r.top + h * y / 4), None), sync_channel(1).0));
        }
    }

    /// GET /element's answer: the controls at a point, the deepest first, up to their window.
    pub fn at(&self, x: i32, y: i32) -> Value {
        self.ask((x, y, None))
    }

    /// GET /near's answer: what bears a name within `reach` of a point, read for no longer than `budget` (without one,
    /// as 0.2.0 read it); with `whole`, all that bears a name in those windows (handles: the focused window, then its
    /// app's open menus and popups).
    pub fn near(&self, x: i32, y: i32, reach: i32, budget: Option<Duration>, whole: Option<Vec<isize>>) -> Value {
        self.ask((x, y, Some((reach, budget, whole))))
    }
}
