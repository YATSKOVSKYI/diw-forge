//! A crash-proof breadcrumb trail for the ANSYS commands.
//!
//! When the window stops responding, Windows kills the process: there is no
//! panic, no exception code, and nothing on stderr survives. The only way to
//! learn where it stopped is to have written it down beforehand, so every step
//! of the folder scan and the AEDT export appends a timestamped line to a file
//! and flushes it immediately. Buffering here would defeat the entire purpose --
//! the interesting line is always the last one before the process died.
//!
//! The file is small, append-only and self-truncating, so leaving tracing on
//! permanently costs nothing and means the next report comes with evidence
//! attached instead of a description.

use std::io::Write;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

/// Where the trail is written. Reported to the UI so a user can find it.
pub fn trace_path() -> std::path::PathBuf {
    let mut p = std::env::temp_dir();
    p.push("diw-forge-ansys.log");
    p
}

fn lock() -> &'static Mutex<()> {
    static L: std::sync::OnceLock<Mutex<()>> = std::sync::OnceLock::new();
    L.get_or_init(|| Mutex::new(()))
}

/// Record every panic, wherever it happens, before the process goes.
///
/// A panic on the event-loop thread takes the whole window with it and leaves
/// nothing behind: no Windows Error Reporting entry, no exception code, just a
/// window that vanishes — which is indistinguishable from the user closing it.
/// The hook writes the message and source location to the trail first, so the
/// difference is visible afterwards.
pub fn install_panic_hook() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let where_ = info
            .location()
            .map(|l| format!("{}:{}", l.file(), l.line()))
            .unwrap_or_else(|| "unknown".into());
        let what = info
            .payload()
            .downcast_ref::<&str>()
            .map(|s| (*s).to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "<non-string panic>".into());
        trace("PANIC", &format!("{what}  at {where_}"));
        previous(info);
    }));
}

/// Append one line, with a timestamp and the calling thread, and flush.
pub fn trace(stage: &str, detail: &str) {
    let _g = lock().lock();
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);
    let path = trace_path();

    // Keep the file from growing without bound across sessions.
    if let Ok(md) = std::fs::metadata(&path) {
        if md.len() > 512 * 1024 {
            let _ = std::fs::remove_file(&path);
        }
    }

    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
    {
        let _ = writeln!(
            f,
            "{secs:.3} [{:?}] {stage}: {detail}",
            std::thread::current().id()
        );
        let _ = f.flush();
    }
}
