//! Asking before Scarlet quits with work under way. Closing the window quits Scarlet, and so does ⌘Q: each asks the
//! engine what quitting would stop, says so in a native question, and quits at once when nothing would.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde::Deserialize;
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

use crate::host::{api::Api, providers::label, types::CLI_AGENTS};
use crate::AppState;

/// The menu item that stands in for the standard Quit, which ends Scarlet without a word.
#[cfg(target_os = "macos")]
pub const QUIT_MENU_ID: &str = "scarlet-quit";
/// Help → Report a Problem…: the window opens its report form.
pub const REPORT_PROBLEM_MENU_ID: &str = "scarlet-report-problem";

/// What the engine says quitting would stop (GET /api/under-way).
#[derive(Debug, Default, Deserialize, PartialEq)]
pub struct UnderWay {
    #[serde(default)]
    pub edits: u32,
    #[serde(default)]
    pub queued: u32,
    #[serde(default)]
    pub exports: u32,
    #[serde(default)]
    pub sends: u32,
}

/// Why Scarlet is closing: the editor quit, or pressed Restart to update, after which it opens again by itself.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Leaving {
    Quit,
    Restart,
}

/// The question to ask before quitting or restarting, naming what would stop. None when nothing would.
pub fn warning(work: &UnderWay, leaving: Leaving) -> Option<String> {
    let name = |n: u32, one: &str, many: &str| match n {
        0 => None,
        1 => Some(one.to_string()),
        n => Some(many.replace("{n}", &n.to_string())),
    };
    let parts: Vec<String> = [
        name(work.edits, "the edit Scarlet is working on", "the {n} edits Scarlet is working on"),
        name(work.queued, "an edit waiting its turn", "{n} edits waiting their turn"),
        name(work.exports, "an export", "{n} exports"),
        // Each send can hold several files.
        (work.sends > 0).then(|| "the files being sent to another computer".to_string()),
    ]
    .into_iter()
    .flatten()
    .collect();
    let list = match parts.as_slice() {
        [] => return None,
        [one] => one.clone(),
        [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
    };
    // A run cut short by a quit resumes at the next launch, a queued edit starts then, an export renders again, and
    // files go on from the last byte that arrived.
    let carry_on = if work.edits + work.queued + work.exports == 1 && work.sends == 0 { "It carries on" } else { "They carry on" };
    Some(match leaving {
        Leaving::Quit => format!("Quitting stops {list}. {carry_on} when you open Scarlet again."),
        Leaving::Restart => format!("Restarting stops {list}. {carry_on} when Scarlet reopens."),
    })
}

/// `updating`: the assistant whose CLI is being updated. npm takes the old copy away before it downloads the new one, so
/// leaving in between would lose it.
fn quit_warning(work: &UnderWay, changing_library: bool, updating: Option<&str>, leaving: Leaving) -> Option<String> {
    let doing = match (changing_library, updating) {
        (false, None) => return warning(work, leaving),
        (true, None) => "moving or updating your library folder".to_string(),
        (false, Some(cli)) => format!("updating {cli}"),
        (true, Some(cli)) => format!("updating {cli} and moving or updating your library folder"),
    };
    let leave = if leaving == Leaving::Quit { "Quitting" } else { "Restarting" };
    let interrupted = format!("Scarlet is {doing}. {leave} now will interrupt it.");
    match warning(work, leaving) {
        Some(other) => Some(format!("{interrupted} {other}")),
        None => Some(interrupted),
    }
}

/// Ask the engine what quitting would stop. None when it can't say in a moment.
pub async fn under_way(url: &str, token: &str) -> Option<UnderWay> {
    match tokio::time::timeout(Duration::from_secs(2), Api::new(url, token).get::<UnderWay>("/under-way")).await {
        Ok(Ok(work)) => Some(work),
        Ok(Err(e)) => {
            log::warn!("could not ask the engine what quitting would stop: {e}");
            None
        }
        Err(_) => {
            log::warn!("the engine did not say in time what quitting would stop");
            None
        }
    }
}

/// What quitting would stop: what the engine says, or else the runs the agent host here has under way. An engine
/// that is gone or stuck can't say, and its exports are lost with it, but the runs here would still be cut short.
fn what_would_stop(engine: Option<UnderWay>, running_here: usize) -> UnderWay {
    engine.unwrap_or(UnderWay { edits: running_here as u32, ..Default::default() })
}

/// A native exit can bypass blur, pagehide and beforeunload. Ask the live editor to save
/// while its engine is still available. Poll only while a short write is in flight.
pub async fn flush_saves(app: &AppHandle) -> Result<(), &'static str> {
    const UNAVAILABLE: &str = "Couldn’t check for unsaved changes.";
    let window = app.get_webview_window("main").ok_or(UNAVAILABLE)?;
    let check = async {
        let mut start = true;
        loop {
            let (answer, mut reply) = tokio::sync::mpsc::channel(1);
            let script = if start { "window.scarletFlushSaves?.(true) ?? 'starting'" }
                else { "window.scarletFlushSaves?.(false)" };
            window.eval_with_callback(script, move |value| { let _ = answer.try_send(value); })
                .map_err(|_| UNAVAILABLE)?;
            let value = reply.recv().await.ok_or(UNAVAILABLE)?;
            match value.trim_matches('"') {
                "ready" => return Ok(()),
                // No editor has loaded yet. A missing callback mid-save isn't a successful write.
                "starting" if start => return Ok(()),
                "saving" => {
                    start = false;
                    tokio::time::sleep(Duration::from_millis(40)).await;
                }
                "failed" => return Err("Scarlet couldn’t save your latest changes."),
                "unsaved" => return Err("You have unsaved changes."),
                _ => return Err(UNAVAILABLE),
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(5), check).await
        .unwrap_or(Err("Scarlet is still saving your changes."))
}

/// The window goes first: stopping the agents and the engine can take some seconds, and a window left on screen
/// meanwhile reads as Scarlet frozen.
fn quit_now(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
    app.exit(0);
}

/// Return the editor's choice if ending this session would stop work.
pub async fn confirm_if_busy(app: &AppHandle, leaving: Leaving) -> bool {
    let doing = if leaving == Leaving::Quit { "quitting" } else { "restarting" };
    let Some(state) = app.try_state::<AppState>() else {
        log::info!("{doing} at once: Scarlet has not finished starting, so nothing is under way");
        return true;
    };
    let engine = state.engine.status();
    let said = match (engine.url.as_deref(), engine.token.as_deref()) {
        (Some(url), Some(token)) => under_way(url, token).await,
        _ => None,
    };
    let running_here = state.host.status().await.running.len();
    let changing_library = crate::storage::is_changing_library(&state.library);
    let updating = CLI_AGENTS.into_iter().find(|id| state.host.is_updating(id)).map(label);
    let Some(asked) = quit_warning(&what_would_stop(said, running_here), changing_library, updating, leaving) else {
        log::info!("{doing} at once: nothing under way");
        return true;
    };
    log::info!("asking before {doing}: {asked}");
    let (title, yes) = if leaving == Leaving::Quit { ("Quit Scarlet?", "Quit") } else { ("Restart Scarlet?", "Restart") };
    confirm(app, &asked, title, yes).await
}

async fn confirm(app: &AppHandle, asked: &str, title: &str, yes: &str) -> bool {
    let dialog = app.dialog().message(asked).title(title)
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(yes.into(), "Cancel".into()));
    #[cfg(windows)]
    let dialog = match app.get_webview_window("main") {
        Some(window) => dialog.parent(&window),
        None => dialog,
    };
    let (answer, received) = tokio::sync::oneshot::channel();
    dialog.show(move |yes| { let _ = answer.send(yes); });
    let yes_answered = received.await.unwrap_or(false);
    log::info!("{title} The editor chose {}", if yes_answered { yes } else { "Cancel" });
    yes_answered
}

/// Close the window or quit: ask first when that would stop work, and quit at once when it wouldn't. `via` says what
/// asked to quit (the window or the menu), for the log.
pub fn ask_before_quitting(app: &AppHandle, via: &'static str) {
    static ASKING: AtomicBool = AtomicBool::new(false);
    // Another ⌘W while Scarlet asks gets the same question.
    if ASKING.swap(true, Ordering::SeqCst) {
        log::info!("quit requested via {via} while Scarlet is already asking; left to that question");
        return;
    }
    log::info!("quit requested via {via}");
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut leave = confirm_if_busy(&app, Leaving::Quit).await;
        if leave {
            if let Err(reason) = flush_saves(&app).await {
                leave = confirm(&app, &format!("{reason} Quit anyway?"), "Quit Scarlet?", "Quit anyway").await;
            }
        }
        if leave {
            log::info!("quitting (requested via {via})");
            quit_now(&app);
        } else {
            log::info!("quit cancelled; Scarlet stays open");
            ASKING.store(false, Ordering::SeqCst);
        }
    });
}

/// The standard Mac menu, with a Quit that asks first in place of the standard one, and Report a Problem… under Help.
#[cfg(target_os = "macos")]
pub fn menu(app: &AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, MenuItem, MenuItemKind};
    let menu = Menu::default(app)?;
    // The app's own menu comes first, and Quit is its last item.
    if let Some(MenuItemKind::Submenu(scarlet)) = menu.items()?.into_iter().next() {
        if let Some(MenuItemKind::Predefined(standard)) = scarlet.items()?.last() {
            let quit = MenuItem::with_id(app, QUIT_MENU_ID, format!("Quit {}", app.package_info().name), true, Some("CmdOrCtrl+Q"))?;
            scarlet.remove(standard)?;
            scarlet.append(&quit)?;
        }
    }
    // The menu and its shortcut open the same report form, with optional diagnostic logs.
    let report = MenuItem::with_id(app, REPORT_PROBLEM_MENU_ID, "Report a Problem…", true, Some("CmdOrCtrl+Shift+B"))?;
    match menu.get(tauri::menu::HELP_SUBMENU_ID) {
        Some(MenuItemKind::Submenu(help)) => help.append(&report)?,
        _ => menu.append(&tauri::menu::Submenu::with_items(app, "Help", true, &[&report])?)?,
    }
    Ok(menu)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::api::fake;

    #[test]
    fn names_what_quitting_would_stop() {
        let asks = |edits, queued, exports| warning(&UnderWay { edits, queued, exports, sends: 0 }, Leaving::Quit);
        assert_eq!(asks(0, 0, 0), None);
        assert_eq!(asks(1, 0, 0).as_deref(), Some("Quitting stops the edit Scarlet is working on. It carries on when you open Scarlet again."));
        assert_eq!(asks(1, 2, 0).as_deref(), Some("Quitting stops the edit Scarlet is working on and 2 edits waiting their turn. They carry on when you open Scarlet again."));
        assert_eq!(asks(2, 1, 1).as_deref(), Some("Quitting stops the 2 edits Scarlet is working on, an edit waiting its turn and an export. They carry on when you open Scarlet again."));
        assert_eq!(asks(0, 0, 3).as_deref(), Some("Quitting stops 3 exports. They carry on when you open Scarlet again."));
        // Restart to update opens Scarlet again by itself, and says so in its own words.
        let restart = |edits, queued| warning(&UnderWay { edits, queued, ..Default::default() }, Leaving::Restart);
        assert_eq!(restart(0, 0), None);
        assert_eq!(restart(1, 0).as_deref(), Some("Restarting stops the edit Scarlet is working on. It carries on when Scarlet reopens."));
        assert_eq!(restart(1, 2).as_deref(), Some("Restarting stops the edit Scarlet is working on and 2 edits waiting their turn. They carry on when Scarlet reopens."));
    }

    #[tokio::test]
    async fn asks_the_engine_and_else_counts_the_runs_here_before_quitting_at_once() {
        let busy = fake::engine(|route, _| match route {
            "GET /api/under-way" => (200, r#"{"edits":1,"queued":0,"exports":1}"#.into()),
            _ => (404, String::new()),
        })
        .await;
        let said = under_way(&busy.url, "sct_t").await;
        assert_eq!(said, Some(UnderWay { edits: 1, queued: 0, exports: 1, sends: 0 }));
        assert_eq!(warning(&what_would_stop(said, 1), Leaving::Quit).as_deref(), Some("Quitting stops the edit Scarlet is working on and an export. They carry on when you open Scarlet again."));
        // The engine's word stands over the host's: nothing under way, so Scarlet quits at once.
        let idle = fake::engine(|_, _| (200, r#"{"edits":0,"queued":0,"exports":0}"#.into())).await;
        assert_eq!(warning(&what_would_stop(under_way(&idle.url, "sct_t").await, 0), Leaving::Quit), None);
        // An engine that has gone, or one too old to say, can't: the runs under way here are what quitting would stop.
        let gone = format!("http://{}", std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap());
        let old = fake::engine(|_, _| (404, r#"{"error":{"code":"not_found","message":"Not found"}}"#.into())).await;
        for silent in [under_way(&gone, "sct_t").await, under_way(&old.url, "sct_t").await] {
            assert_eq!(silent, None);
            assert_eq!(warning(&what_would_stop(None, 2), Leaving::Quit).as_deref(), Some("Quitting stops the 2 edits Scarlet is working on. They carry on when you open Scarlet again."));
            assert_eq!(warning(&what_would_stop(silent, 0), Leaving::Quit), None);
        }
    }

    #[test]
    fn warns_before_quitting_or_restarting_during_a_library_change() {
        let idle = UnderWay::default();
        assert_eq!(quit_warning(&idle, false, None, Leaving::Quit), None);
        let quit_msg = quit_warning(&idle, true, None, Leaving::Quit).unwrap();
        assert!(quit_msg.contains("library folder") && quit_msg.contains("Quitting"));
        let restart_msg = quit_warning(&idle, true, None, Leaving::Restart).unwrap();
        assert!(restart_msg.contains("library folder") && restart_msg.contains("Restarting"));
        let busy = UnderWay { edits: 1, ..Default::default() };
        let combined = quit_warning(&busy, true, None, Leaving::Quit).unwrap();
        assert!(combined.contains("library folder") && combined.contains("edit Scarlet is working on"));
    }

    #[test]
    fn warns_before_quitting_or_restarting_while_a_cli_updates() {
        let idle = UnderWay::default();
        assert_eq!(quit_warning(&idle, false, Some("Codex"), Leaving::Quit).as_deref(), Some("Scarlet is updating Codex. Quitting now will interrupt it."));
        assert_eq!(quit_warning(&idle, false, Some("Claude Code"), Leaving::Restart).as_deref(), Some("Scarlet is updating Claude Code. Restarting now will interrupt it."));
        let busy = UnderWay { edits: 1, ..Default::default() };
        assert_eq!(quit_warning(&busy, false, Some("Codex"), Leaving::Quit).as_deref(),
            Some("Scarlet is updating Codex. Quitting now will interrupt it. Quitting stops the edit Scarlet is working on. It carries on when you open Scarlet again."));
    }

    #[tokio::test]
    async fn asks_before_it_stops_files_on_their_way_to_another_computer() {
        let sending = fake::engine(|_, _| (200, r#"{"edits":0,"queued":0,"exports":0,"sends":1}"#.into())).await;
        let said = under_way(&sending.url, "sct_t").await;
        assert_eq!(warning(&what_would_stop(said, 0), Leaving::Quit).as_deref(), Some("Quitting stops the files being sent to another computer. They carry on when you open Scarlet again."));
        let editing = UnderWay { edits: 1, sends: 2, ..Default::default() };
        assert_eq!(warning(&editing, Leaving::Restart).as_deref(), Some("Restarting stops the edit Scarlet is working on and the files being sent to another computer. They carry on when Scarlet reopens."));
    }
}
