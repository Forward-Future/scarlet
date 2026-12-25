//! Updating this computer from another of the editor's (Settings › Connections links them), as T3 Code does.
//!
//! Every few seconds the desktop app tells its engine how its own update stands: the version running and the one that
//! installs on restart (`PUT /devices/app-update`), along with the local update status of Claude Code, Codex and
//! Gemini once the host has detected them. The engine answers with a restart or provider CLI update one of the
//! editor's other same-account computers asked for. A Scarlet restart runs as if Restart to update were pressed here,
//! without the question about work under way: nobody may be here to answer it, and that work carries on once Scarlet
//! reopens. Copies without an updater report only their version. An Ubuntu release can't restart remotely since
//! installing there asks for a password.

use std::collections::HashMap;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Deserialize;
use serde_json::{json, Map, Value};
use tauri::{AppHandle, Manager};

use crate::engine::EngineManager;
use crate::host::api::Api;
use crate::host::manager::{HostManager, ProviderUpdateOutcome};
use crate::host::types::AgentAvailability;
use crate::updates::Source;

/// How often the engine is told. Another computer's restart or provider update waits at most this long to start.
const POLL: Duration = Duration::from_secs(5);
const PROVIDERS: [&str; 3] = ["claude", "codex", "gemini"];
const PROVIDER_RESULT_TTL: Duration = Duration::from_secs(5 * 60);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProviderUpdateAsk {
    id: String,
    provider: String,
    target_version: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Reply {
    check: Option<String>,
    restart: Option<String>,
    expires_at: Option<u64>,
    #[serde(default)]
    provider_updates: Vec<ProviderUpdateAsk>,
}

struct ProviderDone {
    id: String,
    outcome: &'static str,
    version: Option<String>,
    error: Option<String>,
    at: Instant,
}

enum ProviderEvent {
    Done { provider: String, done: ProviderDone },
}

fn truncate_utf16(value: &str, max_units: usize) -> String {
    let mut out = String::new();
    let mut units = 0;
    for ch in value.chars() {
        let len = ch.len_utf16();
        if units + len > max_units {
            break;
        }
        out.push(ch);
        units += len;
    }
    out
}

fn valid_version(value: Option<&str>) -> Option<&str> {
    value.filter(|v| !v.is_empty() && v.encode_utf16().count() <= 64)
}

fn build_provider_report(
    agents: &[AgentAvailability],
    updatable: &HashMap<&'static str, bool>,
    is_updating: impl Fn(&str) -> bool,
    in_flight: &HashMap<String, String>,
    finished: &HashMap<String, ProviderDone>,
) -> Option<Value> {
    if agents.is_empty() {
        return None;
    }
    let mut map = Map::new();
    for &id in &PROVIDERS {
        let agent = agents.iter().find(|a| a.id == id);
        let installed = agent.is_some_and(|a| a.installed);
        let can_update = installed && updatable.get(id).copied().unwrap_or(false);
        let active_id = in_flight.get(id);
        let done = finished.get(id);
        let updating = active_id.is_some() || is_updating(id);
        let mut entry = Map::new();
        entry.insert("installed".into(), json!(installed));
        entry.insert("updatable".into(), json!(can_update));
        if let Some(version) = valid_version(agent.and_then(|a| a.version.as_deref()).or_else(|| done.and_then(|d| d.version.as_deref()))) {
            entry.insert("version".into(), json!(version));
        }
        if !updating {
            if let Some(latest) = valid_version(agent.and_then(|a| a.latest_version.as_deref())) {
                entry.insert("latestVersion".into(), json!(latest));
            }
        }
        if updating {
            entry.insert("updating".into(), json!(true));
        }
        if let Some(request_id) = active_id {
            entry.insert("requestId".into(), json!(request_id));
        } else if let Some(done) = done {
            entry.insert("requestId".into(), json!(done.id));
            entry.insert("outcome".into(), json!(done.outcome));
            if let Some(error) = done.error.as_deref().filter(|e| !e.is_empty()) {
                entry.insert("error".into(), json!(truncate_utf16(error, 500)));
            }
        }
        map.insert(id.into(), Value::Object(entry));
    }
    Some(Value::Object(map))
}

/// Why this copy can't restart into its update by itself, when it can't.
fn blocked(source: Source) -> Option<&'static str> {
    (source == Source::Release && cfg!(target_os = "linux"))
        .then_some("Ubuntu asks for your password there to install it. Restart Scarlet on that computer to update it.")
}

/// Why a restart asked from another computer has to wait: Claude Code, Codex or Gemini is being updated here. npm takes
/// the old copy away before it downloads the new one, so a restart in between would leave this computer without it.
fn cli_update_under_way(updating: impl Fn(&str) -> bool) -> Option<String> {
    let id = PROVIDERS.into_iter().find(|id| updating(id))?;
    Some(format!("That computer is updating {}. Try again when it’s done.", crate::host::providers::label(id)))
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

pub fn start(app: AppHandle, engine: std::sync::Arc<EngineManager>, host: std::sync::Arc<HostManager>) {
    if crate::is_demo(&app) { return; }
    let source = app.try_state::<Source>().map(|source| *source);
    tauri::async_runtime::spawn(async move {
        let version = source.map(installed_version).unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_owned());
        let mut api: Option<(String, String, Api)> = None;
        // Why the last restart asked from elsewhere didn't install, and which update it was about.
        let mut failed: Option<(String, String)> = None;
        // A slow network check must not interrupt the periodic reports or restart requests.
        let (results, mut replies) = tokio::sync::mpsc::channel(1);
        let mut checked: Option<Value> = None;
        let (provider_tx, mut provider_rx) = tokio::sync::mpsc::unbounded_channel::<ProviderEvent>();
        let mut updatable_cache: HashMap<&'static str, (bool, Option<String>, bool)> = HashMap::new();
        let mut in_flight: HashMap<String, String> = HashMap::new();
        let mut finished: HashMap<String, ProviderDone> = HashMap::new();
        let mut seen_ids: HashMap<String, Instant> = HashMap::new();
        let mut immediate = false;
        let record_done = |event: ProviderEvent, in_flight: &mut HashMap<String, String>, finished: &mut HashMap<String, ProviderDone>| {
            let ProviderEvent::Done { provider, done } = event;
            if in_flight.get(&provider) == Some(&done.id) {
                in_flight.remove(&provider);
            }
            finished.insert(provider, done);
        };
        loop {
            let wait = if immediate { Duration::ZERO } else { POLL };
            immediate = false;
            tokio::select! {
                _ = tokio::time::sleep(wait) => {},
                result = replies.recv() => checked = result,
                Some(event) = provider_rx.recv() => record_done(event, &mut in_flight, &mut finished),
            }
            while let Ok(event) = provider_rx.try_recv() {
                record_done(event, &mut in_flight, &mut finished);
            }
            finished.retain(|_, done| done.at.elapsed() < PROVIDER_RESULT_TTL);
            seen_ids.retain(|_, at| at.elapsed() < PROVIDER_RESULT_TTL);
            let status = engine.status();
            let (Some(url), Some(token)) = (status.url.as_deref(), status.token.as_deref()) else { continue };
            if status.state != "ready" {
                continue;
            }
            if !api.as_ref().is_some_and(|(u, t, _)| u == url && t == token) {
                api = Some((url.to_string(), token.to_string(), Api::new(url, token)));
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
            let host_status = host.status().await;
            let mut updatable = HashMap::new();
            for &id in &PROVIDERS {
                let agent = host_status.agents.iter().find(|a| a.id == id);
                let installed = agent.is_some_and(|a| a.installed);
                let ver = agent.and_then(|a| a.version.clone());
                let can_update = if !installed {
                    false
                } else if agent.is_some_and(|a| a.latest_version.is_some()) {
                    true
                } else if let Some((cached_inst, cached_ver, cached_ok)) = updatable_cache.get(id) {
                    if *cached_inst == installed && *cached_ver == ver {
                        *cached_ok
                    } else {
                        let home = host.home().to_path_buf();
                        let ok = tokio::task::spawn_blocking(move || crate::host::update::is_updatable(id, &home)).await.unwrap_or(false);
                        updatable_cache.insert(id, (installed, ver, ok));
                        ok
                    }
                } else {
                    let home = host.home().to_path_buf();
                    let ok = tokio::task::spawn_blocking(move || crate::host::update::is_updatable(id, &home)).await.unwrap_or(false);
                    updatable_cache.insert(id, (installed, ver, ok));
                    ok
                };
                updatable.insert(id, can_update);
            }
            let mut report = json!({ "version": version, "release": source != Some(Source::Local) });
            if source == Some(Source::Local) { report["appVersion"] = json!(env!("CARGO_PKG_VERSION")); }
            if let Some(result) = &checked { report["checked"] = result.clone(); }
            if let Some(ready) = &ready { report["ready"] = json!(ready); }
            if let Some(building) = building { report["building"] = json!(building); }
            if let Some(reason) = source.and_then(blocked) { report["blocked"] = json!(reason); }
            if let Some((_, error)) = &failed { report["error"] = json!(error); }
            if let Some(providers) = build_provider_report(&host_status.agents, &updatable, |id| host.is_updating(id), &in_flight, &finished) {
                report["providers"] = providers;
            }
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
            for ask in reply.provider_updates {
                if !PROVIDERS.contains(&ask.provider.as_str()) { continue; }
                if seen_ids.contains_key(&ask.id) || in_flight.contains_key(&ask.provider) { continue; }
                seen_ids.insert(ask.id.clone(), Instant::now());
                in_flight.insert(ask.provider.clone(), ask.id.clone());
                finished.remove(&ask.provider);
                immediate = true;
                log::info!("[update] another of your computers asked this one to update {}", ask.provider);
                let host = host.clone();
                let tx = provider_tx.clone();
                tauri::async_runtime::spawn(async move {
                    let (outcome, version, error) = match host.update_agent_remote(&ask.provider, ask.target_version.as_deref()).await {
                        ProviderUpdateOutcome::Updated(v) => ("updated", v, None),
                        ProviderUpdateOutcome::Current(v) => ("current", v, None),
                        ProviderUpdateOutcome::NotInstalled => ("not_installed", None, None),
                        ProviderUpdateOutcome::Failed(e) => ("failed", None, Some(e)),
                    };
                    let _ = tx.send(ProviderEvent::Done {
                        provider: ask.provider,
                        done: ProviderDone { id: ask.id, outcome, version, error, at: Instant::now() },
                    });
                });
            }
            let Some(revision) = reply.restart.filter(|asked| source.is_some() && Some(asked) == ready.as_ref()) else { continue };
            log::info!("[update] another of your computers asked this one to restart into {revision}");
            let restarted = match cli_update_under_way(|id| in_flight.contains_key(id) || host.is_updating(id)) {
                Some(reason) => Err(reason),
                None => restart_if_clean(&app, &revision, reply.expires_at.unwrap_or(0)).await,
            };
            if let Err(error) = restarted {
                log::warn!("[update] restart into {revision} asked from another computer didn't happen: {error}");
                failed = Some((revision, error));
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn agent(id: &str, installed: bool, version: Option<&str>, latest: Option<&str>) -> AgentAvailability {
        AgentAvailability {
            id: id.into(),
            installed,
            version: version.map(str::to_string),
            latest_version: latest.map(str::to_string),
            ..Default::default()
        }
    }

    #[test]
    fn omits_provider_report_before_initial_detection() {
        assert_eq!(build_provider_report(&[], &HashMap::new(), |_| false, &HashMap::new(), &HashMap::new()), None);
    }

    #[test]
    fn reports_installed_updatable_active_and_finished_providers() {
        let agents = vec![
            agent("claude", true, Some("2.0.0"), Some("2.1.0")),
            agent("codex", true, Some("0.171.0"), Some("0.174.0")),
            agent("gemini", false, None, None),
        ];
        let updatable = HashMap::from([("claude", true), ("codex", true), ("gemini", true)]);
        let in_flight = HashMap::from([("claude".into(), "11111111-1111-4111-8111-111111111111".into())]);
        let long_error = "x".repeat(600);
        let finished = HashMap::from([("codex".into(), ProviderDone {
            id: "22222222-2222-4222-8222-222222222222".into(),
            outcome: "failed",
            version: None,
            error: Some(long_error),
            at: Instant::now(),
        })]);
        let report = build_provider_report(&agents, &updatable, |_| false, &in_flight, &finished).unwrap();
        // An in-flight update omits latestVersion and exposes its requestId.
        assert_eq!(report["claude"], json!({
            "installed": true,
            "updatable": true,
            "version": "2.0.0",
            "updating": true,
            "requestId": "11111111-1111-4111-8111-111111111111",
        }));
        assert_eq!(report["codex"]["outcome"], "failed");
        assert_eq!(report["codex"]["error"].as_str().unwrap().encode_utf16().count(), 500);
        assert_eq!(report["gemini"], json!({ "installed": false, "updatable": false }));
    }

    #[test]
    fn marks_local_update_as_updating_without_request_id() {
        let agents = vec![agent("claude", true, Some("2.0.0"), Some("2.1.0"))];
        let updatable = HashMap::from([("claude", true)]);
        let report = build_provider_report(&agents, &updatable, |id| id == "claude", &HashMap::new(), &HashMap::new()).unwrap();
        assert_eq!(report["claude"]["updating"], true);
        assert!(report["claude"].get("requestId").is_none());
        assert!(report["claude"].get("latestVersion").is_none());
    }

    #[test]
    fn holds_a_restart_asked_from_another_computer_while_a_cli_updates_here() {
        assert_eq!(cli_update_under_way(|_| false), None);
        let said = |id: &'static str| cli_update_under_way(move |updating| updating == id);
        assert_eq!(said("codex").as_deref(), Some("That computer is updating Codex. Try again when it’s done."));
        assert_eq!(said("claude").as_deref(), Some("That computer is updating Claude Code. Try again when it’s done."));
        assert_eq!(said("gemini").as_deref(), Some("That computer is updating Gemini. Try again when it’s done."));
    }
}
