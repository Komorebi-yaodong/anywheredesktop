//! A frame written as JPEG or PNG, and which one written bytes are.

use crate::frame::Frame;

pub const JPEG_QUALITY: u8 = 95;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Format {
    Jpeg,
    Png,
}

impl Format {
    pub fn name(self) -> &'static str {
        match self {
            Format::Jpeg => "jpeg",
            Format::Png => "png",
        }
    }
}

/// The format written bytes are in, by their first bytes ("png" for anything else, as the Mac agent says).
pub fn format_of(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(&[0xFF, 0xD8]) {
        "jpeg"
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "webp"
    } else {
        "png"
    }
}

pub fn encode(f: &Frame, format: Format) -> Result<Vec<u8>, String> {
    match format {
        Format::Jpeg => jpeg(f),
        Format::Png => png(f),
    }
}

/// JPEG at quality 95 with no chroma subsampling.
pub fn jpeg(f: &Frame) -> Result<Vec<u8>, String> {
    if f.width > u16::MAX as usize || f.height > u16::MAX as usize {
        return Err("a picture too big for JPEG".into());
    }
    let mut out = Vec::new();
    let mut e = jpeg_encoder::Encoder::new(&mut out, JPEG_QUALITY);
    e.set_sampling_factor(jpeg_encoder::SamplingFactor::R_4_4_4);
    e.encode(&f.pixels[..f.width * f.height * 4], f.width as u16, f.height as u16, jpeg_encoder::ColorType::Bgra)
        .map_err(|e| format!("JPEG: {e}"))?;
    Ok(out)
}

/// PNG as RGB (the pixels are opaque), written fast: the squares are small, and the link is what costs.
pub fn png(f: &Frame) -> Result<Vec<u8>, String> {
    let mut rgb = Vec::with_capacity(f.width * f.height * 3);
    for px in f.pixels[..f.width * f.height * 4].chunks_exact(4) {
        rgb.extend_from_slice(&[px[2], px[1], px[0]]);
    }
    let mut out = Vec::new();
    {
        let mut e = png::Encoder::new(&mut out, f.width as u32, f.height as u32);
        e.set_color(png::ColorType::Rgb);
        e.set_depth(png::BitDepth::Eight);
        e.set_compression(png::Compression::Fast);
        let mut w = e.write_header().map_err(|e| format!("PNG: {e}"))?;
        w.write_image_data(&rgb).map_err(|e| format!("PNG: {e}"))?;
    }
    Ok(out)
}
