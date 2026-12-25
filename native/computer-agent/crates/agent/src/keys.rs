//! Key names as the model and the protocol write them, and Windows' virtual-key codes. Letters and signs are looked
//! up in the keyboard layout in use first (VkKeyScanW on Windows), so a shortcut lands on the key that types its
//! letter; the US positions here are the fallback. A Mac's command key is Ctrl here, as cmd+c is ctrl+c.

use crate::lang;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Modifier {
    Control,
    Shift,
    Alt,
    Win,
    /// A laptop's Fn: no event carries it, so it is left out.
    Function,
}

impl Modifier {
    /// The modifier key's own code, pressed and released around what it modifies; None for Fn.
    pub fn vk(self) -> Option<u16> {
        match self {
            Modifier::Control => Some(0x11),
            Modifier::Shift => Some(0x10),
            Modifier::Alt => Some(0x12),
            Modifier::Win => Some(0x5B),
            Modifier::Function => None,
        }
    }
}

/// Names that mean a modifier. The Mac's names mean the keys used the same way here.
fn modifier_named(k: &str) -> Option<Modifier> {
    Some(match k {
        "cmd" | "command" | "ctrl" | "control" => Modifier::Control,
        "super" | "meta" | "win" | "windows" | "start" => Modifier::Win,
        "shift" => Modifier::Shift,
        "alt" | "opt" | "option" | "altgr" => Modifier::Alt,
        "fn" => Modifier::Function,
        _ => return None,
    })
}

/// Other spellings of one key, as the core's KEY_NAMES and xdotool write them.
fn alias(k: &str) -> Option<&'static str> {
    Some(match k {
        "enter" | "kp_enter" => "return",
        "esc" => "escape",
        "del" | "forwarddelete" => "delete",
        "back_space" => "backspace",
        "pgup" | "page_up" | "prior" => "pageup",
        "pgdn" | "page_down" | "next" => "pagedown",
        "arrowup" => "up",
        "arrowdown" => "down",
        "arrowleft" => "left",
        "arrowright" => "right",
        "spacebar" | " " => "space",
        "ins" => "insert",
        "print" | "prtsc" | "prtscr" | "print_screen" => "printscreen",
        "apps" | "contextmenu" | "context_menu" => "menu",
        _ => return None,
    })
}

/// Keys by name. "backspace" erases to the left and "delete" to the right, as on Linux, where the model learned them.
pub fn named(k: &str) -> Option<u16> {
    Some(match k {
        "return" => 0x0D,
        "tab" => 0x09,
        "space" => 0x20,
        "backspace" => 0x08,
        "escape" => 0x1B,
        "delete" => 0x2E,
        "insert" => 0x2D,
        "home" => 0x24,
        "end" => 0x23,
        "pageup" => 0x21,
        "pagedown" => 0x22,
        "left" => 0x25,
        "up" => 0x26,
        "right" => 0x27,
        "down" => 0x28,
        "capslock" => 0x14,
        "numlock" => 0x90,
        "scrolllock" => 0x91,
        "pause" => 0x13,
        "printscreen" => 0x2C,
        "menu" => 0x5D,
        "volumeup" => 0xAF,
        "volumedown" => 0xAE,
        "mute" => 0xAD,
        _ => {
            let n: u16 = k.strip_prefix('f')?.parse().ok()?;
            if (1..=24).contains(&n) {
                0x6F + n
            } else {
                return None;
            }
        }
    })
}

/// Letters, digits and signs at their US positions.
pub fn us(ch: char) -> Option<u16> {
    Some(match ch {
        'a'..='z' => ch as u16 - 'a' as u16 + 0x41,
        '0'..='9' => ch as u16,
        ';' => 0xBA,
        '=' => 0xBB,
        ',' => 0xBC,
        '-' => 0xBD,
        '.' => 0xBE,
        '/' => 0xBF,
        '`' => 0xC0,
        '[' => 0xDB,
        '\\' => 0xDC,
        ']' => 0xDD,
        '\'' => 0xDE,
        _ => return None,
    })
}

/// Signs typed with shift on a US keyboard, and the key under them.
pub fn shifted(ch: char) -> Option<char> {
    let (from, to) = ("!@#$%^&*()_+{}|:\"<>?~", "1234567890-=[]\\;',./`");
    from.chars().position(|c| c == ch).and_then(|i| to.chars().nth(i))
}

/// Keys whose events need KEYEVENTF_EXTENDEDKEY, or Windows takes them for the number pad's.
pub fn extended(vk: u16) -> bool {
    matches!(vk, 0x21..=0x28 | 0x2C | 0x2D | 0x2E | 0x5B | 0x5C | 0x5D | 0x6F | 0x90 | 0xA3 | 0xA5)
}

pub fn canonical(name: &str) -> String {
    let k = name.trim().to_lowercase();
    if let Some(a) = alias(&k) {
        return a.into();
    }
    if k.is_empty() && name.contains(' ') {
        return "space".into();
    }
    k
}

pub fn modifier(name: &str) -> Option<Modifier> {
    modifier_named(&canonical(name))
}

/// A key that is not a modifier: its code, and whether it needs shift (an upper-case letter, a shifted sign),
/// looking letters and signs up with `layout` first (the keyboard in use; None keeps the US positions).
pub fn key(name: &str, layout: Option<&dyn Fn(char) -> Option<u16>>) -> Option<(u16, bool)> {
    let k = canonical(name);
    if let Some(vk) = named(&k) {
        return Some((vk, false));
    }
    let one = if name.chars().count() == 1 { name.to_string() } else { k.clone() };
    let mut chars = one.chars();
    let raw = chars.next()?;
    if chars.next().is_some() {
        return None;
    }
    let lower = raw.to_lowercase().next().unwrap_or(raw);
    let shift = raw.is_uppercase() || shifted(raw).is_some();
    let base = shifted(raw).unwrap_or(lower);
    layout.and_then(|l| l(base)).or_else(|| us(base)).map(|vk| (vk, shift))
}

/// A combo such as "ctrl+shift+k": its modifiers and its keys, in the order written. A "+" alone is the plus key
/// ("ctrl++" is ctrl and plus).
pub fn combo(text: &str) -> (Vec<Modifier>, Vec<String>) {
    let mut parts = Vec::new();
    let mut piece = String::new();
    for ch in text.chars() {
        if ch == '+' && !piece.is_empty() {
            parts.push(std::mem::take(&mut piece));
        } else {
            piece.push(ch);
        }
    }
    if !piece.is_empty() {
        parts.push(piece);
    }
    let (mut mods, mut keys) = (Vec::new(), Vec::new());
    for p in parts {
        if let Some(m) = modifier(&p) {
            if !mods.contains(&m) {
                mods.push(m);
            }
        } else {
            keys.push(if p.chars().count() == 1 { p } else { canonical(&p) });
        }
    }
    (mods, keys)
}

/// A part of the text to type: characters, or one key.
#[derive(Debug, PartialEq)]
pub enum Typed {
    Text(String),
    Key(&'static str),
}

/// Text to type, cut into what goes as typed characters and the keys that go as keys: a line break is the return
/// key and a tab the tab key, as typed on a keyboard.
pub fn typing(text: &str) -> Vec<Typed> {
    let mut out = Vec::new();
    let mut run = String::new();
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        let key = match ch {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                Some("return")
            }
            '\n' => Some("return"),
            '\t' => Some("tab"),
            _ => None,
        };
        match key {
            Some(k) => {
                if !run.is_empty() {
                    out.push(Typed::Text(std::mem::take(&mut run)));
                }
                out.push(Typed::Key(k));
            }
            None => run.push(ch),
        }
    }
    if !run.is_empty() {
        out.push(Typed::Text(run));
    }
    out
}

/// A part of the text as the keyboard types it: a key pressed, with shift or not, or characters the keyboard has no
/// key for, which go as typed characters.
#[derive(Clone, Debug, PartialEq)]
pub enum KeyStroke {
    Key { vk: u16, shift: bool },
    Text(String),
}

/// `text` as the keyboard types it: each character `types` has a key for goes as that key, so that an app that reads
/// keys and not characters (a remote desktop, a virtual machine's window, a mirrored phone, many games) gets it too;
/// runs of the others go as characters.
pub fn strokes(text: &str, types: &dyn Fn(char) -> Option<(u16, bool)>) -> Vec<KeyStroke> {
    let mut out = Vec::new();
    let mut run = String::new();
    for ch in text.chars() {
        match types(ch) {
            Some((vk, shift)) => {
                if !run.is_empty() {
                    out.push(KeyStroke::Text(std::mem::take(&mut run)));
                }
                out.push(KeyStroke::Key { vk, shift });
            }
            None => run.push(ch),
        }
    }
    if !run.is_empty() {
        out.push(KeyStroke::Text(run));
    }
    out
}

/// The key that types `ch` as the keyboard stands, and whether with shift: `cap` is the key whose cap shows it, `made`
/// what a key makes with shift or without, Caps Lock being as it is (so a capital under Caps Lock comes out right: its
/// key without shift). None when neither makes just that character: no such key, a dead key, one that needs AltGr.
pub fn typed_by(ch: char, cap: Option<u16>, made: &dyn Fn(u16, bool) -> Option<char>) -> Option<(u16, bool)> {
    let vk = cap?;
    [false, true].into_iter().find(|&shift| made(vk, shift) == Some(ch)).map(|shift| (vk, shift))
}

/// An input method's conversion mode (IME_CMODE_NATIVE, IME_CMODE_FULLSHAPE): it makes its language's characters of
/// the letters typed, or full-width ones.
const COMPOSES: u32 = 0x1 | 0x8;

/// Whether the input method takes the letter keys to compose with, so that text goes as characters: `language` is the
/// keyboard's language id, `open` and `mode` what the input method says of itself (None: it did not answer).
/// Chinese, Japanese and Korean ones say so, and one that does not answer is taken to compose; Vietnamese ones compose
/// (aa becomes one letter) and say nothing of it.
pub fn composes(language: u16, open: Option<bool>, mode: Option<u32>) -> bool {
    let answered = match (open, mode) {
        (Some(false), _) => Some(false),
        (Some(true), Some(m)) => Some(m & COMPOSES != 0),
        _ => None,
    };
    match language & 0x3FF {                    // the primary language: Chinese, Japanese, Korean; Vietnamese
        0x04 | 0x11 | 0x12 => answered.unwrap_or(true),
        0x2A => true,
        _ => answered.unwrap_or(false),
    }
}

/// Modifier keys as the low-level hook reports them, left and right apart.
pub fn is_modifier_vk(vk: u16) -> bool {
    matches!(vk, 0x10..=0x12 | 0xA0..=0xA5 | 0x5B | 0x5C)
}

/// A key's name for the menu, in the user's language.
pub fn display_name(vk: u16) -> String {
    display_name_in(lang::code(), vk)
}

/// A key's name for the menu, in the language `code` names.
pub fn display_name_in(code: &str, vk: u16) -> String {
    let name = match vk {
        0xA3 => "Right Ctrl",
        0xA2 => "Left Ctrl",
        0xA5 => "Right Alt",
        0xA4 => "Left Alt",
        0xA1 => "Right Shift",
        0xA0 => "Left Shift",
        0x5C => "Right Win",
        0x5B => "Left Win",
        0x5D => "Menu key",
        0x70..=0x87 => return format!("F{}", vk - 0x6F),
        _ => "Key code {code}",
    };
    lang::tr_in(code, name, &[("code", &vk.to_string())])
}
