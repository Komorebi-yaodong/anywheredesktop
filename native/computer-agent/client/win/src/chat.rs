//! The conversation panel's look: every line of the session (transcript::Conversation), the user's words in blue bubbles
//! on the right by the user's avatar, the assistant's in white ones on the left by AnywhereComputer's mark with the model's words
//! under them in small grey print, how things stand on a grey pill or, with a tone, on a card in the tone's colour; a
//! top bar with a ⋯ and a × over them, and a grip in the bottom left corner. The same panel as the Mac's
//! (client/mac/Sources/AnywhereComputerMac/ChatPanel.swift). The platform sets the lettering (Letters) and shows the pixels.

use crate::canvas::{fill, line, tint, triangle, Rgb};
use crate::mark::{self, Shape};
use crate::pose::Pose;
use crate::transcript::Line;

/// What sets words and draws the platform's icons.
pub trait Letters {
    /// Text wrapped to `width` pixels (at spaces, and inside a word or a run of Chinese where it must); None for none.
    fn wrapped(&self, text: &str, px: i32, width: i32, bold: bool) -> Option<Shape>;
    /// An icon, a code point of Segoe MDL2 Assets.
    fn icon(&self, code: char, px: i32) -> Option<Shape>;
}

pub const HEADER: f64 = 34.0;       // logical units, as the Mac's points
const EDGE: f64 = 10.0;             // between the panel's sides and the lines
const GAP: f64 = 14.0;              // between lines
const AVATAR: f64 = 32.0;
const TAIL: f64 = 6.0;
const PAPER: Rgb = (237, 237, 237);
const INK: Rgb = (26, 26, 26);
const FAINT: Rgb = (128, 128, 128);
const BLUE: Rgb = (0, 122, 255);
const WHITE: Rgb = (255, 255, 255);
const RULE: Rgb = (214, 214, 214);
const GRIP: Rgb = (158, 158, 158);
const USER_FACE: Rgb = (112, 145, 189);
const ITS_FACE: Rgb = (48, 48, 54);
const PERSON: char = '\u{E77B}';     // Segoe MDL2 Assets: Contact
const MORE: char = '\u{E712}';
const CLOSE: char = '\u{E711}';
const TICK: char = '\u{E73E}';

/// What a line is drawn with, from its top left.
enum Piece {
    Box { x: i32, y: i32, w: i32, h: i32, radius: i32, color: Rgb, alpha: f64 },
    Tip([(f64, f64); 3], Rgb),
    Words { l: Shape, x: i32, y: i32, color: Rgb },
}

/// One line as drawn: its pieces and its height.
struct Block {
    pieces: Vec<Piece>,
    height: i32,
}

fn tone(tone: &str) -> Option<(Rgb, char)> {
    Some(match tone {
        "tip" => ((0, 122, 255), '\u{E82F}'),       // a light bulb
        "ok" => ((52, 199, 89), TICK),              // white on a green disc
        "wait" => ((255, 149, 0), '\u{E823}'),      // a clock
        "error" => ((255, 59, 48), '\u{E814}'),     // a warning sign
        _ => return None,
    })
}

pub struct Chat<'a> {
    letters: &'a dyn Letters,
    scale: f64,                      // pixels a logical unit
    face: Shape,                     // AnywhereComputer's, in its avatar
}

impl<'a> Chat<'a> {
    pub fn new(letters: &'a dyn Letters, scale: f64) -> Chat<'a> {
        let face = (24.0 * scale).round() as i32;
        Chat { letters, scale, face: mark::shape(face, face, &Pose::default()) }
    }

    fn k(&self, v: f64) -> i32 {
        (v * self.scale).round() as i32
    }

    /// An avatar: a rounded square in its colour with a white icon or AnywhereComputer's mark in it.
    fn avatar(&self, x: i32, user: bool) -> Vec<Piece> {
        let (a, color) = (self.k(AVATAR), if user { USER_FACE } else { ITS_FACE });
        let mut out = vec![Piece::Box { x, y: 0, w: a, h: a, radius: self.k(5.0), color, alpha: 1.0 }];
        let face = if user { self.letters.icon(PERSON, self.k(15.0)) } else { Some(self.face.clone()) };
        if let Some(l) = face {
            out.push(Piece::Words { x: x + (a - l.w) / 2, y: (a - l.h) / 2, color: WHITE, l });
        }
        out
    }

    /// The user's words in a blue bubble by the user's avatar on the right; the assistant's in a white one by its own
    /// on the left, with the model's words under them in small grey print.
    fn bubble(&self, user: bool, text: &str, detail: &str, width: i32) -> Option<Block> {
        let (a, t, pad, vpad) = (self.k(AVATAR), self.k(TAIL), self.k(11.0), self.k(9.0));
        let room = width - 2 * (a + self.k(8.0)) - pad * 2;     // both avatars and the padding beside the words
        let words = self.letters.wrapped(text, self.k(14.0), room, false)?;
        let small = self.letters.wrapped(detail, self.k(11.0), room, false);
        let inner_w = words.w.max(small.as_ref().map_or(0, |d| d.w));
        let inner_h = words.h + small.as_ref().map_or(0, |d| self.k(3.0) + d.h);
        let (bw, bh) = (inner_w + pad * 2 + t, (inner_h + vpad * 2).max(a + self.k(4.0)));
        let left = if user { width - a - self.k(4.0) - bw } else { a + self.k(4.0) };
        let body = if user { left } else { left + t };          // the bubble's box, the tail outside it
        let mut pieces = self.avatar(if user { width - a } else { 0 }, user);
        let fill_with = if user { BLUE } else { WHITE };
        pieces.push(Piece::Box { x: body, y: 0, w: bw - t, h: bh, radius: self.k(5.0), color: fill_with, alpha: 1.0 });
        let (edge, point) = if user { (body + bw - t, left + bw) } else { (body, left) };
        let (mid, half) = (a as f64 / 2.0, self.k(5.0) as f64);
        pieces.push(Piece::Tip([(edge as f64, mid - half), (point as f64, mid), (edge as f64, mid + half)], fill_with));
        let x = body + pad;
        let y = (bh - inner_h) / 2;
        let below = y + words.h + self.k(3.0);
        pieces.push(Piece::Words { l: words, x, y, color: if user { WHITE } else { INK } });
        if let Some(l) = small {
            pieces.push(Piece::Words { l, x, y: below, color: if user { (220, 232, 255) } else { FAINT } });
        }
        Some(Block { pieces, height: bh })
    }

    /// How things stand: small grey words on a pale pill, in the middle.
    fn note(&self, text: &str, width: i32) -> Option<Block> {
        let (padx, pady) = (self.k(8.0), self.k(3.0));
        let words = self.letters.wrapped(text, self.k(11.0), width - self.k(40.0) - padx * 2, false)?;
        let (w, h) = (words.w + padx * 2, words.h + pady * 2);
        let left = (width - w) / 2;
        Some(Block { pieces: vec![Piece::Box { x: left, y: 0, w, h, radius: self.k(4.0), color: (217, 217, 217), alpha: 1.0 },
                                  Piece::Words { l: words, x: left + padx, y: pady, color: (102, 102, 102) }],
                     height: h })
    }

    /// A note with a tone (how to, done, under way, went wrong): across the conversation, on a tint of its colour, a
    /// bar of it at the left, its icon in it, dark words beside it.
    fn card(&self, text: &str, color: Rgb, icon: char, width: i32) -> Option<Block> {
        let left = self.k(4.0 + 3.0 + 8.0);
        let at = left + self.k(18.0 + 7.0);
        let words = self.letters.wrapped(text, self.k(12.5), width - at - self.k(10.0), false)?;
        let h = words.h + self.k(8.0) * 2;
        let mut pieces = vec![Piece::Box { x: 0, y: 0, w: width, h, radius: self.k(9.0), color, alpha: 0.13 },
                              Piece::Box { x: self.k(4.0), y: self.k(6.0), w: self.k(3.0), h: h - self.k(12.0),
                                           radius: self.k(1.5), color, alpha: 1.0 }];
        let top = self.k(8.0);
        if icon == TICK {                                // the tick on a disc of the colour
            let d = self.k(17.0);
            pieces.push(Piece::Box { x: left, y: top, w: d, h: d, radius: d / 2, color, alpha: 1.0 });
            if let Some(l) = self.letters.icon(icon, self.k(11.0)) {
                pieces.push(Piece::Words { x: left + (d - l.w) / 2, y: top + (d - l.h) / 2, color: WHITE, l });
            }
        } else if let Some(l) = self.letters.icon(icon, self.k(15.0)) {
            pieces.push(Piece::Words { x: left + (self.k(18.0) - l.w) / 2, y: top + self.k(1.0), color, l });
        }
        pieces.push(Piece::Words { l: words, x: at, y: top, color: INK });
        Some(Block { pieces, height: h })
    }

    fn block(&self, l: &Line, width: i32) -> Option<Block> {
        match (l.who.as_str(), tone(&l.tone)) {
            ("user", _) | ("assistant", _) => self.bubble(l.who == "user", &l.text, &l.detail, width),
            (_, Some((color, icon))) => self.card(&l.text, color, icon, width),
            _ => self.note(&l.text, width),
        }
    }

    /// The top bar: the ⋯, the name and the ×, and a line under them.
    fn header(&self, px: &mut [u8], w: i32, h: i32) {
        let header = self.k(HEADER);
        if let Some(t) = self.letters.wrapped("AnywhereComputer", self.k(13.0), w, true) {
            tint(px, w, h, &t, (w - t.w) / 2, (header - t.h) / 2, INK);
        }
        if let Some(m) = self.letters.icon(MORE, self.k(14.0)) {
            tint(px, w, h, &m, self.k(12.0), (header - m.h) / 2, GRIP);
        }
        let disc = self.k(16.0);
        let (x, y) = (w - self.k(12.0) - disc, (header - disc) / 2);
        fill(px, w, h, (x, y, disc, disc), disc / 2, (204, 204, 204), 1.0);
        if let Some(c) = self.letters.icon(CLOSE, self.k(8.0)) {
            tint(px, w, h, &c, x + (disc - c.w) / 2, y + (disc - c.h) / 2, (90, 90, 90));
        }
        fill(px, w, h, (0, header - self.k(1.0), w, self.k(1.0).max(1)), 0, RULE, 1.0);
    }

    /// The conversation drawn `w` by `h` pixels, scrolled `back` pixels from its end; how far back that is once kept to
    /// the lines there are.
    pub fn draw(&self, px: &mut [u8], w: i32, h: i32, lines: &[Line], back: i32) -> i32 {
        px.fill(0);
        fill(px, w, h, (0, 0, w, h), self.k(12.0), PAPER, 0.93);
        let (header, edge, gap, foot) = (self.k(HEADER), self.k(EDGE), self.k(GAP), self.k(12.0));
        let mut blocks = Vec::new();
        let mut room = h * 3 + back;                    // enough lines to fill it, scrolled back
        for l in lines.iter().rev() {
            if room <= 0 {
                break;
            }
            if let Some(b) = self.block(l, w - edge * 2) {
                room -= b.height + gap;
                blocks.push(b);
            }
        }
        let total: i32 = blocks.iter().map(|b| b.height + gap).sum::<i32>() + foot;
        let back = back.clamp(0, (total - (h - header - foot)).max(0));
        let (body, bh) = (&mut px[(header.min(h) * w * 4) as usize..], (h - header).max(0));    // lines scrolled up
        let mut bottom = bh - foot + back;                                                      // stop at the top bar
        for b in &blocks {
            let top = bottom - b.height;
            if top < bh && bottom > 0 {
                paint(body, w, bh, &b.pieces, edge, top);
            }
            bottom = top - gap;
        }
        self.header(px, w, h);
        for reach in [4.0, 8.0, 12.0] {                 // the grip: short slanted lines across the corner, in its margin
            let (at, low) = (self.scale * 3.5, h as f64 - self.scale * 3.5);
            line(px, w, h, (at, low - reach * self.scale), (at + reach * self.scale, low), 1.2 * self.scale, GRIP);
        }
        back
    }
}

fn paint(canvas: &mut [u8], cw: i32, ch: i32, pieces: &[Piece], left: i32, top: i32) {
    for m in pieces {
        match m {
            Piece::Box { x, y, w, h, radius, color, alpha } =>
                fill(canvas, cw, ch, (left + x, top + y, *w, *h), *radius, *color, *alpha),
            Piece::Tip(p, color) => {
                let at = p.map(|(x, y)| (x + left as f64, y + top as f64));
                triangle(canvas, cw, ch, at, *color);
            }
            Piece::Words { l, x, y, color } => tint(canvas, cw, ch, l, left + x, top + y, *color),
        }
    }
}
