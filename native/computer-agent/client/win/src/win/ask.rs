//! A small box asking the user for one setting (model_menu::Question): its heading, a line under it, then a field
//! that hides what is typed for a secret, a list to pick from, or plain text with what is there now; OK and Cancel.
//! Enter is OK and Esc is Cancel. It runs its own message loop on the agent's thread until it is answered, as the
//! tray's menu does.

use super::paint::font;
use super::screen::scale;
use crate::lang;
use crate::model_menu::Question;
use std::cell::RefCell;
use windows::core::{w, HSTRING, PCWSTR};
use windows::Win32::Foundation::*;
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Input::KeyboardAndMouse::SetFocus;
use windows::Win32::UI::WindowsAndMessaging::*;

const FIELD: i32 = 10;
const IDOK_: i32 = 1;
const IDCANCEL_: i32 = 2;

thread_local! {
    static ANSWER: RefCell<Option<Option<String>>> = const { RefCell::new(None) };
}

fn field_text(hwnd: HWND) -> String {
    unsafe {
        let field = GetDlgItem(Some(hwnd), FIELD).unwrap_or_default();
        let n = GetWindowTextLengthW(field).max(0) as usize;
        let mut buf = vec![0u16; n + 1];
        let got = GetWindowTextW(field, &mut buf).max(0) as usize;
        String::from_utf16_lossy(&buf[..got])
    }
}

unsafe extern "system" fn proc_(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    match msg {
        WM_COMMAND => {
            let id = (w.0 & 0xFFFF) as i32;
            if id == IDOK_ || id == IDCANCEL_ {
                let answer = if id == IDOK_ { Some(field_text(hwnd)) } else { None };
                ANSWER.with(|a| *a.borrow_mut() = Some(answer));
                let _ = unsafe { DestroyWindow(hwnd) };
            }
            LRESULT(0)
        }
        WM_CLOSE => {
            ANSWER.with(|a| *a.borrow_mut() = Some(None));
            let _ = unsafe { DestroyWindow(hwnd) };
            LRESULT(0)
        }
        _ => unsafe { DefWindowProcW(hwnd, msg, w, l) },
    }
}

/// What the user typed or picked; None when they cancel.
pub fn ask(q: &Question) -> Option<String> {
    let k = |v: f64| (v * scale()).round() as i32;
    let (width, pad) = (k(440.0), k(16.0));
    let note_h = if q.note.is_empty() { 0 } else { k(36.0) };
    let height = k(150.0) + note_h;
    unsafe {
        let instance: HINSTANCE = GetModuleHandleW(None).unwrap_or_default().into();
        let wc = WNDCLASSW { lpfnWndProc: Some(proc_), hInstance: instance, lpszClassName: w!("AnywhereComputerAsk"),
                             hbrBackground: HBRUSH((COLOR_BTNFACE.0 + 1) as isize as *mut _),
                             hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(), ..Default::default() };
        RegisterClassW(&wc);
        let (sw, sh) = (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN));
        let Ok(hwnd) = CreateWindowExW(WS_EX_TOPMOST | WS_EX_DLGMODALFRAME, w!("AnywhereComputerAsk"), &HSTRING::from("AnywhereComputer"),
                                       WS_POPUP | WS_CAPTION | WS_SYSMENU, (sw - width) / 2, (sh - height) / 2, width,
                                       height, None, None, Some(instance), None) else { return None };
        let f = font(k(14.0));
        let child = |class: PCWSTR, text: &str, style: WINDOW_STYLE, r: (i32, i32, i32, i32), id: i32| {
            let c = CreateWindowExW(WINDOW_EX_STYLE(0), class, &HSTRING::from(text), WS_CHILD | WS_VISIBLE | style,
                                    r.0, r.1, r.2, r.3, Some(hwnd), Some(HMENU(id as isize as *mut _)), Some(instance), None)
                .unwrap_or_default();
            SendMessageW(c, WM_SETFONT, Some(WPARAM(f.0 as usize)), Some(LPARAM(1)));
            c
        };
        let inner = width - pad * 2 - k(6.0);
        child(w!("STATIC"), &q.heading, WINDOW_STYLE(0), (pad, pad, inner, k(22.0)), 0);
        if !q.note.is_empty() {
            child(w!("STATIC"), &q.note, WINDOW_STYLE(0), (pad, pad + k(24.0), inner, note_h), 0);
        }
        let y = pad + k(28.0) + note_h;
        let field = if q.choices.is_empty() {
            let style = WS_BORDER | WS_TABSTOP | WINDOW_STYLE(ES_AUTOHSCROLL as u32)
                | if q.secret { WINDOW_STYLE(ES_PASSWORD as u32) } else { WINDOW_STYLE(0) };
            child(w!("EDIT"), &q.value, style, (pad, y, inner, k(26.0)), FIELD)
        } else {
            let c = child(w!("COMBOBOX"), "", WS_TABSTOP | WS_VSCROLL | WINDOW_STYLE(CBS_DROPDOWNLIST as u32),
                          (pad, y, inner, k(200.0)), FIELD);
            for (i, choice) in q.choices.iter().enumerate() {
                let wide: Vec<u16> = choice.encode_utf16().chain([0]).collect();
                SendMessageW(c, CB_ADDSTRING, None, Some(LPARAM(wide.as_ptr() as isize)));
                if *choice == q.value {
                    SendMessageW(c, CB_SETCURSEL, Some(WPARAM(i)), None);
                }
            }
            c
        };
        let (bw, bh, by) = (k(90.0), k(28.0), y + k(40.0));
        child(w!("BUTTON"), &lang::tr("Cancel", &[]), WS_TABSTOP, (width - pad - bw - k(6.0), by, bw, bh), IDCANCEL_);
        child(w!("BUTTON"), &lang::tr("OK", &[]), WS_TABSTOP | WINDOW_STYLE(BS_DEFPUSHBUTTON as u32),
              (width - pad - bw * 2 - k(14.0), by, bw, bh), IDOK_);
        ANSWER.with(|a| *a.borrow_mut() = None);
        let _ = ShowWindow(hwnd, SW_SHOW);
        let _ = SetForegroundWindow(hwnd);
        let _ = SetFocus(Some(field));
        let mut msg = MSG::default();
        while ANSWER.with(|a| a.borrow().is_none()) && GetMessageW(&mut msg, None, 0, 0).as_bool() {
            if IsDialogMessageW(hwnd, &msg).as_bool() {
                continue;
            }
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        let _ = DeleteObject(f.into());
        ANSWER.with(|a| a.borrow_mut().take()).flatten()
    }
}
