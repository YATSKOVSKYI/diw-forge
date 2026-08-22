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

use serde::{Deserialize, Serialize};
use tauri::Emitter;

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

/// One line of the script's JSONL stream, forwarded verbatim to the frontend.
#[derive(Clone, Serialize)]
struct ExportEvent {
    /// The parsed JSON object, or `null` when the line was not JSON.
    payload: Option<serde_json::Value>,
    /// Raw text, kept so nothing the script says is ever silently dropped.
    raw: String,
    /// `true` for stderr — the script's human-readable channel.
    is_stderr: bool,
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
        let mut cmd = Command::new(exe);
        cmd.args(pre)
            .arg("-c")
            .arg("import ansys.aedt.core, sys; sys.stdout.write(sys.executable)")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        match cmd.output() {
            Ok(out) if out.status.success() => {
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

/// Is a Python with PyAEDT available? Drives whether the UI offers the button.
#[tauri::command]
pub async fn ansys_export_available() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(find_python)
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
    if req.spacing <= 0.0 {
        return Err("grid spacing must be positive".into());
    }
    let python = find_python()?;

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
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("cannot start `{python}`: {e}"))?;

    let stdout = child.stdout.take().ok_or("no stdout from the exporter")?;
    let stderr = child.stderr.take().ok_or("no stderr from the exporter")?;

    let mut events: Vec<serde_json::Value> = Vec::new();
    let mut files: Vec<String> = Vec::new();

    // stderr on its own thread so a chatty log cannot deadlock the pipe while
    // we are busy reading stdout.
    let w_err = window.clone();
    let err_handle = std::thread::spawn(move || {
        let mut log = String::new();
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            let _ = w_err.emit(
                "ansys-export",
                ExportEvent {
                    payload: None,
                    raw: line.clone(),
                    is_stderr: true,
                },
            );
            log.push_str(&line);
            log.push('\n');
        }
        log
    });

    for line in BufReader::new(stdout).lines().map_while(Result::ok) {
        let parsed: Option<serde_json::Value> = serde_json::from_str(&line).ok();
        if let Some(v) = &parsed {
            if v.get("event").and_then(|e| e.as_str()) == Some("design_done") {
                if let Some(f) = v.get("file").and_then(|f| f.as_str()) {
                    files.push(f.to_string());
                }
            }
            events.push(v.clone());
        }
        let _ = window.emit(
            "ansys-export",
            ExportEvent {
                payload: parsed,
                raw: line,
                is_stderr: false,
            },
        );
    }

    let status = child
        .wait()
        .map_err(|e| format!("the exporter did not finish cleanly: {e}"))?;
    let log = err_handle.join().unwrap_or_default();
    let _ = std::fs::remove_file(&script_path);

    Ok(ExportOutcome {
        exit_code: status.code().unwrap_or(-1),
        files,
        events,
        log,
        python,
    })
}
