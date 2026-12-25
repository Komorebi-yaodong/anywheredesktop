//! What the name of an app means on Windows, and which of the windows Windows lists it finds: the other names of the
//! apps people ask for, the programs behind their windows and what starts them; then a window, front to back, by its
//! program, its name or its title, one on the screen before a minimized one (which is brought back rather than the
//! app started again). Without Windows' own calls, so that it is checked anywhere.

use crate::lang;

/// Other names of the apps people ask for: what they are called, the programs behind their windows, and what
/// starts them. A name said in another language is first put in English (lang::english), whatever the system's
/// language.
pub fn known(target: &str) -> Option<(&'static [&'static str], &'static str)> {
    let said = target.trim().to_lowercase();
    let t = lang::english(&said).map_or(said, str::to_lowercase);
    Some(match t.as_str() {
        "chrome" | "google chrome" | "google" => (&["chrome"], "chrome"),
        "edge" | "microsoft edge" | "msedge" | "browser" => (&["msedge", "chrome"], "msedge"),
        "notepad" | "notes" | "textedit" => (&["notepad"], "notepad"),
        "finder" | "explorer" | "file explorer" | "files" | "this pc" => (&["explorer"], "explorer"),
        "terminal" | "windows terminal" | "command prompt" | "cmd" | "powershell" =>
            (&["windowsterminal", "powershell", "cmd", "openconsole"], "wt"),
        "calculator" | "calc" => (&["calculatorapp", "calc"], "calc"),
        "settings" | "system settings" | "system preferences" => (&["systemsettings"], "ms-settings:"),
        "paint" | "mspaint" => (&["mspaint"], "mspaint"),
        "word" | "microsoft word" => (&["winword"], "winword"),
        "excel" | "microsoft excel" => (&["excel"], "excel"),
        "powerpoint" | "microsoft powerpoint" => (&["powerpnt"], "powerpnt"),
        "wechat" | "weixin" => (&["weixin", "wechat"], "weixin"),
        "vscode" | "vs code" | "visual studio code" | "code" => (&["code"], "code"),
        "task manager" => (&["taskmgr"], "taskmgr"),
        _ => return None,
    })
}

/// A window as finding one needs it.
pub struct Seen<'a> {
    pub exe: &'a str,         // the program's file name without ".exe", in lower case
    pub app: &'a str,
    pub title: &'a str,
    pub minimized: bool,
}

/// The windows in the order they are looked through: those on the screen front to back, then the minimized ones front
/// to back.
fn order<'a>(windows: &'a [Seen]) -> impl Iterator<Item = usize> + 'a {
    let at = move |minimized: bool| (0..windows.len()).filter(move |&i| windows[i].minimized == minimized);
    at(false).chain(at(true))
}

/// The window of the app `target` names, by its program, then its name, either of them in another language or in
/// English; by each, one on the screen before a minimized one.
pub fn window(target: &str, windows: &[Seen]) -> Option<usize> {
    let said = target.trim().to_lowercase();
    let t = said.strip_suffix(".exe").unwrap_or(&said);
    let programs = known(target).map_or(&[][..], |k| k.0);
    let english = |n: &str| lang::english(n).map_or(n.to_string(), str::to_lowercase);
    let by = |f: &dyn Fn(&Seen) -> bool| order(windows).find(|&i| f(&windows[i]));
    by(&|w| programs.contains(&w.exe) || w.exe == t)
        .or_else(|| by(&|w| english(&w.app.to_lowercase()) == english(t)))
        .or_else(|| by(&|w| t.chars().count() >= 2 && w.app.to_lowercase().contains(t)))
}

/// The window with `words` in its title, one on the screen before a minimized one.
pub fn titled(words: &str, windows: &[Seen]) -> Option<usize> {
    let t = words.trim().to_lowercase();
    order(windows).find(|&i| t.chars().count() >= 2 && windows[i].title.to_lowercase().contains(&t))
}
