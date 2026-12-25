//! AnywhereComputer's mark, the mascot (mark.svg), drawn in one tone in a Pose, as the Mac's menu bar has it (Mark.swift): the body
//! solid, its shadow under it faint, its eyes cut out of it, always as wide as it is at rest. The platform gives it its
//! colour.

use crate::pose::Pose;
use std::sync::OnceLock;
use tiny_skia::{FillRule, Mask, Path, PathBuilder, Point, Rect, Transform};

/// How much of each pixel something drawn in one tone covers (0 to 255), rows one after another: the mark, lettering,
/// an icon.
#[derive(Clone, Debug, PartialEq)]
pub struct Shape {
    pub w: i32,
    pub h: i32,
    pub cover: Vec<u8>,
}

const SVG: &str = include_str!("mark.svg");
const BOX: (f32, f32) = (800.0, 404.0);             // the mark's own
const LEFT: f32 = 36.0;                             // how far the eyes move looking all the way aside, up or down: at
const RIGHT: f32 = 24.0;                            // least a pixel, or it could not be seen; less to the right, where
const ALONG: f32 = 30.0;                            // the head slopes away beside them
const FINE: u32 = 4;                                // drawn this many times as big, then averaged
const CRISP: i32 = 24;                              // narrower than this, the eyes are whole pixels: their outlines, a
                                                    // pixel and a half across, would smear into one another

struct Outlines {
    shadow: Vec<Path>,
    body: Vec<Path>,
    eyes: Vec<Path>,
}

/// A path's d in absolute M, L, C and Z, the ones the mark is drawn with.
fn outline(d: &str) -> Option<Path> {
    let mut path = PathBuilder::new();
    let starts: Vec<usize> = d.char_indices().filter(|(_, c)| c.is_ascii_alphabetic()).map(|(i, _)| i).collect();
    for (k, &at) in starts.iter().enumerate() {
        let end = starts.get(k + 1).copied().unwrap_or(d.len());
        let n: Vec<f32> = d[at + 1..end].split([' ', ',', '\n']).filter_map(|v| v.parse().ok()).collect();
        match &d[at..at + 1] {
            "M" => path.move_to(*n.first()?, *n.get(1)?),
            "L" => n.chunks_exact(2).for_each(|p| path.line_to(p[0], p[1])),
            "C" => n.chunks_exact(6).for_each(|p| path.cubic_to(p[0], p[1], p[2], p[3], p[4], p[5])),
            "Z" => path.close(),
            _ => return None,
        }
    }
    path.finish()
}

/// The outlines of one part of the mark, a <g> of the drawing.
fn part(id: &str) -> Vec<Path> {
    let from = SVG.split_once(&format!("<g id=\"{id}\">")).map_or("", |s| s.1);
    let g = from.split_once("</g>").map_or("", |s| s.0);
    g.split(" d=\"").skip(1).filter_map(|d| outline(d.split('"').next()?)).collect()
}

fn outlines() -> &'static Outlines {
    static ALL: OnceLock<Outlines> = OnceLock::new();
    ALL.get_or_init(|| Outlines { shadow: part("shadow"), body: part("body"), eyes: part("eyes") })
}

/// What `paths` cover of `w` by `h` pixels, each moved by its own transform.
fn covered<'a>(w: u32, h: u32, paths: impl Iterator<Item = (&'a Path, Transform)>) -> Option<Mask> {
    let mut m = Mask::new(w, h)?;
    for (p, how) in paths {
        m.fill_path(p, FillRule::Winding, true, how);
    }
    Some(m)
}

/// The mark in `pose`, as wide as `w` by `h` pixels, in the middle of them at rest and hopping to their top.
pub fn shape(w: i32, h: i32, pose: &Pose) -> Shape {
    let mut out = Shape { w, h, cover: vec![0; (w.max(0) * h.max(0)) as usize] };
    let (fw, fh, pixel) = (w.max(0) as u32 * FINE, h.max(0) as u32 * FINE, FINE as f32);
    let k = fw as f32 / BOX.0;
    let (up, high) = (pose.up as f32, k * BOX.1);
    let down = (fh as f32 - high) / 2.0 * (1.0 - up) + 0.06 * up * high;
    let place = Transform::from_scale(k, k)
        .post_translate(0.0, if w < CRISP { (down / pixel).round() * pixel } else { down });
    // up in the air it stretches a little, from the middle of its foot
    let stretched = place.pre_translate(BOX.0 / 2.0, BOX.1).pre_scale(1.0 - 0.03 * up, 1.0 + 0.06 * up)
        .pre_translate(-BOX.0 / 2.0, -BOX.1);
    let aside = pose.look_x as f32 * if pose.look_x < 0.0 { LEFT } else { RIGHT }.max(pixel / k);
    let along = pose.look_y as f32 * ALONG.max(pixel / k);
    let open = 1.0 - 0.86 * pose.blink as f32;
    let look = |eye: &Path| {
        let b = eye.bounds();
        let (x, y) = ((b.left() + b.right()) / 2.0, (b.top() + b.bottom()) / 2.0);
        stretched.pre_translate(x + aside, y + along).pre_scale(1.0, open).pre_translate(-x, -y)
    };
    let all = outlines();
    let whole = if w < CRISP { eyes_of_whole_pixels(all, stretched, (aside, along), open) } else { Vec::new() };
    let eyes: Vec<(&Path, Transform)> = if w < CRISP { whole.iter().map(|p| (p, Transform::identity())).collect() }
        else { all.eyes.iter().map(|p| (p, look(p))).collect() };
    let drawn = (covered(fw, fh, all.shadow.iter().map(|p| (p, place))),
                 covered(fw, fh, all.body.iter().map(|p| (p, stretched))), covered(fw, fh, eyes.into_iter()));
    let (Some(shadow), Some(body), Some(eyes)) = drawn else { return out };
    let faint = 0.45 * (1.0 - 0.6 * up);            // the shadow is left below as it rises
    let at = |m: &Mask, i: usize| m.data()[i] as f32 / 255.0;
    for (i, c) in out.cover.iter_mut().enumerate() {
        let (x, y) = (i % w as usize * FINE as usize, i / w as usize * FINE as usize);
        let mut sum = 0.0;
        for n in 0..(FINE * FINE) as usize {
            let i = (y + n / FINE as usize) * fw as usize + x + n % FINE as usize;
            let b = at(&body, i);
            sum += (b + faint * at(&shadow, i) * (1.0 - b)) * (1.0 - at(&eyes, i));
        }
        *c = (sum * 255.0 / (FINE * FINE) as f32).round() as u8;
    }
    out
}

/// The eyes as upright boxes of whole pixels, moved by `glance` (in the mark's units) and `open` so far (0 to 1); in the
/// fine pixels `how` draws the mark in.
fn eyes_of_whole_pixels(all: &Outlines, how: Transform, glance: (f32, f32), open: f32) -> Vec<Path> {
    let [left, right] = all.eyes.as_slice() else { return Vec::new() };
    let (left, right, pixel) = (left.bounds(), right.bounds(), FINE as f32);
    let (kx, ky) = (how.sx / pixel, how.sy / pixel);
    let (wide, tall) = ((left.width() * kx).floor().max(1.0), (left.height() * ky * open).ceil());
    let apart = ((right.left() - left.left()) * kx).round().max(wide + 1.0);
    let mut middle = Point::from_xy((left.left() + right.right()) / 2.0 + glance.0,
                                    (left.top() + right.bottom()) / 2.0 + glance.1);
    how.map_point(&mut middle);
    let (x, y) = ((middle.x / pixel - (apart + wide) / 2.0).round(), (middle.y / pixel - tall / 2.0).round());
    [x, x + apart].into_iter().filter_map(|x| Rect::from_xywh(x * pixel, y * pixel, wide * pixel, tall * pixel))
        .map(PathBuilder::from_rect).collect()
}
