//! Driving AEDT to produce the exports, instead of asking the user to.
//!
//! A solved `.aedtresults` folder holds the field in Ansys' own binary format,
//! so reading it directly is not an option. AEDT can however be driven
//! headlessly, which turns "repeat Field Calculator -> Export -> Grid for every
//! variant of the study" into one button.
//!
//! The work is done by `scripts/aedt_export_grid.py`, run under the system
//! Python against PyAEDT. That script is **embedded in the binary** rather than
//! shipped as a loose resource: it has to match the loader that reads its
//! output, and a stale copy on disk would fail in ways that look like a data
//! problem rather than a version problem. It is written to a temp file per run.
//!
//! Two things this deliberately does *not* do:
//!
//! * It never runs on its own. Each run occupies an AEDT licence seat and can
//!   take many minutes per project, so it happens only when asked.
//! * It never writes over an existing export unless told to, and it refuses a
//!   grid it expects to exhaust AEDT's memory. Both are failure modes that
//!   otherwise show up as an unexplained crash much later.

use std::io::{BufRead, BufReader};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

/// Longest a probe subprocess may take before it is treated as wedged.
///
/// `Command::output()` waits forever. On a machine where `python` resolves to
/// the Microsoft Store app-execution alias, that stub opens the Store and never
/// exits, so an unbounded wait would pin a worker thread for the rest of the
/// session.
const PROBE_TIMEOUT: Duration = Duration::from_secs(25);

/// How often progress is flushed to the frontend, at most.
///
/// PyAEDT is extremely chatty: it writes dozens of lines within the first
/// second. Emitting one Tauri event per line floods the WebView's message queue
/// faster than JavaScript can drain it, the window stops pumping messages, and
/// Windows kills the process with `AppHangB1` — which is exactly what happened.
/// Lines are batched into one event per tick instead, so the cost of a chatty
/// child is bounded no matter how much it says.
const FLUSH_EVERY: Duration = Duration::from_millis(125);

/// Never let a single batch grow without bound either.
const MAX_BATCH: usize = 400;

/// How long the exporter may stay completely silent before it is declared
/// wedged.
///
/// AEDT is slow but never mute: PyAEDT logs continuously through loading and
/// solving. Total silence means it is blocked on something invisible — a
/// licence prompt, a project lock, a dialog with no window — and waiting on it
/// forever leaves the button spinning with nothing to show for it.
const SILENCE_LIMIT: Duration = Duration::from_secs(240);

/// Only one export at a time.
///
/// The Results panel mounts its effects twice under React's development
/// double-invoke, and the button is clickable while a run is in flight. Two
/// concurrent runs mean two headless AEDT sessions opening the *same* project,
/// each with `remove_lock=True` — they pull the lock out from under each other
/// and both wedge. Refusing the second run is the fix; it is also simply
/// correct, since a run holds a licence seat.
fn export_running() -> &'static AtomicBool {
    static R: OnceLock<AtomicBool> = OnceLock::new();
    R.get_or_init(|| AtomicBool::new(false))
}

/// Clears the in-flight flag however the run ends, including on an early
/// return or a panic.
struct RunGuard;

impl Drop for RunGuard {
    fn drop(&mut self) {
        export_running().store(false, Ordering::SeqCst);
    }
}

/// The interpreter, resolved once.
///
/// Every remount of the panel re-probes, and each probe spawns a Python that
/// imports PyAEDT. The answer cannot change within a session, so it is worth
/// exactly one spawn.
fn cached_python() -> Result<String, String> {
    static P: OnceLock<Result<String, String>> = OnceLock::new();
    P.get_or_init(find_python).clone()
}

use serde::{Deserialize, Serialize};
use tauri::Emitter;

use crate::ansys_trace::trace;

/// The exporter script, compiled in so it can never drift from this binary.
const SCRIPT: &str = include_str!("../scripts/aedt_export_grid.py");

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportRequest {
    /// Folder to search for `.aedt` projects.
    pub folder: String,
    /// Explicit projects; when empty the whole folder is scanned.
    #[serde(default)]
    pub projects: Vec<String>,
    /// Grid spacing in model units (millimetres for these models).
    pub spacing: f64,
    /// Field quantity, e.g. `J`.
    pub quantity: String,
    /// Where the `.fld` files go. Empty = beside each project.
    #[serde(default)]
    pub out_dir: String,
    /// Report the plan and stop, without starting AEDT.
    #[serde(default)]
    pub dry_run: bool,
    /// Export even when the grid looks too large for AEDT.
    #[serde(default)]
    pub force: bool,
    /// Replace `.fld` files that already exist.
    #[serde(default)]
    pub overwrite: bool,
    /// Show the AEDT window instead of running headless.
    #[serde(default)]
    pub graphical: bool,
    /// AEDT version, e.g. `2025.2`. Empty = let PyAEDT choose.
    #[serde(default)]
    pub version: String,
}

/// One line of the script's output.
#[derive(Clone, Serialize)]
struct ExportLine {
    /// The parsed JSON object, or `null` when the line was not JSON.
    payload: Option<serde_json::Value>,
    /// Raw text, kept so nothing the script says is ever silently dropped.
    raw: String,
    /// `true` for stderr — the script's human-readable channel.
    is_stderr: bool,
}

/// A tick's worth of lines, sent as a single event.
#[derive(Clone, Serialize)]
struct ExportBatch {
    lines: Vec<ExportLine>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportOutcome {
    pub exit_code: i32,
    /// Files the script reported writing.
    pub files: Vec<String>,
    /// Every JSON event, so the UI can show a full transcript.
    pub events: Vec<serde_json::Value>,
    /// Whatever went to stderr.
    pub log: String,
    pub python: String,
}

/// Find a Python that can import PyAEDT.
///
/// Tried in order, and the *reason* each candidate failed is kept: "python is
/// not on PATH" and "python is there but PyAEDT is not installed" need
/// completely different fixes, and a bare "failed to start" tells the user
/// neither.
fn find_python() -> Result<String, String> {
    let candidates: [(&str, &[&str]); 3] = [
        ("python", &[]),
        ("python3", &[]),
        ("py", &["-3"]),
    ];
    let mut tried: Vec<String> = Vec::new();

    for (exe, pre) in candidates {
        trace("find_python", &format!("trying {exe}"));
        let mut cmd = Command::new(exe);
        cmd.args(pre)
            .arg("-c")
            .arg("import ansys.aedt.core, sys; sys.stdout.write(sys.executable)")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        match output_within(cmd, PROBE_TIMEOUT) {
            Ok(out) if out.status.success() => {
                trace("find_python", &format!("{exe} ok"));
                let full = if pre.is_empty() {
                    exe.to_string()
                } else {
                    format!("{exe} {}", pre.join(" "))
                };
                return Ok(full);
            }
            Ok(out) => {
                let err = String::from_utf8_lossy(&out.stderr);
                if err.contains("ModuleNotFoundError") || err.contains("No module named") {
                    tried.push(format!("{exe}: found, but PyAEDT is not installed for it"));
                } else {
                    tried.push(format!("{exe}: {}", err.lines().last().unwrap_or("failed").trim()));
                }
            }
            Err(e) => tried.push(format!("{exe}: {e}")),
        }
    }
    Err(format!(
        "no Python with PyAEDT found. Install it with `pip install pyaedt`.\nTried:\n  {}",
        tried.join("\n  ")
    ))
}

/// `Command::output()` with a deadline: kill the child rather than wait for a
/// process that is never going to exit.
fn output_within(mut cmd: Command, limit: Duration) -> std::io::Result<std::process::Output> {
    let mut child = cmd.spawn()?;
    let start = Instant::now();
    loop {
        if let Some(_status) = child.try_wait()? {
            return child.wait_with_output();
        }
        if start.elapsed() > limit {
            let _ = child.kill();
            let _ = child.wait();
            return Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                format!("no answer within {} s", limit.as_secs()),
            ));
        }
        std::thread::sleep(Duration::from_millis(40));
    }
}

/// Is a Python with PyAEDT available? Drives whether the UI offers the button.
#[tauri::command]
pub async fn ansys_export_available() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(cached_python)
        .await
        .map_err(|e| format!("probe failed: {e}"))?
}

/// Run the exporter over a folder of AEDT projects.
///
/// Streams the script's progress on the `ansys-export` event channel as it
/// arrives — a real export takes minutes per project, and a frozen dialog with
/// no output is indistinguishable from a hang.
#[tauri::command]
pub async fn ansys_batch_export(
    window: tauri::Window,
    request: ExportRequest,
) -> Result<ExportOutcome, String> {
    tauri::async_runtime::spawn_blocking(move || run_export(window, request))
        .await
        .map_err(|e| format!("export task failed: {e}"))?
}

fn run_export(window: tauri::Window, req: ExportRequest) -> Result<ExportOutcome, String> {
    trace(
        "export",
        &format!(
            "begin folder={:?} spacing={} dry_run={} projects={}",
            req.folder,
            req.spacing,
            req.dry_run,
            req.projects.len()
        ),
    );
    if req.spacing <= 0.0 {
        return Err("grid spacing must be positive".into());
    }

    // A dry run touches nothing and may safely overlap; a real run must not.
    let _guard = if req.dry_run {
        None
    } else {
        if export_running().swap(true, Ordering::SeqCst) {
            trace("export", "refused: another export is already running");
            return Err(
                "an export is already running — wait for it to finish before starting another"
                    .into(),
            );
        }
        Some(RunGuard)
    };

    let python = cached_python()?;
    trace("export", &format!("python = {python}"));

    // Write the embedded script next to the OS temp dir for this run.
    let mut script_path = std::env::temp_dir();
    script_path.push(format!(
        "diwforge_aedt_export_{}.py",
        std::process::id()
    ));
    std::fs::write(&script_path, SCRIPT)
        .map_err(|e| format!("cannot write the exporter script to {script_path:?}: {e}"))?;

    let mut parts = python.split_whitespace();
    let exe = parts.next().unwrap_or("python");
    let mut cmd = Command::new(exe);
    for p in parts {
        cmd.arg(p);
    }
    cmd.arg(&script_path);

    if req.projects.is_empty() {
        cmd.arg("--scan").arg(&req.folder);
    } else {
        for p in &req.projects {
            cmd.arg("--project").arg(p);
        }
    }
    cmd.arg("--spacing").arg(req.spacing.to_string());
    cmd.arg("--quantity").arg(&req.quantity);
    if !req.out_dir.is_empty() {
        cmd.arg("--out").arg(&req.out_dir);
    }
    if !req.version.is_empty() {
        cmd.arg("--version").arg(&req.version);
    }
    if req.dry_run {
        cmd.arg("--dry-run");
    }
    if req.force {
        cmd.arg("--force");
    }
    if req.overwrite {
        cmd.arg("--overwrite");
    }
    if req.graphical {
        cmd.arg("--graphical");
    }
    // Unbuffered, so the JSONL stream arrives line by line rather than in one
    // lump when the process finally exits.
    cmd.env("PYTHONUNBUFFERED", "1");
    // A GUI parent has no usable stdin. Leaving it inherited means anything
    // downstream that decides to prompt blocks on a handle that will never
    // produce a byte; a closed stdin turns that into an immediate EOF instead.
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    trace("export", &format!("spawning: {:?}", cmd));
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("cannot start `{python}`: {e}"))?;
    trace("export", &format!("spawned pid {}", child.id()));

    let stdout = child.stdout.take().ok_or("no stdout from the exporter")?;
    let stderr = child.stderr.take().ok_or("no stderr from the exporter")?;

    let mut events: Vec<serde_json::Value> = Vec::new();
    let mut files: Vec<String> = Vec::new();
    let mut log = String::new();

    // Both pipes feed one channel; the loop below drains it on a fixed tick and
    // ships each tick as a single event. Reading the two pipes on separate
    // threads also keeps a chatty stderr from filling its buffer and blocking
    // the child while we are busy with stdout.
    let (tx, rx) = mpsc::channel::<ExportLine>();

    let tx_out = tx.clone();
    let out_handle = std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let payload: Option<serde_json::Value> = serde_json::from_str(&line).ok();
            if tx_out
                .send(ExportLine {
                    payload,
                    raw: line,
                    is_stderr: false,
                })
                .is_err()
            {
                break;
            }
        }
    });

    let tx_err = tx;
    let err_handle = std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            if tx_err
                .send(ExportLine {
                    payload: None,
                    raw: line,
                    is_stderr: true,
                })
                .is_err()
            {
                break;
            }
        }
    });

    let mut batch: Vec<ExportLine> = Vec::new();
    let mut last_flush = Instant::now();
    let mut last_heard = Instant::now();
    let mut lines_seen: u64 = 0;
    let mut timed_out = false;
    let flush = |batch: &mut Vec<ExportLine>, last: &mut Instant| {
        if batch.is_empty() {
            return;
        }
        let _ = window.emit(
            "ansys-export",
            ExportBatch {
                lines: std::mem::take(batch),
            },
        );
        *last = Instant::now();
    };

    loop {
        match rx.recv_timeout(FLUSH_EVERY) {
            Ok(line) => {
                last_heard = Instant::now();
                lines_seen += 1;
                if lines_seen == 1 {
                    trace("export", &format!("first output: {}", line.raw));
                }
                if line.is_stderr {
                    log.push_str(&line.raw);
                    log.push('\n');
                } else if let Some(v) = &line.payload {
                    if v.get("event").and_then(|e| e.as_str()) == Some("design_done") {
                        if let Some(f) = v.get("file").and_then(|f| f.as_str()) {
                            files.push(f.to_string());
                        }
                    }
                    events.push(v.clone());
                }
                batch.push(line);
                if batch.len() >= MAX_BATCH {
                    flush(&mut batch, &mut last_flush);
                }
            }
            Err(RecvTimeoutError::Timeout) => {
                if last_heard.elapsed() > SILENCE_LIMIT {
                    trace(
                        "export",
                        &format!(
                            "silent for {} s after {lines_seen} lines - killing child",
                            last_heard.elapsed().as_secs()
                        ),
                    );
                    let _ = child.kill();
                    timed_out = true;
                    // Killing the child closes the pipes, which ends both
                    // readers and drops the channel; the loop exits on the
                    // Disconnected arm below.
                }
            }
            Err(RecvTimeoutError::Disconnected) => {
                flush(&mut batch, &mut last_flush);
                break;
            }
        }
        if last_flush.elapsed() >= FLUSH_EVERY {
            flush(&mut batch, &mut last_flush);
        }
    }

    trace("export", "pipes closed, joining readers");
    let _ = out_handle.join();
    let _ = err_handle.join();
    trace("export", "readers joined");

    let status = child
        .wait()
        .map_err(|e| format!("the exporter did not finish cleanly: {e}"))?;
    let _ = std::fs::remove_file(&script_path);
    trace(
        "export",
        &format!("done, exit {:?}, {lines_seen} lines", status.code()),
    );

    if timed_out {
        return Err(format!(
            "the exporter went silent for {} s and was stopped. AEDT starts but never reports \
             back — most often a licence prompt or a project still locked by another session. \
             Close AEDT completely, then try again.\n\nLast output:\n{}",
            SILENCE_LIMIT.as_secs(),
            log.lines().rev().take(12).collect::<Vec<_>>().join("\n")
        ));
    }

    Ok(ExportOutcome {
        exit_code: status.code().unwrap_or(-1),
        files,
        events,
        log,
        python,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A probe that never returns must not pin a worker thread forever.
    ///
    /// This is not hypothetical: on a machine where `python` resolves to the
    /// Microsoft Store app-execution alias, the stub opens the Store and waits
    /// for a human. `Command::output()` would block on that for the rest of the
    /// session.
    #[test]
    #[cfg(windows)]
    fn a_wedged_probe_is_killed_rather_than_waited_on() {
        let mut cmd = Command::new("cmd");
        cmd.args(["/C", "ping", "-n", "30", "127.0.0.1"])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let started = Instant::now();
        let err = output_within(cmd, Duration::from_millis(600))
            .expect_err("a 30 s ping must not satisfy a 0.6 s deadline");
        assert_eq!(err.kind(), std::io::ErrorKind::TimedOut);
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "gave up after {:?} - the deadline is not being enforced",
            started.elapsed()
        );
    }

    /// The normal path still returns the child's output.
    #[test]
    #[cfg(windows)]
    fn a_prompt_probe_returns_its_output() {
        let mut cmd = Command::new("cmd");
        cmd.args(["/C", "echo", "hello"])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let out = output_within(cmd, Duration::from_secs(20)).expect("should complete");
        assert!(out.status.success());
        assert!(String::from_utf8_lossy(&out.stdout).contains("hello"));
    }
}
