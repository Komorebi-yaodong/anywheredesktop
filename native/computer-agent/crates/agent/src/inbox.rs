//! What the user does in the agent's own menu and panel, for the core: a model picked or set up, a sign-in asked
//! for and the browser's answer to it. The core reads them in order (GET /inbox?after=N, waiting a while for one);
//! each carries its number, "seq", from 1. The same as the Mac agent's (client/mac/Sources/AnywhereComputerCore/Inbox.swift).

use crate::wire::Json;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

const MOST: usize = 200;          // events kept; a core that reads them keeps up long before this

#[derive(Default)]
struct Kept {
    events: VecDeque<Json>,
    dropped: i64,                 // events before the first one kept
}

#[derive(Default)]
pub struct Inbox {
    kept: Mutex<Kept>,
    cond: Condvar,
}

impl Inbox {
    pub fn new() -> Inbox {
        Inbox::default()
    }

    pub fn post(&self, mut event: Json) {
        let mut k = self.kept.lock().unwrap();
        event.insert("seq".into(), json!(k.dropped + k.events.len() as i64 + 1));
        k.events.push_back(event);
        if k.events.len() > MOST {
            k.events.pop_front();
            k.dropped += 1;
        }
        self.cond.notify_all();
    }

    /// The events after number `after`, waiting up to `timeout` seconds for one: {"seq": the last one's number,
    /// "events": [...]}. `after` below 0 answers at once with none, so a core that starts reads only what comes
    /// after it.
    pub fn wait(&self, after: i64, timeout: f64) -> Json {
        let deadline = Instant::now() + Duration::from_secs_f64(timeout.max(0.0));
        let mut k = self.kept.lock().unwrap();
        if after >= 0 {
            while k.dropped + (k.events.len() as i64) <= after {
                let left = deadline.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    break;
                }
                k = self.cond.wait_timeout(k, left).unwrap().0;
            }
        }
        let n = k.events.len();
        let from = if after < 0 { n } else { n.min((after - k.dropped).max(0) as usize) };
        let events: Vec<Value> = k.events.iter().skip(from).map(|e| Value::Object(e.clone())).collect();
        let mut out = Json::new();
        out.insert("seq".into(), json!(k.dropped + n as i64));
        out.insert("events".into(), Value::Array(events));
        out
    }
}
