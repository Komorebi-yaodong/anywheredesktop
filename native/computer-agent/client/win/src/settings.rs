//! What the user has set, kept in a file from one start to the next: the key they tap to be
//! heard, whether they are heard all the time, whether the conversation panel shows, and where they put it.

use crate::hand::RIGHT_CTRL;
use crate::wire::Json;
use serde_json::{json, Value};
use std::path::Path;

/// A left, a top, a width and a height, in logical units.
pub type Place = [f64; 4];

#[derive(Clone, Debug, PartialEq)]
pub struct Settings {
    pub trigger: Vec<u16>,
    /// Heard all the time or not, as the user chose; None until they have.
    pub always: Option<bool>,
    pub panel: bool,
    /// Where the user put the panel and how big they made it; None until they have.
    pub place: Option<Place>,
}

impl Settings {
    /// The settings a file holds; what it lacks is as at the first start.
    pub fn of(v: &Value) -> Settings {
        let trigger: Vec<u16> = v["trigger"].as_array().map_or(vec![], |a| {
            a.iter().filter_map(|k| k.as_u64()).filter_map(|k| u16::try_from(k).ok()).collect()
        });
        let place: Vec<f64> = v["place"].as_array().map_or(vec![], |a| a.iter().filter_map(Value::as_f64).collect());
        Settings { trigger: if trigger.is_empty() { vec![RIGHT_CTRL] } else { trigger },
                   always: v["always_listen"].as_bool(), panel: v["panel"].as_bool().unwrap_or(true),
                   place: Place::try_from(place).ok() }
    }

    /// The settings as the file holds them. A choice the user has not made is left out: written down with the others,
    /// it would read as theirs from then on, whatever the first start comes to be ("always", an older agent's, was
    /// written so, and is not read).
    pub fn json(&self) -> Value {
        let mut out = Json::new();
        out.insert("trigger".into(), json!(self.trigger));
        out.insert("panel".into(), json!(self.panel));
        if let Some(always) = self.always {
            out.insert("always_listen".into(), json!(always));
        }
        if let Some(place) = self.place {
            out.insert("place".into(), json!(place));
        }
        Value::Object(out)
    }

    /// Heard all the time, unless the user has turned it off: an agent just started is one to speak to.
    pub fn hears_always(&self) -> bool {
        self.always.unwrap_or(true)
    }

    pub fn load(file: &Path) -> Settings {
        let held = std::fs::read(file).ok();
        Settings::of(&held.and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(Value::Null))
    }

    pub fn save(&self, file: &Path) {
        if let Some(folder) = file.parent() {
            let _ = std::fs::create_dir_all(folder);
        }
        let _ = std::fs::write(file, serde_json::to_vec_pretty(&self.json()).unwrap_or_default());
    }
}
