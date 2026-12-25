// anywhere-computer-agent: the Windows hands and eyes of the AnywhereComputer core, a small HTTP server on the loopback address.
//
//     anywhere-computer-agent [--port 28765] [--token-file PATH | --token T | --no-token] [--keys] [--fake]
//     anywhere-computer-agent --pipe 28765
//
// --keys watches the user's keys as well as the mouse (a key to tap to be heard, Esc to stop), with a low-level
// keyboard hook, which enterprise antivirus may take for a key logger; without it the tray icon is clicked instead.
// --fake serves a stand-in desktop (fake.rs), the only one a build for another system has. The token guards the
// port: any program on the machine could otherwise move the mouse through it. Without --token, a token is read
// from the token file, made there the first time. --pipe joins its standard input and output to the agent's port
// on this machine's loopback address: a way in from where that address cannot be reached (WSL's mirrored network
// behind a firewall, say: client/win/relay.py there runs it once a connection).
#![cfg_attr(windows, windows_subsystem = "windows")]

use anywhere_computer_core::*;
mod place;
#[cfg(any(windows, test))]
mod settings;
#[cfg(any(windows, test))]
mod seat;
#[cfg(any(windows, test))]
mod tray;
#[cfg(any(windows, test))]
mod canvas;
#[cfg(any(windows, test))]
mod chat;
#[cfg(any(windows, test))]
mod named;
#[cfg(windows)]
mod win;

use place::log;
use std::sync::Arc;
use launch::fail;

#[cfg(windows)]
fn real_desktop() -> Arc<dyn desktop::Desktop> {
    win::init();
    win::follow_parent();
    if !win::first_instance() {
        fail("anywhere-computer-agent is already running");
    }
    win::desktop()
}

#[cfg(not(windows))]
fn real_desktop() -> Arc<dyn desktop::Desktop> {
    fail("only --fake runs here: the real desktop is Windows'")
}

fn main() {
    launch::start(real_desktop, log, |agent, keys, server| {
        #[cfg(windows)]
        {
            std::thread::spawn(move || server.serve_forever());
            win::run(agent, keys);
        }
        #[cfg(not(windows))]
        let _ = (agent, keys, server);
    }, true);
}
