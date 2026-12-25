//! Windows as the agent's desktop: GDI's grabs of the primary screen, SendInput's hands, the window list and the
//! apps behind it, WASAPI's microphone and what the computer plays, and the agent's own thread with the overlay, the
//! tray icon and the hooks on the user's hand. Positions are logical units (device-independent pixels) from the
//! primary screen's top left; the picture is one pixel a logical unit, as a Mac's is one pixel a point.

mod access;
mod screen;
mod controls;
mod board;
mod input;
mod apps;
mod mic;
mod playing;
mod paint;
mod ask;
mod panel;
mod ui;

use crate::action::Action;
use crate::agent::Agent;
use crate::desktop::Desktop;
use crate::frame::{Frame, Region};
use crate::keys;
use crate::picture::{encode, Format};
use crate::rest::Redraws;
use crate::wire::{bad, unable, Error, Json};
use input::Input;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use windows::core::{w, HSTRING};
use windows::Win32::UI::Shell::ShellExecuteW;
use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId, SW_SHOWNORMAL};
use windows::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
use windows::Win32::System::Threading::{CreateMutexW, OpenProcess, WaitForSingleObject, INFINITE, PROCESS_SYNCHRONIZE};
use windows::Win32::UI::HiDpi::{SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2};

pub struct WinDesktop {
    screen: screen::Screen,
    covered: Mutex<Option<Frame>>,       // the picture while the secure screen is up
    input: Arc<Input>,
    apps: apps::Apps,
    controls: Option<controls::Controls>,
}

/// Started by anywhere-computer start: gone with it, however it ends (the core names itself in ANYWHERE_COMPUTER_PARENT).
pub fn follow_parent() {
    let Some(pid) = std::env::var("ANYWHERE_COMPUTER_PARENT").ok().and_then(|v| v.trim().parse::<u32>().ok()).filter(|&p| p > 0) else {
        return;
    };
    let Ok(parent) = (unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, pid) }) else {
        std::process::exit(0); // gone already
    };
    let raw = parent.0 as isize;
    std::thread::spawn(move || {
        unsafe { WaitForSingleObject(windows::Win32::Foundation::HANDLE(raw as *mut _), INFINITE) };
        std::process::exit(0);
    });
}

/// Before anything else: positions and sizes in pixels, each screen at its own scale.
pub fn init() {
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
}

/// Whether this is the only agent running for the user.
pub fn first_instance() -> bool {
    unsafe {
        let h = CreateMutexW(None, true, w!("Local\\AnywhereComputerAgent"));
        let first = h.is_ok() && GetLastError() != ERROR_ALREADY_EXISTS;
        std::mem::forget(h);                     // held until the process ends
        first
    }
}

impl WinDesktop {
    /// The window with the keyboard's focus, as GET /near reads it whole: the one in the foreground, or where that is
    /// one of this agent's own (its panel), the frontmost app window that is not; and its app's open menus and popups
    /// (apps::popups); as their handles, the window first.
    fn focused(&self) -> Option<Vec<isize>> {
        let me = std::process::id();
        let front = unsafe { GetForegroundWindow() };
        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(front, Some(&mut pid)) };
        let window = if !front.is_invalid() && pid != me {
            front
        } else {
            self.apps.windows().into_iter().find(|w| w.pid != me)?.hwnd
        };
        Some(std::iter::once(window).chain(apps::popups(window)).map(|h| h.0 as isize).collect())
    }
}

pub fn desktop() -> Arc<dyn Desktop> {
    let input = Arc::new(Input::new());
    ui::init(input.clone());
    Arc::new(WinDesktop { screen: screen::Screen::new(), covered: Mutex::new(None), input, apps: apps::Apps::new(),
                          controls: controls::Controls::new() })
}

/// The agent's own thread, watching the user's keys too with `keys`: never returns.
pub fn run(agent: Arc<Agent>, keys: bool) -> ! {
    ui::run(agent, keys)
}

impl Desktop for WinDesktop {
    fn reads_controls(&self) -> bool {
        self.controls.is_some()
    }

    /// A reach that covers the screen reads the window with the keyboard's focus whole (controls::covers), from any
    /// point, NO_POINT too.
    fn near(&self, x: i32, y: i32, reach: i32, budget: Option<Duration>) -> Option<Value> {
        panel::stand_aside();                    // what is under the conversation panel, where the click goes
        let (w, h) = screen::logical();
        let whole = if crate::controls::covers(x as f64, y as f64, reach as f64, w, h) {
            match self.focused() {
                Some(window) => Some(window),
                None => return Some(crate::controls::near_json(&[], 0.0, false)),
            }
        } else {
            None
        };
        self.controls.as_ref().map(|c| c.near(x, y, reach, budget, whole))
    }

    fn element_at(&self, x: i32, y: i32) -> Option<Value> {
        panel::stand_aside();
        self.controls.as_ref().map(|c| c.at(x, y))
    }

    fn redraws(&self) -> Option<Arc<Redraws>> {
        None
    }

    fn quiet(&self) -> Option<Region> {
        screen::taskbar()                        // its clock ticks, and AnywhereComputer's mark moves in it as the user speaks
    }

    /// While the secure screen is up nothing can be read: then the screen as it was last seen, darkened, and across it
    /// what is up, so that who looks at it waits for the user and goes on once they have answered.
    fn grab(&self) -> Result<Frame, Error> {
        let grabbed = self.screen.grab();
        let mut covered = self.covered.lock().unwrap();
        if grabbed.is_err() && access::secure() {
            let shown = match covered.take() {
                Some(c) => c,
                None => match self.screen.last() {
                    Ok(last) => paint::covered(last, access::SECURE),
                    Err(_) => return grabbed,           // no screen to darken either: what the grab met
                },
            };
            return Ok(covered.insert(shown).clone());
        }
        *covered = None;
        grabbed
    }

    fn perform(&self, a: &Action) -> Result<(), Error> {
        panel::stand_aside();                    // the agent's clicks go through the conversation panel
        let at = a.point();
        let here = || at.unwrap_or_else(Input::pointer);
        let hold = keys::combo(&a.string("hold").unwrap_or_default()).0;
        let text = |k: &str| a.string(k).unwrap_or_default();
        match a.kind.as_str() {
            "click" => self.input.click(here(), &text("button"), a.int("count").unwrap_or(1), &hold),
            "mouse_down" | "mouse_up" => self.input.press(here(), a.kind == "mouse_down"),
            "move" => self.input.move_to(here(), 0.15),
            "drag" => self.input.drag(here(), 0.5),
            "keys" => self.input.combo(&text("combo")),
            "key_down" | "key_up" => self.input.key(&text("key"), a.kind == "key_down"),
            "type" => self.input.type_text(&text("text")),
            "scroll" => self.input.scroll(at, a.int("amount").unwrap_or(0), text("axis") == "h", &hold),
            "activate_app" => self.apps.activate(&text("app")),
            "open_with" => self.apps.open(&a.target, &text("app")),
            "press" | "select" | "set_value" => unable("Windows has no element refs yet: click where it is"),
            other => bad(format!("this desktop does not run {other}")),
        }
    }

    fn composed(&self, frame: &Frame, width: usize) -> Result<Frame, Error> {
        self.screen.composed(frame, width)
    }

    fn encode(&self, picture: &Frame, format: Format) -> Result<Vec<u8>, Error> {
        encode(picture, format).map_err(Error::Unable)
    }

    fn windows(&self) -> Vec<Value> {
        self.apps.list()
    }

    fn focus(&self) -> (String, String) {
        if let Some(c) = &self.controls {
            c.meet();
        }
        self.apps.focus()
    }

    fn elements(&self) -> Vec<Value> {
        Vec::new()
    }

    fn screen(&self) -> (f64, f64, f64) {
        let (w, h) = screen::logical();
        (w, h, screen::scale())
    }

    fn health(&self) -> Json {
        let keys = ui::keys_watched();
        match json!({"platform": "Windows", "apps": true, "permissions": {"screen": true, "input": true, "microphone": true},
                     "missing": [], "keys_watched": keys, "elements": false, "input": "sendinput"}) {
            Value::Object(m) => m,
            _ => Json::new(),
        }
    }

    fn show(&self, what: &Json) {
        ui::show(what);
    }

    fn open(&self, url: &str) -> bool {
        let r = unsafe { ShellExecuteW(None, w!("open"), &HSTRING::from(url), None, None, SW_SHOWNORMAL) };
        r.0 as isize > 32
    }

    fn has_microphone(&self) -> bool {
        mic::there()
    }

    fn microphone(&self, take: &mut dyn FnMut(&[u8]) -> bool) -> Result<(), Error> {
        mic::stream(take)
    }

    fn has_playing(&self) -> bool {
        true
    }

    fn playing(&self, take: &mut dyn FnMut(&[u8]) -> bool) -> Result<(), Error> {
        playing::stream(take)
    }
}
