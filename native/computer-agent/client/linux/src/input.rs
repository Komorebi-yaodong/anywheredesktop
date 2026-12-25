//! Structured input only.
use crate::control::Control;
use crate::keymap::{Keymap, Lent};
use crate::screen::{err, Screen};
use crate::{apps, ime};
use anywhere_computer_core::{
    action::{notches, Action},
    keys::{self, Modifier, Typed},
    wire::{bad, unable, Error},
};
use std::{thread::sleep, time::Duration};
use x11rb::protocol::xproto::*;
use xkeysym::{key, Keysym};

fn modifier(m: Modifier) -> Option<u32> {
    Some(match m {
        Modifier::Control => key::Control_L,
        Modifier::Shift => key::Shift_L,
        Modifier::Alt => key::Alt_L,
        Modifier::Win => key::Super_L,
        Modifier::Function => return None,
    })
}
fn symbol(name: &str) -> Result<u32, Error> {
    if let Some(m) = keys::modifier(name).and_then(modifier) {
        return Ok(m);
    }
    if name.chars().count() == 1 {
        return Ok(Keysym::from_char(name.chars().next().unwrap()).raw());
    }
    let k = keys::canonical(name);
    Ok(match k.as_str() {
        "return" => key::Return,
        "escape" => key::Escape,
        "tab" => key::Tab,
        "space" => key::space,
        "backspace" => key::BackSpace,
        "delete" => key::Delete,
        "insert" => key::Insert,
        "home" => key::Home,
        "end" => key::End,
        "pageup" => key::Page_Up,
        "pagedown" => key::Page_Down,
        "left" => key::Left,
        "right" => key::Right,
        "up" => key::Up,
        "down" => key::Down,
        "capslock" => key::Caps_Lock,
        "numlock" => key::Num_Lock,
        "scrolllock" => key::Scroll_Lock,
        "pause" => key::Pause,
        "printscreen" => key::Print,
        "menu" => key::Menu,
        "volumeup" => key::XF86_AudioRaiseVolume,
        "volumedown" => key::XF86_AudioLowerVolume,
        "mute" => key::XF86_AudioMute,
        _ => match k.strip_prefix('f').and_then(|n| n.parse::<u32>().ok()) {
            Some(n @ 1..=24) => key::F1 + n - 1,
            _ => return bad(format!("unknown key {name}")),
        },
    })
}

struct Keyboard<'a> {
    c: &'a Control,
    keys: Keymap<'a>,
}
impl Keyboard<'_> {
    fn hit(&mut self, sym: u32, down: bool, up: bool, shift_held: bool) -> Result<(), Error> {
        let (code, shift) = self.keys.find(sym)?;
        let shift = if shift && down && !shift_held {
            Some(self.keys.find(key::Shift_L)?.0)
        } else {
            None
        };
        if let Some(s) = shift {
            self.c.send(KEY_PRESS_EVENT, s, 0, 0)?
        }
        if down {
            self.c.send(KEY_PRESS_EVENT, code, 0, 0)?
        }
        if up {
            self.c.send(KEY_RELEASE_EVENT, code, 0, 0)?
        }
        if let Some(s) = shift {
            self.c.send(KEY_RELEASE_EVENT, s, 0, 0)?
        }
        self.keys.used(code);
        Ok(())
    }
    fn type_text(&mut self, text: &str, screen: &Screen) -> Result<(), Error> {
        let _off = ime::off();
        let target = screen.active();
        let mut syms = vec![];
        for part in keys::typing(text) {
            match part {
                Typed::Key(k) => syms.push(symbol(k)?),
                Typed::Text(t) => syms.extend(t.chars().map(|ch| Keysym::from_char(ch).raw())),
            }
        }
        let mut left = &syms[..];
        while !left.is_empty() {
            let (now, later) = left.split_at(self.keys.ready(left)?);
            for &sym in now {
                if target != screen.active() {
                    return unable("focus changed during typing");
                }
                self.hit(sym, true, true, false)?;
            }
            left = later;
        }
        Ok(())
    }
}

pub fn perform(a: &Action, c: &Control, lent: &mut Lent, screen: &Screen) -> Result<(), Error> {
    c.check()?;
    let text = |k| a.string(k).unwrap_or_default();
    let kind = a.kind.as_str();
    // A partial or malformed target must never become a click at the current pointer.
    if (a.args.contains_key("x") || a.args.contains_key("y")) && a.point().is_none() {
        return bad("expected both x and y");
    }
    let mut kb = Keyboard { c, keys: Keymap::read(&c.x, lent)? };
    match kind {
        "type" => return kb.type_text(&text("text"), screen),
        "key_down" | "key_up" => {
            return kb.hit(
                symbol(&text("key"))?,
                kind == "key_down",
                kind == "key_up",
                false,
            )
        }
        "activate_app" => return apps::open(&text("app"), screen),
        "click" | "move" | "drag" | "mouse_down" | "mouse_up" | "keys" | "scroll" => (),
        _ => return unable(format!("unsupported X11 action: {kind}")),
    }
    let (mods, names) = keys::combo(&text(if kind == "keys" { "combo" } else { "hold" }));
    let syms = names
        .iter()
        .map(|n| symbol(n))
        .collect::<Result<Vec<_>, _>>()?;
    let shift = mods.contains(&Modifier::Shift);
    let held: Vec<_> = mods.into_iter().filter_map(modifier).collect();
    let point = if let Some((x, y)) = a.point() {
        let (w, h) = screen.size()?;
        if !(0.0..w as f64).contains(&x) || !(0.0..h as f64).contains(&y) {
            return bad("point outside screen");
        }
        if x > i16::MAX as f64 || y > i16::MAX as f64 {
            return bad("point beyond XTEST coordinate range");
        }
        Some((x as i16, y as i16))
    } else {
        None
    };
    let button = match text("button").as_str() {
        "" | "left" => 1,
        "right" => 3,
        "middle" => 2,
        _ => return bad("unknown button"),
    };
    for &m in &held {
        kb.hit(m, true, false, false)?
    }
    if kind == "keys" {
        for &sym in &syms {
            kb.hit(sym, true, false, shift)?
        }
        for &sym in syms.iter().rev() {
            kb.hit(sym, false, true, shift)?
        }
    } else {
        if kind == "drag" {
            c.send(BUTTON_PRESS_EVENT, button, 0, 0)?
        }
        if let Some((x, y)) = point {
            if kind == "drag" {
                let p =
                    c.x.query_pointer(screen.root)
                        .map_err(err)?
                        .reply()
                        .map_err(err)?;
                for i in 1..=24 {
                    let at = |v: i16, to: i16| (v as i32 + (to as i32 - v as i32) * i / 24) as i16;
                    c.send(MOTION_NOTIFY_EVENT, 0, at(p.root_x, x), at(p.root_y, y))?;
                    sleep(Duration::from_millis(12));
                }
            } else {
                c.send(MOTION_NOTIFY_EVENT, 0, x, y)?
            }
        }
        match kind {
            "drag" | "mouse_up" => c.send(BUTTON_RELEASE_EVENT, button, 0, 0)?,
            "mouse_down" => c.send(BUTTON_PRESS_EVENT, button, 0, 0)?,
            "click" | "scroll" => {
                let amount = a.int("amount").unwrap_or(0);
                let (b, n) = if kind == "scroll" {
                    let wheel = match (text("axis") == "h", amount > 0) {
                        (true, true) => 7,
                        (true, false) => 6,
                        (false, true) => 4,
                        _ => 5,
                    };
                    (wheel, notches(amount).unsigned_abs())
                } else {
                    (button, a.int("count").unwrap_or(1).clamp(1, 10) as u64)
                };
                for i in 0..n {
                    if i > 0 && kind == "click" {
                        sleep(Duration::from_millis(70))
                    }
                    c.send(BUTTON_PRESS_EVENT, b, 0, 0)?;
                    c.send(BUTTON_RELEASE_EVENT, b, 0, 0)?;
                }
            }
            _ => (),
        }
    }
    for &m in held.iter().rev() {
        kb.hit(m, false, true, false)?
    }
    Ok(())
}
