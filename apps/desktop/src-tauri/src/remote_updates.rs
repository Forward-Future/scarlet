//! Updating this computer from another of the editor's (Settings › Connections links them), as T3 Code does.
//!
//! Every few seconds the desktop app tells its engine how its own update stands: the version running and the one that
//! installs on restart (`PUT /devices/app-update`). The engine answers with a restart one of the editor's other
//! computers asked for, which this app then does as if Restart to update were pressed here, without the question
//! about work under way: nobody may be here to answer it, and that work carries on once Scarlet reopens. Only a copy
//! that something updates reports, and an Ubuntu release says it can't, since installing there asks for a password.

use std::time::Duration;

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
    restart: Option<String>,
}

/// Why this copy can't restart into its update by itself, when it can't.
fn blocked(source: Source) -> Option<&'static str> {
    (source == Source::Release && cfg!(target_os = "linux"))
        .then_some("Ubuntu asks for your password there to install it. Restart Scarlet on that computer to update it.")
}

pub fn start(app: AppHandle, engine: std::sync::Arc<EngineManager>) {
    let Some(source) = app.try_state::<Source>().map(|source| *source) else { return };
    tauri::async_runtime::spawn(async move {
        let mut api: Option<(String, String, Api)> = None;
        // Why the last restart asked from elsewhere didn't install, and which update it was about.
        let mut failed: Option<(String, String)> = None;
        loop {
            tokio::time::sleep(POLL).await;
            let status = engine.status();
            let (Some(url), Some(token)) = (status.url.as_deref(), status.token.as_deref()) else { continue };
            if status.state != "ready" {
                continue;
            }
            if !api.as_ref().is_some_and(|(u, t, _)| u == url && t == token) {
                api = Some((url.to_string(), token.to_string(), Api::new(url, Some(token))));
            }
            let (_, _, client) = api.as_ref().unwrap();
            let ready = crate::updates::update_status(app.clone()).await.ready;
            if failed.as_ref().is_some_and(|(about, _)| Some(about) != ready.as_ref()) {
                failed = None;
            }
            let mut report = json!({ "version": env!("CARGO_PKG_VERSION"), "release": source == Source::Release });
            if let Some(ready) = &ready { report["ready"] = json!(ready); }
            if let Some(reason) = blocked(source) { report["blocked"] = json!(reason); }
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
            let Some(revision) = reply.restart.filter(|asked| Some(asked) == ready.as_ref()) else { continue };
            log::info!("[update] another of your computers asked this one to restart into {revision}");
            if let Err(error) = crate::updates::restart_into(app.clone(), revision.clone(), false).await {
                log::warn!("[update] restart into {revision} asked from another computer didn't happen: {error}");
                failed = Some((revision, error));
            }
        }
    });
}
