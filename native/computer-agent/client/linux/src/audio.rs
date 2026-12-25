//! Use the desktop's recorder without a shell, yielding the microphone, or what the computer plays, as mono PCM.
//! What it plays is the monitor of the default output, which PulseAudio and PipeWire keep for every output; it needs
//! no permission, and ALSA alone has none.
use anywhere_computer_core::wire::{unable, Error};
use std::{
    io::Read,
    os::unix::fs::PermissionsExt,
    process::{Command, Stdio},
};

/// A recorder: the programs it needs, its command for the microphone, and the arguments that turn it to the monitor
/// of the default output (none: it has no monitor).
struct Recorder {
    needs: &'static [&'static str],
    command: &'static [&'static str],
    monitor: &'static [&'static str],
}

const RECORDERS: &[Recorder] = &[
    Recorder {
        needs: &["parec"],
        command: &[
            "parec",
            "--rate=16000",
            "--channels=1",
            "--format=s16le",
            "--raw",
            "--latency-msec=20",
        ],
        monitor: &["--device=@DEFAULT_MONITOR@"],
    },
    // pw-record fills 4096 bytes before it writes to a pipe, an eighth of a second at this rate: stdbuf has it write
    // each piece as it comes.
    Recorder {
        needs: &["stdbuf", "pw-record"],
        command: &[
            "stdbuf",
            "-o0",
            "pw-record",
            "--rate",
            "16000",
            "--channels",
            "1",
            "--format",
            "s16",
            "-",
        ],
        monitor: &["--latency=20ms", "-P", "{ stream.capture.sink = true }"],
    },
    Recorder {
        needs: &["pw-record"],
        command: &[
            "pw-record",
            "--rate",
            "16000",
            "--channels",
            "1",
            "--format",
            "s16",
            "-",
        ],
        monitor: &[],
    },
    Recorder {
        needs: &["arecord"],
        command: &[
            "arecord", "-q", "-f", "S16_LE", "-r", "16000", "-c", "1", "-t", "raw",
        ],
        monitor: &[],
    },
];

const HEARD: usize = 3200; // bytes in a piece of the microphone: 0.1 s
const PLAYED: usize = 640; // and of what plays: 20 ms, so it is there when the microphone's piece comes

fn recorder() -> Option<&'static Recorder> {
    let path = std::env::var_os("PATH")?;
    let installed = |program: &&str| {
        std::env::split_paths(&path).any(|d| {
            d.join(program)
                .metadata()
                .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        })
    };
    RECORDERS.iter().find(|r| r.needs.iter().all(installed))
}

pub fn has_microphone() -> bool {
    recorder().is_some()
}

/// Whether the recorder there is can record what the computer plays.
pub fn has_playing() -> bool {
    recorder().is_some_and(|r| !r.monitor.is_empty())
}

pub fn microphone(take: &mut dyn FnMut(&[u8]) -> bool) -> Result<(), Error> {
    match recorder() {
        Some(r) => record(r.command, &[], HEARD, take),
        None => unable("no recorder"),
    }
}

pub fn playing(take: &mut dyn FnMut(&[u8]) -> bool) -> Result<(), Error> {
    match recorder().filter(|r| !r.monitor.is_empty()) {
        Some(r) => record(r.command, r.monitor, PLAYED, take),
        None => unable("no recorder of what the computer plays"),
    }
}

fn record(
    command: &[&str],
    more: &[&str],
    piece: usize,
    take: &mut dyn FnMut(&[u8]) -> bool,
) -> Result<(), Error> {
    let mut child = Command::new(command[0])
        .args(&command[1..])
        .args(more)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|e| Error::Unable(e.to_string()))?;
    let mut output = child.stdout.take().unwrap();
    let mut piece = vec![0; piece];
    while output.read_exact(&mut piece).is_ok() && take(&piece) {}
    let _ = child.kill();
    let _ = child.wait();
    Ok(())
}
