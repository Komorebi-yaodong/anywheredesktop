//! The agent's hands: mouse, keyboard and wheel events sent as the user's own would come (SendInput), each marked
//! so the watch on the user's hand can tell them from the user's. Positions arrive in logical units and go out in
//! pixels of the primary screen. Text goes as the keys that type it (keys::strokes), and as Unicode characters where
//! the keyboard has no key for them or an input method (Pinyin, say) would catch the letters; an editor that cannot keep
//! up with keys is given it whole (Board::lags). Nothing goes while the user holds a modifier, which would make a shortcut
//! of a letter, or where Windows would drop it without a word (ready).

use super::access;
use super::board::{held, Board};
use super::screen::{pixels, scale};
use crate::keys::{self, KeyStroke, Modifier, Typed};
use crate::wire::{bad, unable, Error};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use windows::core::HSTRING;
use windows::Win32::Foundation::{HWND, LPARAM, POINT, WPARAM};
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::WindowsAndMessaging::{GetCursorPos, SendMessageTimeoutW, SMTO_ABORTIFHUNG};

/// Set on every event the agent sends (dwExtraInfo).
pub const MARK: usize = 0x05D_0A6E;
/// The message that puts text into an edit control (winuser.h).
const EM_REPLACESEL: u32 = 0xC2;
/// What one notch of a wheel sends.
const NOTCH: i32 = 120;
/// Between keys typed, as a fast hand leaves.
const KEY_GAP: Duration = Duration::from_millis(2);
/// How long the user may hold a modifier before what waits for it is given up.
const PATIENCE: Duration = Duration::from_secs(5);
/// What an editor is given to take a text put in it whole.
const TAKE_MS: u32 = 5000;

pub struct Input {
    left: Mutex<(f64, f64)>,     // where the last action left the pointer, in logical units
    down: Mutex<Vec<u16>>,       // the modifiers an action has pressed and not let go of yet
}

fn mouse(flags: MOUSE_EVENT_FLAGS, dx: i32, dy: i32, data: i32) -> INPUT {
    INPUT { r#type: INPUT_MOUSE, Anonymous: INPUT_0 { mi: MOUSEINPUT { dx, dy, mouseData: data as u32, dwFlags: flags,
        time: 0, dwExtraInfo: MARK } } }
}

/// A key down or up, its scan code with it: an app that reads the keyboard's own codes gets that.
fn key(board: &Board, vk: u16, down: bool) -> INPUT {
    let mut flags = if down { KEYBD_EVENT_FLAGS(0) } else { KEYEVENTF_KEYUP };
    if keys::extended(vk) {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: VIRTUAL_KEY(vk), wScan: board.scan(vk),
        dwFlags: flags, time: 0, dwExtraInfo: MARK } } }
}

fn unicode(unit: u16, down: bool) -> INPUT {
    let flags = if down { KEYEVENTF_UNICODE } else { KEYEVENTF_UNICODE | KEYEVENTF_KEYUP };
    INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: VIRTUAL_KEY(0), wScan: unit,
        dwFlags: flags, time: 0, dwExtraInfo: MARK } } }
}

/// Send events as one batch, nothing of the user's in between.
pub fn send(events: &[INPUT]) -> Result<(), Error> {
    if events.is_empty() {
        return Ok(());
    }
    let n = unsafe { SendInput(events, std::mem::size_of::<INPUT>() as i32) };
    if n as usize != events.len() {
        access::check(None)?;                                // why, where it is known
        return unable("Windows held the input back");
    }
    Ok(())
}

/// The pixel of the primary screen a point in logical units is on.
fn pixel(p: (f64, f64)) -> POINT {
    let s = scale();
    POINT { x: (p.0 * s).floor() as i32, y: (p.1 * s).floor() as i32 }
}

/// The pointer to a point in logical units, in SendInput's absolute coordinates (0 to 65535 across the primary screen).
fn move_to(x: f64, y: f64) -> INPUT {
    let ((w, h), p) = (pixels(), pixel((x, y)));
    let to = |v: i32, n: i32| ((v as f64 + 0.5) * 65536.0 / n as f64).round().clamp(0.0, 65535.0) as i32;
    mouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE, to(p.x, w), to(p.y, h), 0)
}

fn find(board: &Board, name: &str) -> Result<(u16, bool), Error> {
    keys::key(name, Some(&|ch| board.cap(ch))).map_or_else(|| bad(format!("no key named {name}")), Ok)
}

fn modifiers(board: &Board, mods: &[Modifier], down: bool) -> Vec<INPUT> {
    let codes: Vec<u16> = mods.iter().filter_map(|m| m.vk()).collect();
    if down {
        codes.iter().map(|&c| key(board, c, true)).collect()
    } else {
        codes.iter().rev().map(|&c| key(board, c, false)).collect()
    }
}

/// Keys pressed and released, `mods` held round them.
fn pressed(board: &Board, mods: &[Modifier], keys: &[u16]) -> Result<(), Error> {
    let mut events = modifiers(board, mods, true);
    events.extend(keys.iter().map(|&k| key(board, k, true)));
    events.extend(keys.iter().rev().map(|&k| key(board, k, false)));
    events.extend(modifiers(board, mods, false));
    send(&events)
}

/// Text as typed characters, keys aside.
fn characters(text: &str) -> Result<(), Error> {
    let units: Vec<u16> = text.encode_utf16().collect();
    for chunk in units.chunks(32) {
        send(&chunk.iter().flat_map(|&u| [unicode(u, true), unicode(u, false)]).collect::<Vec<_>>())?;
    }
    Ok(())
}

/// Text put into an editor at its caret, in place of what is selected, as one change that its undo takes back.
fn put_in(editor: HWND, text: &str) -> Result<(), Error> {
    let lines = HSTRING::from(text.replace("\r\n", "\n").replace('\n', "\r\n"));
    let taken = unsafe {
        SendMessageTimeoutW(editor, EM_REPLACESEL, WPARAM(1), LPARAM(lines.as_ptr() as isize), SMTO_ABORTIFHUNG, TAKE_MS, None)
    };
    if taken.0 == 0 {
        return unable("the window in front did not take the text");
    }
    Ok(())
}

impl Input {
    pub fn new() -> Input {
        Input { left: Mutex::new((-1e9, -1e9)), down: Mutex::new(Vec::new()) }
    }

    /// Where the last action left the pointer, in logical units.
    pub fn placed(&self) -> (f64, f64) {
        *self.left.lock().unwrap()
    }

    fn leave(&self, p: (f64, f64)) {
        *self.left.lock().unwrap() = p;
    }

    /// Until the user has let go of the modifiers they hold (a tap on the key to speak, say); fails when they do not, or
    /// when Windows would drop what is sent (to `at`, for what goes to a point).
    fn ready(&self, at: Option<(f64, f64)>) -> Result<(), Error> {
        let own = self.down.lock().unwrap().clone();
        let until = Instant::now() + PATIENCE;
        while held(&own) {
            if Instant::now() > until {
                return unable("a modifier key is held down on the keyboard, so this was not done");
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        access::check(at.map(pixel))
    }

    /// Where the pointer is, in logical units.
    pub fn pointer() -> (f64, f64) {
        let mut p = POINT::default();
        unsafe {
            let _ = GetCursorPos(&mut p);
        }
        let s = scale();
        (p.x as f64 / s, p.y as f64 / s)
    }

    pub fn click(&self, at: (f64, f64), button: &str, count: i64, hold: &[Modifier]) -> Result<(), Error> {
        let (down, up) = match button {
            "right" => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
            "middle" => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
            _ => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
        };
        self.ready(Some(at))?;
        let board = Board::now();
        let mut first = modifiers(&board, hold, true);
        first.push(move_to(at.0, at.1));                     // over the place first, as a hand would be
        send(&first)?;
        for n in 1..=count.clamp(1, 3) {
            if n > 1 {
                std::thread::sleep(Duration::from_millis(20));
            }
            send(&[mouse(down, 0, 0, 0), mouse(up, 0, 0, 0)])?;
        }
        send(&modifiers(&board, hold, false))?;
        self.leave(at);
        Ok(())
    }

    /// The left button down or up at a point; up goes whatever the user holds, or the button would stay down.
    pub fn press(&self, at: (f64, f64), down: bool) -> Result<(), Error> {
        if down {
            self.ready(Some(at))?;
        }
        let b = if down { MOUSEEVENTF_LEFTDOWN } else { MOUSEEVENTF_LEFTUP };
        send(&[move_to(at.0, at.1), mouse(b, 0, 0, 0)])?;
        self.leave(at);
        Ok(())
    }

    pub fn move_to(&self, p: (f64, f64), duration: f64) -> Result<(), Error> {
        access::check(None)?;
        let start = Input::pointer();
        let steps = ((duration / 0.016) as usize).max(1);
        for i in 1..=steps {
            let t = i as f64 / steps as f64;
            send(&[move_to(start.0 + (p.0 - start.0) * t, start.1 + (p.1 - start.1) * t)])?;
            if i < steps {
                std::thread::sleep(Duration::from_secs_f64(duration / steps as f64));
            }
        }
        self.leave(p);
        Ok(())
    }

    /// Hold the left button from where the pointer is and move to `p`.
    pub fn drag(&self, p: (f64, f64), duration: f64) -> Result<(), Error> {
        let start = Input::pointer();
        self.ready(Some(start))?;
        send(&[move_to(start.0, start.1), mouse(MOUSEEVENTF_LEFTDOWN, 0, 0, 0)])?;
        let steps = ((duration / 0.016) as usize).max(5);
        for i in 1..=steps {
            let t = i as f64 / steps as f64;
            std::thread::sleep(Duration::from_secs_f64(duration / steps as f64));
            send(&[move_to(start.0 + (p.0 - start.0) * t, start.1 + (p.1 - start.1) * t)])?;
        }
        send(&[move_to(p.0, p.1), mouse(MOUSEEVENTF_LEFTUP, 0, 0, 0)])?;
        self.leave(p);
        Ok(())
    }

    /// `amount` notches, up (or right) when positive, at `at` or where the pointer is; action::MOST_NOTCHES at most.
    pub fn scroll(&self, at: Option<(f64, f64)>, amount: i64, horizontal: bool, hold: &[Modifier]) -> Result<(), Error> {
        self.ready(Some(at.unwrap_or_else(Input::pointer)))?;
        let board = Board::now();
        let mut events = Vec::new();
        if let Some(p) = at {
            events.push(move_to(p.0, p.1));
            self.leave(p);
        }
        events.extend(modifiers(&board, hold, true));
        let flag = if horizontal { MOUSEEVENTF_HWHEEL } else { MOUSEEVENTF_WHEEL };
        let step = if amount > 0 { NOTCH } else { -NOTCH };
        for _ in 0..crate::action::notches(amount).unsigned_abs() {
            events.push(mouse(flag, 0, 0, step));
        }
        events.extend(modifiers(&board, hold, false));
        send(&events)
    }

    /// A combo such as "ctrl+shift+k": the modifiers down, the keys pressed and released, the modifiers up.
    pub fn combo(&self, text: &str) -> Result<(), Error> {
        self.ready(None)?;
        let board = Board::now();
        let (mut mods, names) = keys::combo(text);
        let found = names.iter().map(|n| find(&board, n)).collect::<Result<Vec<_>, _>>()?;
        if found.iter().any(|k| k.1) && !mods.contains(&Modifier::Shift) {
            mods.push(Modifier::Shift);
        }
        pressed(&board, &mods, &found.iter().map(|k| k.0).collect::<Vec<_>>())
    }

    /// One key down or up, a modifier or not.
    pub fn key(&self, name: &str, down: bool) -> Result<(), Error> {
        if down {
            access::check(None)?;
        }
        let board = Board::now();
        let vk = match keys::modifier(name).map(|m| m.vk()) {
            Some(vk) => {
                let mut held = self.down.lock().unwrap();
                held.retain(|&k| Some(k) != vk);
                held.extend(vk.filter(|_| down));
                vk
            }
            None => Some(find(&board, name)?.0),
        };
        vk.map_or(Ok(()), |vk| send(&[key(&board, vk, down)]))
    }

    /// Text typed at the focus: as the keys that type it, a line break as the return key and a tab as the tab key; what
    /// the keyboard has no key for as characters, and all of it when an input method takes the letters.
    pub fn type_text(&self, text: &str) -> Result<(), Error> {
        let board = Board::now();
        if board.lags() {
            self.ready(None)?;
            return put_in(board.window, text);
        }
        let (composes, caps) = (board.composes(), board.caps_lock());
        for part in keys::typing(text) {
            let strokes = match part {
                Typed::Key(name) => vec![KeyStroke::Key { vk: find(&board, name)?.0, shift: false }],
                Typed::Text(s) if composes => vec![KeyStroke::Text(s)],
                Typed::Text(s) => keys::strokes(&s, &|ch| board.types(ch, caps)),
            };
            for stroke in strokes {
                self.ready(None)?;
                match stroke {
                    KeyStroke::Key { vk, shift } => {
                        pressed(&board, if shift { &[Modifier::Shift] } else { &[] }, &[vk])?;
                        std::thread::sleep(KEY_GAP);
                    }
                    KeyStroke::Text(s) => characters(&s)?,
                }
            }
        }
        Ok(())
    }
}
