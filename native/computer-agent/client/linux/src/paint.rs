//! Draw into an opaque software buffer. X11 and input handling live above this layer.
use cosmic_text::{Attrs, Buffer, Color, FontSystem, Metrics, Shaping, SwashCache, Weight, Wrap};
use anywhere_computer_core::{mark, pose::Pose, transcript::Line};
use tiny_skia::{FillRule, Paint, PathBuilder, Pixmap, Transform};

pub const HEADER: i32 = 50;
pub const MINI: i32 = 146;
const PAPER: u32 = 0xeff2f6;
const INK: u32 = 0x182236;
const BLUE: u32 = 0x146beb;
const WHITE: u32 = 0xffffff;
const GREY: u32 = 0x53637b;

// Keep the visible edge and the X11 shape on exactly the same scanlines.
pub fn inset(y: i32, height: i32) -> i32 {
    const R: f32 = 14.0;
    let d = R - (y.min(height - 1 - y) as f32).min(R);
    (R - (R * R - d * d).sqrt()).round() as i32
}

pub struct Painter {
    fonts: FontSystem,
    glyphs: SwashCache,
    width: i32,
    heights: Vec<(Line, i32)>,
}
struct Text {
    buffer: Buffer,
    w: i32,
    h: i32,
}
struct Row {
    text: Text,
    detail: Option<Text>,
    w: i32,
    h: i32,
}

#[derive(Default)]
pub struct Scroll {
    pub top: i32,
    pub limit: i32,
}
impl Scroll {
    pub fn by(&mut self, dy: i32) {
        self.top = (self.top + dy).clamp(0, self.limit)
    }
}

fn fill(p: &mut Pixmap, b: PathBuilder, color: u32) {
    let mut brush = Paint::default();
    brush.set_color_rgba8((color >> 16) as u8, (color >> 8) as u8, color as u8, 255);
    if let Some(path) = b.finish() {
        p.fill_path(
            &path,
            &brush,
            FillRule::Winding,
            Transform::identity(),
            None,
        )
    }
}
fn rounded(p: &mut Pixmap, x: i32, y: i32, w: i32, h: i32, r: i32, color: u32) {
    let (x, y, a, b, r) = (x as f32, y as f32, (x + w) as f32, (y + h) as f32, r as f32);
    let mut path = PathBuilder::new();
    path.move_to(x + r, y);
    path.line_to(a - r, y);
    path.quad_to(a, y, a, y + r);
    path.line_to(a, b - r);
    path.quad_to(a, b, a - r, b);
    path.line_to(x + r, b);
    path.quad_to(x, b, x, b - r);
    path.line_to(x, y + r);
    path.quad_to(x, y, x + r, y);
    path.close();
    fill(p, path, color)
}
fn polygon(p: &mut Pixmap, x: i32, y: i32, points: &[(i32, i32)], color: u32) {
    let mut path = PathBuilder::new();
    for (i, &(u, v)) in points.iter().enumerate() {
        let (a, b) = ((x + u) as f32, (y + v) as f32);
        if i == 0 {
            path.move_to(a, b)
        } else {
            path.line_to(a, b)
        }
    }
    path.close();
    fill(p, path, color)
}
fn face(p: &mut Pixmap, x: i32, y: i32, user: bool) {
    let width = p.width() as i32;
    if user {
        rounded(p, x, y, 30, 30, 15, 0xd5e4fc);
        rounded(p, x + 10, y + 6, 10, 10, 5, 0x47699e);
        rounded(p, x + 6, y + 17, 18, 8, 4, 0x47699e);
    } else {
        rounded(p, x, y, 30, 30, 10, INK);
        let anywhere-computer = mark::shape(22, 22, &Pose::default());
        for (i, &cover) in anywhere-computer.cover.iter().enumerate() {
            let (u, v) = (i as i32 % anywhere-computer.w, i as i32 / anywhere-computer.w);
            put(p.data_mut(), width, x + 4 + u, y + 4 + v, WHITE, cover);
        }
    }
}
/// One pixel of the opaque picture, `width` wide, covered so far (0 to 255) by a colour.
fn put(data: &mut [u8], width: i32, x: i32, y: i32, color: u32, cover: u8) {
    if !(0..width).contains(&x) || y < 0 {
        return;
    }
    let (at, a) = (((y * width + x) * 4) as usize, u32::from(cover));
    let Some(pixel) = data.get_mut(at..at + 3) else { return };
    for (dst, shift) in pixel.iter_mut().zip([16, 8, 0]) {
        *dst = ((a * (color >> shift & 255) + (255 - a) * u32::from(*dst) + 127) / 255) as u8;
    }
}
impl Painter {
    pub fn new() -> Self {
        Self {
            fonts: FontSystem::new(),
            glyphs: SwashCache::new(),
            width: 0,
            heights: Vec::new(),
        }
    }
    fn layout(&mut self, s: &str, max: i32, size: i32, bold: bool) -> Text {
        let mut buf = Buffer::new(
            &mut self.fonts,
            Metrics::new(size as f32, (size + 7) as f32),
        );
        buf.set_size(&mut self.fonts, Some(max.max(1) as f32), None);
        buf.set_wrap(&mut self.fonts, Wrap::WordOrGlyph);
        let mut attrs = Attrs::new();
        if bold {
            attrs = attrs.weight(Weight::BOLD)
        }
        buf.set_text(&mut self.fonts, s, &attrs, Shaping::Advanced);
        buf.shape_until_scroll(&mut self.fonts, false);
        let (mut w, mut h) = (0, 0);
        for run in buf.layout_runs() {
            w = w.max(run.line_w.ceil() as i32);
            h = (run.line_top + run.line_height).ceil() as i32;
        }
        Text {
            buffer: buf,
            w: w.min(max),
            h,
        }
    }
    fn write(&mut self, p: &mut Pixmap, text: &Text, x: i32, y: i32, color: u32) {
        let w = p.width() as i32;
        let data = p.data_mut();
        text.buffer.draw(
            &mut self.fonts,
            &mut self.glyphs,
            Color(color | 0xff000000),
            |u, v, _, _, c| put(data, w, x + u, y + v, c.0 & 0xffffff, c.a()),
        )
    }
    fn row(&mut self, line: &Line, w: i32) -> Row {
        let note = line.who == "note";
        let max = w - if note { 60 } else { 116 };
        let text = self.layout(&line.text, max, if note { 13 } else { 16 }, false);
        let detail = (!line.detail.is_empty()).then(|| self.layout(&line.detail, max, 13, false));
        let w = text.w.max(detail.as_ref().map_or(0, |d| d.w)) + 24;
        let h = text.h + detail.as_ref().map_or(0, |d| d.h + 5) + if note { 10 } else { 16 };
        Row { text, detail, w, h }
    }
    fn bubble(&mut self, p: &mut Pixmap, line: &Line, row: Row, y: i32) {
        let width = p.width() as i32;
        let user = line.who == "user";
        let note = line.who == "note";
        let (x, bg, fg) = if note {
            let (bg, fg) = match line.tone.as_str() {
                "error" => (0xffe1df, 0x9e3735),
                "ok" => (0xd6f3e7, 0x15684a),
                "wait" => (0xffedcf, 0x89530b),
                "tip" => (0xdceafa, 0x2858a0),
                _ => (0xe0e5ec, GREY),
            };
            ((width - row.w) / 2, bg, fg)
        } else if user {
            face(p, width - 44, y + 2, true);
            (width - 54 - row.w, BLUE, WHITE)
        } else {
            face(p, 14, y + 2, false);
            (54, WHITE, INK)
        };
        rounded(p, x, y, row.w, row.h, 13, bg);
        if !note {
            let sign = if user { 1 } else { -1 };
            polygon(
                p,
                if user { x + row.w } else { x },
                y + 10,
                &[(0, 0), (6 * sign, 5), (-sign, 11)],
                bg,
            )
        }
        self.write(p, &row.text, x + 12, y + if note { 5 } else { 8 }, fg);
        if let Some(d) = row.detail {
            self.write(
                p,
                &d,
                x + 12,
                y + 13 + row.text.h,
                if user { WHITE } else { GREY },
            )
        }
    }
    pub fn draw(
        &mut self,
        w: i32,
        h: i32,
        lines: &[Line],
        status: &str,
        scroll: &mut Scroll,
    ) -> Vec<u8> {
        let mut p = Pixmap::new(w as u32, h as u32).unwrap();
        rounded(&mut p, 0, 0, w, h, 0, PAPER);
        if h > HEADER {
            // Reflow changed lines only. Retain heights, not shaped glyphs for the entire history.
            if self.width != w {
                self.heights.clear();
                self.width = w;
            }
            self.heights.truncate(lines.len());
            for (i, line) in lines.iter().enumerate() {
                if self.heights.get(i).is_none_or(|(old, _)| old != line) {
                    let entry = (line.clone(), self.row(line, w).h + 14);
                    if i == self.heights.len() {
                        self.heights.push(entry)
                    } else {
                        self.heights[i] = entry
                    }
                }
            }
            let total = self.heights.iter().map(|r| r.1).sum::<i32>() + 16;
            let viewport = h - HEADER - 10;
            let follow = scroll.top == scroll.limit;
            scroll.limit = (total - viewport).max(0);
            scroll.top = if follow {
                scroll.limit
            } else {
                scroll.top.min(scroll.limit)
            };
            let mut y = HEADER + 16 - scroll.top;
            for (i, line) in lines.iter().enumerate() {
                let next = y + self.heights[i].1;
                if y >= h {
                    break;
                }
                if next > HEADER {
                    let row = self.row(line, w);
                    self.bubble(&mut p, line, row, y)
                }
                y = next;
            }
            if scroll.limit > 0 {
                let thumb = (viewport * viewport / total).max(24);
                rounded(
                    &mut p,
                    w - 6,
                    HEADER
                        + ((viewport - thumb) as i64 * scroll.top as i64 / scroll.limit as i64)
                            as i32,
                    3,
                    thumb,
                    1,
                    0xb5c1d1,
                );
            }
            rounded(&mut p, 0, h - 10, w, 10, 0, PAPER);
            for dx in [6, 10, 14] {
                rounded(&mut p, dx, h - 7, 2, 2, 1, 0x96a3b6)
            }
        }
        rounded(&mut p, 0, 0, w, HEADER, 0, WHITE);
        face(&mut p, 13, 10, false);
        let title = self.layout("AnywhereComputer", 90, 17, true);
        self.write(&mut p, &title, 53, 13, INK);
        if h > HEADER {
            rounded(&mut p, 0, HEADER - 1, w, 1, 0, 0xdfe4ed);
            let label = self.layout(status, w - 174, 13, false);
            if !status.is_empty() && label.h <= 24 {
                self.write(&mut p, &label, w - 52 - label.w, 15, GREY);
            }
            rounded(&mut p, w - 39, 11, 28, 28, 14, PAPER);
            rounded(&mut p, w - 31, 24, 12, 2, 1, GREY);
        } else {
            polygon(
                &mut p,
                w - 26,
                22,
                &[(0, 0), (6, 6), (12, 0), (12, 3), (6, 9), (0, 3)],
                GREY,
            );
        }
        // A fine edge keeps the title bar visible over white applications.
        for y in 0..h {
            let pad = inset(y, h);
            let edge = if y == 0 || y == h - 1 { w / 2 - pad } else { 1 };
            for x in [pad, w - pad - edge] {
                let start = ((y * w + x) * 4) as usize;
                for pixel in p.data_mut()[start..start + 4 * edge as usize]
                    .as_chunks_mut::<4>()
                    .0
                {
                    *pixel = [201, 209, 220, 255];
                }
            }
        }
        let mut bytes = p.take();
        for pixel in bytes.as_chunks_mut::<4>().0 {
            pixel.swap(0, 2)
        }
        bytes
    }
}
