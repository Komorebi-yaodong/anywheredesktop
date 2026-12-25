//! The keyboard as it stands at the window in front: which key types which character on that window's layout, whether
//! Caps Lock is on, and whether an input method there takes the letters typed.

use crate::keys;
use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
use windows::Win32::UI::Input::Ime::ImmGetDefaultIMEWnd;
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::WindowsAndMessaging::*;

const IMC_GETCONVERSIONMODE: u32 = 1; // WM_IME_CONTROL's questions (immdev.h)
const IMC_GETOPENSTATUS: u32 = 5;
const ANSWER_MS: u32 = 100;          // how long an input method is given to answer
const KEEP_STATE: u32 = 1 << 2;      // ToUnicodeEx: the keyboard's own state (a dead key waiting) is left alone
/// The editor of Windows 11's Notepad. It sets what is typed aside for later and reads the keyboard as it stands by
/// then: keys sent faster than a hand presses them, or characters, come out in another case and another order.
const LAGS: &str = "RichEditD2DPT";

pub struct Board {
    pub window: HWND,                // the one that takes the keys, and its thread
    thread: u32,
    layout: HKL,
}

/// What a window's input method answers (IMC_…); None when it has none or does not answer in time.
fn input_method(ime: HWND, what: u32) -> Option<u32> {
    if ime.is_invalid() {
        return None;
    }
    let mut answer = 0usize;
    let sent = unsafe {
        SendMessageTimeoutW(ime, WM_IME_CONTROL, WPARAM(what as usize), LPARAM(0), SMTO_ABORTIFHUNG, ANSWER_MS,
                            Some(&mut answer))
    };
    (sent.0 != 0).then_some(answer as u32)
}

/// Whether a modifier key is down other than `own`, the ones the agent holds itself: the user has a hand on it.
pub fn held(own: &[u16]) -> bool {
    [VK_CONTROL, VK_MENU, VK_SHIFT, VK_LWIN, VK_RWIN].iter()
        .any(|k| !own.contains(&k.0) && unsafe { GetAsyncKeyState(k.0 as i32) } < 0)
}

impl Board {
    pub fn now() -> Board {
        unsafe {
            let mut info = GUITHREADINFO { cbSize: std::mem::size_of::<GUITHREADINFO>() as u32, ..Default::default() };
            let known = GetGUIThreadInfo(0, &mut info).is_ok() && !info.hwndFocus.is_invalid();
            let window = if known { info.hwndFocus } else { GetForegroundWindow() };
            let thread = GetWindowThreadProcessId(window, None);
            Board { window, thread, layout: GetKeyboardLayout(thread) }
        }
    }

    /// Whether the window that takes the keys cannot keep up with them, and takes text whole instead (LAGS).
    pub fn lags(&self) -> bool {
        let mut name = [0u16; 32];
        let n = unsafe { GetClassNameW(self.window, &mut name) }.max(0) as usize;
        String::from_utf16_lossy(&name[..n]) == LAGS
    }

    /// Whether an input method takes the letters typed: then text goes as characters, which it does not see.
    pub fn composes(&self) -> bool {
        let ime = unsafe { ImmGetDefaultIMEWnd(self.window) };
        keys::composes(self.layout.0 as usize as u16, input_method(ime, IMC_GETOPENSTATUS).map(|n| n != 0),
                       input_method(ime, IMC_GETCONVERSIONMODE))
    }

    /// Whether Caps Lock is on, as the thread of the window in front knows it: a thread's key state moves with the keys
    /// it reads, and this one reads none. Where the two cannot be joined (a console's window), this one asks for the
    /// state and takes the message that brings it.
    pub fn caps_lock(&self) -> bool {
        unsafe {
            let mine = GetCurrentThreadId();
            let other = self.thread != 0 && self.thread != mine;
            let joined = other && AttachThreadInput(mine, self.thread, true).as_bool();
            if !joined {
                GetKeyState(VK_CAPITAL.0 as i32);
                let _ = PeekMessageW(&mut MSG::default(), None, 0, 0, PM_NOREMOVE);
            }
            let on = GetKeyState(VK_CAPITAL.0 as i32) & 1 != 0;
            if joined {
                let _ = AttachThreadInput(mine, self.thread, false);
            }
            on
        }
    }

    pub fn scan(&self, vk: u16) -> u16 {
        unsafe { MapVirtualKeyExW(vk as u32, MAPVK_VK_TO_VSC, Some(self.layout)) as u16 }
    }

    /// The key for `ch` and what the layout holds with it (1 shift, 2 Ctrl, 4 Alt); None when it has none.
    fn found(&self, ch: char) -> Option<(u16, u8)> {
        let unit = u16::try_from(ch as u32).ok()?;
        let r = unsafe { VkKeyScanExW(unit, self.layout) };
        (r != -1).then_some((r as u16 & 0xFF, (r as u16 >> 8) as u8))
    }

    /// The key whose cap shows `ch`, pressed by itself.
    pub fn cap(&self, ch: char) -> Option<u16> {
        self.found(ch).filter(|&(_, with)| with == 0).map(|(vk, _)| vk)
    }

    /// The key that types `ch` with Caps Lock on or off, and whether with shift.
    pub fn types(&self, ch: char, caps: bool) -> Option<(u16, bool)> {
        let cap = self.found(ch).filter(|&(_, with)| with <= 1).map(|(vk, _)| vk);
        keys::typed_by(ch, cap, &|vk, shift| {
            let mut held = [0u8; 256];
            held[VK_CAPITAL.0 as usize] = caps as u8;                      // the low bit: switched on
            held[VK_SHIFT.0 as usize] = if shift { 0x80 } else { 0 };           // the high bit: held down
            let mut made = [0u16; 8];
            let n = unsafe { ToUnicodeEx(vk as u32, self.scan(vk) as u32, &held, &mut made, KEEP_STATE, Some(self.layout)) };
            (n == 1).then(|| char::from_u32(made[0] as u32)).flatten()          // below 0: a dead key
        })
    }
}
