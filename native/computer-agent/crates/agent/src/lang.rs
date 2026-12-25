//! The user's language and the agent's own words in it. The code is written in English; every word in another
//! language is in the core's languages file (crates/languages.json), under that language and keyed by its
//! English, built into the agent.
//! The language is ANYWHERE_COMPUTER_LANG when the file has it, else English, whatever Windows is set to. The
//! core's lines (its status, the conversation) come already in the user's language; only the agent's own are put
//! through here. The same rules as the Mac agent's (client/mac/Sources/AnywhereComputerCore/Lang.swift).
use serde_json::Value;
use std::sync::OnceLock;

/// The language the code is written in, the file's keys.
pub const SOURCE: &str = "en";

fn file() -> &'static Value {
    static FILE: OnceLock<Value> = OnceLock::new();
    FILE.get_or_init(|| serde_json::from_str(include_str!("../../languages.json")).unwrap_or_default())
}

/// The user's language, decided once.
pub fn code() -> &'static str {
    static CODE: OnceLock<&'static str> = OnceLock::new();
    CODE.get_or_init(|| pick(&[&std::env::var("ANYWHERE_COMPUTER_LANG").unwrap_or_default()]))
}

/// The language of the first setting that names one the file has ("zh" of "zh-CN" or "zh_CN.UTF-8"), else English.
pub fn pick(settings: &[&str]) -> &'static str {
    settings.iter().find_map(|s| known(s.to_lowercase().split(['_', '.', '-', '@']).next().unwrap_or(""))).unwrap_or(SOURCE)
}

fn known(code: &str) -> Option<&'static str> {
    if code == SOURCE {
        return Some(SOURCE);
    }
    file().as_object()?.keys().find(|k| *k == code).map(String::as_str)
}

/// A line in the user's language, its {names} filled in.
pub fn tr(line: &str, values: &[(&str, &str)]) -> String {
    tr_in(code(), line, values)
}

/// A line in the language `code` names, its {names} filled in.
pub fn tr_in(code: &str, line: &str, values: &[(&str, &str)]) -> String {
    let mut out = file()[code]["lines"][line].as_str().unwrap_or(line).to_string();
    for (name, value) in values {
        out = out.replace(&format!("{{{name}}}"), value);
    }
    out
}

/// The locales of the languages the file has, as a menu names an app in each (Name[zh_CN]).
pub fn locales() -> Vec<&'static str> {
    file().as_object().into_iter().flat_map(|all| all.values()).filter_map(|by| by["locale"].as_str()).collect()
}

/// The English of a name said in another language (an app's, a folder's), when the file has it.
pub fn english(said: &str) -> Option<&'static str> {
    let called = |names: &Value| names.as_array().into_iter().flatten().any(|n| n.as_str() == Some(said));
    file().as_object()?.values().find_map(|by| by["names"].as_object()?.iter().find(|(_, names)| called(names)))
        .map(|(english, _)| english.as_str())
}
