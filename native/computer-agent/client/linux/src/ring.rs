//! A short-lived pointer mark with an empty input shape. Share the capture lock with the panel.
use crate::screen::Screen;
use std::time::{Duration, Instant};
use x11rb::{
    connection::Connection,
    protocol::{
        shape::{self, ConnectionExt as _},
        xproto::*,
    },
    rust_connection::RustConnection,
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const R: i16 = 17;

pub struct Ring {
    pub id: Window,
    expires: Option<Instant>,
}

impl Ring {
    pub fn new(x: &RustConnection, screen: &Screen) -> Result<Self> {
        let id = x.generate_id()?;
        let side = (R * 2 + 1) as u16;
        x.create_window(
            24,
            id,
            screen.root,
            0,
            0,
            side,
            side,
            0,
            WindowClass::INPUT_OUTPUT,
            0,
            &CreateWindowAux::new()
                .override_redirect(1)
                .background_pixel(0x1468ed),
        )?
        .check()?;
        x.shape_rectangles(
            shape::SO::SET,
            shape::SK::INPUT,
            ClipOrdering::UNSORTED,
            id,
            0,
            0,
            &[],
        )?
        .check()?;
        let mut strips = Vec::new();
        for y in -R..=R {
            let mut start = None;
            for u in -R..=R + 1 {
                if (12 * 12..=R * R).contains(&(u * u + y * y)) {
                    start.get_or_insert(u);
                } else if let Some(left) = start.take() {
                    strips.push(Rectangle {
                        x: left + R,
                        y: y + R,
                        width: (u - left) as u16,
                        height: 1,
                    });
                }
            }
        }
        x.shape_rectangles(
            shape::SO::SET,
            shape::SK::BOUNDING,
            ClipOrdering::Y_SORTED,
            id,
            0,
            0,
            &strips,
        )?
        .check()?;
        Ok(Self { id, expires: None })
    }

    pub fn update(
        &mut self,
        x: &RustConnection,
        screen: &Screen,
        point: Option<(i16, i16)>,
        hidden: bool,
    ) -> Result<()> {
        if let Some((u, v)) = point.filter(|_| !hidden) {
            let mut overlays = screen.overlay.lock().unwrap();
            let area = Rectangle {
                x: u - R,
                y: v - R,
                width: (2 * R + 1) as u16,
                height: (2 * R + 1) as u16,
            };
            x.configure_window(
                self.id,
                &ConfigureWindowAux::new()
                    .x(i32::from(area.x))
                    .y(i32::from(area.y))
                    .stack_mode(StackMode::ABOVE),
            )?;
            x.map_window(self.id)?;
            x.get_input_focus()?.reply()?;
            overlays.ring = Some((self.id, area));
            self.expires = Some(Instant::now() + Duration::from_millis(450));
        } else if self
            .expires
            .is_some_and(|end| hidden || Instant::now() >= end)
        {
            let mut overlays = screen.overlay.lock().unwrap();
            x.unmap_window(self.id)?;
            x.get_input_focus()?.reply()?;
            overlays.ring = None;
            self.expires = None;
        }
        Ok(())
    }
}
