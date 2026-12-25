//! The keyboard as X has it: the key that gives each character, with shift or without. A character on none of them
//! (Chinese; ü on a US layout) is lent a key that has no use, and keeps it for a while: an application looks a key up
//! when it gets to it, in the keymap as it is by then.
use crate::screen::err;
use anywhere_computer_core::wire::{unable, Error};
use std::{
    collections::HashMap,
    thread::sleep,
    time::{Duration, Instant},
};
use x11rb::{connection::Connection, protocol::xproto::*, rust_connection::RustConnection};

const TAKEN_IN: Duration = Duration::from_millis(20); // a changed keymap, by the applications
const BEHIND: Duration = Duration::from_millis(200); // an application may be, with the keys pressed: at the least, when
//                                                      another character waits for the key
pub const KEPT: Duration = Duration::from_secs(1); // when none does

struct Loan {
    sym: u32,
    code: u8,
    used: Instant,
}

impl Loan {
    /// Until the applications have got to its last press.
    fn read(self) -> Self {
        sleep((self.used + BEHIND).saturating_duration_since(Instant::now()));
        self
    }
}

/// The keys lent, from one action to the next.
#[derive(Default)]
pub struct Lent(Vec<Loan>);

impl Lent {
    pub fn any(&self) -> bool {
        !self.0.is_empty()
    }

    /// The key unused the longest, `but` for these, for another character.
    fn take_over(&mut self, but: &[u8]) -> Option<Loan> {
        let free = (0..self.0.len()).filter(|&i| !but.contains(&self.0[i].code));
        let oldest = free.min_by_key(|&i| self.0[i].used)?;
        Some(self.0.swap_remove(oldest).read())
    }

    /// Those unused for so long go back: the keymap is as it was found.
    pub fn give_back(&mut self, x: &RustConnection, unused: Duration) {
        let (old, kept) = self.0.drain(..).partition(|loan| loan.used.elapsed() >= unused);
        self.0 = kept;
        for loan in old {
            let _ = put(x, loan.read().code, 0);
        }
    }
}

fn put(x: &RustConnection, code: u8, sym: u32) -> Result<(), Error> {
    x.change_keyboard_mapping(1, code, 2, &[sym, sym])
        .map_err(err)?
        .check()
        .map_err(err)
}

pub struct Keymap<'a> {
    x: &'a RustConnection,
    keys: HashMap<u32, (u8, bool)>, // the key of each character, and whether with shift
    spare: Vec<u8>,
    lent: &'a mut Lent,
}

impl<'a> Keymap<'a> {
    /// The keymap as it is now: the user may have changed the layout since the last action.
    pub fn read(x: &'a RustConnection, lent: &'a mut Lent) -> Result<Self, Error> {
        let (first, last) = (x.setup().min_keycode, x.setup().max_keycode);
        let map = x
            .get_keyboard_mapping(first, last - first + 1)
            .map_err(err)?
            .reply()
            .map_err(err)?;
        let rows: Vec<&[u32]> = map.keysyms.chunks(map.keysyms_per_keycode as usize).collect();
        lent.0.retain(|loan| rows[(loan.code - first) as usize][0] == loan.sym);
        let (mut keys, mut spare) = (HashMap::new(), vec![]);
        for (code, row) in (first..=last).zip(rows) {
            if row.iter().all(|&sym| sym == 0) {
                spare.push(code)
            }
            for (level, &sym) in row.iter().take(2).enumerate().filter(|(_, sym)| **sym != 0) {
                keys.entry(sym).or_insert((code, level == 1));
            }
        }
        Ok(Self { x, keys, spare, lent })
    }

    /// Has a key for each of these at once, for as many of them as there are keys to lend; says how many.
    pub fn ready(&mut self, syms: &[u32]) -> Result<usize, Error> {
        let (mut taken, mut changed) = (vec![], false);
        for &sym in syms {
            let code = match self.keys.get(&sym) {
                Some(&(code, _)) => code,
                None => {
                    let Some(code) = self.free(&taken) else { break };
                    put(self.x, code, sym)?;
                    self.lent.0.push(Loan { sym, code, used: Instant::now() });
                    self.keys.insert(sym, (code, false));
                    changed = true;
                    code
                }
            };
            taken.push(code);
        }
        if changed {
            sleep(TAKEN_IN)
        }
        if taken.is_empty() && !syms.is_empty() {
            return unable("no unused keycodes on this keyboard");
        }
        Ok(taken.len())
    }

    /// A key to lend, `but` none of these.
    fn free(&mut self, but: &[u8]) -> Option<u8> {
        self.spare.pop().or_else(|| {
            let loan = self.lent.take_over(but)?;
            self.keys.remove(&loan.sym);
            Some(loan.code)
        })
    }

    /// The key that gives a character, and whether with shift.
    pub fn find(&mut self, sym: u32) -> Result<(u8, bool), Error> {
        self.ready(&[sym])?;
        Ok(self.keys[&sym])
    }

    /// A key was pressed just now.
    pub fn used(&mut self, code: u8) {
        if let Some(loan) = self.lent.0.iter_mut().find(|loan| loan.code == code) {
            loan.used = Instant::now()
        }
    }
}
