//! The host watching the screen (GET /watch): the pictures in squares go to it on that one stream, in order, each
//! against the one before, so it always holds the picture the agent last sent. A message is four bytes of length
//! (big-endian), then the JSON, a newline and the squares' PNG; a length of 0 is a heartbeat.

use crate::wire::{encode, Json};
use serde_json::Value;
use std::collections::VecDeque;
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};

struct Queue {
    messages: VecDeque<Vec<u8>>,
    writing: bool,
    open: bool,
}

pub struct Viewer {
    pub width: usize,     // the pictures shrunk to this width, as /observe's width
    pub check: bool,      // each with "sum" (rgb_sum)
    state: Mutex<Queue>,
    cond: Condvar,
}

impl Viewer {
    pub fn new(width: usize, check: bool) -> Viewer {
        Viewer { width, check, state: Mutex::new(Queue { messages: VecDeque::new(), writing: false, open: true }),
                 cond: Condvar::new() }
    }

    pub fn open(&self) -> bool {
        self.state.lock().unwrap().open
    }

    /// A message for the stream, in the order sent.
    pub fn send(&self, head: &Json, squares: &[u8]) {
        let mut body = encode(&Value::Object(head.clone()));
        body.push(b'\n');
        body.extend_from_slice(squares);
        let mut m = (body.len() as u32).to_be_bytes().to_vec();
        m.extend(body);
        self.state.lock().unwrap().messages.push_back(m);
        self.cond.notify_all();
    }

    /// The next message, or None after `timeout` seconds with none (or once closed). The stream's writer takes it
    /// and says done() once it is written.
    pub fn take(&self, timeout: f64) -> Option<Vec<u8>> {
        let s = self.state.lock().unwrap();
        let (mut s, _) = self.cond.wait_timeout_while(s, Duration::from_secs_f64(timeout),
            |q| q.messages.is_empty() && q.open).unwrap();
        if !s.open {
            return None;
        }
        let m = s.messages.pop_front()?;
        s.writing = true;
        Some(m)
    }

    pub fn done(&self) {
        self.state.lock().unwrap().writing = false;
        self.cond.notify_all();
    }

    /// Until every message sent so far has been written (or `timeout`): a picture pushed on its own waits for the
    /// last one to be through, so a slow link gets one picture of all the changes since rather than each in turn.
    pub fn drained(&self, timeout: f64) {
        let deadline = Instant::now() + Duration::from_secs_f64(timeout);
        let mut s = self.state.lock().unwrap();
        while (!s.messages.is_empty() || s.writing) && s.open {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            s = self.cond.wait_timeout(s, deadline - now).unwrap().0;
        }
    }

    pub fn close(&self) {
        self.state.lock().unwrap().open = false;
        self.cond.notify_all();
    }
}
