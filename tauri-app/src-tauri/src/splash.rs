//! Splash screen: a borderless "splash" window shows the DIW Forge banner while
//! the hidden "main" window loads. The front end calls `splash_done` after its
//! first painted frame; a fallback timer reveals the main window anyway, so a
//! front-end error can never leave the user staring at the splash.

use std::sync::OnceLock;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

/// Keep the splash up at least this long, so it reads as a deliberate screen
/// rather than a flicker on fast machines.
const MIN_VISIBLE: Duration = Duration::from_millis(1600);
/// Reveal the main window after this long even if the front end never reports.
const FALLBACK: Duration = Duration::from_secs(25);

static STARTED: OnceLock<Instant> = OnceLock::new();

/// Call from `setup`: remembers the start time and arms the fallback.
pub fn init(app: &AppHandle) {
    STARTED.get_or_init(Instant::now);
    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(FALLBACK);
        reveal(&handle);
    });
}

/// Shows and focuses the main window and closes the splash. Idempotent.
fn reveal(app: &AppHandle) {
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.show();
        let _ = main.set_focus();
    }
    if let Some(splash) = app.get_webview_window("splash") {
        let _ = splash.close();
    }
}

/// Called by the main window once its first frame is on screen.
#[tauri::command]
pub async fn splash_done(app: AppHandle) {
    let started = *STARTED.get_or_init(Instant::now);
    let elapsed = started.elapsed();
    if elapsed < MIN_VISIBLE {
        wait(MIN_VISIBLE - elapsed).await;
    }
    reveal(&app);
}

async fn wait(d: Duration) {
    // one short blocking sleep on the runtime's blocking pool
    tauri::async_runtime::spawn_blocking(move || std::thread::sleep(d)).await.ok();
}
