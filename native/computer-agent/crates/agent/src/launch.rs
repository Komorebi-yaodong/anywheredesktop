//! Shared command line and loopback server. Only the platform supplies the real desktop.
use crate::agent::{Agent, VERSION};
use crate::desktop::Desktop;
use crate::fake::FakeDesktop;
use crate::http::Server;
use std::io::Write;
use std::path::PathBuf;
use std::sync::Arc;

const PORT: u16 = 28765;          // the core's AGENT_PORT (crates/base/src/places.rs)

pub fn fail(why: &str) -> ! {
    if let Some(log) = LOGGER.get() { log(why); }
    eprintln!("{why}");
    std::process::exit(2);
}

/// Where the core looks for the token (agent_token in crates/base/src/places.rs): ~/.config/anywhere-computer/agent.token.
fn token_file() -> PathBuf {
    let config = std::env::var_os("XDG_CONFIG_HOME").filter(|v| !v.is_empty()).map(PathBuf::from).unwrap_or_else(|| {
        let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).unwrap_or_default();
        PathBuf::from(home).join(".config")
    });
    config.join("anywhere-computer").join("agent.token")
}

/// 24 bytes from the operating system, encoded as hex for the bearer header.
fn new_token() -> String {
    let mut bytes = [0u8; 24];
    getrandom::fill(&mut bytes).unwrap_or_else(|e| fail(&format!("cannot generate an agent token: {e}")));
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn read_or_make_token(path: &PathBuf) -> String {
    if let Ok(t) = std::fs::read_to_string(path) {
        let t = t.trim();
        if !t.is_empty() {
            return t.to_string();
        }
    }
    let t = new_token();
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let mut options = std::fs::OpenOptions::new();
    options.write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.create_new(true).mode(0o600);
    }
    #[cfg(not(unix))]
    options.create(true).truncate(true);
    if options.open(path).and_then(|mut f| writeln!(f, "{t}")).is_err() {
        fail(&format!("cannot write the token to {}", path.display()));
    }
    t
}

/// Standard input to the loopback port and what comes back to standard output, until either side closes.
fn pipe(port: u16) {
    let stream = std::net::TcpStream::connect(("127.0.0.1", port))
        .unwrap_or_else(|e| fail(&format!("cannot reach 127.0.0.1:{port}: {e}")));
    let _ = stream.set_nodelay(true);
    let mut back = stream.try_clone().unwrap_or_else(|e| fail(&format!("{e}")));
    std::thread::spawn(move || {
        let mut out = std::io::stdout().lock();
        let mut buf = vec![0u8; 65536];
        loop {
            match std::io::Read::read(&mut back, &mut buf) {
                Ok(n) if n > 0 => {
                    if out.write_all(&buf[..n]).and_then(|_| out.flush()).is_err() {
                        break;
                    }
                }
                _ => break,
            }
        }
        std::process::exit(0);
    });
    let mut to = stream;
    let _ = std::io::copy(&mut std::io::stdin().lock(), &mut to);
    let _ = to.shutdown(std::net::Shutdown::Write);
    std::thread::sleep(std::time::Duration::from_secs(3600));
}

static LOGGER: std::sync::OnceLock<fn(&str)> = std::sync::OnceLock::new();

pub fn start(real_desktop: impl FnOnce() -> Arc<dyn Desktop>, log: fn(&str),
             run: impl FnOnce(Arc<Agent>, bool, Server), allow_no_token: bool) {
    let _ = LOGGER.set(log);
    let mut port = PORT;
    let mut token: Option<String> = None;
    let mut file = token_file();
    let mut fake = false;
    let mut keys = false;
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        match a.as_str() {
            "--port" => port = args.next().and_then(|v| v.parse().ok()).unwrap_or_else(|| fail("--port needs a number")),
            "--token" => token = Some(args.next().filter(|v| !v.is_empty()).unwrap_or_else(|| fail("--token needs a value"))),
            "--no-token" if allow_no_token => token = Some(String::new()),
            "--token-file" => file = args.next().map(PathBuf::from).unwrap_or_else(|| fail("--token-file needs a path")),
            "--fake" => fake = true,
            "--keys" => keys = true,
            "--pipe" => return pipe(args.next().and_then(|v| v.parse().ok()).unwrap_or_else(|| fail("--pipe needs a port"))),
            "-h" | "--help" => {
                let extra = if allow_no_token { " | --no-token" } else { "" };
                println!("anywhere-computer-agent [--port {PORT}] [--token-file PATH | --token T{extra}] [--keys] [--fake] | --pipe PORT");
                return;
            }
            _ => fail(&format!("unknown argument {a}")),
        }
    }
    std::panic::set_hook(Box::new(move |info| log(&format!("panic: {info}"))));
    let token = token.unwrap_or_else(|| read_or_make_token(&file));
    let desktop: Arc<dyn Desktop> = if fake {
        Arc::new(FakeDesktop::new())
    } else {
        real_desktop()
    };
    let agent = Agent::new(desktop.clone());
    let handler = agent.clone();
    let server = Server::bind(port, &token, Arc::new(move |r| handler.handle(r)))
        .unwrap_or_else(|e| fail(&format!("cannot listen on 127.0.0.1:{port}: {e}")));
    let line = format!("anywhere-computer-agent {} on 127.0.0.1:{}", VERSION, server.port());
    log(&line);
    let mut out = std::io::stdout();
    let _ = writeln!(out, "{line}");
    let _ = out.flush();
    if fake {
        server.serve_forever();
        return;
    }
    run(agent, keys, server);
}
