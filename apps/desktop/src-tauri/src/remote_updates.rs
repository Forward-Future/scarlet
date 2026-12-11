//! Updating this computer from another of the editor's (Settings › Connections links them), as T3 Code does.
//!
//! Every few seconds the desktop app tells its engine how its own update stands: the version running and the one that
//! installs on restart (`PUT /devices/app-update`). The engine answers with a restart one of the editor's other
//! computers asked for, which this app then does as if Restart to update were pressed here, without the question
//! about work under way: nobody may be here to answer it, and that work carries on once Scarlet reopens. Copies
//! without an updater report only their version. An Ubuntu release can't restart remotely since installing
//! there asks for a password.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Deserialize;
use serde_json::json;
use tauri::{AppHandle, Manager};

use crate::engine::EngineManager;
use crate::host::api::Api;
use crate::updates::Source;

/// How often the engine is told. Another computer's restart waits at most this long to start.
const POLL: Duration = Duration::from_secs(5);

#[derive(Deserialize)]
struct Reply {
    check: Option<String>,
    restart: Option<String>,
    #[serde(rename = "expiresAt")]
    expires_at: Option<u64>,
}

/// Why this copy can't restart into its update by itself, when it can't.
fn blocked(source: Source) -> Option<&'static str> {
    (source == Source::Release && cfg!(target_os = "linux"))
        .then_some("Ubuntu asks for your password there to install it. Restart Scarlet on that computer to update it.")
}

/// Never interrupt a dirty or unresponsive window. Both update paths use the editor's same beforeunload guard.
async fn restart_if_clean(app: &AppHandle, revision: &str, expires_at: u64) -> Result<(), String> {
    let unavailable = "Couldn’t check for unsaved work. Try again on that computer.";
    let window = app.get_webview_window("main").ok_or(unavailable)?;
    let (answer, mut reply) = tokio::sync::mpsc::channel(1);
    window.eval_with_callback("window.scarletCanRestartForUpdate?.() === true", move |value| {
        let _ = answer.try_send(value);
    }).map_err(|_| unavailable)?;
    match tokio::time::timeout(Duration::from_secs(3), reply.recv()).await {
        Ok(Some(value)) if value == "true" => {},
        Ok(Some(value)) if value == "false" => return Err("Save your changes on that computer before restarting.".into()),
        _ => return Err(unavailable.into()),
    }
    crate::quit::flush_saves(app).await?;
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|_| "Couldn’t check when the update was requested.")?;
    if now.as_millis() >= u128::from(expires_at) {
        return Err("The restart request expired. Try again.".into());
    }
    crate::updates::restart_into(app.clone(), revision.to_owned(), false).await
}

/// The local Mac updater stamps this commit into the bundle; several builds can have the same release version.
fn installed_version(source: Source) -> String {
    #[cfg(target_os = "macos")]
    if source == Source::Local {
        let data = std::io::Cursor::new(include_bytes!("../Info.plist"));
        if let Ok(info) = plist::Value::from_reader(data) {
            if let Some(revision) = info.as_dictionary().and_then(|info| info.get("ScarletSourceRevision")).and_then(plist::Value::as_string) {
                return revision.to_owned();
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = source;
    env!("CARGO_PKG_VERSION").to_owned()
}

/// Run the same check as the local Check button, using only this computer's configured updater.
async fn check_now(app: AppHandle, source: Option<Source>, version: String) -> &'static str {
    let latest = match source {
        Some(Source::Release) => crate::updates::check_for_release(app).await,
        Some(Source::Local) => crate::updates::latest_update_revision(app).await.map(Some),
        None => return "unsupported",
    };
    match latest {
        Ok(Some(found)) if found != version => "available",
        Ok(_) => "current",
        Err(_) => "failed",
    }
}

pub fn start(app: AppHandle, engine: std::sync::Arc<EngineManager>) {
    if crate::is_demo(&app) { return; }
    let source = app.try_state::<Source>().map(|source| *source);
    tauri::async_runtime::spawn(async move {
        let version = source.map(installed_version).unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_owned());
        let mut api: Option<(String, String, Api)> = None;
        // Why the last restart asked from elsewhere didn't install, and which update it was about.
        let mut failed: Option<(String, String)> = None;
        // A slow network check must not interrupt the periodic reports or restart requests.
        let (results, mut replies) = tokio::sync::mpsc::channel(1);
        let mut checked: Option<serde_json::Value> = None;
        loop {
            tokio::select! {
                _ = tokio::time::sleep(POLL) => {},
                result = replies.recv() => checked = result,
            }
            let status = engine.status();
            let (Some(url), Some(token)) = (status.url.as_deref(), status.token.as_deref()) else { continue };
            if status.state != "ready" {
                continue;
            }
            if !api.as_ref().is_some_and(|(u, t, _)| u == url && t == token) {
                api = Some((url.to_string(), token.to_string(), Api::new(url, Some(token))));
            }
            let (_, _, client) = api.as_ref().unwrap();
            let (ready, building) = if source.is_some() {
                let status = crate::updates::update_status(app.clone()).await;
                (status.ready, status.building)
            } else {
                (None, None)
            };
            if failed.as_ref().is_some_and(|(about, _)| Some(about) != ready.as_ref()) {
                failed = None;
            }
            let mut report = json!({ "version": version, "release": source != Some(Source::Local) });
            if source == Some(Source::Local) { report["appVersion"] = json!(env!("CARGO_PKG_VERSION")); }
            if let Some(result) = &checked { report["checked"] = result.clone(); }
            if let Some(ready) = &ready { report["ready"] = json!(ready); }
            if let Some(building) = building { report["building"] = json!(building); }
            if let Some(reason) = source.and_then(blocked) { report["blocked"] = json!(reason); }
            if let Some((_, error)) = &failed { report["error"] = json!(error); }
            let reply = match client.put::<Reply>("/devices/app-update", report).await {
                Ok(reply) => reply,
                Err(e) => {
                    // An engine from before this, or one that can't link computers, has nothing to say.
                    if !e.is_status(404) && !e.is_status(503) {
                        log::debug!("[update] couldn't tell the engine how the update stands: {e}");
                    }
                    continue;
                }
            };
            checked = None;
            if let Some(id) = reply.check {
                let check = check_now(app.clone(), source, version.clone());
                let results = results.clone();
                tauri::async_runtime::spawn(async move {
                    let result = tokio::time::timeout(Duration::from_secs(40), check).await.unwrap_or("failed");
                    let _ = results.send(json!({ "id": id, "result": result })).await;
                });
            }
            let Some(revision) = reply.restart.filter(|asked| source.is_some() && Some(asked) == ready.as_ref()) else { continue };
            log::info!("[update] another of your computers asked this one to restart into {revision}");
            if let Err(error) = restart_if_clean(&app, &revision, reply.expires_at.unwrap_or(0)).await {
                log::warn!("[update] restart into {revision} asked from another computer didn't happen: {error}");
                failed = Some((revision, error));
            }
        }
    });
}
