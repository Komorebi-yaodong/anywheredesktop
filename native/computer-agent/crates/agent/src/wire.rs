//! What every other part leans on: the agent's errors, plain JSON values as the host sends them, and the clocks.

use serde_json::{Map, Value};
use std::fmt;
use std::sync::OnceLock;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

pub type Json = Map<String, Value>;

#[derive(Debug, Clone)]
pub enum Error {
    /// The request is wrong: 400.
    Bad(String),
    /// This desktop cannot do it now (a window gone, no microphone): 200 with "ok": false.
    Unable(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Error::Bad(why) | Error::Unable(why) => f.write_str(why),
        }
    }
}

pub fn bad<T>(why: impl Into<String>) -> Result<T, Error> {
    Err(Error::Bad(why.into()))
}

pub fn unable<T>(why: impl Into<String>) -> Result<T, Error> {
    Err(Error::Unable(why.into()))
}

/// A number, or a string that reads as one.
pub fn number(v: Option<&Value>) -> Option<f64> {
    match v? {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
}

/// true, a number other than 0, or "1", "true", "yes".
pub fn flag(v: Option<&Value>) -> bool {
    match v {
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().map_or(false, |x| x != 0.0),
        Some(Value::String(s)) => text_flag(s),
        _ => false,
    }
}

/// A query's value as a flag.
pub fn text_flag(s: &str) -> bool {
    matches!(s.to_lowercase().as_str(), "1" | "true" | "yes")
}

/// A string, or any other value written out (a number given for a text).
pub fn string(v: Option<&Value>) -> Option<String> {
    match v? {
        Value::String(s) => Some(s.clone()),
        Value::Null => None,
        other => Some(other.to_string()),
    }
}

pub fn encode(v: &Value) -> Vec<u8> {
    serde_json::to_vec(v).unwrap_or_else(|_| br#"{"ok": false, "error": "an answer that is not JSON"}"#.to_vec())
}

/// A request's body: an object, or nothing at all.
pub fn decode(bytes: &[u8]) -> Result<Json, Error> {
    if bytes.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(Json::new());
    }
    match serde_json::from_slice::<Value>(bytes) {
        Ok(Value::Object(m)) => Ok(m),
        _ => bad("the body is not a JSON object"),
    }
}

/// Bytes as standard base64 with padding, as a picture goes inside the JSON.
pub fn base64(bytes: &[u8]) -> String {
    const ABC: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((bytes.len() + 2) / 3 * 4);
    for c in bytes.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            if i <= c.len() {
                out.push(ABC[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// Seconds on a clock that only goes forward, from the first time it is asked.
pub fn monotonic() -> f64 {
    static START: OnceLock<Instant> = OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_secs_f64()
}

/// Seconds since 1970, as the agent says when the user's hand last moved.
pub fn epoch() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0.0, |d| d.as_secs_f64())
}

/// Seconds to the millisecond, as the agent reports them.
pub fn rounded(seconds: f64) -> f64 {
    (seconds * 1000.0).round() / 1000.0
}

/// Seconds as milliseconds to a tenth, as the agent reports how long its parts took.
pub fn millis(seconds: f64) -> f64 {
    (seconds * 10000.0).round() / 10.0
}

/// The wall clock, ISO 8601 with the offset, to the second.
pub fn wall_clock() -> String {
    chrono::Local::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

/// The time zone's IANA name.
pub fn time_zone() -> String {
    iana_time_zone::get_timezone().unwrap_or_else(|_| "UTC".into())
}
