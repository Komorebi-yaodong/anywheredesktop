//! A single non-activating X11 popup. The drawing thread owns the conversation and all window changes.
use crate::control::Control;
use crate::paint::{inset, Painter, Scroll, HEADER, MINI};
use crate::ring::Ring;
use crate::screen::Screen;
use anywhere_computer_core::{transcript::Conversation, wire::Json};
use std::sync::atomic::Ordering::SeqCst;
use std::{
    sync::{
        mpsc::{self, Receiver, SyncSender},
        Arc,
    },
    time::Duration,
};
use x11rb::{
    connection::Connection,
    protocol::{
        composite::{self, ConnectionExt as _},
        shape::{self, ConnectionExt as _},
        xproto::*,
        Event,
    },
    rust_connection::RustConnection,
    wrapper::ConnectionExt as _,
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

enum Update {
    Show(Json),
    Click(i16, i16),
}
pub struct Panel(Option<SyncSender<Update>>);
impl Panel {
    pub fn new(screen: Arc<Screen>, control: Arc<Control>) -> Self {
        if std::env::var("ANYWHERE_COMPUTER_PANEL").as_deref() != Ok("1") {
            return Self(None);
        }
        let (tx, rx) = mpsc::sync_channel(128);
        std::thread::spawn(move || {
            if let Err(e) = run(&screen, &control, rx) {
                eprintln!("AnywhereComputer panel unavailable: {e}")
            }
            control.panel_key.store(0, SeqCst);
            *screen.overlay.lock().unwrap() = Default::default();
        });
        Self(Some(tx))
    }
    pub fn click(&self, point: Option<(f64, f64)>) {
        if let (Some(tx), Some((x, y))) = (&self.0, point) {
            let _ = tx.try_send(Update::Click(x as i16, y as i16));
        }
    }
    pub fn show(&self, what: &Json) {
        if let Some(tx) = &self.0 {
            if what.contains_key("chat") || what.contains_key("status") {
                let _ = tx.send(Update::Show(what.clone()));
            }
        }
    }
}

#[derive(Default)]
struct Chat {
    talk: Conversation,
    status: String,
}
impl Chat {
    fn update(&mut self, what: &Json) -> bool {
        if let Some(line) = what.get("chat").and_then(|v| v.as_object()) {
            return self.talk.add(line);
        }
        let Some(status) = what.get("status").and_then(|v| v.as_str()) else {
            return false;
        };
        if self.status == status {
            return false;
        }
        self.status = status.to_string();
        true
    }
}
struct Position {
    width: i32,
    height: i32,
    right: i32,
    top: i32,
    mini: bool,
    drag: Option<(i32, i32, bool)>,
    manual: bool,
}
impl Position {
    fn bounds(&mut self, sw: i32, sh: i32) -> Rectangle {
        self.width = self.width.clamp(260, sw);
        self.height = self.height.clamp(180, sh);
        let (w, h) = if self.mini {
            (MINI, HEADER)
        } else {
            (self.width, self.height)
        };
        self.right = self.right.clamp(w, sw);
        self.top = self.top.clamp(0, sh - h);
        Rectangle {
            x: (self.right - w) as i16,
            y: self.top as i16,
            width: w as u16,
            height: h as u16,
        }
    }
    fn event(&mut self, event: Event, scroll: &mut Scroll) -> bool {
        match event {
            Event::ButtonPress(e) if e.detail == 1 => {
                let (x, y) = (i32::from(e.event_x), i32::from(e.event_y));
                if y < HEADER && (self.mini || x >= self.width - 48) {
                    self.mini = !self.mini;
                    self.manual = true;
                } else if y < HEADER || (x <= 32 && y >= self.height - 24) {
                    self.drag = Some((e.root_x.into(), e.root_y.into(), y >= HEADER));
                }
            }
            Event::ButtonRelease(e) if e.detail == 1 => self.drag = None,
            Event::MotionNotify(e) => {
                if let Some((x, y, resize)) = self.drag {
                    let (u, v) = (i32::from(e.root_x), i32::from(e.root_y));
                    if resize {
                        self.width -= u - x;
                        self.height += v - y
                    } else {
                        self.right += u - x;
                        self.top += v - y
                    }
                    self.drag = Some((u, v, resize));
                }
            }
            Event::ButtonPress(e) if matches!(e.detail, 4 | 5) => {
                scroll.by(if e.detail == 4 { -56 } else { 56 });
                return true;
            }
            _ => {}
        }
        false
    }
}

// Opt in to a dedicated key. Leave application shortcuts alone by default. A failed grab
// rolls back every lock combination and leaves normal panel controls available.
fn reserve_key(x: &RustConnection, root: Window, setting: &str) -> Result<u8> {
    let n = setting
        .trim()
        .to_ascii_uppercase()
        .strip_prefix('F')
        .and_then(|s| s.parse::<u32>().ok())
        .filter(|n| (1..=24).contains(n))
        .ok_or("expected F1 through F24")?;
    let lo = x.setup().min_keycode;
    let map = x
        .get_keyboard_mapping(lo, x.setup().max_keycode - lo + 1)?
        .reply()?;
    let key = map
        .keysyms
        .chunks(map.keysyms_per_keycode as usize)
        .position(|row| row[0] == xkeysym::key::F1 + n - 1)
        .ok_or("not mapped")? as u8
        + lo;
    for mods in [
        ModMask::default(),
        ModMask::LOCK,
        ModMask::M2,
        ModMask::LOCK | ModMask::M2,
    ] {
        if let Err(e) = x
            .grab_key(false, root, mods, key, GrabMode::ASYNC, GrabMode::ASYNC)?
            .check()
        {
            x.ungrab_key(key, root, ModMask::ANY)?.check()?;
            return Err(e.into());
        }
    }
    Ok(key)
}

fn run(screen: &Screen, control: &Control, rx: Receiver<Update>) -> Result<()> {
    let Ok(first) = rx.recv() else { return Ok(()) };
    screen.prepare_panel().map_err(|e| e.to_string())?;
    let (x, _) = x11rb::connect(None)?;
    x.composite_query_version(0, 4)?.reply()?;
    x.shape_query_version()?.reply()?;
    x.composite_redirect_subwindows(screen.root, composite::Redirect::AUTOMATIC)?
        .check()?;
    let id = x.generate_id()?;
    let gc = x.generate_id()?;
    let attrs = CreateWindowAux::new().override_redirect(1).event_mask(
        EventMask::BUTTON_PRESS | EventMask::BUTTON_RELEASE | EventMask::BUTTON1_MOTION,
    );
    x.create_window(
        24,
        id,
        screen.root,
        0,
        0,
        1,
        1,
        0,
        WindowClass::INPUT_OUTPUT,
        0,
        &attrs,
    )?
    .check()?;
    x.change_property8(
        PropMode::REPLACE,
        id,
        AtomEnum::WM_NAME,
        AtomEnum::STRING,
        b"AnywhereComputer",
    )?;
    x.change_property8(
        PropMode::REPLACE,
        id,
        AtomEnum::WM_CLASS,
        AtomEnum::STRING,
        b"anywhere-computer-panel\0AnywhereComputer\0",
    )?;
    control.watch_panel(id)?;
    x.create_gc(gc, id, &CreateGCAux::new())?;
    x.change_window_attributes(
        screen.root,
        &ChangeWindowAttributesAux::new()
            .event_mask(EventMask::STRUCTURE_NOTIFY | EventMask::SUBSTRUCTURE_NOTIFY),
    )?;
    let (w, h) = screen.size().map_err(|e| e.to_string())?;
    let (mut sw, mut sh) = (i32::from(w), i32::from(h));
    let mut pos = Position {
        width: 360,
        height: sh * 7 / 10,
        right: sw - 18,
        top: sh * 15 / 100,
        mini: true,
        drag: None,
        manual: false,
    };
    let mut chat = Chat::default();
    let mut scroll = Scroll::default();
    let mut painter = Painter::new();
    let mut previous = None;
    let mut ring = Ring::new(&x, screen)?;
    if let Ok(key) = std::env::var("ANYWHERE_COMPUTER_PANEL_KEY") {
        match reserve_key(&x, screen.root, &key) {
            Ok(code) => control.panel_key.store(code, SeqCst),
            Err(e) => eprintln!("AnywhereComputer panel shortcut unavailable: {e}"),
        }
    }
    let mut hidden = false;
    let mut visible = false;
    let mut released = None;
    let mut message = Some(first);
    loop {
        let mut dirty = false;
        let mut click = None;
        for msg in message.take().into_iter().chain(rx.try_iter()).take(128) {
            match msg {
                Update::Show(what) => {
                    visible = true;
                    dirty |= chat.update(&what)
                }
                Update::Click(u, v) => click = Some((u, v)),
            }
        }
        if !pos.manual && !chat.talk.lines.is_empty() {
            pos.mini = false
        }
        while let Some(e) = x.poll_for_event()? {
            match &e {
                Event::KeyPress(k)
                    if k.detail == control.panel_key.load(SeqCst) && released != Some(k.time) =>
                {
                    hidden = !hidden;
                    pos.drag = None;
                }
                Event::KeyRelease(k) => released = Some(k.time),
                _ => (),
            }
            if matches!(e,Event::MapNotify(ref m) if m.window!=id && m.window!=ring.id)
                || matches!(e,Event::ConfigureNotify(ref m) if m.window!=id&&m.window!=screen.root&&m.window!=ring.id)
            {
                x.configure_window(id, &ConfigureWindowAux::new().stack_mode(StackMode::TOP_IF))?;
                x.flush()?;
            }
            if let Event::ConfigureNotify(ref size) = e {
                if size.window == screen.root {
                    sw = size.width.into();
                    sh = size.height.into()
                }
            }
            dirty |= pos.event(e, &mut scroll);
        }
        if sw < 260 || sh < 180 {
            return Err("screen too small".into());
        }
        let area = pos.bounds(sw, sh);
        let resize =
            previous.is_none_or(|r: Rectangle| (r.width, r.height) != (area.width, area.height));
        let moved = resize || previous.is_some_and(|r| (r.x, r.y) != (area.x, area.y));
        if hidden && previous.is_some() {
            let mut overlay = screen.overlay.lock().unwrap();
            x.unmap_window(id)?;
            x.get_input_focus()?.reply()?;
            overlay.panel = None;
            previous = None;
        }
        if visible && !hidden && (dirty || moved) {
            if resize || (dirty && !pos.mini) {
                let bytes = painter.draw(
                    area.width.into(),
                    area.height.into(),
                    &chat.talk.lines,
                    &chat.status,
                    &mut scroll,
                );
                paint(&x, id, gc, area, &bytes)?;
            }
            // Synchronize moving, mapping and resizing with every read of the root pixels.
            let mut overlay = screen.overlay.lock().unwrap();
            if moved {
                x.configure_window(
                    id,
                    &ConfigureWindowAux::new()
                        .x(i32::from(area.x))
                        .y(i32::from(area.y))
                        .width(u32::from(area.width))
                        .height(u32::from(area.height))
                        .stack_mode(StackMode::ABOVE),
                )?;
                if resize {
                    shape(&x, id, area)?
                }
            }
            if previous.is_none() {
                x.map_window(id)?;
            }
            if dirty || resize {
                x.clear_area(false, id, 0, 0, 0, 0)?;
            }
            x.get_input_focus()?.reply()?;
            overlay.panel = Some((id, area));
            previous = Some(area);
        }
        ring.update(&x, screen, click, hidden)?;
        message = match rx.recv_timeout(Duration::from_millis(16)) {
            Ok(msg) => Some(msg),
            Err(mpsc::RecvTimeoutError::Disconnected) => return Ok(()),
            Err(_) => None,
        };
    }
}

fn shape(x: &RustConnection, id: Window, r: Rectangle) -> Result<()> {
    let mut strips = Vec::new();
    for y in 0..r.height {
        let pad = inset(y.into(), r.height.into()) as u16;
        strips.push(Rectangle {
            x: pad as i16,
            y: y as i16,
            width: r.width - 2 * pad,
            height: 1,
        });
    }
    x.shape_rectangles(
        shape::SO::SET,
        shape::SK::BOUNDING,
        ClipOrdering::Y_SORTED,
        id,
        0,
        0,
        &strips,
    )?;
    Ok(())
}

fn paint(x: &RustConnection, id: Window, gc: Gcontext, r: Rectangle, bytes: &[u8]) -> Result<()> {
    let pix = x.generate_id()?;
    x.create_pixmap(24, pix, id, r.width, r.height)?;
    let stride = r.width as usize * 4;
    let rows = 240_000 / stride;
    for (i, data) in bytes.chunks(rows * stride).enumerate() {
        x.put_image(
            ImageFormat::Z_PIXMAP,
            pix,
            gc,
            r.width,
            (data.len() / stride) as u16,
            0,
            (i * rows) as i16,
            0,
            24,
            data,
        )?;
    }
    x.change_window_attributes(id, &ChangeWindowAttributesAux::new().background_pixmap(pix))?;
    x.free_pixmap(pix)?;
    Ok(())
}
