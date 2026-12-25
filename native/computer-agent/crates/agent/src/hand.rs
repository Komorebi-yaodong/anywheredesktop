//! The user between actions: their hand on the mouse and keys (Hand), whether they are heard (Ear), the key they tap
//! to be heard (TriggerKey), and what the tray icon shows of it all (MenuState).

use crate::keys;
use crate::lang;
use crate::wire::{epoch, Json};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

/// Wait on `cond` until `done` says so or `timeout` seconds are up.
fn wait_until<'a, T>(cond: &Condvar, mut guard: std::sync::MutexGuard<'a, T>, timeout: f64,
                     done: impl Fn(&T) -> bool) -> std::sync::MutexGuard<'a, T> {
    let deadline = Instant::now() + Duration::from_secs_f64(timeout.max(0.0));
    while !done(&guard) {
        let now = Instant::now();
        if now >= deadline {
            break;
        }
        guard = cond.wait_timeout(guard, deadline - now).unwrap().0;
    }
    guard
}

#[derive(Default)]
struct Moves {
    moves: i64,
    presses: i64,
    moved_at: Option<f64>,
    escapes: Option<i64>,       // None until keys are heard
    pairs: i64,
    last_escape: Option<f64>,   // when (monotonic seconds) the press that may start a pair came
    escaped_at: Option<f64>,
}

/// The user's hand between actions: how many times the user has moved the pointer, clicked, scrolled or typed
/// (events the agent did not make), and how many of those were a click, a scroll or a key press (the user taking
/// over; the pointer only moving is not). Esc is counted apart: every press, and how many of them came within
/// `TWICE` seconds of the one before (Esc twice; a third press starts a pair of its own). What Esc does is the
/// core's to decide.
pub struct Hand {
    state: Mutex<Moves>,
    cond: Condvar,
}

pub const TWICE: f64 = 0.5;

impl Hand {
    pub fn new() -> Hand {
        Hand { state: Mutex::new(Moves::default()), cond: Condvar::new() }
    }

    pub fn moved(&self, press: bool) {
        let mut s = self.state.lock().unwrap();
        s.moves += 1;
        s.presses += press as i64;
        s.moved_at = Some(epoch());
        self.cond.notify_all();
    }

    /// Keys are heard from now on: /esc counts presses instead of answering that it cannot.
    pub fn hearing(&self) {
        let mut s = self.state.lock().unwrap();
        s.escapes.get_or_insert(0);
        self.cond.notify_all();
    }

    /// The user pressed Esc, `now` seconds on a monotonic clock.
    pub fn escaped(&self, now: f64) {
        let mut s = self.state.lock().unwrap();
        *s.escapes.get_or_insert(0) += 1;
        if s.last_escape.map_or(false, |t| now - t < TWICE) {
            s.pairs += 1;
            s.last_escape = None;
        } else {
            s.last_escape = Some(now);
        }
        s.escaped_at = Some(epoch());
        self.cond.notify_all();
    }

    /// Once the moves are more than `after`, or `timeout` is up.
    pub fn wait(&self, after: i64, timeout: f64) -> Json {
        let s = wait_until(&self.cond, self.state.lock().unwrap(), timeout, |s| s.moves > after);
        obj(json!({"moves": s.moves, "presses": s.presses, "at": s.moved_at}))
    }

    /// Once the presses of Esc are more than `after`, or `timeout` is up; "escapes" is null while keys are not heard.
    pub fn wait_escapes(&self, after: i64, timeout: f64) -> Json {
        let s = wait_until(&self.cond, self.state.lock().unwrap(), timeout, |s| s.escapes.unwrap_or(0) > after);
        obj(json!({"escapes": s.escapes, "twice": s.pairs, "at": s.escaped_at}))
    }
}

pub fn obj(v: Value) -> Json {
    match v {
        Value::Object(m) => m,
        _ => Json::new(),
    }
}

struct EarState {
    on: bool,
    all: bool,
    asked_at: f64,
}

/// Whether the microphone reaches the host: while the user has asked to be heard (the trigger key or the tray menu)
/// or all the time ("always"). Otherwise /mic carries silence: the stream stays open and no words reach the core.
pub struct Ear {
    state: Mutex<EarState>,
    clock: Box<dyn Fn() -> f64 + Send + Sync>,
    /// Called after either switch is set (the tray icon showing whether the user is heard), on the setter's thread.
    pub changed: Mutex<Option<Box<dyn Fn() + Send + Sync>>>,
}

impl Ear {
    pub fn new(always: bool, clock: Box<dyn Fn() -> f64 + Send + Sync>) -> Ear {
        Ear { state: Mutex::new(EarState { on: false, all: always, asked_at: f64::NEG_INFINITY }), clock,
              changed: Mutex::new(None) }
    }

    fn tell(&self) {
        if let Some(f) = self.changed.lock().unwrap().as_ref() {
            f();
        }
    }

    pub fn listening(&self) -> bool {
        self.state.lock().unwrap().on
    }

    pub fn set_listening(&self, on: bool) {
        {
            let mut s = self.state.lock().unwrap();
            if on && !s.on {
                s.asked_at = (self.clock)();
            }
            s.on = on;
        }
        self.tell();
    }

    /// Stops hearing the user, unless they asked to be heard within the last `within` seconds: the host's stop a
    /// while after a finished sentence does not cut short the next request, begun meanwhile.
    pub fn stop_unless_asked_within(&self, within: f64) {
        let stopped = {
            let mut s = self.state.lock().unwrap();
            if s.on && (self.clock)() - s.asked_at >= within {
                s.on = false;
                true
            } else {
                false
            }
        };
        if stopped {
            self.tell();
        }
    }

    pub fn always(&self) -> bool {
        self.state.lock().unwrap().all
    }

    pub fn set_always(&self, all: bool) {
        self.state.lock().unwrap().all = all;
        self.tell();
    }

    /// The user tapped to be heard or not (the trigger key, the tray icon): once, they are heard, or no longer when they
    /// were, all the time or for this request; twice quickly, all the time. Whether "always" was turned on or off by
    /// it, for the setting to be kept (None: it stays as it was).
    pub fn tapped(&self, twice: bool) -> Option<bool> {
        let always = self.always();
        if twice || always {
            self.set_always(twice);
            self.set_listening(false);
            return Some(twice);
        }
        self.set_listening(!self.listening());
        None
    }

    pub fn hears(&self) -> bool {
        let s = self.state.lock().unwrap();
        s.on || s.all
    }

    /// A piece of the microphone as it goes to the host: itself while heard, else silence as long.
    pub fn pass(&self, piece: &[u8]) -> Vec<u8> {
        if self.hears() {
            piece.to_vec()
        } else {
            vec![0; piece.len()]
        }
    }

    pub fn state(&self) -> Json {
        let s = self.state.lock().unwrap();
        obj(json!({"listening": s.on, "always": s.all, "hears": s.on || s.all}))
    }
}

/// The core's states: the id /show sends with each status line (crates/base/src/protocol.rs, Overlay).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum CoreState {
    Listening, Acting, Choosing, Done, Paused, Halted, Resumed, Stopped, Stuck, Offline, Online,
}

impl CoreState {
    pub const IDS: [(CoreState, &'static str); 11] = [
        (CoreState::Listening, "Listening"), (CoreState::Acting, "Acting"), (CoreState::Choosing, "Choose"),
        (CoreState::Done, "Done"), (CoreState::Paused, "Paused"), (CoreState::Halted, "All paused"),
        (CoreState::Resumed, "Resumed"), (CoreState::Stopped, "Stopped"), (CoreState::Stuck, "Stuck"),
        (CoreState::Offline, "Offline, waiting to reconnect"), (CoreState::Online, "Back online"),
    ];

    pub fn of(id: &str) -> Option<CoreState> {
        CoreState::IDS.iter().find(|(_, s)| *s == id).map(|(c, _)| *c)
    }

    /// Nothing under way: no state yet, or the core listening for a request (whether the user is heard is the tray
    /// icon's to say).
    pub fn idle(id: &str) -> bool {
        id.is_empty() || CoreState::of(id) == Some(CoreState::Listening)
    }

    /// The core doing a step, or waiting for the user to choose.
    pub fn acts(id: &str) -> bool {
        matches!(CoreState::of(id), Some(CoreState::Acting | CoreState::Choosing))
    }
}

/// What the tray icon shows, from where things stand: whether the user is heard (asked to be, or always), whether a
/// core is connected (it listens on /mic), and the core's last status (/show): its line, in the user's language, and
/// its state, the line's id (CoreState). As the Mac agent's MenuState (client/mac/Sources/AnywhereComputerCore/TriggerKey.swift).
#[derive(Clone, Debug, PartialEq)]
pub struct MenuState {
    pub listening: bool,
    pub always: bool,
    pub connected: bool,
    pub status: String,
    pub state: String,
}

impl MenuState {
    pub fn new(listening: bool, always: bool, connected: bool, status: &str, state: &str) -> MenuState {
        MenuState { listening, always, connected, state: state.into(),
                    status: if CoreState::idle(state) { String::new() } else { status.into() } }
    }

    pub fn hears(&self) -> bool {
        self.listening || self.always
    }

    pub fn acting(&self) -> bool {
        CoreState::acts(&self.state)
    }

    pub fn paused(&self) -> bool {
        matches!(CoreState::of(&self.state), Some(CoreState::Paused | CoreState::Halted))
    }

    pub fn stuck(&self) -> bool {
        matches!(CoreState::of(&self.state), Some(CoreState::Stuck | CoreState::Offline))
    }

    /// The Mac's SF Symbol for the icon; the tray draws its own from the same states.
    pub fn symbol(&self) -> &'static str {
        if self.acting() {
            "cursorarrow.click.2"
        } else if self.paused() {
            "pause.circle"
        } else if self.stuck() {
            "exclamationmark.triangle"
        } else if !self.connected {
            "bolt.slash"
        } else if self.hears() {
            "waveform"
        } else {
            "cursorarrow.rays"
        }
    }

    /// The line at the top of the menu, in the user's language.
    pub fn line(&self) -> String {
        self.line_in(lang::code())
    }

    /// The line at the top of the menu, in the language `code` names.
    pub fn line_in(&self, code: &str) -> String {
        let t = |line: &str| lang::tr_in(code, line, &[]);
        let heard = t(if self.always { "Always listening" } else if self.listening { "Listening" } else { "Not listening" });
        let core = if self.connected { String::new() } else { t("Core not connected") };
        [core, heard, self.status.clone()].into_iter().filter(|p| !p.is_empty()).collect::<Vec<_>>().join(&t(", "))
    }

    pub fn listen_title(&self) -> String {
        lang::tr(if self.listening { "Stop listening" } else { "Start listening" }, &[])
    }

    pub fn dict(&self) -> Json {
        obj(json!({"listening": self.listening, "always": self.always, "connected": self.connected,
                   "hears": self.hears(), "status": self.status, "state": self.state, "symbol": self.symbol(),
                   "red": self.hears(), "line": self.line()}))
    }
}

/// The key the user taps to start and stop being heard, decided from the key events alone (the low-level keyboard
/// hook hands them over): a modifier tapped alone (pressed and let go within TAP seconds, no other key down
/// meanwhile) or an ordinary key (an F-key, the menu key) pressed with no modifier held; tapped again within AGAIN
/// seconds, twice. Codes are Windows' virtual-key codes as the hook reports them, left and right apart.
pub struct TriggerKey {
    pub codes: HashSet<u16>,
    /// The next key pressed is captured instead of acting.
    pub capturing: bool,
    held: HashSet<u16>,
    down: Option<(u16, f64)>,       // a trigger modifier held down alone, and since when
    taps: Taps,
}

pub const TAP: f64 = 0.45;
/// A tap this soon after another makes two of them.
pub const AGAIN: f64 = 0.5;
pub const RIGHT_CTRL: u16 = 0xA3;

#[derive(Debug, PartialEq)]
pub enum Outcome {
    /// Not the trigger's: the user's hand, as before.
    None,
    /// The trigger's (a half of its tap, or the capture's): not the user's hand.
    Mine,
    /// Tapped: start or stop being heard.
    Fired,
    /// Tapped again right after: be heard all the time.
    Twice,
    /// The key pressed while capturing, to be the trigger from now on.
    Captured(u16),
}

/// Taps on one thing (the trigger key, the tray icon), each told apart from two in a row.
#[derive(Default)]
pub struct Taps {
    last: Option<f64>,              // the last tap, when it was not the second of two
}

impl Taps {
    /// A tap at `at`: Twice when it comes right after one, and the next tap starts over.
    pub fn tap(&mut self, at: f64) -> Outcome {
        let quick = self.last.map_or(false, |t| at - t < AGAIN);
        self.last = if quick { None } else { Some(at) };
        if quick { Outcome::Twice } else { Outcome::Fired }
    }
}

impl TriggerKey {
    pub fn new(codes: &[u16]) -> TriggerKey {
        TriggerKey { codes: codes.iter().copied().collect(), capturing: false, held: HashSet::new(), down: None,
                     taps: Taps::default() }
    }

    /// Keys typing needs, which make a poor trigger: letters, digits and signs, and the keys around them.
    pub fn typing(vk: u16) -> bool {
        matches!(vk, 0x08 | 0x09 | 0x0D | 0x14 | 0x1B | 0x20 | 0x30..=0x39 | 0x41..=0x5A | 0xBA..=0xC0 | 0xDB..=0xDE)
    }

    /// Whether a key down is a repeat of one already held (Windows repeats a held key, modifiers too).
    pub fn repeating(&self, vk: u16) -> bool {
        self.held.contains(&vk)
    }

    pub fn key_down(&mut self, vk: u16, at: f64) -> Outcome {
        let repeat = !self.held.insert(vk);
        if self.capturing {
            if repeat {
                return Outcome::Mine;
            }
            self.capturing = false;
            self.down = None;
            return Outcome::Captured(vk);
        }
        let mine = self.codes.contains(&vk);
        if keys::is_modifier_vk(vk) {
            if repeat {
                return if mine { Outcome::Mine } else { Outcome::None };
            }
            if mine {
                self.down = if self.held.len() == 1 { Some((vk, at)) } else { None };
                return Outcome::Mine;
            }
            self.down = None;
            return Outcome::None;
        }
        self.down = None;                           // a key pressed while the modifier is held: a chord, not a tap
        if mine && !repeat && !self.held.iter().any(|&k| keys::is_modifier_vk(k)) {
            return self.taps.tap(at);
        }
        Outcome::None
    }

    pub fn key_up(&mut self, vk: u16, at: f64) -> Outcome {
        self.held.remove(&vk);
        if self.capturing {
            return Outcome::Mine;
        }
        if !self.codes.contains(&vk) {
            return Outcome::None;
        }
        if keys::is_modifier_vk(vk) {
            let tapped = matches!(self.down, Some((code, t)) if code == vk && at - t < TAP);
            self.down = None;
            return if tapped { self.taps.tap(at) } else { Outcome::Mine };
        }
        Outcome::Mine
    }
}
