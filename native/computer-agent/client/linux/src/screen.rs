//! Capture the root in physical pixels. EWMH windows are stacked back to front.
use anywhere_computer_core::{
    frame::{shrink, Frame, Region},
    rest::Redraws,
    wire::{unable, Error},
};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use x11rb::{
    connection::Connection,
    protocol::{
        composite::ConnectionExt as _,
        damage::{self, ConnectionExt as _},
        shape::{self, ConnectionExt as _},
        xfixes::ConnectionExt as _,
        xproto::*,
        Event,
    },
    rust_connection::RustConnection,
};

pub fn err(e: impl std::fmt::Display) -> Error {
    Error::Unable(e.to_string())
}
x11rb::atom_manager! {pub Atoms: AtomCookies {
    _NET_ACTIVE_WINDOW, _NET_CLIENT_LIST_STACKING, _NET_WM_NAME, _NET_WM_PID, _XROOTPMAP_ID,
}}
#[derive(Default, Clone, Copy)]
pub struct Overlays {
    pub panel: Option<(Window, Rectangle)>,
    pub ring: Option<(Window, Rectangle)>,
}
impl Overlays {
    fn contains(&self, id: Window) -> bool {
        self.panel.is_some_and(|p| p.0 == id) || self.ring.is_some_and(|p| p.0 == id)
    }
}
pub struct Screen {
    conn: RustConnection,
    pub root: Window,
    atoms: Atoms,
    pub redraws: Option<Arc<Redraws>>,
    cursor: bool,
    pub overlay: Mutex<Overlays>,
}

impl Screen {
    pub fn open() -> Result<Self, Error> {
        let (conn, i) = x11rb::connect(None).map_err(err)?;
        let setup = conn.setup();
        let s = &setup.roots[i];
        if setup.image_byte_order != ImageOrder::LSB_FIRST
            || s.root_depth != 24
            || !setup
                .pixmap_formats
                .iter()
                .any(|p| p.depth == 24 && p.bits_per_pixel == 32)
        {
            return unable("expected a 24-bit TrueColor X11 desktop");
        }
        let root = s.root;
        let atoms = Atoms::new(&conn).map_err(err)?.reply().map_err(err)?;
        let cursor = conn
            .xfixes_query_version(4, 0)
            .ok()
            .and_then(|q| q.reply().ok())
            .is_some();
        Ok(Self {
            conn,
            root,
            atoms,
            cursor,
            overlay: Mutex::default(),
            redraws: damage(root).ok(),
        })
    }
    pub fn size(&self) -> Result<(u16, u16), Error> {
        let g = self
            .conn
            .get_geometry(self.root)
            .map_err(err)?
            .reply()
            .map_err(err)?;
        Ok((g.width, g.height))
    }
    pub fn prepare_panel(&self) -> Result<(), Error> {
        self.conn
            .composite_query_version(0, 4)
            .map_err(err)?
            .reply()
            .map_err(err)?;
        self.conn
            .shape_query_version()
            .map_err(err)?
            .reply()
            .map_err(err)?;
        Ok(())
    }
    pub fn grab(&self) -> Result<Frame, Error> {
        let (w, h) = self.size()?;
        let overlay = self.overlay.lock().unwrap();
        let shot = self
            .conn
            .get_image(ImageFormat::Z_PIXMAP, self.root, 0, 0, w, h, u32::MAX)
            .map_err(err)?
            .reply()
            .map_err(err)?;
        if shot.data.len() != usize::from(w) * usize::from(h) * 4 {
            return unable("unexpected X image stride");
        }
        let mut frame = Frame::new(w as usize, h as usize, shot.data).map_err(Error::Unable)?;
        for (_, rect) in [overlay.panel, overlay.ring].into_iter().flatten() {
            self.behind(&mut frame, *overlay, rect)?;
        }
        Ok(frame)
    }

    // Read live backing pixmaps under the floating window. Never unmap it to take a
    // picture: that would flash and cause another round of DAMAGE notifications.
    fn behind(&self, frame: &mut Frame, excluded: Overlays, rect: Rectangle) -> Result<(), Error> {
        let c = &self.conn;
        let left = i32::from(rect.x).max(0);
        let top = i32::from(rect.y).max(0);
        let right = (i32::from(rect.x) + i32::from(rect.width)).min(frame.width as i32);
        let bottom = (i32::from(rect.y) + i32::from(rect.height)).min(frame.height as i32);
        if left >= right || top >= bottom {
            return Ok(());
        }
        // Empty areas against a solid root have no backing pixmap.
        for y in top..bottom {
            let row = y as usize * frame.width;
            frame.pixels[(row + left as usize) * 4..(row + right as usize) * 4].fill(0);
        }
        let mut layer = |pixmap, x: i32, y: i32, w: i32, h: i32| {
            let (l, t) = (left.max(x), top.max(y));
            let (r, b) = (right.min(x + w), bottom.min(y + h));
            if l >= r || t >= b {
                return;
            }
            let (width, height) = ((r - l) as u16, (b - t) as u16);
            let Ok(image) = c
                .get_image(
                    ImageFormat::Z_PIXMAP,
                    pixmap,
                    (l - x) as i16,
                    (t - y) as i16,
                    width,
                    height,
                    u32::MAX,
                )
                .map_err(err)
                .and_then(|cookie| cookie.reply().map_err(err))
            else {
                return;
            };
            let stride = width as usize * 4;
            if image.data.len() != stride * height as usize {
                return;
            }
            for (j, src) in image.data.chunks_exact(stride).enumerate() {
                let offset = ((t as usize + j) * frame.width + l as usize) * 4;
                let dst = &mut frame.pixels[offset..offset + stride];
                if image.depth == 32 {
                    for (s, d) in src
                        .as_chunks::<4>()
                        .0
                        .iter()
                        .zip(dst.as_chunks_mut::<4>().0)
                    {
                        for i in 0..3 {
                            d[i] = s[i]
                                .saturating_add((d[i] as u16 * (255 - s[3] as u16) / 255) as u8);
                        }
                    }
                } else {
                    dst.copy_from_slice(src)
                }
            }
        };
        if let Some(bg) = self.number(self.root, self.atoms._XROOTPMAP_ID) {
            layer(bg, 0, 0, right, bottom);
        }
        let children = c
            .query_tree(self.root)
            .map_err(err)?
            .reply()
            .map_err(err)?
            .children;
        let geom: Vec<_> = children
            .into_iter()
            .filter(|&id| !excluded.contains(id))
            .filter_map(|id| {
                Some((
                    id,
                    c.get_geometry(id).ok()?,
                    c.get_window_attributes(id).ok()?,
                ))
            })
            .collect();
        for (id, g, attrs) in geom {
            let (Ok(g), Ok(a)) = (g.reply(), attrs.reply()) else {
                continue;
            };
            if a.map_state != MapState::VIEWABLE || !matches!(g.depth, 24 | 32) {
                continue;
            }
            let (x, y) = (i32::from(g.x), i32::from(g.y));
            let border = 2 * i32::from(g.border_width);
            let (w, h) = (i32::from(g.width) + border, i32::from(g.height) + border);
            if x >= right || y >= bottom || x + w <= left || y + h <= top {
                continue;
            }
            let pix = c.generate_id().map_err(err)?;
            if c.composite_name_window_pixmap(id, pix)
                .map_err(err)?
                .check()
                .is_ok()
            {
                layer(pix, x, y, w, h);
                c.free_pixmap(pix).map_err(err)?;
            }
        }
        Ok(())
    }

    pub fn through<T>(&self, action: impl FnOnce() -> Result<T, Error>) -> Result<T, Error> {
        let overlay = self.overlay.lock().unwrap();
        let Some((id, _)) = overlay.panel else {
            return action();
        };
        self.conn
            .shape_rectangles(
                shape::SO::SET,
                shape::SK::INPUT,
                ClipOrdering::UNSORTED,
                id,
                0,
                0,
                &[],
            )
            .map_err(err)?
            .check()
            .map_err(err)?;
        let result = action();
        self.conn
            .shape_mask(shape::SO::SET, shape::SK::INPUT, id, 0, 0, x11rb::NONE)
            .map_err(err)?
            .check()
            .map_err(err)?;
        result
    }
    pub fn compose(&self, f: &Frame, width: usize) -> Frame {
        let mut out = f.clone();
        if let Some(c) = self
            .cursor
            .then(|| self.conn.xfixes_get_cursor_image().ok()?.reply().ok())
            .flatten()
        {
            for (i, pixel) in c.cursor_image.iter().enumerate() {
                let x = i as i32 % c.width as i32 + c.x as i32 - c.xhot as i32;
                let y = i as i32 / c.width as i32 + c.y as i32 - c.yhot as i32;
                if x < 0 || y < 0 || x as usize >= out.width || y as usize >= out.height {
                    continue;
                }
                let j = (y as usize * out.width + x as usize) * 4;
                let [b, g, r, a] = pixel.to_le_bytes();
                for (d, v) in out.pixels[j..j + 3].iter_mut().zip([b, g, r]) {
                    *d = v.saturating_add(((*d as u16) * (255 - a as u16) / 255) as u8);
                }
            }
        }
        if width > 0 && width < f.width {
            shrink(&out, width)
        } else {
            out
        }
    }
    fn prop(&self, w: Window, a: impl Into<Atom>) -> Option<GetPropertyReply> {
        self.conn
            .get_property(false, w, a.into(), AtomEnum::ANY, 0, 4096)
            .ok()?
            .reply()
            .ok()
    }
    fn number(&self, w: Window, a: Atom) -> Option<u32> {
        self.prop(w, a)?.value32()?.next()
    }
    fn text(&self, w: Window, a: impl Into<Atom>) -> String {
        self.prop(w, a)
            .map(|p| {
                String::from_utf8_lossy(&p.value)
                    .trim_end_matches('\0')
                    .to_string()
            })
            .unwrap_or_default()
    }
    fn app(&self, w: Window) -> String {
        self.text(w, AtomEnum::WM_CLASS)
            .rsplit('\0')
            .next()
            .unwrap_or("")
            .into()
    }
    pub fn active(&self) -> Window {
        self.number(self.root, self.atoms._NET_ACTIVE_WINDOW)
            .filter(|&w| w > 1)
            .or_else(|| {
                self.conn
                    .get_input_focus()
                    .ok()?
                    .reply()
                    .ok()
                    .map(|r| r.focus)
            })
            .unwrap_or(0)
    }
    pub fn focus(&self) -> (String, String) {
        let w = self.active();
        if w <= 1 || w == self.root {
            return Default::default();
        }
        (format!("0x{w:08x}"), self.app(w))
    }
    pub fn windows(&self) -> Vec<Value> {
        let excluded = *self.overlay.lock().unwrap();
        let ids: Vec<u32> = self
            .prop(self.root, self.atoms._NET_CLIENT_LIST_STACKING)
            .and_then(|p| Some(p.value32()?.collect()))
            .or_else(|| Some(self.conn.query_tree(self.root).ok()?.reply().ok()?.children))
            .unwrap_or_default();
        ids.into_iter()
            .rev()
            .filter(|&w| !excluded.contains(w))
            .filter_map(|w| self.window(w))
            .collect()
    }
    fn window(&self, w: u32) -> Option<Value> {
        let attrs = self.conn.get_window_attributes(w).ok()?.reply().ok()?;
        if attrs.map_state != MapState::VIEWABLE || attrs.class != WindowClass::INPUT_OUTPUT {
            return None;
        }
        let g = self.conn.get_geometry(w).ok()?.reply().ok()?;
        let at = self
            .conn
            .translate_coordinates(w, self.root, 0, 0)
            .ok()?
            .reply()
            .ok()?;
        let mut title = self.text(w, self.atoms._NET_WM_NAME);
        if title.is_empty() {
            title = self.text(w, AtomEnum::WM_NAME);
        }
        Some(
            json!({"id":format!("0x{w:08x}"),"app":self.app(w),"title":title,
                "x":at.dst_x,"y":at.dst_y,"w":g.width,"h":g.height,"pid":self.number(w,self.atoms._NET_WM_PID).unwrap_or(0)}),
        )
    }
    pub fn activate(&self, target: &str) -> Result<(), Error> {
        let list = self.windows();
        let item = list
            .iter()
            .find(|w| {
                ["app", "title", "id"].iter().any(|k| {
                    w[*k]
                        .as_str()
                        .is_some_and(|s| s.eq_ignore_ascii_case(target))
                })
            })
            .ok_or_else(|| err("application window not found"))?;
        let id = u32::from_str_radix(item["id"].as_str().unwrap().trim_start_matches("0x"), 16)
            .map_err(err)?;
        if self
            .prop(self.root, self.atoms._NET_CLIENT_LIST_STACKING)
            .is_some_and(|p| p.format != 0)
        {
            let event = ClientMessageEvent::new(
                32,
                id,
                self.atoms._NET_ACTIVE_WINDOW,
                [2, 0, self.active(), 0, 0],
            );
            self.conn
                .send_event(
                    false,
                    self.root,
                    EventMask::SUBSTRUCTURE_REDIRECT | EventMask::SUBSTRUCTURE_NOTIFY,
                    event,
                )
                .map_err(err)?
                .check()
                .map_err(err)
        } else {
            self.conn
                .set_input_focus(InputFocus::PARENT, id, x11rb::CURRENT_TIME)
                .map_err(err)?
                .check()
                .map_err(err)
        }
    }
}

fn damage(root: Window) -> Result<Arc<Redraws>, Error> {
    let (x, _) = x11rb::connect(None).map_err(err)?;
    x.damage_query_version(1, 1)
        .map_err(err)?
        .reply()
        .map_err(err)?;
    let id = x.generate_id().map_err(err)?;
    x.damage_create(id, root, damage::ReportLevel::RAW_RECTANGLES)
        .map_err(err)?
        .check()
        .map_err(err)?;
    let r = Arc::new(Redraws::new());
    let signal = r.clone();
    std::thread::spawn(move || {
        while let Ok(first) = x.wait_for_event() {
            // One update of the screen comes as a run of rectangles: together they are one redraw.
            let mut areas = Vec::new();
            let mut next = Some(first);
            while let Some(event) = next {
                if let Event::DamageNotify(e) = event {
                    let a = e.area;
                    areas.extend(Region::at(a.x.into(), a.y.into(), a.width.into(), a.height.into()));
                }
                next = x.poll_for_event().ok().flatten();
            }
            if !areas.is_empty() {
                signal.note(&areas)
            }
        }
    });
    Ok(r)
}
