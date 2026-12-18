//! Thin `#[tauri::command]` wrappers over `app_state::session::Session`.

use crate::AppState;
use app_state::error::AppError;
use app_state::help;
use app_state::paths::AppPaths;
use app_state::progress::{JobDone, ScanProgressView, Throttle, should_emit};
use app_state::session::{ApplyJob, PairInput, PairView, PreviewFile, PreviewSummary, Session};
use app_state::settings::{self, Settings};
use app_state::tree::{ChildrenPage, FindPage, SortOrder};
use replica_sync_core::execute::{Progress, RunReport};
use replica_sync_core::model::{RelPath, SideKind};
use replica_sync_core::pairs::Pair;
use replica_sync_core::reason::StopReason;
use replica_sync_core::trash::{TrashRunContents, TrashRunInfo};
use serde::Serialize;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime};
use tauri::{AppHandle, Emitter, Manager, State, Window};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

type Res<T> = Result<T, AppError>;

fn with_session<T>(state: &AppState, f: impl FnOnce(&mut Session) -> Res<T>) -> Res<T> {
    let mut guard = state.session.lock().unwrap_or_else(|e| e.into_inner());
    match guard.as_mut() {
        Some(s) => f(s),
        None => Err(state
            .open_error
            .clone()
            .unwrap_or_else(|| AppError::new("store.unreadable"))),
    }
}

/// Runs `f` on a blocking thread so slow disk or volume work never freezes
/// the main thread (and with it the window and the close handler).
async fn blocking<T: Send + 'static>(
    app: &AppHandle,
    f: impl FnOnce(&AppState) -> Res<T> + Send + 'static,
) -> Res<T> {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || f(&app.state::<AppState>()))
        .await
        .map_err(|e| AppError::new("io").with("detail", e))?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsView {
    settings: Settings,
    resolved_language: &'static str,
}

fn settings_view(s: &Settings) -> SettingsView {
    SettingsView {
        settings: s.clone(),
        resolved_language: s.resolved_language(settings::os_locale().as_deref()),
    }
}

#[tauri::command]
pub fn startup_status(state: State<'_, AppState>) -> Res<()> {
    with_session(&state, |_| Ok(()))
}

/// Whether a scan or an apply is running; the UI installs an update only when not.
#[tauri::command]
pub fn is_busy(state: State<'_, AppState>) -> Res<bool> {
    with_session(&state, |s| Ok(s.is_busy()))
}

#[tauri::command]
pub fn get_settings(state: State<'_, AppState>) -> Res<SettingsView> {
    // Settings are readable even when the pairs store is damaged (the
    // blocking screen still needs a language).
    match state
        .session
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
    {
        Some(s) => Ok(settings_view(s.settings())),
        None => Ok(settings_view(&Settings::load(
            &state.data_dir.join("settings.json"),
        ))),
    }
}

#[tauri::command]
pub fn set_settings(state: State<'_, AppState>, settings: Settings) -> Res<SettingsView> {
    with_session(&state, |s| {
        s.set_settings(settings)?;
        Ok(settings_view(s.settings()))
    })
}

#[tauri::command]
pub fn builtin_rules() -> Vec<&'static str> {
    Session::builtin_rules()
}

#[tauri::command]
pub async fn list_pairs(app: AppHandle) -> Res<Vec<PairView>> {
    blocking(&app, |st| {
        with_session(st, |s| Ok(s.pair_views(&st.volumes)))
    })
    .await
}

#[tauri::command]
pub async fn save_pair(app: AppHandle, input: PairInput) -> Res<Pair> {
    blocking(&app, |st| {
        with_session(st, |s| s.save_pair(input, &st.volumes))
    })
    .await
}

#[tauri::command]
pub async fn delete_pair(app: AppHandle, id: String) -> Res<()> {
    blocking(&app, move |st| with_session(st, |s| s.delete_pair(&id))).await
}

#[tauri::command]
pub async fn relink(
    app: AppHandle,
    id: String,
    side: SideKind,
    folder: PathBuf,
    allow_same_volume: bool,
) -> Res<Pair> {
    blocking(&app, move |st| {
        with_session(st, |s| {
            s.relink(&id, side, &folder, allow_same_volume, &st.volumes)
        })
    })
    .await
}

/// Points backup disk `replica` at another folder (its history is dropped).
#[tauri::command]
pub async fn relink_replica(
    app: AppHandle,
    id: String,
    replica: usize,
    folder: PathBuf,
    allow_same_volume: bool,
) -> Res<Pair> {
    blocking(&app, move |st| {
        with_session(st, |s| {
            s.relink_replica(&id, replica, &folder, allow_same_volume, &st.volumes)
        })
    })
    .await
}

/// Adds the pair's second backup disk.
#[tauri::command]
pub async fn add_replica(
    app: AppHandle,
    id: String,
    folder: PathBuf,
    allow_same_volume: bool,
) -> Res<Pair> {
    blocking(&app, move |st| {
        with_session(st, |s| {
            s.add_replica(&id, &folder, allow_same_volume, &st.volumes)
        })
    })
    .await
}

/// Removes backup disk `replica` and its history.
#[tauri::command]
pub async fn remove_replica(app: AppHandle, id: String, replica: usize) -> Res<Pair> {
    blocking(&app, move |st| {
        with_session(st, |s| s.remove_replica(&id, replica))
    })
    .await
}

#[tauri::command]
pub async fn start_scan(app: AppHandle, id: String, replica: Option<usize>) -> Res<()> {
    let job = blocking(&app, move |st| {
        with_session(st, |s| s.begin_scan(&id, replica, &st.volumes))
    })
    .await?;
    let done = Arc::new(AtomicBool::new(false));
    {
        let (app, counters, done, approx) = (
            app.clone(),
            job.counters.clone(),
            done.clone(),
            job.approx_files,
        );
        std::thread::spawn(move || {
            while !done.load(Ordering::Relaxed) {
                let _ = app.emit("scan-progress", ScanProgressView::read(&counters, approx));
                std::thread::sleep(Duration::from_millis(100));
            }
        });
    }
    std::thread::spawn(move || {
        // A panic must still reach `finish_scan`, or the session stays busy.
        let result = catch_unwind(AssertUnwindSafe(|| job.run())).unwrap_or_else(|_| {
            Err(AppError::new("io").with("detail", "the scan stopped unexpectedly"))
        });
        done.store(true, Ordering::Relaxed);
        let state = app.state::<AppState>();
        let out = with_session(&state, |s| s.finish_scan(job, result, &state.volumes));
        let _ = app.emit("scan-done", JobDone::from(out));
    });
    Ok(())
}

#[tauri::command]
pub fn cancel_scan(state: State<'_, AppState>) -> Res<()> {
    with_session(&state, |s| {
        s.cancel_scan();
        Ok(())
    })
}

// The Preview commands below run off the main thread: on a 1M-change plan a
// root toggle or a root children walk takes long enough to freeze the window.

#[tauri::command]
pub async fn preview_summary(app: AppHandle) -> Res<PreviewSummary> {
    blocking(&app, |st| with_session(st, |s| s.summary())).await
}

fn rel(path: &str) -> Res<RelPath> {
    if path.is_empty() {
        return Ok(RelPath::root());
    }
    RelPath::new(path).map_err(|e| AppError::new("io").with("detail", e))
}

#[tauri::command]
pub async fn tree_children(app: AppHandle, path: String, order: SortOrder) -> Res<ChildrenPage> {
    let folder = rel(&path)?;
    blocking(&app, move |st| {
        with_session(st, |s| s.children(&folder, order))
    })
    .await
}

/// Looks a name up in the whole plan, off the main thread: it may scan every change.
#[tauri::command]
pub async fn tree_find(app: AppHandle, query: String, limit: usize) -> Res<FindPage> {
    blocking(&app, move |st| with_session(st, |s| s.find(&query, limit))).await
}

#[tauri::command]
pub fn delete_folders(state: State<'_, AppState>, limit: usize) -> Res<Vec<RelPath>> {
    with_session(&state, |s| s.delete_folders(limit))
}

#[tauri::command]
pub async fn toggle(app: AppHandle, path: String) -> Res<PreviewSummary> {
    let p = rel(&path)?;
    blocking(&app, move |st| with_session(st, |s| s.toggle(&p))).await
}

#[tauri::command]
pub async fn select_all(app: AppHandle, on: bool) -> Res<PreviewSummary> {
    blocking(&app, move |st| with_session(st, |s| s.select_all(on))).await
}

#[tauri::command]
pub async fn confirm_wrong_folder(app: AppHandle) -> Res<PreviewSummary> {
    blocking(&app, |st| with_session(st, |s| s.confirm_guard())).await
}

/// "Save preview": shows the save dialog from Rust and writes the open
/// preview only to the file the user picks there. Takes no path, so the
/// webview cannot choose where it writes. `false` when the user cancels.
#[tauri::command]
pub async fn save_preview(app: AppHandle, window: Window) -> Res<bool> {
    // Name and text come from one read of the session, so a preview that
    // changes while the dialog is open can't mix them up.
    let PreviewFile { name, text } =
        blocking(&app, |st| with_session(st, |s| s.preview_file())).await?;
    let dialog = app.dialog().file().set_parent(&window).set_file_name(name);
    // The dialog waits for the user: wait on a blocking thread, never on the
    // main thread (that would deadlock the event loop) or an async worker.
    tauri::async_runtime::spawn_blocking(move || -> Res<bool> {
        let Some(picked) = dialog.blocking_save_file() else {
            return Ok(false);
        };
        let file = picked
            .into_path()
            .map_err(|e| AppError::new("io").with("detail", e))?;
        std::fs::write(file, text)?;
        Ok(true)
    })
    .await
    .map_err(|e| AppError::new("io").with("detail", e))?
}

fn spawn_apply(app: AppHandle, job: ApplyJob) {
    std::thread::spawn(move || {
        let mut throttle = Throttle::new(Duration::from_millis(100));
        // A panic must still reach `finish_apply`, or the session stays busy.
        let report = catch_unwind(AssertUnwindSafe(|| {
            job.run(&mut |p: &Progress| {
                if should_emit(&mut throttle, p.changes_done, p.changes_total) {
                    let _ = app.emit("apply-progress", p);
                }
            })
        }))
        // The run's own report is lost: say so, and count every approved
        // change as not done so the Result screen offers a new scan.
        .unwrap_or_else(|_| RunReport {
            stopped: Some(StopReason::Internal),
            ..RunReport::default()
        });
        let state = app.state::<AppState>();
        let out = with_session(&state, |s| s.finish_apply(job, report));
        let _ = app.emit("apply-done", JobDone::from(out));
    });
}

#[tauri::command]
pub async fn apply(app: AppHandle) -> Res<()> {
    let job = blocking(&app, |st| with_session(st, |s| s.begin_apply(&st.volumes))).await?;
    spawn_apply(app, job);
    Ok(())
}

#[tauri::command]
pub async fn retry_failed(app: AppHandle) -> Res<()> {
    let job = blocking(&app, |st| with_session(st, |s| s.begin_retry(&st.volumes))).await?;
    spawn_apply(app, job);
    Ok(())
}

#[tauri::command]
pub fn pause(state: State<'_, AppState>) -> Res<()> {
    with_session(&state, |s| {
        s.pause();
        Ok(())
    })
}

#[tauri::command]
pub fn resume(state: State<'_, AppState>) -> Res<()> {
    with_session(&state, |s| {
        s.resume();
        Ok(())
    })
}

#[tauri::command]
pub fn cancel(state: State<'_, AppState>) -> Res<()> {
    with_session(&state, |s| {
        s.cancel_apply();
        Ok(())
    })
}

/// How long "Stop and close" waits for the current file before exiting.
const STOP_AND_CLOSE_DEADLINE: Duration = Duration::from_secs(60);

/// "A sync is running. Stop after the current file?" -> Yes.
#[tauri::command]
pub fn stop_and_close(app: AppHandle, state: State<'_, AppState>) -> Res<()> {
    with_session(&state, |s| {
        s.cancel_apply();
        Ok(())
    })?;
    std::thread::spawn(move || {
        // Exit after the deadline even if a file hangs; the run's log and
        // last-sync record are then not written.
        let deadline = Instant::now() + STOP_AND_CLOSE_DEADLINE;
        while Instant::now() < deadline {
            let busy = app
                .state::<AppState>()
                .session
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .as_ref()
                .is_some_and(|s| s.is_applying());
            if !busy {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        app.exit(0);
    });
    Ok(())
}

#[tauri::command]
pub async fn trash_runs(
    app: AppHandle,
    id: String,
    replica: Option<usize>,
) -> Res<Vec<TrashRunInfo>> {
    blocking(&app, move |st| {
        with_session(st, |s| s.trash_runs(&id, replica, &st.volumes))
    })
    .await
}

#[tauri::command]
pub async fn trash_contents(
    app: AppHandle,
    id: String,
    replica: Option<usize>,
    run: String,
) -> Res<TrashRunContents> {
    blocking(&app, move |st| {
        with_session(st, |s| s.trash_contents(&id, replica, &run, &st.volumes))
    })
    .await
}

/// Shows a trash run's `files` folder in the file manager (for files its
/// manifest does not list). Takes ids only; the folder itself is never run.
#[tauri::command]
pub async fn open_trash_run(
    app: AppHandle,
    id: String,
    replica: Option<usize>,
    run: String,
) -> Res<()> {
    let folder = blocking(&app, move |st| {
        with_session(st, |s| {
            s.trash_files_folder(&id, replica, &run, &st.volumes)
        })
    })
    .await?;
    open_path_raw(&app, &folder)
}

#[tauri::command]
pub async fn restore(
    app: AppHandle,
    id: String,
    replica: Option<usize>,
    run: String,
    paths: Vec<RelPath>,
    replace: bool,
) -> Res<usize> {
    blocking(&app, move |st| {
        with_session(st, |s| {
            s.restore(&id, replica, &run, &paths, replace, &st.volumes)
        })
    })
    .await
}

#[tauri::command]
pub async fn empty_run(app: AppHandle, id: String, replica: Option<usize>, run: String) -> Res<()> {
    blocking(&app, move |st| {
        with_session(st, |s| s.empty_run(&id, replica, &run, &st.volumes))
    })
    .await
}

fn open(app: &AppHandle, path: &std::path::Path) -> Res<()> {
    std::fs::create_dir_all(path).ok();
    open_path_raw(app, path)
}

fn open_path_raw(app: &AppHandle, path: &std::path::Path) -> Res<()> {
    app.opener()
        .open_path(path.to_string_lossy(), None::<&str>)
        .map_err(|e| AppError::new("io").with("detail", e))
}

#[tauri::command]
pub fn open_logs_folder(app: AppHandle, state: State<'_, AppState>) -> Res<()> {
    open(&app, &state.data_dir.join("logs"))
}

#[tauri::command]
pub fn open_data_folder(app: AppHandle, state: State<'_, AppState>) -> Res<()> {
    open(&app, &state.data_dir)
}

/// "Get help": writes a support bundle in the app data folder (see
/// `app_state::help`) and shows it in the file manager. Takes no arguments
/// and opens only the folder it just wrote. Works on the Broken screen too,
/// where there is no session. The session is locked only to take what the
/// bundle needs from it; the file work runs without the lock.
#[tauri::command]
pub async fn help_bundle(app: AppHandle) -> Res<HelpBundleView> {
    let version = app.package_info().version.to_string();
    let (folder, shown) = blocking(&app, move |st| {
        let snapshot = {
            let guard = st.session.lock().unwrap_or_else(|e| e.into_inner());
            guard.as_ref().map(help::Snapshot::of)
        };
        let folder = help::write_bundle(
            &AppPaths::new(st.data_dir.clone()),
            snapshot.as_ref(),
            &st.volumes,
            &version,
            SystemTime::now(),
        )?;
        // Shown to the user: relative to the data folder, which holds the
        // OS user name.
        let shown = folder
            .strip_prefix(&st.data_dir)
            .unwrap_or(&folder)
            .to_string_lossy()
            .into_owned();
        Ok((folder, shown))
    })
    .await?;
    Ok(HelpBundleView {
        opened: open_path_raw(&app, &folder).is_ok(),
        folder: shown,
    })
}

/// A bundle that was written; `opened` is false when the file manager could
/// not show it, and `folder` is where it is inside the data folder.
#[derive(Serialize)]
pub struct HelpBundleView {
    opened: bool,
    folder: String,
}

/// Opens a run log. Only files inside the app's logs folder are opened.
#[tauri::command]
pub fn open_path(app: AppHandle, state: State<'_, AppState>, path: PathBuf) -> Res<()> {
    let file = AppPaths::new(state.data_dir.clone()).log_file(&path)?;
    open_path_raw(&app, &file)
}
