//! Scarlet desktop (Tauri 2): wraps the web UI, runs the engine sidecar in solo
//! mode and hosts the local agent runner (Claude Code / Codex / Gemini).

pub mod commands;
pub mod config;
pub mod copies;
pub mod engine;
pub mod host;
pub mod util;
mod awake;
mod crisper;
mod ffmpeg;
mod export;
#[cfg(windows)]
mod find_shortcut;
mod updates;
mod release_updates;
mod remote_updates;
mod storage;
mod logs;
mod quit;
#[cfg(target_os = "linux")]
mod linux;

#[cfg(target_os = "linux")]
pub fn prepare_linux_display() {
    linux::prepare_display();
}

use std::sync::{Arc, Mutex};

use tauri::{Manager, RunEvent};

use config::{AppConfig, Paths};
use engine::EngineManager;
use host::login::LoginManager;
use host::{manager::HostManager, McpLauncher};

pub struct AppState {
    pub paths: Paths,
    pub config: Arc<Mutex<AppConfig>>,
    pub engine: Arc<EngineManager>,
    pub host: Arc<HostManager>,
    pub login: Arc<LoginManager>,
}

fn resolve_paths(app: &tauri::AppHandle) -> anyhow::Result<(Paths, AppConfig)> {
    let p = app.path();
    let data_root = p.app_data_dir()?;
    let config_root = p.app_config_dir()?;
    let log_dir = p.app_log_dir().unwrap_or_else(|_| data_root.join("logs"));
    let resource_dir = p.resource_dir().ok();
    let config_file = config_root.join("desktop.json");
    let config = AppConfig::load(&config_file);
    let default_data_dir = data_root.join("data");
    let active_data_dir = config
        .data_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(std::path::PathBuf::from)
        .filter(|p| p.is_absolute())
        .unwrap_or_else(|| default_data_dir.clone());
    Ok((
        Paths::new(
            config_file,
            default_data_dir,
            active_data_dir,
            data_root.join("work"),
            log_dir,
            resource_dir,
            util::home_dir(),
        ),
        config,
    ))
}

/// The isolated native demo: a development build under the demo's own identifier.
pub(crate) fn is_demo(app: &tauri::AppHandle) -> bool {
    cfg!(debug_assertions) && app.config().identifier == "com.forwardfuture.scarlet.demo"
}

thread_local! {
    static IN_PANIC_HOOK: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

struct PanicHookGuard;

impl Drop for PanicHookGuard {
    fn drop(&mut self) {
        IN_PANIC_HOOK.with(|in_hook| in_hook.set(false));
    }
}

fn run_panic_hook_once(log_panic: impl FnOnce(), previous: impl FnOnce()) {
    let reentrant = IN_PANIC_HOOK.with(|in_hook| in_hook.replace(true));
    let _guard = (!reentrant).then_some(PanicHookGuard);
    if !reentrant {
        log_panic();
    }
    previous();
}

/// Write a panic to the log before the default hook prints it. A release build has no terminal, so this is
/// the only place one is written down.
fn log_panics() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        run_panic_hook_once(
            || {
                // On one line, as every record is: where it happened, then the message.
                log::error!("panic: {}", info.to_string().replace('\n', " "));
            },
            || previous(info),
        );
    }));
}

fn write_log_line(writer: &mut impl std::io::Write, record: &log::Record) {
    let _ = writeln!(writer, "{}", record.args());
}

/// Mirror logs to stdout without letting a closed terminal or pipe crash Scarlet.
/// `TargetKind::Stdout` hands stdout straight to `fern`, which falls back to stderr on write error and
/// panics if stderr fails too (e.g. when the shell that launched the app closes).
fn stdout_log_target() -> tauri_plugin_log::Target {
    let dispatch = tauri_plugin_log::fern::Dispatch::new().chain(
        tauri_plugin_log::fern::Output::call(|record| {
            write_log_line(&mut std::io::stdout().lock(), record);
        }),
    );
    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Dispatch(dispatch))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    log_panics();
    let log_level = if cfg!(debug_assertions) { log::LevelFilter::Debug } else { log::LevelFilter::Info };
    let builder = tauri::Builder::default();
    // The standard Quit ends Scarlet at once, with whatever is under way. Scarlet's own asks first.
    #[cfg(target_os = "macos")]
    let builder = builder.menu(quit::menu).on_menu_event(|app, event| {
        if event.id() == quit::QUIT_MENU_ID {
            quit::ask_before_quitting(app, "menu");
        } else if event.id() == quit::REPORT_PROBLEM_MENU_ID {
            use tauri::Emitter;
            crate::util::note_emit("report-problem://open", app.emit("report-problem://open", ()));
        }
    });
    let app = builder
        .plugin(
            tauri_plugin_log::Builder::new()
                .level(log_level)
                .level_for("hyper_util", log::LevelFilter::Warn)
                .level_for("reqwest", log::LevelFilter::Warn)
                .level_for("tungstenite", log::LevelFilter::Warn)
                .level_for("tokio_tungstenite", log::LevelFilter::Warn)
                .level_for("tao", log::LevelFilter::Warn)
                .level_for("wry", log::LevelFilter::Warn)
                // The default keeps one 40 KB file, a few minutes of a busy edit. Keep enough to diagnose a long run.
                .max_file_size(5_000_000)
                .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepSome(5))
                .targets([
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::LogDir { file_name: Some("scarlet-desktop".into()) }),
                    stdout_log_target(),
                ])
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .manage(commands::ExportDestinations::default())
        // Closing the window quits Scarlet: ⌘W, the close button and Alt+F4 ask first when that would stop work.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                quit::ask_before_quitting(window.app_handle(), "window");
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::engine_status,
            commands::host_status,
            commands::host_refresh_agents,
            commands::host_refresh_quota,
            commands::provider_settings,
            commands::save_provider_settings,
            commands::agent_install,
            commands::agent_update,
            commands::ffmpeg_status,
            commands::ffmpeg_install,
            crisper::install_crisper_model,
            commands::agent_login_start,
            commands::agent_login_code,
            commands::agent_login_cancel,
            commands::agent_login_status,
            commands::open_url,
            commands::open_path,
            commands::choose_video_export,
            commands::keep_video_export,
            commands::discard_video_export,
            commands::finish_video_export,
            commands::get_video_export,
            commands::finish_folder_export,
            commands::finish_text_export,
            commands::reveal_path,
            commands::pick_files,
            commands::desktop_log,
            commands::desktop_info,
            commands::save_editor_model,
            commands::save_shortcuts,
            commands::load_workspace_preferences,
            commands::save_workspace_preferences,
            commands::requests_at_once,
            commands::save_requests_at_once,
            logs::export_logs,
            logs::save_problem_report,
            logs::send::send_problem_report,
            logs::send::send_problem_details,
            storage::measure_project_storage,
            storage::inspect_library_target,
            storage::change_library_location,
            storage::developer_storage,
            updates::update_status,
            updates::latest_update_revision,
            updates::check_for_release,
            updates::update_changelog,
            updates::restart_for_update,
            awake::stay_awake_refresh,
        ])
        .setup(|app| {
            #[cfg(windows)]
            find_shortcut::forward_to_renderer(app.handle());

            // Read the login shell's PATH off the main thread before anything needs it.
            #[cfg(target_os = "macos")]
            let late = app.handle().clone();
            #[cfg(target_os = "macos")]
            std::thread::spawn(move || {
                let mut found = util::login_shell_path().is_some();
                log::info!("login shell PATH {}", if found { "loaded" } else { "unavailable; using the built-in search paths for now" });
                // A Mac restarting into an update can be too busy for its shell to answer in time. Keep asking for
                // ten minutes, and look for the assistants again once it does: the built-in paths can find another
                // copy of one, signed out, or none.
                let mut tries = 0;
                while !found && tries < 30 {
                    std::thread::sleep(util::LOGIN_PATH_RETRY + std::time::Duration::from_secs(1));
                    tries += 1;
                    found = util::login_shell_path().is_some();
                }
                if found && tries > 0 {
                    log::info!("login shell PATH loaded on try {}; checking the assistants again", tries + 1);
                    tauri::async_runtime::spawn(async move {
                        if let Some(state) = late.try_state::<AppState>() {
                            state.host.refresh_agents().await;
                        }
                    });
                }
            });
            let handle = app.handle().clone();
            let update_source = updates::source(&handle);
            if update_source == Some(updates::Source::Release) {
                handle.plugin(tauri_plugin_updater::Builder::new().build())?;
                app.manage(release_updates::ReleaseUpdates::default());
                release_updates::start(handle.clone());
            }
            match update_source {
                Some(source) => {
                    log::info!("updates: {source:?}");
                    app.manage(source);
                }
                None => log::info!("updates: none (this copy gets no updates)"),
            }
            #[cfg(target_os = "linux")]
            if let Some(window) = handle.get_webview_window("main") {
                linux::enable_voice_input(&window)?;
            }
            let (paths, mut loaded_config) = resolve_paths(&handle)?;
            let recovered = if is_demo(&handle) { None } else {
                storage::resume_pending_library_move(&paths, &mut loaded_config)
            };
            if let Ok(root) = handle.path().app_data_dir() {
                handle.state::<commands::ExportDestinations>().load(root.join("export-destinations.json"));
            }
            let config = Arc::new(Mutex::new(loaded_config));
            // Which copy of Scarlet this is: the regular app, a review or test build, the demo or a development build
            // each run under their own identifier, data and log, and a report starts from knowing which one was used.
            let identifier = handle.config().identifier.clone();
            let kind = if is_demo(&handle) { "demo" } else if cfg!(debug_assertions) { "debug" } else { "release" };
            let active_data_dir = paths.data_dir();
            log::info!(
                "Scarlet desktop {} starting; copy {identifier} ({kind} build, pid {}); data {}; config {}; log {}",
                env!("CARGO_PKG_VERSION"),
                std::process::id(),
                active_data_dir.display(),
                paths.config_file.display(),
                paths.log_dir.display()
            );
            copies::started(&identifier, &paths.log_dir, &active_data_dir, env!("CARGO_PKG_VERSION"), kind);

            let mcp = match engine::resolve_engine_launch(&paths.home, paths.resource_dir.as_deref()) {
                Ok(l) => {
                    log::info!("engine command: {} ({})", l.describe(), l.kind);
                    Some(McpLauncher::from_engine(&l))
                }
                Err(e) => {
                    log::error!("engine not available: {e}");
                    None
                }
            };
            let engine = Arc::new(EngineManager::new(handle.clone(), paths.clone()));
            let host = Arc::new(HostManager::new(handle.clone(), paths.clone(), config.clone(), mcp));
            let login = Arc::new(LoginManager::new(handle.clone(), paths.home.clone(), host.clone()));
            app.manage(AppState { paths: paths.clone(), config: config.clone(), engine: engine.clone(), host: host.clone(), login });
            // Stay awake for the editor's other computers while linked (Settings), as the engine says.
            app.manage(awake::StayAwake::start(engine.clone()));
            // Restart into an update when another of the editor's computers asks (the update button there).
            remote_updates::start(handle.clone(), engine.clone());

            // The native interview demo uses in-memory fixtures and has no engine jobs.
            if is_demo(&handle) {
                log::info!("demo: the engine is not started (the demo runs on in-memory fixtures)");
            } else {
                engine.start_solo();
                if let Some(cleanup) = recovered { cleanup.when_open(paths, engine); }
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building the Scarlet desktop app");

    app.run(|app_handle, event| {
        // What the system asked of Scarlet, so an "Open With Scarlet" or a Dock click that seems to do nothing leaves a
        // trace. Only how many files: their paths stay out of the log.
        match &event {
            #[cfg(target_os = "macos")]
            RunEvent::Opened { urls } => log::info!("system asked Scarlet to open {} item(s) (Open With or a link); Scarlet has no handler for this", urls.len()),
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { has_visible_windows, .. } => log::info!("reopened from the Dock (window visible: {has_visible_windows})"),
            RunEvent::ExitRequested { code, .. } => match code {
                Some(code) => log::info!("exit requested by Scarlet (code {code})"),
                None => log::info!("exit requested by the system"),
            },
            _ => {}
        }
        if let RunEvent::Exit = event {
            if let Some(state) = app_handle.try_state::<AppState>() {
                log::info!("exiting: cancelling tasks and stopping the engine");
                copies::stopped();
                state.login.cancel_all();
                crisper::stop_setups_now();
                state.host.stop_blocking();
                state.engine.stop_blocking();
            }
            release_updates::install_on_quit(app_handle);
        }
    });
}

#[cfg(test)]
mod tests {
    #[test]
    fn writes_a_panic_to_the_log_and_still_reports_it() {
        use std::sync::atomic::{AtomicBool, Ordering};
        crate::util::test_log::capture();
        // The hook in place before this one notes the test's own panic, and hands every panic on as it was.
        static REPORTED: AtomicBool = AtomicBool::new(false);
        let before = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            if info.to_string().contains("test 7f3a") {
                REPORTED.store(true, Ordering::SeqCst);
            }
            before(info);
        }));
        super::log_panics();
        let panicked = std::thread::spawn(|| panic!("the timeline went missing\n(test 7f3a)")).join();
        assert!(panicked.is_err());
        assert!(REPORTED.load(Ordering::SeqCst), "the hook before it was not called");
        let (level, line) = crate::util::test_log::find(&["panic:", "the timeline went missing (test 7f3a)"]).expect("the panic was not logged");
        assert_eq!(level, log::Level::Error);
        // Where it happened is on the line too, and it is one line.
        assert!(line.contains("lib.rs") && !line.contains('\n'), "{line}");
    }

    #[test]
    fn stdout_log_writer_ignores_io_errors_and_formats_lines() {
        struct FailingWriter;
        impl std::io::Write for FailingWriter {
            fn write(&mut self, _buf: &[u8]) -> std::io::Result<usize> {
                Err(std::io::Error::new(std::io::ErrorKind::BrokenPipe, "closed pipe"))
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Err(std::io::Error::new(std::io::ErrorKind::BrokenPipe, "closed pipe"))
            }
        }

        let record = log::Record::builder()
            .level(log::Level::Info)
            .target("scarlet_desktop_lib::commands")
            .args(format_args!("[ui] [window] resize"))
            .build();

        // Must not panic when stdout returns BrokenPipe / EIO.
        super::write_log_line(&mut FailingWriter, &record);

        let mut buf = Vec::new();
        super::write_log_line(&mut buf, &record);
        assert_eq!(String::from_utf8(buf).unwrap(), "[ui] [window] resize\n");

        // Ensure the Dispatch target builds cleanly.
        let _ = super::stdout_log_target();
    }

    #[test]
    fn panic_hook_skips_reentrant_logging_and_resets_after_unwind() {
        use std::cell::Cell;

        let log_calls = Cell::new(0usize);
        let prev_calls = Cell::new(0usize);

        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            super::run_panic_hook_once(
                || {
                    log_calls.set(log_calls.get() + 1);
                    // Simulate logging re-entering the panic hook on the same thread.
                    super::run_panic_hook_once(
                        || log_calls.set(log_calls.get() + 1),
                        || prev_calls.set(prev_calls.get() + 1),
                    );
                    panic!("simulated logger failure");
                },
                || prev_calls.set(prev_calls.get() + 1),
            );
        }));
        assert!(result.is_err());
        assert_eq!(log_calls.get(), 1, "re-entrant panic hook should skip logging");
        assert_eq!(prev_calls.get(), 1, "re-entrant panic hook should still call previous");

        // Guard must have reset on unwind so a later panic on this thread still logs.
        super::run_panic_hook_once(
            || log_calls.set(log_calls.get() + 1),
            || prev_calls.set(prev_calls.get() + 1),
        );
        assert_eq!(log_calls.get(), 2);
        assert_eq!(prev_calls.get(), 2);
    }

    /// wry answers WebKit's requests inside an Objective-C `@catch`, for a request the page has already cancelled.
    /// The catch only holds while Rust unwinds: with `panic = "abort"` the exception aborts the app instead.
    #[test]
    fn release_build_unwinds_so_a_cancelled_request_cannot_crash_scarlet() {
        let manifest = include_str!("../Cargo.toml");
        let release = manifest.split("[profile.release]").nth(1).expect("no release profile");
        let release = release.split("\n[").next().unwrap_or(release);
        let aborts = release.lines().map(|line| line.split('#').next().unwrap_or("").replace(' ', "")).any(|line| line == "panic=\"abort\"");
        assert!(!aborts, "the release profile aborts on a panic");
    }
}
