//! Tauri commands exposed to the web UI (apps/web/src/lib/desktop.ts).

use std::collections::BTreeMap;

use serde::Serialize;
use tauri::{AppHandle, State, Wry};
use tauri_plugin_dialog::{DialogExt, FileDialogBuilder, FilePath};
use tauri_plugin_opener::OpenerExt;

use crate::config::{EditorModelSelection, ShortcutSettings};
use crate::engine::EngineStatus;
use crate::host::login::LoginStatus;
use crate::host::HostStatus;
use crate::AppState;

pub use crate::export::{ExportChoice, ExportDestinations, HandoffFile};
pub(crate) use crate::export::pick_destination;

#[tauri::command]
pub async fn engine_status(state: State<'_, AppState>) -> Result<EngineStatus, String> {
    Ok(state.engine.status())
}

#[tauri::command]
pub async fn host_status(state: State<'_, AppState>) -> Result<HostStatus, String> {
    Ok(state.host.status().await)
}

#[tauri::command]
pub async fn host_refresh_agents(state: State<'_, AppState>) -> Result<HostStatus, String> {
    Ok(state.host.refresh_agents().await)
}

#[tauri::command]
pub async fn host_refresh_quota(state: State<'_, AppState>, force: Option<bool>) -> Result<HostStatus, String> {
    Ok(state.host.refresh_quota(force.unwrap_or(false)).await)
}

/// Other providers as Settings › Providers shows them. Whether there is a key, never the key.
#[tauri::command]
pub async fn provider_settings(state: State<'_, AppState>) -> Result<crate::host::providers::SettingsView, String> {
    let home = state.paths.home.clone();
    // The editor's environment may wait on their login shell.
    let env = tokio::task::spawn_blocking(move || crate::util::child_env(&home)).await.map_err(|e| e.to_string())?;
    Ok(crate::host::providers::view(&state.paths.provider_settings(), &env))
}

/// Save one provider's settings: `{ provider, url?, apiKey?, disabled? }`, where a field left out stays as it was and
/// null or empty text clears it. Then look for the assistants again, as Refresh models does, and return the host.
/// The arguments are read whole, since whether a field is there at all matters.
#[tauri::command]
pub async fn save_provider_settings(state: State<'_, AppState>, request: tauri::ipc::Request<'_>) -> Result<HostStatus, String> {
    use crate::host::providers::{SettingsPatch, SAVING};
    let tauri::ipc::InvokeBody::Json(args) = request.body() else {
        return Err("expected the settings as JSON".into());
    };
    let patch = SettingsPatch::from_args(args)?;
    {
        let _saving = SAVING.lock().unwrap_or_else(|e| e.into_inner());
        state.paths.change_provider_settings(|settings| patch.apply(settings)).map_err(|e| {
            log::warn!("{} settings could not be saved: {e:#}", crate::host::providers::label(&patch.provider));
            format!("Could not save the settings: {e:#}")
        })?;
    }
    log::info!("{} settings saved", crate::host::providers::label(&patch.provider));
    Ok(state.host.refresh_agents().await)
}

#[tauri::command]
pub async fn agent_install(state: State<'_, AppState>, agent: String) -> Result<crate::host::install::InstallResult, String> {
    let result = crate::host::install::install(&agent, &state.paths.home).await?;
    if matches!(result, crate::host::install::InstallResult::Installed) {
        state.host.refresh_agents().await;
    }
    Ok(result)
}

/// Update an installed agent CLI ("claude", "codex" or "gemini") the way it was installed, then detect it again.
/// Returns the version it is at afterwards.
#[tauri::command]
pub async fn agent_update(state: State<'_, AppState>, agent: String) -> Result<Option<String>, String> {
    let version_of = |status: &HostStatus| status.agents.iter().find(|a| a.id == agent).and_then(|a| a.version.clone());
    let before = version_of(&state.host.status().await);
    crate::host::update::update(&agent, &state.paths.home, state.host.is_running(&agent)).await?;
    let after = version_of(&state.host.refresh_agents().await);
    if after == before {
        crate::host::update::note_unchanged(&agent, after.as_deref());
    }
    state.host.check_updates().await;
    Ok(after)
}

#[tauri::command]
pub async fn ffmpeg_status(state: State<'_, AppState>) -> Result<crate::ffmpeg::FfmpegStatus, String> {
    let home = state.paths.home.clone();
    let resources = state.paths.resource_dir.clone();
    tokio::task::spawn_blocking(move || crate::ffmpeg::status(&home, resources.as_deref()))
        .await
        .map_err(|e| {
            log::warn!("FFmpeg status check failed: {e}");
            format!("Could not check FFmpeg status: {e}")
        })
}

#[tauri::command]
pub async fn ffmpeg_install(state: State<'_, AppState>) -> Result<crate::ffmpeg::FfmpegStatus, String> {
    crate::ffmpeg::install(&state.paths.home, state.paths.resource_dir.as_deref()).await
}

/// One-click subscription sign-in for an agent CLI ("claude", "codex", or "gemini").
/// Progress arrives on `agent-login://status`.
#[tauri::command]
pub async fn agent_login_start(state: State<'_, AppState>, agent: String) -> Result<LoginStatus, String> {
    state.login.start(&agent).await.map_err(|e| {
        log::warn!("{agent} sign-in could not start: {e:#}");
        format!("{e:#}")
    })
}

/// Paste the authorization code from the browser (Claude's manual fallback or Gemini's OAuth code).
#[tauri::command]
pub async fn agent_login_code(state: State<'_, AppState>, agent: String, code: String) -> Result<(), String> {
    if code.trim().is_empty() {
        return Err("empty code".into());
    }
    // Never the code itself.
    state.login.submit_code(&agent, &code).await.map_err(|e| {
        log::warn!("{agent} sign-in: the code could not be passed on: {e}");
        e.to_string()
    })
}

#[tauri::command]
pub async fn agent_login_cancel(state: State<'_, AppState>, agent: String) -> Result<(), String> {
    state.login.cancel(&agent).await;
    Ok(())
}

#[tauri::command]
pub fn agent_login_status(state: State<'_, AppState>, agent: String) -> Option<LoginStatus> {
    state.login.status(&agent)
}

/// Open an https link in the system browser (sign-in page fallback).
#[tauri::command]
pub async fn open_url(app: AppHandle, url: String) -> Result<(), String> {
    if !is_https(&url) {
        return Err("only https links can be opened".into());
    }
    // Never the link itself: a sign-in link carries its own codes.
    app.opener().open_url(url, None::<&str>).map_err(|e| {
        log::warn!("could not open a link in the browser");
        e.to_string()
    })
}

/// Open Scarlet's data folder or its log folder in Finder / Explorer (Settings, and the page for a Scarlet that can't start).
#[tauri::command]
pub async fn open_path(app: AppHandle, state: State<'_, AppState>, path: String) -> Result<(), String> {
    if !is_own_folder(&path, &state.paths) {
        return Err("only Scarlet's data and log folders can be opened".into());
    }
    app.opener().open_path(path, None::<&str>).map_err(|e| {
        log::warn!("could not open Scarlet's folder: {e}");
        e.to_string()
    })
}

fn is_https(url: &str) -> bool {
    url.starts_with("https://")
}

/// The window opens two folders and nothing else: the data folder and the log folder, by the names Scarlet gave it.
/// Whatever else it sends is refused: the system would open a file in its app, run an app or a script, or follow a link.
fn is_own_folder(path: &str, paths: &crate::config::Paths) -> bool {
    let data_dir = paths.data_dir();
    [&data_dir, &paths.log_dir].iter().any(|folder| folder.to_string_lossy() == path)
}

#[tauri::command]
pub async fn choose_video_export(app: AppHandle, destinations: State<'_, ExportDestinations>, file_name: String) -> Result<Option<ExportChoice>, String> {
    crate::export::choose_video_export(&app, &destinations, &file_name).await
}

/// An export has taken this destination. Remember it until the export is saved or discarded.
#[tauri::command]
pub fn keep_video_export(destinations: State<'_, ExportDestinations>, ticket: u64) -> Result<(), String> {
    destinations.keep(ticket)
}

#[tauri::command]
pub fn discard_video_export(destinations: State<'_, ExportDestinations>, ticket: u64) -> Result<(), String> {
    destinations.discard(ticket)
}

#[tauri::command]
pub async fn finish_video_export(app: AppHandle, state: State<'_, AppState>, destinations: State<'_, ExportDestinations>, ticket: u64, url: String) -> Result<String, String> {
    crate::export::finish_video_export(&app, &state, &destinations, ticket, &url).await
}

#[tauri::command]
pub async fn get_video_export(
    state: State<'_, AppState>, destinations: State<'_, ExportDestinations>, ticket: u64, url: String,
    progress: tauri::ipc::Channel<crate::export::ExportCopyProgress>,
) -> Result<String, String> {
    let base = state.engine.status().url.ok_or("Not connected to the engine")?;
    crate::export::get_video_export(&destinations, ticket, &base, &url, |event| { let _ = progress.send(event); }).await
}

/// Save the folder for finishing the edit in another app where the editor chose, then forget the destination.
#[tauri::command]
pub async fn finish_folder_export(app: AppHandle, state: State<'_, AppState>, destinations: State<'_, ExportDestinations>, ticket: u64, files: Vec<HandoffFile>) -> Result<String, String> {
    crate::export::finish_folder_export(&app, &state, &destinations, ticket, files).await
}

/// Save a file whose text the window made (a style guide's file) where the editor chose, then forget the destination.
#[tauri::command]
pub async fn finish_text_export(destinations: State<'_, ExportDestinations>, ticket: u64, text: String) -> Result<String, String> {
    crate::export::finish_text_export(&destinations, ticket, text).await
}

/// Show a saved file in Finder / Explorer.
#[tauri::command]
pub async fn reveal_path(app: AppHandle, path: String) -> Result<(), String> {
    // Never where it is: the editor named the file.
    app.opener().reveal_item_in_dir(path).map_err(|e| {
        log::warn!("could not show a saved file in its folder");
        e.to_string()
    })
}

/// The filters Add files offers. A drop takes any file, and the engine reads whatever ffmpeg can. The Mac's panel
/// folds every filter into one list of allowed types, where "*" is a type no file has, so any filter there greys out
/// footage a drop takes (.MTS, .MXF, .aiff, …). On a Mac the picker offers every file, as a drop does. Elsewhere Media,
/// the default filter, includes footage, stills and reference documents. All files covers the rest.
fn media_filters(mac: bool) -> &'static [(&'static str, &'static [&'static str])] {
    if mac {
        return &[];
    }
    &[
        ("Media", &[
            "mp4", "mov", "m4v", "mkv", "webm", "avi", "mts", "m2ts", "ts", "mxf", "3gp", "3g2", "wmv", "asf", "mpg", "mpeg", "flv", "ogv",
            "wav", "mp3", "aac", "m4a", "flac", "aif", "aiff", "caf", "ogg", "opus", "wma", "ac3", "eac3", "amr",
            "png", "jpg", "jpeg", "webp", "gif", "heic", "heif", "avif", "bmp", "tif", "tiff",
            "pdf", "svg", "txt", "md", "docx",
        ]),
        ("All files", &["*"]),
    ]
}

/// Adds a filter to a file dialog. The dialog on Linux compares extensions letter for letter and a camera writes
/// C0001.MP4, so there each letter stands for both: "[mM][pP]4".
pub(crate) fn add_filter(dialog: FileDialogBuilder<Wry>, name: &str, extensions: &[&str]) -> FileDialogBuilder<Wry> {
    let extensions = dialog_extensions(extensions, cfg!(target_os = "linux"));
    dialog.add_filter(name, &extensions.iter().map(String::as_str).collect::<Vec<_>>())
}

fn dialog_extensions(extensions: &[&str], linux: bool) -> Vec<String> {
    let either_case = |c: char| match c {
        'a'..='z' if linux => format!("[{c}{}]", c.to_ascii_uppercase()),
        _ => c.to_string(),
    };
    extensions.iter().map(|extension| extension.chars().map(either_case).collect()).collect()
}

/// Native multi-select for media import. Returns absolute paths; the UI then
/// asks the engine to import them by path.
#[tauri::command]
pub async fn pick_files(app: AppHandle) -> Result<Vec<String>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel::<Option<Vec<FilePath>>>();
    let mut picker = app.dialog().file().set_title("Add files");
    for (name, extensions) in media_filters(cfg!(target_os = "macos")) {
        picker = add_filter(picker, name, extensions);
    }
    picker.pick_files(move |paths| {
        let _ = tx.send(paths);
    });
    let paths = rx.await.map_err(|e| e.to_string())?;
    let Some(paths) = paths else {
        log::info!("Add files: cancelled");
        return Ok(Vec::new());
    };
    let picked = paths.len();
    let files: Vec<String> = paths
        .into_iter()
        .filter_map(|p| match p {
            FilePath::Path(p) => Some(p.to_string_lossy().to_string()),
            FilePath::Url(u) => u.to_file_path().ok().map(|p| p.to_string_lossy().to_string()),
        })
        .collect();
    if files.len() < picked {
        log::warn!("Add files: {} of {picked} picked file(s) had no local path and were left out", picked - files.len());
    }
    log::info!("Add files: {} file(s) chosen", files.len());
    Ok(files)
}

#[derive(serde::Deserialize)]
#[serde(untagged)]
pub enum UiLogMessage {
    Line(String),
    Batch(Vec<String>),
}

/// A renderer flush crosses the native bridge once. Keep each line a separate log record.
#[tauri::command]
pub fn desktop_log(level: Option<String>, message: UiLogMessage) {
    let write = |message: &str| {
        let cleaned = crate::logs::job_diagnostic(message);
        let message = cleaned.as_ref();
        match level.as_deref() {
            Some("error") => log::error!("[ui] {message}"),
            Some("warn") => log::warn!("[ui] {message}"),
            Some("debug") => log::debug!("[ui] {message}"),
            _ => log::info!("[ui] {message}"),
        }
        // What became of a message is also kept where every copy of Scarlet writes, so it can be found from any.
        if crate::copies::is_request_line(message) {
            crate::copies::request_line(message);
        }
    };
    match message {
        UiLogMessage::Line(line) => write(&line),
        UiLogMessage::Batch(lines) => lines.iter().for_each(|line| write(line)),
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopInfo {
    /// Where this copy gets its updates, when it gets any.
    pub updates: Option<crate::updates::Source>,
    pub custom_openai_models: Vec<String>,
    pub custom_claude_models: Vec<String>,
    pub custom_gemini_models: Vec<String>,
    pub editor_model: Option<EditorModelSelection>,
    pub shortcuts: Option<ShortcutSettings>,
    pub version: String,
    pub platform: String,
    pub arch: String,
    pub data_dir: String,
    pub default_data_dir: String,
    pub custom_data_dir: bool,
    pub log_dir: String,
}

#[tauri::command]
pub fn desktop_info(app: AppHandle, state: State<'_, AppState>) -> DesktopInfo {
    DesktopInfo {
        updates: tauri::Manager::try_state::<crate::updates::Source>(&app).map(|source| *source),
        custom_openai_models: state.paths.custom_openai_models(),
        custom_claude_models: state.paths.custom_claude_models(),
        custom_gemini_models: state.paths.custom_gemini_models(),
        editor_model: state.paths.editor_model(),
        shortcuts: state.paths.shortcuts(),
        version: env!("CARGO_PKG_VERSION").into(),
        platform: std::env::consts::OS.into(),
        arch: std::env::consts::ARCH.into(),
        data_dir: state.paths.data_dir().to_string_lossy().to_string(),
        default_data_dir: state.paths.default_data_dir.to_string_lossy().to_string(),
        custom_data_dir: state.paths.is_custom_data_dir(),
        log_dir: state.paths.log_dir.to_string_lossy().to_string(),
    }
}

#[tauri::command]
pub fn save_editor_model(state: State<'_, AppState>, selection: EditorModelSelection) -> Result<(), String> {
    state.paths.save_editor_model(&selection).map_err(|e| {
        log::warn!("could not save the editor model preference: {e:#}");
        e.to_string()
    })
}

#[tauri::command]
pub fn save_shortcuts(state: State<'_, AppState>, settings: ShortcutSettings) -> Result<(), String> {
    state.paths.save_shortcuts(&settings).map_err(|e| {
        log::warn!("could not save shortcut settings: {e:#}");
        e.to_string()
    })
}

// Keep disk access and serialization of the recovery copy off the window's event loop.
#[tauri::command(async)]
pub fn load_workspace_preferences(state: State<'_, AppState>) -> Option<BTreeMap<String, String>> {
    state.paths.workspace_preferences()
}

#[tauri::command(async)]
pub fn save_workspace_preferences(state: State<'_, AppState>, preferences: BTreeMap<String, String>) -> Result<(), String> {
    state.paths.save_workspace_preferences(&preferences).map_err(|_| {
        log::warn!("could not save workspace preferences");
        "Scarlet couldn’t save the workspace preferences.".to_string()
    })
}

/// Settings → Advanced → Requests at once: how many requests each assistant runs at the same time.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestsAtOnce {
    value: usize,
    default: usize,
    max: usize,
}

fn requests_at_once_of(value: usize) -> RequestsAtOnce {
    RequestsAtOnce { value, default: crate::host::DEFAULT_MAX_PARALLEL, max: crate::host::MAX_PARALLEL_LIMIT }
}

#[tauri::command]
pub fn requests_at_once(state: State<'_, AppState>) -> RequestsAtOnce {
    requests_at_once_of(state.host.max_parallel())
}

#[tauri::command]
pub async fn save_requests_at_once(state: State<'_, AppState>, value: usize) -> Result<RequestsAtOnce, String> {
    state.host.set_max_parallel(value).await.map(requests_at_once_of).map_err(|e| {
        log::warn!("could not save requests at once: {e:#}");
        format!("Couldn’t save this setting: {e}")
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_only_https_links() {
        assert!(is_https("https://claude.ai/oauth/authorize?code=true"));
        for other in ["http://example.com", "file:///etc/passwd", "javascript:alert(1)", " https://example.com", "HTTPS://example.com", "", "scarlet://open", "https:/example.com"] {
            assert!(!is_https(other), "{other:?}");
        }
    }

    #[test]
    fn opens_only_scarlets_own_data_and_log_folders() {
        let root = std::path::Path::new("/Users/me/Library/Application Support/com.forwardfuture.scarlet");
        let paths = crate::config::Paths::new(
            root.join("desktop.json"),
            root.join("data"),
            root.join("data"),
            root.join("work"),
            "/Users/me/Library/Logs/com.forwardfuture.scarlet".into(),
            None,
            "/Users/me".into(),
        );
        let named = |path: &std::path::Path| path.to_string_lossy().into_owned();
        // The two folders the window opens, by the names Scarlet gave it: Settings shows both, and the page for a
        // Scarlet that can't start offers the logs.
        let data_dir = paths.data_dir();
        for folder in [&data_dir, &paths.log_dir] {
            assert!(is_own_folder(&named(folder), &paths), "{}", folder.display());
        }
        // Nothing else: a file inside one, a folder above or beside them, another way to spell one, an app, a
        // script, a link.
        let data = named(&data_dir);
        for other in [
            format!("{data}/scarlet.db"), named(root), named(&paths.work_dir), named(&paths.config_file), named(&paths.home),
            format!("{data}/"), format!("{data}/../data"), format!(" {data}"),
            "/Applications/Calculator.app".into(), "/Users/me/Downloads/run.command".into(),
            format!("file://{data}"), "https://example.com".into(), String::new(), " ".into(),
        ] {
            assert!(!is_own_folder(&other, &paths), "{other:?}");
        }
    }

    /// Whether a file can be chosen under these filters as the Mac's panel reads them: every filter's extensions merged
    /// into one list of allowed types, compared without case, with "*" one more extension, not any. Given one filter,
    /// it is also whether the Windows panel shows the file under that filter.
    fn panel_takes(filters: &[(&str, &[&str])], name: &str) -> bool {
        let ext = std::path::Path::new(name).extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
        filters.is_empty() || filters.iter().any(|(_, extensions)| extensions.iter().any(|allowed| allowed.to_lowercase() == ext))
    }

    /// Whether the dialog on Linux shows the file under a filter. rfd gives GTK the pattern "*." and each extension, and
    /// GTK matches the name letter for letter, where [mM] is either letter and * is anything.
    fn gtk_shows(extensions: &[String], name: &str) -> bool {
        extensions.iter().any(|e| regex::Regex::new(&format!(r"^.*\.{}$", e.replace('*', ".*"))).unwrap().is_match(name))
    }

    #[test]
    fn add_files_takes_every_file_a_drop_takes() {
        // Camera and broadcast footage, audio and stills the engine reads, and that a drop on the window takes.
        let footage = ["A001.MTS", "clip.m2ts", "camera.MXF", "phone.3gp", "stream.ts", "old.wmv", "voice.aif", "voice.aiff", "surround.eac3", "photo.heic", "photo.avif", "interview.mp4",
            "script.docx", "logo.svg", "outline.md", "brief.pdf", "notes.txt"];
        for name in footage.iter().chain(&["README"]) {
            assert!(panel_takes(media_filters(true), name), "Add files greys out {name} on a Mac");
        }
        // Elsewhere the panel lists each filter on its own and opens on the first, Media, which takes the same footage.
        // All files is there for the rest.
        let others = media_filters(false);
        for name in footage {
            assert!(panel_takes(&others[..1], name), "Media hides {name}");
        }
        assert!(others.iter().any(|(name, extensions)| *name == "All files" && *extensions == ["*"]));
        // A camera writes its extensions in capitals, and the dialog on Linux compares them letter for letter.
        let media = dialog_extensions(others[0].1, true);
        for name in footage.iter().chain(&["C0001.MP4", "GX010012.MP4", "IMG_0042.MOV", "00012.MTS", "DSC01234.JPG", "ZOOM0001.WAV", "Final cut.Mp4"]) {
            assert!(gtk_shows(&media, name), "Media hides {name} on Linux");
        }
        assert_eq!(dialog_extensions(&["mp4", "*"], false), ["mp4", "*"], "Windows ignores case by itself");
    }
}
