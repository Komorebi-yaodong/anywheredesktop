//! Where the conversation panel sits on the screen and how big it is: where it opens, the edges and corners the user
//! drags to resize it, and its place kept in logical units, put back on whatever screen there is at the next start.

use crate::settings::Place;

/// A window's place, or a screen's work area, in pixels.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Seat {
    pub left: i32,
    pub top: i32,
    pub width: i32,
    pub height: i32,
}

pub const WIDTH: f64 = 360.0;                    // logical units, as the Mac's points
pub const LEAST: (f64, f64) = (240.0, 160.0);
const EDGE: f64 = 6.0;                           // how near an edge the pointer takes hold of it
const FOOT: f64 = 18.0;                          // and how far in from a corner: at the bottom, where the grip is, and
const HEAD: f64 = 10.0;                          // at the top, clear of the buttons there. The corners are round, and
                                                 // a click on what lies outside them goes to the window under this one

/// The sides a drag moves: across, -1 for the left one and 1 for the right, and down, -1 for the top one and 1 for the
/// bottom; 0 for neither.
pub type Hold = (i32, i32);

fn px(v: f64, scale: f64) -> i32 {
    (v * scale).round() as i32
}

impl Seat {
    /// Where it opens until the user has put it elsewhere: at the right of the work area, seven tenths as high.
    pub fn home(work: Seat, scale: f64) -> Seat {
        let width = px(WIDTH, scale);
        Seat { left: work.left + work.width - width - px(16.0, scale), top: work.top + work.height / 10, width,
               height: (work.height as f64 * 0.7) as i32 }
    }

    pub fn of(place: Place, scale: f64) -> Seat {
        let [left, top, width, height] = place.map(|v| px(v, scale));
        Seat { left, top, width, height }
    }

    pub fn place(&self, scale: f64) -> Place {
        [self.left, self.top, self.width, self.height].map(|v| v as f64 / scale)
    }

    /// Big enough to read and all of it in the work area, moved as little as that takes: the screen it was put on may be
    /// gone, or smaller.
    pub fn within(self, work: Seat, scale: f64) -> Seat {
        let fit = |size: i32, least: f64, room: i32| size.max(px(least, scale)).min(room);
        let (width, height) = (fit(self.width, LEAST.0, work.width), fit(self.height, LEAST.1, work.height));
        let put = |at: i32, size: i32, from: i32, room: i32| at.min(from + room - size).max(from);
        Seat { left: put(self.left, width, work.left, work.width), top: put(self.top, height, work.top, work.height),
               width, height }
    }

    /// What the pointer takes hold of at a point from the window's top left; None inside.
    pub fn hold(&self, x: i32, y: i32, scale: f64) -> Option<Hold> {
        let side = |at: i32, size: i32, reach: f64| {
            if at < px(reach, scale) { -1 } else if at >= size - px(reach, scale) { 1 } else { 0 }
        };
        for (reach, end) in [(HEAD, -1), (FOOT, 1)] {
            let corner = (side(x, self.width, reach), side(y, self.height, reach));
            if corner.0 != 0 && corner.1 == end {
                return Some(corner);
            }
        }
        let edge = (side(x, self.width, EDGE), side(y, self.height, EDGE));
        (edge != (0, 0)).then_some(edge)
    }
}
