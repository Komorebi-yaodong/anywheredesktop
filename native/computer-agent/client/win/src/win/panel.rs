//! The conversation panel's window (its look is chat.rs), at the right of the screen until the user puts it elsewhere. It
//! scrolls with the wheel, moves by its top bar and resizes by its edges and corners (a double click on one brings back
//! the size and place it opens with), opens the menu with its ⋯ and closes with its ×, and follows a new line only
//! while the user is at its end. It is left out of the agent's own picture, so the model sees what is under it, and it
//! lets the agent's clicks through while the agent acts (stand_aside), taking the user's again once their pointer comes
//! back onto it (hand_back): the same panel as the Mac's (client/mac/Sources/AnywhereComputerMac/ChatPanel.swift).

use super::paint::{put, Gdi};
use super::screen::{scale, Dib};
use crate::chat::{Chat, HEADER};
use crate::seat::{Hold, Seat, LEAST};
use crate::settings::Place;
use crate::transcript::Conversation;
use crate::wire::Json;
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::{Mutex, OnceLock};
use windows::core::w;
use windows::Win32::Foundation::*;
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::WindowsAndMessaging::*;

const WM_LINES: u32 = WM_APP + 20;
const BUTTON: f64 = 36.0;           // logical units: the ⋯ and the × at the ends of the top bar, for the pointer
const STEP: f64 = 48.0;             // logical units a notch of the wheel scrolls

/// What the panel asks of the rest of the agent.
pub struct Asks {
    pub menu: fn(),                 // the ⋯: the menu of the tray icon, which sits above the panel
    pub placed: fn(Option<Place>),  // the user put it somewhere (None: back where it opens)
}

struct Panel {
    talk: Mutex<Conversation>,
    asks: OnceLock<Asks>,
    place: Mutex<Option<Place>>,     // where the user put it; None: where it opens
    back: Mutex<i32>,                // pixels scrolled back from the end
    hwnd: AtomicIsize,
    aside: AtomicBool,
}

fn panel() -> &'static Panel {
    static P: OnceLock<Panel> = OnceLock::new();
    P.get_or_init(|| Panel { talk: Mutex::new(Conversation::default()), asks: OnceLock::new(), place: Mutex::new(None),
                             back: Mutex::new(0), hwnd: AtomicIsize::new(0), aside: AtomicBool::new(false) })
}

fn hwnd() -> Option<HWND> {
    let h = panel().hwnd.load(Ordering::Relaxed);
    (h != 0).then(|| HWND(h as *mut _))
}

fn k(v: f64) -> i32 {
    (v * scale()).round() as i32
}

/// A line of the conversation, from any thread.
pub fn add(line: &Json) {
    if panel().talk.lock().unwrap().add(line) {
        if let Some(h) = hwnd() {
            unsafe {
                let _ = PostMessageW(Some(h), WM_LINES, WPARAM(0), LPARAM(0));
            }
        }
    }
}

pub fn shown() -> bool {
    hwnd().map_or(false, |h| unsafe { IsWindowVisible(h).as_bool() })
}

/// Show or hide the panel; on the agent's thread.
pub fn show(on: bool) {
    let Some(h) = hwnd() else { return };
    unsafe {
        if on {
            *panel().back.lock().unwrap() = 0;
            render(h);
            let _ = ShowWindow(h, SW_SHOWNOACTIVATE);
        } else {
            let _ = ShowWindow(h, SW_HIDE);
        }
    }
}

fn set_transparent(on: bool) {
    let Some(h) = hwnd() else { return };
    if panel().aside.swap(on, Ordering::Relaxed) == on {
        return;
    }
    unsafe {
        let ex = GetWindowLongPtrW(h, GWL_EXSTYLE);
        let t = WS_EX_TRANSPARENT.0 as isize;
        SetWindowLongPtrW(h, GWL_EXSTYLE, if on { ex | t } else { ex & !t });
    }
}

/// The agent is about to act: its clicks go through the panel to what is under it. From any thread.
pub fn stand_aside() {
    set_transparent(true);
}

/// The user's pointer is on the panel: it takes their clicks, drags and scrolls again.
pub fn hand_back() {
    set_transparent(false);
}

fn seat(r: RECT) -> Seat {
    Seat { left: r.left, top: r.top, width: r.right - r.left, height: r.bottom - r.top }
}

/// The window's place now.
fn now(h: HWND) -> Seat {
    let mut r = RECT::default();
    unsafe {
        let _ = GetWindowRect(h, &mut r);
    }
    seat(r)
}

/// Whether a point in screen pixels is on the panel as it shows.
pub fn contains(x: i32, y: i32) -> bool {
    let Some(h) = hwnd() else { return false };
    let s = now(h);
    shown() && (s.left..s.left + s.width).contains(&x) && (s.top..s.top + s.height).contains(&y)
}

/// The work area of the primary screen, or of the one nearest to a place on the desktop.
fn work_area(near: Option<Seat>) -> Seat {
    unsafe {
        let at = near.map_or(RECT::default(), |s| RECT { left: s.left, top: s.top, right: s.left + s.width, bottom: s.top + s.height });
        let screen = MonitorFromRect(&at, if near.is_some() { MONITOR_DEFAULTTONEAREST } else { MONITOR_DEFAULTTOPRIMARY });
        let mut info = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
        let _ = GetMonitorInfoW(screen, &mut info);
        seat(info.rcWork)
    }
}

/// Where the panel is to be: where the user put it, kept on the screens there are, or where it opens.
fn wanted() -> Seat {
    let s = scale();
    match *panel().place.lock().unwrap() {
        Some(p) => {
            let put = Seat::of(p, s);
            put.within(work_area(Some(put)), s)
        }
        None => Seat::home(work_area(None), s),
    }
}

/// The window put where it is to be, and drawn there.
fn settle(h: HWND) {
    let s = wanted();
    unsafe {
        let _ = SetWindowPos(h, Some(HWND_TOPMOST), s.left, s.top, s.width, s.height, SWP_NOACTIVATE);
    }
    render(h);
}

/// The user put the panel at `place` (None: back where it opens).
fn placed(place: Option<Place>) {
    *panel().place.lock().unwrap() = place;
    if let Some(asks) = panel().asks.get() {
        (asks.placed)(place);
    }
}

/// The panel's window, hidden, where the user last put it; on the agent's thread.
pub fn create(place: Option<Place>, asks: Asks) {
    *panel().place.lock().unwrap() = place;
    let _ = panel().asks.set(asks);
    let s = wanted();
    unsafe {
        let instance: HINSTANCE = GetModuleHandleW(None).unwrap_or_default().into();
        let wc = WNDCLASSW { lpfnWndProc: Some(proc_), hInstance: instance, lpszClassName: w!("AnywhereComputerPanel"),
                             hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(), ..Default::default() };
        RegisterClassW(&wc);
        let Ok(h) = CreateWindowExW(WS_EX_LAYERED | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
                                    w!("AnywhereComputerPanel"), w!("AnywhereComputer"), WS_POPUP, s.left, s.top, s.width, s.height, None,
                                    None, Some(instance), None) else { return };
        let _ = SetWindowDisplayAffinity(h, WDA_EXCLUDEFROMCAPTURE);
        panel().hwnd.store(h.0 as isize, Ordering::Relaxed);
    }
}

/// The panel drawn anew; on the agent's thread.
fn render(h: HWND) {
    let s = now(h);
    let Ok(d) = Dib::new(s.width, s.height) else { return };
    {
        let (talk, mut back) = (panel().talk.lock().unwrap(), panel().back.lock().unwrap());
        *back = Chat::new(&Gdi, scale()).draw(d.pixels(), s.width, s.height, &talk.lines, *back);
    }
    put(h, &d, (s.left, s.top));
}

/// Windows' name for an edge or a corner, which it resizes the window by and shows the arrows for.
fn hit(hold: Hold) -> u32 {
    match hold {
        (-1, -1) => HTTOPLEFT,
        (0, -1) => HTTOP,
        (1, -1) => HTTOPRIGHT,
        (-1, 0) => HTLEFT,
        (1, 0) => HTRIGHT,
        (-1, 1) => HTBOTTOMLEFT,
        (0, 1) => HTBOTTOM,
        _ => HTBOTTOMRIGHT,
    }
}

fn point(l: LPARAM) -> (i32, i32) {
    ((l.0 & 0xFFFF) as i16 as i32, ((l.0 >> 16) & 0xFFFF) as i16 as i32)
}

unsafe extern "system" fn proc_(h: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    match msg {
        WM_LINES | WM_SIZE => {
            if unsafe { IsWindowVisible(h).as_bool() } {
                render(h);
            }
            LRESULT(0)
        }
        WM_MOUSEWHEEL => {
            let notches = ((w.0 >> 16) as i16) as f64 / 120.0;
            *panel().back.lock().unwrap() += (notches * k(STEP) as f64) as i32;
            render(h);
            LRESULT(0)
        }
        WM_NCHITTEST => {
            let (s, (x, y)) = (now(h), point(l));
            let (x, y) = (x - s.left, y - s.top);
            if let Some(hold) = s.hold(x, y, scale()) {
                return LRESULT(hit(hold) as isize);
            }
            let bar = y < k(HEADER) && x >= k(BUTTON) && x < s.width - k(BUTTON);   // moves it, but for its ⋯ and ×
            LRESULT(if bar { HTCAPTION } else { HTCLIENT } as isize)
        }
        WM_NCLBUTTONDBLCLK if w.0 as u32 != HTCAPTION => {
            placed(None);
            settle(h);
            LRESULT(0)
        }
        WM_GETMINMAXINFO => {
            let least = unsafe { &mut (*(l.0 as *mut MINMAXINFO)).ptMinTrackSize };
            (least.x, least.y) = (k(LEAST.0), k(LEAST.1));
            LRESULT(0)
        }
        WM_MOVING | WM_SIZING => {                          // a window that never takes the focus follows the pointer
            let s = seat(unsafe { *(l.0 as *const RECT) });  // only when moved here
            unsafe {
                let _ = SetWindowPos(h, None, s.left, s.top, s.width, s.height, SWP_NOACTIVATE | SWP_NOZORDER);
            }
            LRESULT(1)
        }
        WM_EXITSIZEMOVE => {
            let s = now(h);
            if s != wanted() {                              // a click that moved nothing puts it nowhere
                placed(Some(s.place(scale())));
            }
            LRESULT(0)
        }
        WM_LBUTTONUP => {
            let (x, y) = point(l);
            if y < k(HEADER) && x >= now(h).width - k(BUTTON) {
                show(false);
            } else if y < k(HEADER) && x < k(BUTTON) {
                if let Some(asks) = panel().asks.get() {
                    (asks.menu)();
                }
            }
            LRESULT(0)
        }
        WM_MOUSEACTIVATE => LRESULT(MA_NOACTIVATE as isize),
        WM_DISPLAYCHANGE => {
            settle(h);
            LRESULT(0)
        }
        _ => unsafe { DefWindowProcW(h, msg, w, l) },
    }
}
