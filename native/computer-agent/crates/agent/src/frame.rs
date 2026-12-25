//! A picture of the screen and how two of them differ: the box that changed, whether that counts as a change, and
//! the 32-pixel squares that changed, cut out side by side in a strip of their own (the core's Canvas in
//! crates/base/src/frames.rs puts them back). The same rules as the Mac agent's (client/mac/Sources/AnywhereComputerCore).

/// Four bytes a pixel, BGRA as the screen hands it over, rows one after another with no gap. A frame always has pixels:
/// new() refuses a size with none, and the frames cut here from another (a strip of its squares, a band of a strip, the
/// frame shrunk) are at least a pixel each way by the way they are cut.
#[derive(Clone)]
pub struct Frame {
    pub width: usize,
    pub height: usize,
    pub pixels: Vec<u8>,
}

impl Frame {
    /// A frame of these pixels. A size with none (a screen that reads as nothing), or fewer bytes than the size takes,
    /// is an error the caller passes on as any other: there is no picture to answer with.
    pub fn new(width: usize, height: usize, pixels: Vec<u8>) -> Result<Frame, String> {
        if width == 0 || height == 0 {
            return Err(format!("a picture of no size ({width} by {height})"));
        }
        match width.checked_mul(height).and_then(|n| n.checked_mul(4)) {
            Some(n) if pixels.len() >= n => Ok(Frame { width, height, pixels }),
            _ => Err(format!("a picture of {width} by {height} in {} bytes", pixels.len())),
        }
    }

    pub fn row(&self, y: usize) -> &[u8] {
        &self.pixels[y * self.width * 4..(y + 1) * self.width * 4]
    }

    pub fn whole(&self) -> Region {
        Region { x0: 0, y0: 0, x1: self.width, y1: self.height }
    }
}

/// The square of pixels one token of the model covers (16-pixel patches merged 2x2).
pub const TILE: usize = 32;

/// A box of the screen in pixels, x1 and y1 one past its last column and row.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Region {
    pub x0: usize,
    pub y0: usize,
    pub x1: usize,
    pub y1: usize,
}

impl Region {
    /// The part on the screen of a box as a desktop gives it, which may begin off its left or top; None when none is.
    pub fn at(x: i64, y: i64, w: i64, h: i64) -> Option<Region> {
        let (x1, y1) = (x.saturating_add(w), y.saturating_add(h));     // a point far off the screen sums to no overflow
        let r = Region { x0: x.max(0) as usize, y0: y.max(0) as usize, x1: x1.max(0) as usize, y1: y1.max(0) as usize };
        (r.area() > 0).then_some(r)
    }

    pub fn area(&self) -> usize {
        self.x1.saturating_sub(self.x0) * self.y1.saturating_sub(self.y0)
    }

    pub fn contains(&self, b: &Region) -> bool {
        b.x0 >= self.x0 && b.y0 >= self.y0 && b.x1 <= self.x1 && b.y1 <= self.y1
    }

    pub fn union(&self, b: &Region) -> Region {
        Region { x0: self.x0.min(b.x0), y0: self.y0.min(b.y0), x1: self.x1.max(b.x1), y1: self.y1.max(b.y1) }
    }

    /// All of a picture but this box, as boxes to leave out when only the inside is compared.
    pub fn outside(&self, f: &Frame) -> [Region; 4] {
        let r = |x0, y0, x1, y1| Region { x0, y0, x1, y1 };
        [r(0, 0, f.width, self.y0), r(0, self.y1, f.width, f.height), r(0, self.y0, self.x0, self.y1),
         r(self.x1, self.y0, f.width, self.y1)]
    }
}

/// The smallest box holding every pixel that differs between two frames of one size, pixels inside a box of `skip` left
/// out; None when they are the same elsewhere.
pub fn differing_box(a: &Frame, b: &Frame, skip: &[Region]) -> Option<Region> {
    assert!(a.width == b.width && a.height == b.height, "frames of different sizes");
    let mut found: Option<Region> = None;
    let mut aside = Vec::with_capacity(skip.len());
    for y in 0..a.height {
        let (ra, rb) = (a.row(y), b.row(y));
        if ra == rb {
            continue;
        }
        aside.clear();
        aside.extend(skip.iter().filter(|s| (s.y0..s.y1).contains(&y)).map(|s| (s.x0.min(a.width), s.x1.min(a.width))));
        aside.sort_unstable();
        aside.push((a.width, a.width));
        let mut from = 0;                               // the columns of this row between the boxes left out
        for &(lo, hi) in &aside {
            let differs = |x: &usize| ra[x * 4..x * 4 + 4] != rb[x * 4..x * 4 + 4];
            if let Some(first) = (from..lo).find(differs) {
                let last = (from..lo).rev().find(differs).unwrap_or(first);
                let here = Region { x0: first, y0: y, x1: last + 1, y1: y + 1 };
                found = Some(found.map_or(here, |f| f.union(&here)));
            }
            from = from.max(hi);
        }
    }
    found
}

/// Whether the screen changed from one frame to the other: a change inside a box smaller than `small` pixels does
/// not count (a blinking caret, the clock's digits), nor one inside a box of `skip` (one busy on its own, rest.rs), and
/// frames of different sizes always differ.
pub fn changed(a: &Frame, b: &Frame, small: usize, skip: &[Region]) -> bool {
    if a.width != b.width || a.height != b.height {
        return true;
    }
    differing_box(a, b, skip).map_or(false, |r| r.area() >= small)
}

/// The grid's columns and rows for a picture of this size; a partial last row or column counts.
pub fn tile_grid(width: usize, height: usize) -> (usize, usize) {
    ((width + TILE - 1) / TILE, (height + TILE - 1) / TILE)
}

/// The part of a picture of this size that square `i` covers.
pub fn tile_region(i: usize, f: &Frame) -> Region {
    let (columns, _) = tile_grid(f.width, f.height);
    let (x0, y0) = (i % columns * TILE, i / columns * TILE);
    Region { x0, y0, x1: f.width.min(x0 + TILE), y1: f.height.min(y0 + TILE) }
}

/// The squares of `b` that differ from `a` in any pixel `within` a box, as indices row by row (row * columns + column).
pub fn changed_tiles(a: &Frame, b: &Frame, within: Region) -> Vec<usize> {
    assert!(a.width == b.width && a.height == b.height, "frames of different sizes");
    let (columns, rows) = tile_grid(b.width, b.height);
    let mut out = Vec::new();
    let mut hit = vec![false; columns];
    for ty in 0..rows {
        hit.iter_mut().for_each(|h| *h = false);
        let mut left = columns;
        for y in within.y0.max(ty * TILE)..within.y1.min(b.height).min((ty + 1) * TILE) {
            let (ra, rb) = (a.row(y), b.row(y));
            if ra == rb {
                continue;
            }
            for tx in 0..columns {
                if hit[tx] {
                    continue;
                }
                let x0 = within.x0.max(tx * TILE);
                let x1 = within.x1.min(b.width).min((tx + 1) * TILE);
                if x0 < x1 && ra[x0 * 4..x1 * 4] != rb[x0 * 4..x1 * 4] {
                    hit[tx] = true;
                    left -= 1;
                }
            }
            if left == 0 {
                break;
            }
        }
        out.extend((0..columns).filter(|&tx| hit[tx]).map(|tx| ty * columns + tx));
    }
    out
}

/// The squares `tiles` of `f`, in the order given, side by side in a picture of their own: as many to a row as the
/// picture has columns (fewer when there are fewer squares). The part of a partial square past the edge is black.
pub fn strip(f: &Frame, tiles: &[usize]) -> Frame {
    let (columns, _) = tile_grid(f.width, f.height);
    let per = 1.max(tiles.len().min(columns));
    let rows = 1.max((tiles.len() + per - 1) / per);
    let row = per * TILE * 4;
    let mut out = vec![0u8; row * rows * TILE];
    for (k, &t) in tiles.iter().enumerate() {
        let (sx, sy) = ((t % columns) * TILE, (t / columns) * TILE);
        let (dx, dy) = ((k % per) * TILE, (k / per) * TILE);
        let n = TILE.min(f.width - sx) * 4;
        for r in 0..TILE.min(f.height - sy) {
            let src = (sy + r) * f.width * 4 + sx * 4;
            let dst = (dy + r) * row + dx * 4;
            out[dst..dst + n].copy_from_slice(&f.pixels[src..src + n]);
        }
    }
    Frame { width: per * TILE, height: rows * TILE, pixels: out }
}

/// How many bands a strip of `rows` rows of squares is cut across into, to be written on that many cores at once:
/// two rows of squares at least to a band, one band a core at most.
pub fn band_count(rows: usize, cores: usize) -> usize {
    1.max(cores.min(rows / 2))
}

/// A strip written by `write` as bands across it, each a run of whole rows of squares, all at once on as many
/// cores: the bands' bytes one after another, and how many bytes each took (the core cuts them apart by these).
pub fn written<E: Send>(s: &Frame, cores: usize, write: &(dyn Fn(&Frame) -> Result<Vec<u8>, E> + Sync))
    -> Result<(Vec<u8>, Vec<usize>), E> {
    let rows = s.height / TILE;
    let k = band_count(rows, cores);
    if k == 1 {
        let b = write(s)?;
        let n = b.len();
        return Ok((b, vec![n]));
    }
    let stride = s.width * 4;
    let bands: Vec<Result<Vec<u8>, E>> = std::thread::scope(|scope| {
        let handles: Vec<_> = (0..k)
            .map(|i| {
                let (from, to) = (rows * i / k * TILE, rows * (i + 1) / k * TILE);
                let pixels = s.pixels[from * stride..to * stride].to_vec();
                let band = Frame { width: s.width, height: to - from, pixels };
                scope.spawn(move || write(&band))
            })
            .collect();
        handles.into_iter().map(|h| h.join().expect("a band's writer panicked")).collect()
    });
    let mut bytes = Vec::new();
    let mut parts = Vec::new();
    for b in bands {
        let b = b?;
        parts.push(b.len());
        bytes.extend_from_slice(&b);
    }
    Ok((bytes, parts))
}

/// CRC-32 of a frame's pixels as RGB, row by row: what zlib.crc32 gives for the core's RGB array of the picture.
pub fn rgb_sum(f: &Frame) -> u32 {
    let mut h = crc32fast::Hasher::new();
    let mut rgb = vec![0u8; f.width * 3];
    for y in 0..f.height {
        let r = f.row(y);
        for x in 0..f.width {
            rgb[x * 3] = r[x * 4 + 2];
            rgb[x * 3 + 1] = r[x * 4 + 1];
            rgb[x * 3 + 2] = r[x * 4];
        }
        h.update(&rgb);
    }
    h.finalize()
}

/// A frame shrunk to `width` pixels wide (its height in proportion) by averaging the pixels each new one covers;
/// the frame itself when that is not narrower.
pub fn shrink(f: &Frame, width: usize) -> Frame {
    if width == 0 || width >= f.width {
        return f.clone();
    }
    let height = 1.max(((f.height as f64) * (width as f64) / (f.width as f64)).round() as usize);
    let (sx, sy) = (f.width as f64 / width as f64, f.height as f64 / height as f64);
    let mut out = vec![0u8; width * height * 4];
    // The source columns and their weights for each new column, worked out once.
    let spans: Vec<Vec<(usize, f64)>> = (0..width).map(|x| span(x, sx, f.width)).collect();
    let mut acc = vec![0f64; width * 4];
    for y in 0..height {
        acc.iter_mut().for_each(|a| *a = 0.0);
        let rows = span(y, sy, f.height);
        let mut total = 0.0;
        for &(r, wy) in &rows {
            total += wy;
            let src = f.row(r);
            for (x, cols) in spans.iter().enumerate() {
                for &(c, wx) in cols {
                    let w = wx * wy;
                    for ch in 0..4 {
                        acc[x * 4 + ch] += src[c * 4 + ch] as f64 * w;
                    }
                }
            }
        }
        for x in 0..width {
            let wsum: f64 = spans[x].iter().map(|s| s.1).sum::<f64>() * total;
            for ch in 0..4 {
                out[(y * width + x) * 4 + ch] = (acc[x * 4 + ch] / wsum).round().clamp(0.0, 255.0) as u8;
            }
        }
    }
    Frame { width, height, pixels: out }
}

/// The source pixels a new pixel `i` covers when `scale` old ones make one new one, with how much of each.
fn span(i: usize, scale: f64, limit: usize) -> Vec<(usize, f64)> {
    let (a, b) = (i as f64 * scale, ((i + 1) as f64 * scale).min(limit as f64));
    let mut out = Vec::new();
    let mut p = a.floor() as usize;
    while (p as f64) < b && p < limit {
        let w = (b.min(p as f64 + 1.0) - a.max(p as f64)).max(0.0);
        if w > 0.0 {
            out.push((p, w));
        }
        p += 1;
    }
    out
}
