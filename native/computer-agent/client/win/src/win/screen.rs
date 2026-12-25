//! The primary screen: its size in pixels and in logical units, a grab of it (GDI's BitBlt, layered windows
//! included, the agent's own overlay left out by its display affinity), and the picture the host gets: one pixel a
//! logical unit, the pointer drawn in where it is.

use crate::frame::{shrink, Frame, Region};
use crate::wire::{unable, Error};
use std::collections::HashMap;
use std::sync::Mutex;
use windows::core::w;
use windows::Win32::Foundation::{POINT, RECT};
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
use windows::Win32::UI::WindowsAndMessaging::*;

/// The primary screen's size in pixels.
pub fn pixels() -> (i32, i32) {
    unsafe { (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)) }
}

/// How many pixels make one logical unit on the primary screen (1.25 at 120 dpi).
pub fn scale() -> f64 {
    unsafe {
        let m = MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY);
        let (mut x, mut y) = (96u32, 96u32);
        if GetDpiForMonitor(m, MDT_EFFECTIVE_DPI, &mut x, &mut y).is_err() || x == 0 {
            return 1.0;
        }
        x as f64 / 96.0
    }
}

/// The primary screen's size in logical units, the space actions are in.
pub fn logical() -> (f64, f64) {
    let (w, h) = pixels();
    let s = scale();
    ((w as f64 / s).round(), (h as f64 / s).round())
}

/// The taskbar's strip of the primary screen; None when it does not show (it hides itself, or a window is over it).
pub fn taskbar() -> Option<Region> {
    unsafe {
        let bar = FindWindowW(w!("Shell_TrayWnd"), None).ok()?;
        let mut r = RECT::default();
        GetWindowRect(bar, &mut r).ok()?;
        let middle = WindowFromPoint(POINT { x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2 });
        if GetAncestor(middle, GA_ROOT) != bar {
            return None;
        }
        Region::at(r.left.into(), r.top.into(), (r.right - r.left).into(), (r.bottom - r.top).into())
    }
}

/// A bitmap in memory GDI draws into, its pixels readable as they are.
pub struct Dib {
    pub dc: HDC,
    bitmap: HBITMAP,
    old: HGDIOBJ,
    pub bits: *mut u8,
    pub w: i32,
    pub h: i32,
}

unsafe impl Send for Dib {}

impl Dib {
    pub fn new(w: i32, h: i32) -> Result<Dib, Error> {
        unsafe {
            let dc = CreateCompatibleDC(None);
            if dc.is_invalid() {
                return unable("no memory device context");
            }
            let mut info = BITMAPINFO::default();
            info.bmiHeader = BITMAPINFOHEADER { biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32, biWidth: w,
                biHeight: -h, biPlanes: 1, biBitCount: 32, biCompression: BI_RGB.0, ..Default::default() };
            let mut bits = std::ptr::null_mut();
            let bitmap = match CreateDIBSection(Some(dc), &info, DIB_RGB_COLORS, &mut bits, None, 0) {
                Ok(b) => b,
                Err(e) => {
                    let _ = DeleteDC(dc);
                    return unable(format!("no bitmap of {w} by {h}: {e}"));
                }
            };
            let old = SelectObject(dc, bitmap.into());
            Ok(Dib { dc, bitmap, old, bits: bits as *mut u8, w, h })
        }
    }

    pub fn pixels(&self) -> &mut [u8] {
        unsafe { std::slice::from_raw_parts_mut(self.bits, (self.w * self.h * 4) as usize) }
    }
}

impl Drop for Dib {
    fn drop(&mut self) {
        unsafe {
            SelectObject(self.dc, self.old);
            let _ = DeleteObject(self.bitmap.into());
            let _ = DeleteDC(self.dc);
        }
    }
}

pub struct Screen {
    dib: Mutex<Option<Dib>>,     // as it was last grabbed
    cursors: Mutex<HashMap<isize, ((i32, i32), (i32, i32))>>,   // a pointer's hot spot and size, by its handle
}

impl Screen {
    pub fn new() -> Screen {
        Screen { dib: Mutex::new(None), cursors: Mutex::new(HashMap::new()) }
    }

    /// The screen now, without the pointer, in pixels.
    pub fn grab(&self) -> Result<Frame, Error> {
        let (w, h) = pixels();
        let mut slot = self.dib.lock().unwrap();
        if slot.as_ref().map_or(true, |d| d.w != w || d.h != h) {
            *slot = None;
            *slot = Some(Dib::new(w, h)?);
        }
        let d = slot.as_ref().unwrap();
        unsafe {
            let screen = GetDC(None);
            let done = BitBlt(d.dc, 0, 0, w, h, Some(screen), 0, 0, ROP_CODE(SRCCOPY.0 | CAPTUREBLT.0));
            ReleaseDC(None, screen);
            let _ = GdiFlush();
            if let Err(e) = done {
                return unable(format!("the screen cannot be read now: {e}"));
            }
        }
        Frame::new(w as usize, h as usize, d.pixels().to_vec()).map_err(Error::Unable)
    }

    /// The screen as it was last grabbed; black when it has not been at its size now; an error when the screen has no
    /// size now.
    pub fn last(&self) -> Result<Frame, Error> {
        let (w, h) = pixels();
        let pixels = match self.dib.lock().unwrap().as_ref().filter(|d| (d.w, d.h) == (w, h)) {
            Some(d) => d.pixels().to_vec(),
            None => vec![0; (w * h * 4) as usize],
        };
        Frame::new(w as usize, h as usize, pixels).map_err(Error::Unable)
    }

    /// The picture the host gets: one pixel a logical unit (or `width` pixels wide when that is narrower), the
    /// pointer drawn in.
    pub fn composed(&self, f: &Frame, width: usize) -> Result<Frame, Error> {
        let s = scale();
        let logical = ((f.width as f64 / s).round() as usize).max(1);
        let target = if width > 0 && width < logical { width } else { logical };
        let mut picture = shrink(f, target);
        let s = picture.width as f64 / f.width as f64;
        self.draw_pointer(&mut picture, s);
        Ok(picture)
    }

    /// A pointer's hot spot and size in pixels, kept by its handle.
    fn cursor(&self, h: HCURSOR) -> Option<((i32, i32), (i32, i32))> {
        let key = h.0 as isize;
        if let Some(c) = self.cursors.lock().unwrap().get(&key) {
            return Some(*c);
        }
        unsafe {
            let mut info = ICONINFO::default();
            GetIconInfo(HICON(h.0), &mut info).ok()?;
            let mut bm = BITMAP::default();
            let (of, mono) = if !info.hbmColor.is_invalid() { (info.hbmColor, false) } else { (info.hbmMask, true) };
            GetObjectW(of.into(), std::mem::size_of::<BITMAP>() as i32, Some(&mut bm as *mut _ as *mut _));
            for b in [info.hbmColor, info.hbmMask] {
                if !b.is_invalid() {
                    let _ = DeleteObject(b.into());
                }
            }
            let size = (bm.bmWidth, if mono { bm.bmHeight / 2 } else { bm.bmHeight });
            if size.0 <= 0 || size.1 <= 0 {
                return None;
            }
            let c = ((info.xHotspot as i32, info.yHotspot as i32), size);
            self.cursors.lock().unwrap().insert(key, c);
            Some(c)
        }
    }

    /// The pointer as Windows draws it (arrows, the I-beam that inverts what is under it, hands), at `s` picture
    /// pixels a screen pixel.
    fn draw_pointer(&self, p: &mut Frame, s: f64) {
        unsafe {
            let mut ci = CURSORINFO { cbSize: std::mem::size_of::<CURSORINFO>() as u32, ..Default::default() };
            if GetCursorInfo(&mut ci).is_err() || ci.flags.0 & CURSOR_SHOWING.0 == 0 || ci.hCursor.is_invalid() {
                return;
            }
            let Some(((hx, hy), (cw, ch))) = self.cursor(ci.hCursor) else { return };
            let (w, h) = (((cw as f64) * s).round().max(1.0) as i32, ((ch as f64) * s).round().max(1.0) as i32);
            let x = ((ci.ptScreenPos.x - hx) as f64 * s).round() as i32;
            let y = ((ci.ptScreenPos.y - hy) as f64 * s).round() as i32;
            let Ok(patch) = Dib::new(w, h) else { return };
            let (pw, ph) = (p.width as i32, p.height as i32);
            let area = patch.pixels();
            let copy = |area: &mut [u8], pic: &mut [u8], into_patch: bool| {
                for row in 0..h {
                    let py = y + row;
                    if py < 0 || py >= ph {
                        continue;
                    }
                    let (x0, x1) = (x.max(0), (x + w).min(pw));
                    if x0 >= x1 {
                        continue;
                    }
                    let n = ((x1 - x0) * 4) as usize;
                    let a = ((row * w + (x0 - x)) * 4) as usize;
                    let b = ((py * pw + x0) * 4) as usize;
                    if into_patch {
                        area[a..a + n].copy_from_slice(&pic[b..b + n]);
                    } else {
                        pic[b..b + n].copy_from_slice(&area[a..a + n]);
                    }
                }
            };
            copy(area, &mut p.pixels, true);
            if DrawIconEx(patch.dc, 0, 0, HICON(ci.hCursor.0), w, h, 0, None, DI_NORMAL).is_ok() {
                let _ = GdiFlush();
                copy(patch.pixels(), &mut p.pixels, false);
            }
        }
    }
}
