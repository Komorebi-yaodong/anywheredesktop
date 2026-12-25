//! A small HTTP/1.1 server, one thread a connection, connections kept open between requests (the host asks many
//! small questions a second, and over a tunnel a new connection costs a round trip). It listens on the loopback
//! address only. With a token, every request must carry "Authorization: Bearer <token>". Streams go out chunked,
//! each chunk written as it comes. A connection that sends or takes nothing for IDLE is closed, and past MOST open
//! at once a new one is closed as it comes.

use crate::wire::encode;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

pub struct Request {
    pub method: String,
    pub path: String,                       // without the query
    pub query: HashMap<String, String>,
    pub headers: HashMap<String, String>,   // names in lower case
    pub body: Vec<u8>,
}

impl Request {
    pub fn q(&self, key: &str) -> Option<&str> {
        self.query.get(key).map(String::as_str)
    }
}

pub type Writer<'a> = &'a mut dyn FnMut(&[u8]) -> bool;

pub enum Response {
    Json(Value, u16),
    Bytes(&'static str, Vec<u8>),
    /// Chunks written until the producer returns or the writer answers false (the client has gone).
    Stream(&'static str, Box<dyn FnOnce(Writer) + Send>),
}

impl Response {
    pub fn ok(v: Value) -> Response {
        Response::Json(v, 200)
    }
}

pub type Handler = Arc<dyn Fn(Request) -> Response + Send + Sync>;

/// How long a connection may send nothing (between requests, or within one) or take nothing (a stream the client no
/// longer reads): the core opens a new connection after 10 s unused, so one idle this long has been left.
pub const IDLE: Duration = Duration::from_secs(60);
/// Connections open at once (the core keeps a few, plus a stream or two).
pub const MOST: usize = 64;

pub struct Server {
    listener: TcpListener,
    token: String,
    handler: Handler,
    open: Arc<AtomicUsize>,
    most: usize,
    idle: Duration,
}

impl Server {
    /// Bind on 127.0.0.1; port 0 asks for any free one.
    pub fn bind(port: u16, token: &str, handler: Handler) -> std::io::Result<Server> {
        Ok(Server { listener: TcpListener::bind(("127.0.0.1", port))?, token: token.into(), handler,
                    open: Arc::new(AtomicUsize::new(0)), most: MOST, idle: IDLE })
    }

    /// The same server with other limits than MOST and IDLE.
    #[cfg(test)]
    pub fn limits(self, most: usize, idle: Duration) -> Server {
        Server { most, idle, ..self }
    }

    pub fn port(&self) -> u16 {
        self.listener.local_addr().map(|a| a.port()).unwrap_or(0)
    }

    /// Accept connections until the process ends, each on a thread of its own.
    pub fn serve_forever(self) {
        let token = Arc::new(self.token.clone());
        for conn in self.listener.incoming() {
            let Ok(stream) = conn else { continue };
            self.spawn(stream, &token);
        }
    }

    /// Accept connections until `stop` is set (looked at every tenth of a second), then let the port go; the
    /// connections already open finish on their own threads.
    pub fn serve_until(self, stop: Arc<AtomicBool>) {
        let token = Arc::new(self.token.clone());
        let _ = self.listener.set_nonblocking(true);
        while !stop.load(Ordering::Relaxed) {
            match self.listener.accept() {
                Ok((stream, _)) => {
                    let _ = stream.set_nonblocking(false);
                    self.spawn(stream, &token);
                }
                Err(_) => std::thread::sleep(Duration::from_millis(100)),
            }
        }
    }
}

impl Server {
    /// Serve a connection on a thread of its own, unless MOST are open already (then it is closed).
    fn spawn(&self, stream: TcpStream, token: &Arc<String>) {
        if self.open.fetch_add(1, Ordering::SeqCst) >= self.most {
            self.open.fetch_sub(1, Ordering::SeqCst);
            return;
        }
        let counted = Counted(self.open.clone());   // let go when the thread ends, however it ends, or never starts
        let _ = stream.set_nodelay(true);
        let _ = stream.set_read_timeout(Some(self.idle));
        let _ = stream.set_write_timeout(Some(self.idle));
        let (token, handler) = (token.clone(), self.handler.clone());
        let _ = std::thread::Builder::new().stack_size(1 << 20).spawn(move || {
            let _counted = counted;
            serve(stream, &token, &handler);
        });
    }
}

/// One open connection, counted until dropped.
struct Counted(Arc<AtomicUsize>);

impl Drop for Counted {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

fn serve(mut stream: TcpStream, token: &str, handler: &Handler) {
    let mut conn = Connection { buffer: Vec::new() };
    while let Some(req) = conn.read(&mut stream) {
        let keep = req.headers.get("connection").map_or(true, |c| !c.eq_ignore_ascii_case("close"));
        let res = if !token.is_empty() && !same(req.headers.get("authorization").map_or("", String::as_str),
                                                  &format!("Bearer {token}")) {
            Response::Json(json!({"ok": false, "error": "a token is needed"}), 401)
        } else {
            handler(req)
        };
        match res {
            Response::Json(body, status) => {
                if stream.write_all(&whole(status, "application/json", &encode(&body), keep)).is_err() || !keep {
                    return;
                }
            }
            Response::Bytes(kind, data) => {
                if stream.write_all(&whole(200, kind, &data, keep)).is_err() || !keep {
                    return;
                }
            }
            Response::Stream(kind, produce) => {
                let head = format!("HTTP/1.1 200 OK\r\nContent-Type: {kind}\r\nTransfer-Encoding: chunked\r\n\
                                    Connection: close\r\n\r\n");
                if stream.write_all(head.as_bytes()).is_err() {
                    return;
                }
                let mut out = stream.try_clone().ok();
                produce(&mut |chunk: &[u8]| {
                    if chunk.is_empty() {
                        return true;
                    }
                    let Some(s) = out.as_mut() else { return false };
                    let mut b = format!("{:x}\r\n", chunk.len()).into_bytes();
                    b.extend_from_slice(chunk);
                    b.extend_from_slice(b"\r\n");
                    s.write_all(&b).is_ok()
                });
                let _ = stream.write_all(b"0\r\n\r\n");
                return;
            }
        }
    }
}

/// An answer whose length is known, head and body in one write.
fn whole(status: u16, kind: &str, data: &[u8], keep: bool) -> Vec<u8> {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        404 => "Not Found",
        409 => "Conflict",
        _ => "Error",
    };
    let mut out = format!("HTTP/1.1 {status} {reason}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\n\
                           Connection: {}\r\n\r\n", data.len(), if keep { "keep-alive" } else { "close" }).into_bytes();
    out.extend_from_slice(data);
    out
}

/// Compared in time that does not depend on where they differ.
fn same(a: &str, b: &str) -> bool {
    let (x, y) = (a.as_bytes(), b.as_bytes());
    let mut diff = x.len() ^ y.len();
    for i in 0..x.len().min(y.len()) {
        diff |= (x[i] ^ y[i]) as usize;
    }
    diff == 0
}

const LARGEST: usize = 64 << 20;   // a body larger than this ends the connection

/// One client connection: requests read one after another, what came after a request kept for the next.
struct Connection {
    buffer: Vec<u8>,
}

impl Connection {
    fn fill(&mut self, s: &mut TcpStream) -> bool {
        let mut chunk = [0u8; 65536];
        match s.read(&mut chunk) {
            Ok(n) if n > 0 => {
                self.buffer.extend_from_slice(&chunk[..n]);
                true
            }
            _ => false,
        }
    }

    fn read(&mut self, s: &mut TcpStream) -> Option<Request> {
        let end = loop {
            if let Some(e) = self.buffer.windows(4).position(|w| w == b"\r\n\r\n") {
                break e;
            }
            if self.buffer.len() > 65536 || !self.fill(s) {
                return None;
            }
        };
        let head = String::from_utf8_lossy(&self.buffer[..end]).into_owned();
        let mut lines = head.split("\r\n");
        let first: Vec<&str> = lines.next()?.split(' ').collect();
        if first.len() < 2 {
            return None;
        }
        let mut headers = HashMap::new();
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                headers.insert(k.trim().to_lowercase(), v.trim().to_string());
            }
        }
        let length: usize = headers.get("content-length").and_then(|v| v.parse().ok()).unwrap_or(0);
        if length > LARGEST {
            return None;
        }
        let start = end + 4;
        while self.buffer.len() < start + length {
            if !self.fill(s) {
                return None;
            }
        }
        let body = self.buffer[start..start + length].to_vec();
        self.buffer.drain(..start + length);
        let (path, query) = split(first[1]);
        Some(Request { method: first[0].into(), path, query, headers, body })
    }
}

/// "/observe?format=jpeg&width=1280" as its path and its query, the values percent-decoded.
pub fn split(target: &str) -> (String, HashMap<String, String>) {
    let Some((path, q)) = target.split_once('?') else {
        return (target.into(), HashMap::new());
    };
    let mut query = HashMap::new();
    for pair in q.split('&').filter(|p| !p.is_empty()) {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        query.insert(unescape(k), unescape(&v.replace('+', " ")));
    }
    (path.into(), query)
}

fn unescape(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = |c: u8| (c as char).to_digit(16);
            if let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2])) {
                out.push((h * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}
