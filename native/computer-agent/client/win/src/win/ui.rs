//! What the user sees and does on the agent's own thread, the one with the message loop: the overlay (a status
//! line at the top, a ring where the agent is about to act, a subtitle at the bottom with the words heard), the
//! tray icon and its menu, and the low-level hooks on the user's hand (their mouse moves and clicks; with --keys
//! their keys too, the key they tap to be heard and Esc). The user is heard all the time from the start, until they
//! turn it off: a tap on the key or a click on the tray icon ends it, then one starts a request and one stops it, and
//! two quickly bring it back. The overlay lets every click through and is left out of the agent's own picture.

use super::ask::ask;
use super::input::{Input, MARK};
use super::panel;
use super::paint::{lettered, put, text_width};
use super::screen::{pixels, scale, Dib};
use crate::agent::Agent;
use crate::canvas::lay;
use crate::hand::{CoreState, Outcome, Taps, TriggerKey, RIGHT_CTRL};
use crate::keys;
use crate::lang;
use crate::model_menu::{self, Act, Entry};
use crate::pose;
use crate::settings::Settings;
use crate::tray::{Look, TrayMark};
use crate::wire::{epoch, monotonic, Json};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use windows::core::{w, HSTRING, PCWSTR};
use windows::Win32::Foundation::*;
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};
use windows::Win32::UI::HiDpi::GetSystemMetricsForDpi;
use windows::Win32::UI::Shell::*;
use windows::Win32::UI::WindowsAndMessaging::*;

const WM_TRAY: u32 = WM_APP + 1;
const WM_REFRESH: u32 = WM_APP + 2;
const WM_TAPPED: u32 = WM_APP + 3;      // the trigger key, once or (wParam 1) twice quickly
const WM_ESCAPE: u32 = WM_APP + 4;
const WM_CAPTURED: u32 = WM_APP + 5;
const WM_SHOWN: u32 = WM_APP + 6;
const WM_VOICE: u32 = WM_APP + 7;       // the user speaks

const MOVE: usize = 1;              // the tray window's timer: the mark may look different

const LINE_STAYS: f64 = 3.0;        // seconds a status line stays, but for acting and choosing
const RING_STAYS: f64 = 1.5;
const CAPTION_STAYS: f64 = 4.0;     // seconds the subtitle stays after the last words came
const MOVED: f64 = 3.0;             // logical units the pointer may be from where the last action left it
const EVERY: f64 = 0.03;            // a moving pointer counts at most this often

#[derive(Default)]
struct Shown {
    line: String,
    line_until: Option<f64>,        // None: stays
    ring: Option<(f64, f64)>,
    ring_until: f64,
    caption: String,
    caption_until: f64,
}

pub struct Ui {
    input: Arc<Input>,
    agent: OnceLock<Arc<Agent>>,
    shown: Mutex<Shown>,
    trigger: Mutex<TriggerKey>,
    clicks: Mutex<Taps>,            // on the tray icon
    settings: Mutex<Settings>,
    status: Mutex<Json>,            // what the core last said about its providers, for the menu
    last_move: Mutex<f64>,
    keys_watched: AtomicBool,
    tray: AtomicIsize,
    overlay: AtomicIsize,
}

static UI: OnceLock<Ui> = OnceLock::new();

fn settings_file() -> std::path::PathBuf {
    crate::place::home().join("settings.json")
}

/// A setting changed, and kept for the next start.
fn set(change: impl FnOnce(&mut Settings)) {
    let mut s = ui().settings.lock().unwrap();
    change(&mut s);
    s.save(&settings_file());
}

pub fn init(input: Arc<Input>) {
    let s = Settings::load(&settings_file());
    let _ = UI.set(Ui { input, agent: OnceLock::new(), shown: Mutex::new(Shown::default()),
                        trigger: Mutex::new(TriggerKey::new(&s.trigger)), clicks: Mutex::new(Taps::default()),
                        settings: Mutex::new(s), status: Mutex::new(Json::new()),
                        last_move: Mutex::new(0.0), keys_watched: AtomicBool::new(false), tray: AtomicIsize::new(0),
                        overlay: AtomicIsize::new(0) });
}

fn ui() -> &'static Ui {
    UI.get().expect("ui::init first")
}

pub fn keys_watched() -> bool {
    UI.get().map_or(false, |u| u.keys_watched.load(Ordering::Relaxed))
}

fn post(to: &AtomicIsize, msg: u32, w: usize) {
    let h = to.load(Ordering::Relaxed);
    if h != 0 {
        unsafe {
            let _ = PostMessageW(Some(HWND(h as *mut _)), msg, WPARAM(w), LPARAM(0));
        }
    }
}

/// The overlay: {"status", "label", "ring": [x, y], "box": [x, y, w, h]} in logical units from the top left; {}
/// clears; {"caption"} alone sets the subtitle and leaves the rest as it is. From any thread.
pub fn show(what: &Json) {
    let Some(u) = UI.get() else { return };
    if let Some(line) = what.get("chat").and_then(Value::as_object) {
        panel::add(line);                           // a line of the conversation: the panel's alone
        return;
    }
    if let Some(status) = what.get("providers").and_then(Value::as_object) {
        *u.status.lock().unwrap() = status.clone(); // the core's providers: the menu's alone
        return;
    }
    let now = monotonic();
    {
        let mut s = u.shown.lock().unwrap();
        if let Some(text) = what.get("caption").and_then(Value::as_str) {
            s.caption = text.to_string();
            s.caption_until = now + CAPTION_STAYS;
            if what.len() == 1 {
                drop(s);
                post(&u.overlay, WM_SHOWN, 0);
                return;
            }
        } else if what.is_empty() {
            s.caption.clear();
        }
        let status = what.get("status").and_then(Value::as_str).unwrap_or("");
        let label = what.get("label").and_then(Value::as_str).unwrap_or("");
        let state = what.get("state").and_then(Value::as_str).unwrap_or("");
        s.line = if CoreState::idle(state) && label.is_empty() { String::new() } else {
            [status, label].iter().filter(|t| !t.is_empty()).copied().collect::<Vec<_>>().join(&lang::tr(": ", &[]))
        };
        let acting = CoreState::acts(state);
        s.line_until = if !s.line.is_empty() && !acting { Some(now + LINE_STAYS) } else { None };
        let num = |k: &str| what.get(k).and_then(Value::as_array).map_or(vec![], |a| a.iter().filter_map(Value::as_f64).collect::<Vec<f64>>());
        let (ring, boxed) = (num("ring"), num("box"));
        s.ring = if ring.len() == 2 { Some((ring[0], ring[1])) } else if boxed.len() == 4 {
            Some((boxed[0] + boxed[2] / 2.0, boxed[1] + boxed[3] / 2.0))
        } else { None };
        s.ring_until = now + RING_STAYS;
    }
    post(&u.overlay, WM_SHOWN, 0);
}

fn caption(text: &str) {
    let mut m = Json::new();
    m.insert("caption".into(), json!(text));
    show(&m);
}

// ------------------------------------------------------------------ drawing

/// A ring of `radius` and `width` pixels round (cx, cy), in system blue.
fn ring(canvas: &mut [u8], cw: i32, ch: i32, cx: f64, cy: f64, radius: f64, width: f64) {
    let reach = (radius + width) as i32 + 2;
    for y in (cy as i32 - reach).max(0)..(cy as i32 + reach).min(ch) {
        for x in (cx as i32 - reach).max(0)..(cx as i32 + reach).min(cw) {
            let d = ((x as f64 + 0.5 - cx).powi(2) + (y as f64 + 0.5 - cy).powi(2)).sqrt();
            let a = (width / 2.0 + 0.5 - (d - radius).abs()).clamp(0.0, 1.0);
            if a > 0.0 {
                let o = ((y * cw + x) * 4) as usize;
                canvas[o..o + 4].copy_from_slice(&[(255.0 * a) as u8, (122.0 * a) as u8, 0, (255.0 * a) as u8]);
            }
        }
    }
}

thread_local! {
    static CANVAS: std::cell::RefCell<Option<Dib>> = const { std::cell::RefCell::new(None) };
}

/// The overlay drawn anew as things stand; on the agent's thread.
fn render(hwnd: HWND) {
    let u = ui();
    let now = monotonic();
    let (w, h) = pixels();
    let s = scale();
    let (line, ring_at, cap) = {
        let mut sh = u.shown.lock().unwrap();
        if sh.line_until.map_or(false, |t| now >= t) {
            sh.line.clear();
            sh.line_until = None;
        }
        if now >= sh.ring_until {
            sh.ring = None;
        }
        if now >= sh.caption_until {
            sh.caption.clear();
        }
        (sh.line.clone(), sh.ring, sh.caption.clone())
    };
    CANVAS.with(|c| {
        let mut c = c.borrow_mut();
        if c.as_ref().map_or(true, |d| d.w != w || d.h != h) {
            *c = None;
            *c = Dib::new(w, h).ok();
            unsafe {
                let _ = SetWindowPos(hwnd, Some(HWND_TOPMOST), 0, 0, w, h, SWP_NOACTIVATE);
            }
        }
        let Some(d) = c.as_ref() else { return };
        let px = d.pixels();
        px.fill(0);
        let k = |v: f64| (v * s).round() as i32;
        if !line.is_empty() {
            let size = k(15.0);
            let mut text = line.clone();
            while text_width(&text, size) > w * 4 / 5 && text.chars().count() > 2 {
                text = text.chars().take(text.chars().count() - 2).collect::<String>() + "…";
                text = text.replacen("……", "…", 1);
            }
            if let Some(l) = lettered(&text, size, (k(12.0), k(6.0))) {
                lay(px, w, h, &l, (w - l.w) / 2, k(36.0), k(8.0));
            }
        }
        if !cap.is_empty() {
            let size = k(22.0);
            let mut text = cap.clone();
            let mut cut = false;
            while text_width(&text, size) > w * 3 / 4 && text.chars().count() > 1 {
                text = text.chars().skip(2).collect();     // a long sentence shows its latest words
                cut = true;
            }
            if cut {
                text = format!("…{text}");
            }
            if let Some(l) = lettered(&text, size, (k(16.0), k(8.0))) {
                lay(px, w, h, &l, (w - l.w) / 2, h - k(90.0) - l.h, k(10.0));
            }
        }
        if let Some((x, y)) = ring_at {
            ring(px, w, h, x * s, y * s, 18.0 * s, 3.0 * s);
        }
        put(hwnd, d, (0, 0));
    });
}

// ------------------------------------------------------------------ the tray icon

/// An icon of `n` by `n` pixels, BGRA with the colour not multiplied by the alpha.
fn icon(px: &[u8], n: i32) -> HICON {
    unsafe {
        let mut info = BITMAPINFO::default();
        info.bmiHeader = BITMAPINFOHEADER { biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32, biWidth: n,
            biHeight: -n, biPlanes: 1, biBitCount: 32, biCompression: BI_RGB.0, ..Default::default() };
        let mut bits = std::ptr::null_mut();
        let Ok(color) = CreateDIBSection(None, &info, DIB_RGB_COLORS, &mut bits, None, 0) else { return HICON::default() };
        std::ptr::copy_nonoverlapping(px.as_ptr(), bits as *mut u8, px.len());
        let mask = CreateBitmap(n, n, 1, 1, None);
        let ii = ICONINFO { fIcon: TRUE, xHotspot: 0, yHotspot: 0, hbmMask: mask, hbmColor: color };
        let h = CreateIconIndirect(&ii).unwrap_or_default();
        let _ = DeleteObject(color.into());
        let _ = DeleteObject(mask.into());
        h
    }
}

fn wide<const N: usize>(text: &str) -> [u16; N] {
    let mut out = [0u16; N];
    for (i, u) in text.encode_utf16().take(N - 1).enumerate() {
        out[i] = u;
    }
    out
}

/// Whether the user has the taskbar light (Settings, Personalisation, Colours).
fn light_taskbar() -> bool {
    let (mut light, mut size) = (0u32, std::mem::size_of::<u32>() as u32);
    let read = unsafe {
        RegGetValueW(HKEY_CURRENT_USER, w!("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize"),
                     w!("SystemUsesLightTheme"), RRF_RT_REG_DWORD, None, Some(&mut light as *mut u32 as *mut _),
                     Some(&mut size))
    };
    read.is_ok() && light != 0
}

/// Whether the user has Windows show no animations (Settings, Accessibility, Visual effects).
fn less_motion() -> bool {
    let mut moves = TRUE;
    let read = unsafe {
        SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0, Some(&mut moves as *mut _ as *mut _),
                              SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0))
    };
    read.is_ok() && !moves.as_bool()
}

/// How loud the user is; None while no core hears them, and the mark rests.
fn heard(agent: &Agent) -> Option<f64> {
    let s = agent.menu_state();
    (s.hears() && s.connected).then(|| agent.loudness.now())
}

/// The tray icon as the taskbar has it.
struct Tray {
    mark: TrayMark,
    look: Look,
    icon: HICON,
    due: f64,                       // when the mark is looked at next
}

thread_local! {
    static TRAY: std::cell::RefCell<Option<Tray>> = const { std::cell::RefCell::new(None) };
}

impl Tray {
    /// The mark as it stands now, handed to the taskbar when it looks different or its words (`tip`) are to change, and
    /// looked at again when it next may look different.
    fn show(&mut self, hwnd: HWND, how: NOTIFY_ICON_MESSAGE, tip: Option<&str>, heard: Option<f64>) {
        let now = monotonic();
        let made = self.mark.step(now, self.look, heard).map(|px| icon(px, self.look.size));
        let rest = heard.map(|_| self.mark.rest(now));
        self.due = rest.map_or(f64::INFINITY, |r| now + r);
        unsafe {
            match rest {
                Some(r) => { SetTimer(Some(hwnd), MOVE, (r * 1000.0) as u32, None); }
                None => { let _ = KillTimer(Some(hwnd), MOVE); }
            }
        }
        if made.is_none() && tip.is_none() {
            return;
        }
        let data = NOTIFYICONDATAW { cbSize: std::mem::size_of::<NOTIFYICONDATAW>() as u32, hWnd: hwnd, uID: 1,
            uFlags: NIF_ICON | NIF_MESSAGE | if tip.is_some() { NIF_TIP } else { NOTIFY_ICON_DATA_FLAGS(0) },
            uCallbackMessage: WM_TRAY, hIcon: made.unwrap_or(self.icon), szTip: wide(tip.unwrap_or("")), ..Default::default() };
        unsafe {
            let _ = Shell_NotifyIconW(how, &data);
        }
        if let Some(new) = made {
            let old = std::mem::replace(&mut self.icon, new);
            if !old.is_invalid() {
                unsafe {
                    let _ = DestroyIcon(old);
                }
            }
        }
    }
}

/// How to be heard and not, said in the conversation once a core first listens: with no microphone, or a core that takes
/// only what is typed, nothing is heard.
fn said_how() {
    static SAID: AtomicBool = AtomicBool::new(false);
    if !SAID.swap(true, Ordering::Relaxed) {
        let mut line = Json::new();
        for (k, v) in [("who", "note"), ("tone", "tip"), ("text", hint().as_str())] {
            line.insert(k.into(), json!(v));
        }
        panel::add(&line);
    }
}

/// The tray icon and its words as things stand, added or shown anew.
fn tray(hwnd: HWND, add: bool) {
    let Some(agent) = ui().agent.get() else { return };
    let s = agent.menu_state();
    if s.connected {
        said_how();
    }
    let size = unsafe { GetSystemMetricsForDpi(SM_CXSMICON, (scale() * 96.0) as u32) }.max(16);
    let look = Look { size, light: light_taskbar(), connected: s.connected, still: less_motion() };
    TRAY.with(|t| match t.try_borrow_mut() {
        Ok(mut t) => {
            let t = t.get_or_insert_with(|| Tray { mark: TrayMark::new((epoch() * 1e6) as u64), look,
                                                   icon: HICON::default(), due: f64::INFINITY });
            t.look = look;
            let tip = lang::tr("AnywhereComputer: {line}", &[("line", &s.line())]);
            t.show(hwnd, if add { NIM_ADD } else { NIM_MODIFY }, Some(&tip), heard(agent));
        }
        // Come in while the taskbar takes an icon (a message sent to this window is handled then): done after it.
        Err(_) => post(&ui().tray, WM_REFRESH, 0),
    });
}

/// The mark looked at again: when it is due, or at a voice while it keeps still until its next glance.
fn moved(hwnd: HWND, voice: bool) {
    let Some(agent) = ui().agent.get() else { return };
    TRAY.with(|t| {
        if let Some(t) = t.try_borrow_mut().ok().as_mut().and_then(|t| t.as_mut()) {
            if !voice || t.due - monotonic() > 1.0 / pose::FPS {
                t.show(hwnd, NIM_MODIFY, None, heard(agent));
            }
        }
    });
}

fn key_names() -> String {
    let codes = ui().settings.lock().unwrap().trigger.clone();
    codes.iter().map(|&c| keys::display_name(c)).collect::<Vec<_>>().join(&lang::tr(" or ", &[]))
}

/// How to be heard and not, as things stand: with the trigger key when the keys are watched, else with the tray icon.
fn hint() -> String {
    let always = ui().agent.get().map_or(true, |a| a.ear.always());
    match (keys_watched(), always) {
        (true, true) => lang::tr("Listening all the time; tap {keys} to stop listening", &[("keys", &key_names())]),
        (true, false) => lang::tr("Tap {keys} to start speaking and again to stop, twice quickly to be heard all the time",
                                  &[("keys", &key_names())]),
        // Windows 11 keeps a new icon behind the ^ until the user takes it out
        (false, true) => lang::tr("Listening all the time; click the tray icon (behind the ^ if it is not there) to stop listening", &[]),
        (false, false) => lang::tr("Click the tray icon (behind the ^ if it is not there) to start speaking and again to stop, twice quickly to be heard all the time", &[]),
    }
}

/// Whether the user is heard for this request, said on the screen.
fn said_listening(agent: &Agent) {
    let s = agent.menu_state();
    let stop = if keys_watched() { lang::tr("tap {keys} again to stop", &[("keys", &key_names())]) } else {
        lang::tr("click the tray icon again to stop", &[])
    };
    caption(&if !s.listening { String::new() } else if s.connected {
        lang::tr("Listening… ({stop})", &[("stop", &stop)])
    } else {
        lang::tr("Core not connected; nothing said is heard", &[])
    });
}

fn listen(on: bool) {
    let Some(agent) = ui().agent.get() else { return };
    agent.ear.set_listening(on);
    said_listening(agent);
}

/// The user chose to be heard all the time, or not to be: kept for the next start and said on the screen.
fn chose_always(on: bool) {
    set(|s| s.always = Some(on));
    caption(&match (on, keys_watched()) {
        (false, _) => lang::tr("Always listening: off", &[]),
        (true, true) => lang::tr("Always listening: on (tap {keys} to turn it off)", &[("keys", &key_names())]),
        (true, false) => lang::tr("Always listening: on (click the tray icon to turn it off)", &[]),
    });
}

/// The trigger key tapped or the tray icon clicked, once or twice quickly.
fn tapped(twice: bool) {
    let Some(agent) = ui().agent.get() else { return };
    match agent.ear.tapped(twice) {
        Some(always) => chose_always(always),
        None => said_listening(agent),
    }
}

fn set_keys(codes: Vec<u16>) {
    ui().trigger.lock().unwrap().codes = codes.iter().copied().collect();
    set(|s| s.trigger = codes);
    caption(&lang::tr("Shortcut: {keys}", &[("keys", &key_names())]));
}

fn menu(hwnd: HWND) {
    let Some(agent) = ui().agent.get() else { return };
    let s = agent.menu_state();
    unsafe {
        let Ok(m) = CreatePopupMenu() else { return };
        let add = |flags: MENU_ITEM_FLAGS, id: usize, text: &str| {
            let _ = AppendMenuW(m, flags, id, &HSTRING::from(text));
        };
        let status = ui().status.lock().unwrap().clone();
        let mut acts = Vec::new();
        build(m, &model_menu::entries(&status), &mut acts);
        add(MF_SEPARATOR, 0, "");
        add(MF_STRING | MF_GRAYED, 0, &hint());
        add(MF_STRING | MF_GRAYED, 0, &s.line());
        add(MF_SEPARATOR, 0, "");
        add(MF_STRING, 1, &s.listen_title());
        add(MF_STRING | if s.always { MF_CHECKED } else { MF_UNCHECKED }, 2, &lang::tr("Always listen (no key)", &[]));
        add(MF_STRING, 3, &lang::tr("Stop what is under way", &[]));
        add(MF_SEPARATOR, 0, "");
        add(MF_STRING, 7, &lang::tr(if panel::shown() { "Hide the conversation" } else { "Show the conversation" }, &[]));
        add(MF_SEPARATOR, 0, "");
        if keys_watched() {
            add(MF_STRING, 4, &lang::tr("Change the shortcut…", &[]));
            add(MF_STRING, 5, &lang::tr("Reset the shortcut to Right Ctrl", &[]));
            add(MF_SEPARATOR, 0, "");
        }
        add(MF_STRING, 6, &lang::tr("Quit AnywhereComputer", &[]));
        let mut p = POINT::default();
        let _ = GetCursorPos(&mut p);
        let _ = SetForegroundWindow(hwnd);
        let id = TrackPopupMenu(m, TPM_RETURNCMD | TPM_RIGHTBUTTON, p.x, p.y, None, hwnd, None).0 as usize;
        let _ = PostMessageW(Some(hwnd), WM_NULL, WPARAM(0), LPARAM(0));
        let _ = DestroyMenu(m);
        match id {
            1 => listen(!agent.ear.listening()),
            2 => {
                let always = !agent.ear.always();
                agent.ear.set_always(always);
                agent.ear.set_listening(false);
                chose_always(always);
            }
            3 => {
                listen(false);
                agent.hand.escaped(monotonic());              // as Esc: the core stops what is under way
            }
            4 => {
                caption(&lang::tr("Press the key you want to start speaking with (Esc gives up)", &[]));
                ui().trigger.lock().unwrap().capturing = true;
            }
            5 => set_keys(vec![RIGHT_CTRL]),
            7 => {
                let on = !panel::shown();
                panel::show(on);
                set(|s| s.panel = on);
            }
            n if n >= FIRST_ACT && n - FIRST_ACT < acts.len() => act(&agent, &acts[n - FIRST_ACT]),
            6 => {
                let data = NOTIFYICONDATAW { cbSize: std::mem::size_of::<NOTIFYICONDATAW>() as u32, hWnd: hwnd, uID: 1,
                                             ..Default::default() };
                let _ = Shell_NotifyIconW(NIM_DELETE, &data);
                crate::place::log("quit from the tray menu");
                std::process::exit(0);
            }
            _ => {}
        }
    }
}

const FIRST_ACT: usize = 100;        // the menu ids of the model part's choices, from here up

/// The model part of the menu put into `m`: a line to read as a grey item, a header too, a choice as an item whose
/// id finds its act in `acts`.
fn build(m: HMENU, entries: &[Entry], acts: &mut Vec<Act>) {
    unsafe {
        for e in entries {
            match e {
                Entry::Text { text, .. } | Entry::Header(text) => {
                    let _ = AppendMenuW(m, MF_STRING | MF_GRAYED, 0, &HSTRING::from(text.as_str()));
                }
                Entry::Separator => {
                    let _ = AppendMenuW(m, MF_SEPARATOR, 0, None);
                }
                Entry::Item { title, checked, act } => {
                    let mut flags = MF_STRING | if *checked { MF_CHECKED } else { MF_UNCHECKED };
                    let id = match act {
                        Some(a) => {
                            acts.push(a.clone());
                            FIRST_ACT + acts.len() - 1
                        }
                        None => {
                            flags |= MF_GRAYED;
                            0
                        }
                    };
                    let _ = AppendMenuW(m, flags, id, &HSTRING::from(title.as_str()));
                }
                Entry::Sub { title, checked, entries } => {
                    let Ok(sub) = CreatePopupMenu() else { continue };
                    build(sub, entries, acts);
                    let flags = MF_POPUP | if *checked { MF_CHECKED } else { MF_UNCHECKED };
                    let _ = AppendMenuW(m, flags, sub.0 as usize, &HSTRING::from(title.as_str()));
                }
            }
        }
    }
}

/// A choice in the model part done: its event to the core, after the boxes asking for what it needs (one each; a
/// box cancelled drops the choice).
fn act(agent: &Agent, a: &Act) {
    match a {
        Act::Post(event) => agent.inbox.post(event.clone()),
        Act::Ask { provider, title, fields, then } => {
            let mut given = Vec::new();
            for f in fields {
                let q = model_menu::question(title, f);
                let Some(v) = ask(&q).and_then(|typed| model_menu::given(&q, &typed)) else { return };
                given.push((f.get("name").and_then(Value::as_str).unwrap_or("").to_string(), v));
            }
            agent.inbox.post(model_menu::answered(provider, *then, &given));
        }
    }
}

static TASKBAR_CREATED: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

unsafe extern "system" fn tray_proc(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    match msg {
        WM_TRAY => {
            let event = (l.0 & 0xFFFF) as u32;
            if event == WM_RBUTTONUP {
                menu(hwnd);
            } else if event == WM_LBUTTONUP {               // a double click is two of these
                let click = ui().clicks.lock().unwrap().tap(monotonic());
                tapped(click == Outcome::Twice);
            }
        }
        WM_REFRESH | WM_SETTINGCHANGE | WM_DISPLAYCHANGE => tray(hwnd, false),    // the taskbar's colour and size too
        WM_TIMER if w.0 == MOVE => moved(hwnd, false),
        WM_VOICE => moved(hwnd, true),
        WM_TAPPED => tapped(w.0 == 1),
        WM_ESCAPE => {
            if ui().agent.get().map_or(false, |a| a.ear.listening()) {
                listen(false);
            }
        }
        WM_CAPTURED => {
            let vk = w.0 as u16;
            if vk == 0x1B {
                caption("");
            } else if TriggerKey::typing(vk) {
                caption(&lang::tr("{key} is a key for typing, not a good shortcut", &[("key", &keys::display_name(vk))]));
            } else {
                set_keys(vec![vk]);
            }
        }
        m if m != 0 && m == TASKBAR_CREATED.load(Ordering::Relaxed) => tray(hwnd, true),
        _ => return unsafe { DefWindowProcW(hwnd, msg, w, l) },
    }
    LRESULT(0)
}

unsafe extern "system" fn overlay_proc(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    match msg {
        WM_SHOWN | WM_TIMER | WM_DISPLAYCHANGE => {
            render(hwnd);
            LRESULT(0)
        }
        _ => unsafe { DefWindowProcW(hwnd, msg, w, l) },
    }
}

// ------------------------------------------------------------------ the user's hand

unsafe extern "system" fn keyboard(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 {
        let k = unsafe { &*(l.0 as *const KBDLLHOOKSTRUCT) };
        if k.dwExtraInfo != MARK {
            seen_key(k.vkCode as u16, matches!(w.0 as u32, WM_KEYDOWN | WM_SYSKEYDOWN));
        }
    }
    unsafe { CallNextHookEx(None, code, w, l) }
}

fn seen_key(vk: u16, down: bool) {
    let u = ui();
    let Some(agent) = u.agent.get() else { return };
    let now = monotonic();
    let (outcome, repeat) = {
        let mut t = u.trigger.lock().unwrap();
        let repeat = down && t.repeating(vk);
        (if down { t.key_down(vk, now) } else { t.key_up(vk, now) }, repeat)
    };
    match outcome {
        Outcome::Fired => post(&u.tray, WM_TAPPED, 0),
        Outcome::Twice => post(&u.tray, WM_TAPPED, 1),
        Outcome::Captured(vk) => post(&u.tray, WM_CAPTURED, vk as usize),
        Outcome::Mine => {}
        Outcome::None => {
            if !down || repeat || keys::is_modifier_vk(vk) {
                return;                                 // a modifier alone changes nothing on the screen
            }
            if vk == 0x1B {
                agent.hand.escaped(now);
                post(&u.tray, WM_ESCAPE, 0);
            } else {
                agent.hand.moved(true);
            }
        }
    }
}

unsafe extern "system" fn mouse(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 {
        let m = unsafe { &*(l.0 as *const MSLLHOOKSTRUCT) };
        if m.dwExtraInfo != MARK {
            seen_mouse(w.0 as u32, m.pt);
        }
    }
    unsafe { CallNextHookEx(None, code, w, l) }
}

fn seen_mouse(event: u32, pt: POINT) {
    let u = ui();
    let Some(agent) = u.agent.get() else { return };
    if panel::contains(pt.x, pt.y) {
        panel::hand_back();                         // the panel takes the user's clicks and scrolls again
        return;                                     // and moving on it is not the user's hand on the agent's work
    }
    match event {
        WM_MOUSEMOVE => {
            let now = monotonic();
            {
                let mut last = u.last_move.lock().unwrap();
                if now - *last < EVERY {
                    return;
                }
                let s = scale();
                let (x, y) = (pt.x as f64 / s, pt.y as f64 / s);
                let left = u.input.placed();
                if (x - left.0).abs() <= MOVED && (y - left.1).abs() <= MOVED {
                    return;
                }
                *last = now;
            }
            agent.hand.moved(false);
        }
        WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN | WM_XBUTTONDOWN | WM_MOUSEWHEEL | WM_MOUSEHWHEEL => {
            agent.hand.moved(true);
        }
        _ => {}
    }
}

// ------------------------------------------------------------------ the loop

fn window(class: PCWSTR, proc_: WNDPROC, ex: WINDOW_EX_STYLE, style: WINDOW_STYLE, size: (i32, i32)) -> HWND {
    unsafe {
        let instance: HINSTANCE = GetModuleHandleW(None).unwrap_or_default().into();
        let wc = WNDCLASSW { lpfnWndProc: proc_, hInstance: instance, lpszClassName: class, ..Default::default() };
        RegisterClassW(&wc);
        CreateWindowExW(ex, class, w!("AnywhereComputer"), style, 0, 0, size.0, size.1, None, None, Some(instance), None)
            .unwrap_or_default()
    }
}

/// The agent's thread: the overlay, the tray icon and the hooks (the keyboard's only with `keys`: enterprise
/// antivirus takes a program that watches every key for a key logger), then the message loop. Never returns.
pub fn run(agent: Arc<Agent>, keys: bool) -> ! {
    let u = ui();
    let _ = u.agent.set(agent.clone());
    agent.ear.set_always(u.settings.lock().unwrap().hears_always());
    unsafe {
        let instance: HINSTANCE = GetModuleHandleW(None).unwrap_or_default().into();
        if keys {
            if SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard), Some(instance), 0).is_ok() {
                u.keys_watched.store(true, Ordering::Relaxed);
                agent.hand.hearing();
            }
        }
        let m = SetWindowsHookExW(WH_MOUSE_LL, Some(mouse), Some(instance), 0);
        if m.is_err() {
            crate::place::log("the mouse hook could not be set: the user's hand is not watched");
        }
    }
    crate::place::log("computer use agent started headless");
    unsafe {
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
    crate::place::log("the message loop ended");
    std::process::exit(0);
}
