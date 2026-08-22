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
