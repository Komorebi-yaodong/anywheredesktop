//! Which of the apps installed a name means: people and models say "Chrome" for Google Chrome, or the first half of a
//! name written without spaces. The Mac agent goes by the same rule (AppName.swift), held to the same cases.

#[derive(Debug, PartialEq)]
pub enum AppName {
    One(usize),              // its place among the apps given
    Several(Vec<usize>),     // it fits these alike
    None,
}

/// `said` against the names each app goes by: one said whole decides; else the apps that have all its words, or,
/// written without spaces, the whole of it, in a name of theirs.
pub fn pick(said: &str, apps: &[Vec<String>]) -> AppName {
    let name = plain(said);
    if name.is_empty() {
        return AppName::None;
    }
    let named: Vec<Vec<String>> = apps.iter().map(|names| names.iter().map(|n| plain(n)).collect()).collect();
    if let Some(whole) = named.iter().position(|names| names.contains(&name)) {
        return AppName::One(whole);
    }
    let within = |full: &String| {
        name.split_whitespace().all(|word| full.split_whitespace().any(|w| w == word))
            || (name.chars().count() >= 2 && !name.is_ascii() && full.contains(&name))
    };
    let fits: Vec<usize> = (0..named.len()).filter(|&i| named[i].iter().any(within)).collect();
    match fits[..] {
        [] => AppName::None,
        [one] => AppName::One(one),
        _ => AppName::Several(fits),
    }
}

fn plain(name: &str) -> String {
    let n = name.trim().to_lowercase();
    n.strip_suffix(".app").map(str::to_string).unwrap_or(n)
}
