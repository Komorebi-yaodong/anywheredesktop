//! XI2 raw events remain visible during grabs. Match our XTEST requests by serial, not a blind time window.
use crate::keymap::{Lent, KEPT};
use crate::screen::err;
use anywhere_computer_core::{
    agent::Agent,
    wire::{monotonic, unable, Error},
};
use std::{
    sync::{
        atomic::{AtomicU64, AtomicU8, Ordering::SeqCst},
        Arc, Mutex,
    },
    time::Duration,
};
use x11rb::{
    connection::Connection,
    protocol::{
        xinput::{self, ConnectionExt as _, XIEventMask as Mask},
        xproto::*,
        xtest::ConnectionExt as _,
        Event,
    },
    rust_connection::RustConnection,
};

#[derive(Default)]
struct State {
    expected: Vec<(u16, u8, u8)>,
    held: Vec<(u8, u8)>,
}

pub struct Control {
    pub x: RustConnection,
    root: u32,
    state: Mutex<State>,
    pub action: Mutex<Lent>, // held for the length of an action: one at a time, and none under way as the agent ends
    pub generation: AtomicU64,
    pub observed: AtomicU64,
    escape: u8,
    pub panel_key: AtomicU8,
}

impl Control {
    pub fn open() -> Result<Arc<Self>, Error> {
        let (x, i) = x11rb::connect(None).map_err(err)?;
        let root = x.setup().roots[i].root;
        x.xtest_get_version(2, 2)
            .map_err(err)?
            .reply()
            .map_err(err)?;
        x.xinput_xi_query_version(2, 1)
            .map_err(err)?
            .reply()
            .map_err(err)?;
        let mask = Mask::RAW_KEY_PRESS | Mask::RAW_BUTTON_PRESS | Mask::RAW_MOTION;
        x.xinput_xi_select_events(
            root,
            &[xinput::EventMask {
                deviceid: xinput::Device::ALL_MASTER.into(),
                mask: vec![mask],
            }],
        )
        .map_err(err)?
        .check()
        .map_err(err)?;
        let lo = x.setup().min_keycode;
        let map = x
            .get_keyboard_mapping(lo, x.setup().max_keycode - lo + 1)
            .map_err(err)?
            .reply()
            .map_err(err)?;
        let escape = map
            .keysyms
            .chunks(map.keysyms_per_keycode as usize)
            .position(|row| row[0] == xkeysym::key::Escape)
            .ok_or_else(|| err("no Escape key"))? as u8
            + lo;
        Ok(Arc::new(Self {
            x,
            root,
            state: Mutex::default(),
            action: Mutex::default(),
            generation: AtomicU64::new(0),
            observed: AtomicU64::new(0),
            escape,
            panel_key: AtomicU8::new(0),
        }))
    }
    pub fn check(&self) -> Result<(), Error> {
        if self.generation.load(SeqCst) != self.observed.load(SeqCst) {
            return unable("user took over; observe again");
        }
        Ok(())
    }
    pub fn send(&self, kind: u8, key: u8, x: i16, y: i16) -> Result<(), Error> {
        let mut s = self.state.lock().unwrap();
        self.check()?;
        if kind == KEY_PRESS_EVENT && key != 0 && key == self.panel_key.load(SeqCst) {
            return unable("key reserved for the AnywhereComputer panel");
        }
        let request = self
            .x
            .xtest_fake_input(kind, key, 0, self.root, x, y, 0)
            .map_err(err)?;
        if matches!(
            kind,
            KEY_PRESS_EVENT | BUTTON_PRESS_EVENT | MOTION_NOTIFY_EVENT
        ) {
            if s.expected.len() > 128 {
                s.expected.remove(0);
            }
            s.expected
                .push((request.sequence_number() as u16, kind, key));
        }
        request.check().map_err(err)?;
        match kind {
            KEY_PRESS_EVENT | BUTTON_PRESS_EVENT => {
                if !s.held.contains(&(kind, key)) {
                    s.held.push((kind, key))
                }
            }
            KEY_RELEASE_EVENT | BUTTON_RELEASE_EVENT => s.held.retain(|v| *v != (kind - 1, key)),
            _ => (),
        }
        Ok(())
    }
    fn release(&self, s: &mut State) {
        for (kind, key) in s.held.drain(..).rev() {
            let _ = self
                .x
                .xtest_fake_input(kind + 1, key, 0, self.root, 0, 0, 0);
        }
        let _ = self.x.flush();
    }
    pub fn release_all(&self) {
        self.release(&mut self.state.lock().unwrap());
    }
    pub fn give_keys_back_later(self: &Arc<Self>) {
        let control = self.clone();
        std::thread::spawn(move || {
            std::thread::sleep(KEPT);
            control.action.lock().unwrap().give_back(&control.x, KEPT);
        });
    }
    // Select crossings on the raw input connection before the popup is mapped. The server orders them
    // with button presses and respects both the rounded edges and the temporary click-through shape.
    pub fn watch_panel(&self, id: Window) -> Result<(), x11rb::errors::ReplyError> {
        self.x
            .change_window_attributes(
                id,
                &ChangeWindowAttributesAux::new().event_mask(
                    EventMask::ENTER_WINDOW | EventMask::LEAVE_WINDOW | EventMask::STRUCTURE_NOTIFY,
                ),
            )?
            .check()
    }
    pub fn watch(self: Arc<Self>, agent: Arc<Agent>) {
        use signal_hook::{
            consts::{SIGHUP, SIGINT, SIGTERM},
            iterator::Signals,
        };
        let mut signals = Signals::new([SIGINT, SIGTERM, SIGHUP])
            .unwrap_or_else(|e| anywhere_computer_core::launch::fail(&e.to_string()));
        let control = self.clone();
        std::thread::spawn(move || {
            if signals.forever().next().is_some() {
                control.generation.fetch_add(1, SeqCst);
                let mut lent = control.action.lock().unwrap();
                control.release_all();
                lent.give_back(&control.x, Duration::ZERO);
                std::process::exit(0);
            }
        });
        agent.hand.hearing();
        std::thread::spawn(move || {
            let mut panel = x11rb::NONE;
            let mut over_panel = false;
            while let Ok(event) = self.x.wait_for_event() {
                let (serial, kind, key) = match event {
                    Event::MapNotify(e) if e.response_type == MAP_NOTIFY_EVENT => {
                        panel = e.window;
                        continue;
                    }
                    Event::EnterNotify(e)
                        if e.response_type == ENTER_NOTIFY_EVENT && e.event == panel =>
                    {
                        over_panel = true;
                        continue;
                    }
                    Event::UnmapNotify(_) | Event::DestroyNotify(_) => {
                        panel = x11rb::NONE;
                        over_panel = false;
                        continue;
                    }
                    Event::LeaveNotify(_) => {
                        over_panel = false;
                        continue;
                    }
                    Event::XinputRawKeyPress(e) => (e.sequence, KEY_PRESS_EVENT, e.detail as u8),
                    Event::XinputRawButtonPress(e) => {
                        (e.sequence, BUTTON_PRESS_EVENT, e.detail as u8)
                    }
                    Event::XinputRawMotion(e) => (e.sequence, MOTION_NOTIFY_EVENT, 0),
                    _ => continue,
                };
                let mut s = self.state.lock().unwrap();
                if let Some(i) = s.expected.iter().position(|v| *v == (serial, kind, key)) {
                    s.expected.remove(i);
                    continue;
                }
                // The panel's explicitly reserved function key can toggle it without stopping work.
                // Always release a held button or modifier on human input, even from this key.
                if kind == KEY_PRESS_EVENT
                    && key != 0
                    && key == self.panel_key.load(SeqCst)
                    && s.held.is_empty()
                {
                    continue;
                }
                if panel != x11rb::NONE && s.held.is_empty() {
                    // Raw motion precedes Enter/Leave. Check its destination, so the first move into the
                    // panel does not void an observation and the first move out still counts. For presses
                    // use the ordered crossings: the pointer may have moved again since the click.
                    let on_panel = match kind {
                        MOTION_NOTIFY_EVENT => self
                            .x
                            .query_pointer(self.root)
                            .ok()
                            .and_then(|cookie| cookie.reply().ok())
                            .is_some_and(|p| p.child == panel),
                        BUTTON_PRESS_EVENT => over_panel,
                        _ => false,
                    };
                    if on_panel {
                        continue;
                    }
                }
                // The pointer moved while we hold nothing takes nothing over: the core lets it come to rest first.
                if kind != MOTION_NOTIFY_EVENT || !s.held.is_empty() {
                    self.generation.fetch_add(1, SeqCst);
                    self.release(&mut s);
                }
                drop(s);
                if kind == KEY_PRESS_EVENT && key == self.escape {
                    agent.hand.escaped(monotonic())
                } else {
                    agent.hand.moved(kind != MOTION_NOTIFY_EVENT)
                }
            }
            // Never keep taking input after loss of the takeover monitor.
            std::process::exit(1);
        });
    }
}
