//! The input method, put off while text is typed: one that is on (fcitx, or IBus with an engine of its own, as a Chinese
//! one) would take the letters and the punctuation as input to compose.
use std::{
    process::{Child, Command, Stdio},
    thread::sleep,
    time::{Duration, Instant},
};

const WITHIN: Duration = Duration::from_secs(1); // its command answers in some 10 ms; one that hangs is left
const SETTLE: Duration = Duration::from_millis(200); // the application takes the last keys before it is on again

/// Puts the input method back on when it goes.
pub struct Off {
    back: Vec<String>, // the command that does it; none when none was on
}

impl Drop for Off {
    fn drop(&mut self) {
        if !self.back.is_empty() {
            sleep(SETTLE);
            ask(&self.back.iter().map(String::as_str).collect::<Vec<_>>());
        }
    }
}

/// Puts the input method off, if one is on.
pub fn off() -> Off {
    let back = turned_off().unwrap_or_default();
    Off { back: back.iter().map(|word| word.to_string()).collect() }
}

/// The command that puts the input method back on, once it is off; None when none was on.
fn turned_off() -> Option<Vec<String>> {
    for tool in ["fcitx5-remote", "fcitx-remote"] {
        if let Some(state) = ask(&[tool]) {
            let on = state == "2"; // 0 or 1: off
            on.then(|| ask(&[tool, "-c"]));
            return on.then(|| vec![tool.into(), "-o".into()]);
        }
    }
    let engine = ask(&["ibus", "engine"])?; // none: no daemon
    let on = !engine.is_empty() && !engine.starts_with("xkb:"); // else a plain keyboard layout
    on.then(|| ask(&["ibus", "engine", "xkb:us::eng"]));
    on.then(|| vec!["ibus".into(), "engine".into(), engine])
}

/// What a command prints, when there is such a command and it succeeds in time.
fn ask(command: &[&str]) -> Option<String> {
    let mut child = Command::new(command[0])
        .args(&command[1..])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    if !ended(&mut child) {
        let _ = child.kill();
    }
    let out = child.wait_with_output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn ended(child: &mut Child) -> bool {
    let begun = Instant::now();
    while begun.elapsed() < WITHIN {
        if !matches!(child.try_wait(), Ok(None)) {
            return true;
        }
        sleep(Duration::from_millis(2));
    }
    false
}
