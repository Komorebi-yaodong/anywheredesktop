//! The browser's answer to a sign-in the core started (POST /signin {"url", "port", "path"}): the page opens in the
//! user's browser on this machine and its answer comes back to a listener here, on 127.0.0.1:port, wherever the core
//! runs; it goes on to the core through the inbox as {"kind": "signin", "query": {...}}. One sign-in at a time; the
//! listener is open until the answer comes or WAIT seconds have gone by, so the port is free again after. The same as
//! the Mac agent's (client/mac/Sources/AnywhereComputerCore/SignInCatch.swift).

use crate::http::{Handler, Request, Response, Server};
use crate::inbox::Inbox;
use crate::lang;
use crate::wire::{unable, Error, Json};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub const WAIT: f64 = 600.0;
const AFTER_ANSWER: f64 = 0.5;      // the page goes out before the listener closes

#[derive(Default)]
pub struct SignInCatch {
    open: Mutex<Option<Arc<AtomicBool>>>,     // the open listener's stop
}

fn page() -> Vec<u8> {
    format!("<!doctype html><meta charset=utf-8><title>AnywhereComputer</title><p style='font:16px Segoe UI,sans-serif;\
             margin:3em'>{}</p>", lang::tr("AnywhereComputer has the sign-in; you can close this page.", &[])).into_bytes()
}

fn stop_after(stop: &Arc<AtomicBool>, seconds: f64) {
    let stop = stop.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs_f64(seconds));
        stop.store(true, Ordering::Relaxed);
    });
}

impl SignInCatch {
    pub fn new() -> SignInCatch {
        SignInCatch::default()
    }

    /// Listen for the answer on `port` at `path`, in place of a sign-in still waiting. A port another program holds
    /// is an error that says so ("in use").
    pub fn listen(&self, port: u16, path: &str, inbox: Arc<Inbox>) -> Result<(), Error> {
        let mut open = self.open.lock().unwrap();
        if let Some(old) = open.take() {
            old.store(true, Ordering::Relaxed);
        }
        let stop = Arc::new(AtomicBool::new(false));
        let answered = Arc::new(AtomicBool::new(false));
        let (path, closing) = (path.to_string(), stop.clone());
        let handler: Handler = Arc::new(move |req: Request| {
            if req.method != "GET" || req.path != path {
                return Response::Json(json!({"ok": false, "error": "not found"}), 404);
            }
            if !answered.swap(true, Ordering::SeqCst) {
                let query: Json = req.query.iter().map(|(k, v)| (k.clone(), Value::String(v.clone()))).collect();
                let mut event = Json::new();
                event.insert("kind".into(), json!("signin"));
                event.insert("query".into(), Value::Object(query));
                inbox.post(event);
                stop_after(&closing, AFTER_ANSWER);
            }
            Response::Bytes("text/html; charset=utf-8", page())
        });
        let started = Instant::now();               // the listener just stopped lets the port go within a tenth
        let server = loop {
            match Server::bind(port, "", handler.clone()) {
                Ok(s) => break s,
                Err(_) if started.elapsed() < Duration::from_millis(500) => std::thread::sleep(Duration::from_millis(50)),
                Err(e) => return unable(format!("port {port} is in use: {e}")),
            }
        };
        let serving = stop.clone();
        std::thread::spawn(move || server.serve_until(serving));
        stop_after(&stop, WAIT);
        *open = Some(stop);
        Ok(())
    }
}
