//! Linux X11 adapter for AnywhereComputer's desktop protocol.
mod screen;
mod audio;
mod access;
mod keymap;
mod control;
mod apps;
mod ime;
mod input;
mod paint;
mod ring;
mod panel;
mod desktop;
use crate::control::Control;
use crate::desktop::Linux;
use crate::screen::Screen;
use anywhere_computer_core::launch;
use std::sync::{Arc, OnceLock};

fn main() {
    let monitor = OnceLock::new();
    launch::start(
        || {
            if std::env::var("XDG_SESSION_TYPE").as_deref() == Ok("wayland") {
                launch::fail("AnywhereComputer requires an X11 session; choose Xorg at login")
            }
            let screen = Screen::open().unwrap_or_else(|e| launch::fail(&format!("X11: {e}")));
            let screen = Arc::new(screen);
            let control = Control::open()
                .unwrap_or_else(|e| launch::fail(&format!("XTEST and XI2 required: {e}")));
            monitor.get_or_init(|| control.clone());
            Arc::new(Linux {
                panel: panel::Panel::new(screen.clone(), control.clone()),
                screen,
                control,
                access: Default::default(),
            })
        },
        |s| eprintln!("{s}"),
        |agent, _, server| {
            monitor.get().unwrap().clone().watch(agent);
            server.serve_forever();
        },
        false,
    );
}
