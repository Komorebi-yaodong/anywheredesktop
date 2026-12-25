//! What Windows keeps from an ordinary program. Its secure screen (the prompt that asks whether an app may change the
//! computer, the lock screen) can be neither read nor touched. A window of a program run as administrator can be read
//! only: a click on one is dropped, and while one is in front every click and key is, wherever it goes. SendInput says
//! all the same that they went, so this is looked at first.

use crate::wire::{unable, Error};
use std::sync::OnceLock;
use windows::Win32::Foundation::{CloseHandle, ERROR_ACCESS_DENIED, HANDLE, HWND, POINT};
use windows::Win32::Security::{GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TokenIntegrityLevel,
    TOKEN_MANDATORY_LABEL, TOKEN_QUERY};
use windows::Win32::System::StationsAndDesktops::{CloseDesktop, OpenInputDesktop, DESKTOP_CONTROL_FLAGS, DESKTOP_READOBJECTS};
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION};
use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId, WindowFromPoint};

/// What the model is told while the secure screen is up, in its picture and for an action.
pub const SECURE: &str = "Windows shows its secure screen: it asks whether an app may make changes to this computer, or the \
                          computer is locked. No program can see that screen or act on it. Only the user can answer it.";
const ADMINISTRATOR: &str = "a window of a program run as administrator is in the way: Windows lets no other program click \
                             on it, nor click or type at all while it is in front. The user can do this part, or start \
                             AnywhereComputer from a terminal run as administrator";

/// Whether the secure screen is up: the desktop that takes the input is one this program may not open.
pub fn secure() -> bool {
    match unsafe { OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS) } {
        Ok(desktop) => {
            let _ = unsafe { CloseDesktop(desktop) };
            false
        }
        Err(e) => e.code() == ERROR_ACCESS_DENIED.to_hresult(),
    }
}

/// A process's integrity level: it can send input to those of its own level and below.
fn level(process: HANDLE) -> windows::core::Result<u32> {
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(process, TOKEN_QUERY, &mut token)?;
        let mut told = [0u64; 32];                            // the label, and after it the identifier it points to
        let mut n = 0;
        let read = GetTokenInformation(token, TokenIntegrityLevel, Some(told.as_mut_ptr() as *mut _),
                                       std::mem::size_of_val(&told) as u32, &mut n);
        let _ = CloseHandle(token);
        read?;
        let id = (*(told.as_ptr() as *const TOKEN_MANDATORY_LABEL)).Label.Sid;
        Ok(*GetSidSubAuthority(id, (*GetSidSubAuthorityCount(id)).saturating_sub(1) as u32))
    }
}

/// Whether a window's program is above this one: at a higher level, or one that may not even be asked (run as another
/// user who is an administrator).
fn above(window: HWND) -> bool {
    static OWN: OnceLock<u32> = OnceLock::new();
    let own = *OWN.get_or_init(|| level(unsafe { GetCurrentProcess() }).unwrap_or(u32::MAX));
    let mut pid = 0;
    unsafe { GetWindowThreadProcessId(window, Some(&mut pid)) };
    if pid == 0 || own == u32::MAX {
        return false;
    }
    let theirs = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.and_then(|process| {
        let level = level(process);
        let _ = unsafe { CloseHandle(process) };
        level
    });
    match theirs {
        Ok(level) => level > own,
        Err(e) => e.code() == ERROR_ACCESS_DENIED.to_hresult(),
    }
}

/// Fails when Windows would drop what is sent, to the pixel `at` if it goes to one.
pub fn check(at: Option<POINT>) -> Result<(), Error> {
    if secure() {
        return unable(SECURE);
    }
    let front = unsafe { GetForegroundWindow() };
    if above(front) || at.is_some_and(|p| above(unsafe { WindowFromPoint(p) })) {
        return unable(ADMINISTRATOR);
    }
    Ok(())
}
