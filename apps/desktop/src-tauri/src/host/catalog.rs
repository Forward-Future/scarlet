//! MCP stdio launcher and CLI model-catalog discovery/merging.

use std::collections::{BTreeMap, HashMap};
use std::time::Duration;

use serde_json::Value;

use super::detect;
use super::spawn;
use super::types::{AgentAvailability, McpSpec, SubscriptionQuota, CLI_AGENTS};
use crate::engine::EngineLaunch;

/// Subscriptions only: omit quota when a provider is signed in via API key or not signed in.
pub(super) fn is_quota_eligible(agent: &AgentAvailability) -> bool {
    CLI_AGENTS.contains(&agent.id.as_str()) && agent.id != "opencode"
        && agent.installed
        && agent.logged_in != Some(false)
        && agent.auth.as_deref() != Some("api_key")
}

/// How long the host waits before each new try at a model list it could not read at launch: 30 seconds after the
/// launch's lists are in, then 1, 2 and 5 minutes on.
pub(super) const CATALOG_RETRY_WAITS: [Duration; 4] = [
    Duration::from_secs(30),
    Duration::from_secs(60),
    Duration::from_secs(120),
    Duration::from_secs(300),
];

/// Outcome of a single provider's subscription-quota probe.
pub(super) enum QuotaProbeOutcome {
    Quota(SubscriptionQuota),
    /// The probe exited cleanly and reported no metered quota (e.g. a plan without quota reporting).
    Empty,
    /// The CLI was missing, exited non-zero, timed out, or printed unreadable JSON.
    Failed,
}

/// How to launch the Scarlet MCP stdio server: `<program> <prefix…> mcp --server … --project …`.
#[derive(Debug, Clone)]
pub struct McpLauncher {
    pub program: String,
    pub prefix_args: Vec<String>,
}

impl McpLauncher {
    pub fn from_engine(l: &EngineLaunch) -> Self {
        McpLauncher { program: l.program.clone(), prefix_args: l.prefix_args.clone() }
    }

    pub fn describe(&self) -> String {
        let mut p = vec![self.program.clone()];
        p.extend(self.prefix_args.iter().cloned());
        p.push("mcp".into());
        p.join(" ")
    }

    /// Use the same provider catalog protocol as a standalone Scarlet agent host.
    /// Unlisted entries can share the default tuning controls, but their input types are unknown.
    pub(super) async fn load_catalogs(&self, agents: &mut [AgentAvailability], env: &HashMap<String, String>, extra_claude: &[String], extra_gemini: &[String]) {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Catalog {
            models: Vec<String>,
            model: Option<String>,
            #[serde(default)]
            plan: Option<String>,
            model_labels: BTreeMap<String, String>,
            model_options: BTreeMap<String, Value>,
        }

        enum CatalogProbe {
            Loaded(String, Catalog),
            AuthRequired(String),
        }

        // Claude lists model aliases even when signed out. They cannot confirm an interrupted status check. Gemini lists
        // its models for a key too: with one there, they cannot say which sign-in a check that got no turn would have found.
        let unconfirmed = |id: &str| id == "claude" || (id == "gemini" && detect::has_api_key(id, env));
        let probes = agents.iter().filter(|a| a.installed && a.logged_in != Some(false) && (a.logged_in.is_some() || !unconfirmed(&a.id))).map(|a| async move {
            // The copy a run starts, so the models listed are the ones it has.
            let Ok(file) = spawn::resolve_cli(detect::cli_binary(&a.id), env) else {
                log::warn!("[host] model-catalog provider={} reason=cli_unavailable", a.id);
                return None;
            };
            let mut args = self.prefix_args.clone();
            args.extend(["model-catalog".into(), a.id.clone(), file]);
            // Each of the editor's own Claude models has its own default effort, which only Claude Code can say.
            if a.id == "claude" { args.extend(extra_claude.iter().filter(|m| !m.is_empty()).cloned()); }
            let probe_env = detect::runner_env(&a.id, std::slice::from_ref(a), env);
            let _gate = if a.id == "gemini" {
                let turn = super::runner_gemini::gemini_auth_turn().await;
                if turn.is_none() {
                    log::warn!("[host] model-catalog provider=gemini reason=timed_out (another Gemini run is still starting)");
                    return None;
                }
                turn
            } else {
                None
            };
            let result = spawn::exec_capture(&self.program, &args, &probe_env, Duration::from_secs(12)).await;
            drop(_gate);
            if result.code != Some(0) {
                let prefix = format!("[models] {}: ", a.id);
                let detail_prefix = format!("[models] {} detail: ", a.id);
                let reason = result.stderr.lines().filter_map(|line| line.strip_prefix(&prefix))
                    .find(|reason| matches!(*reason, "initialize_failed" | "request_failed" | "auth_required" | "invalid_response" | "repeated_cursor" |
                        "timed_out" | "process_failed" | "incomplete_response"))
                    .unwrap_or(if result.stderr.trim() == "timed out" { "timed_out" } else { "process_failed" });
                let detail = result.stderr.lines().find_map(|line| line.strip_prefix(&detail_prefix)).map(str::trim).filter(|s| !s.is_empty());
                if let Some(detail) = detail {
                    log::warn!("[host] model-catalog provider={} reason={reason} ({detail})", a.id);
                } else {
                    log::warn!("[host] model-catalog provider={} reason={reason}", a.id);
                }
                if reason == "auth_required" {
                    return Some(CatalogProbe::AuthRequired(a.id.clone()));
                }
                return None;
            }
            let catalog = serde_json::from_str::<Catalog>(&result.stdout)
                .map_err(|_| log::warn!("[host] model-catalog provider={} reason=invalid_response", a.id)).ok()?;
            Some(CatalogProbe::Loaded(a.id.clone(), catalog))
        });
        for probe in futures_util::future::join_all(probes).await.into_iter().flatten() {
            match probe {
                CatalogProbe::AuthRequired(id) => {
                    // Gemini's session explicitly refused authentication. The catalog probe
                    // distinguishes that from network failures and supersedes the CLI's model list.
                    if let Some(a) = agents.iter_mut().find(|a| a.id == id && (id == "gemini" || a.logged_in.is_none())) {
                        a.logged_in = Some(false);
                        a.auth = None;
                        a.quota = None;
                    }
                }
                CatalogProbe::Loaded(id, mut catalog) => {
                    let extras = match id.as_str() {
                        "claude" => extra_claude,
                        "gemini" => extra_gemini,
                        _ => &[],
                    };
                    let mut default_opts = catalog
                        .model_options
                        .get("")
                        .or_else(|| catalog.model.as_ref().and_then(|m| catalog.model_options.get(m)))
                        .cloned();
                    if let Some(Value::Object(options)) = &mut default_opts {
                        options.remove("inputModalities");
                        options.remove("resolvedModel");
                    }
                    for m in extras.iter().filter(|m| !m.is_empty()) {
                        if catalog.models.contains(m) { continue; }
                        catalog.models.push(m.clone());
                        catalog.model_labels.entry(m.clone()).or_insert_with(|| m.clone());
                        if let Some(ref o) = default_opts { catalog.model_options.entry(m.clone()).or_insert_with(|| o.clone()); }
                    }
                    if let Some(a) = agents.iter_mut().find(|a| a.id == id) {
                        if a.logged_in.is_none() {
                            a.logged_in = Some(true);
                            if a.auth.is_none() && id != "opencode" {
                                a.auth = Some(detect::SUBSCRIPTION.into());
                            }
                        }
                        if a.plan.is_none() {
                            a.plan = catalog.plan;
                        }
                        take_catalog(a, catalog.model, catalog.model_options, Some(catalog.models), catalog.model_labels);
                    }
                }
            }
        }
    }

    /// Query zero-token subscription quota for one eligible provider via the engine CLI.
    pub(super) async fn load_quota(&self, agent: &AgentAvailability, env: &HashMap<String, String>) -> QuotaProbeOutcome {
        if !is_quota_eligible(agent) {
            return QuotaProbeOutcome::Empty;
        }
        let Ok(file) = spawn::resolve_cli(detect::cli_binary(&agent.id), env) else {
            return QuotaProbeOutcome::Failed;
        };
        let mut args = self.prefix_args.clone();
        args.extend(["subscription-quota".into(), agent.id.clone(), file]);
        let probe_env = detect::runner_env(&agent.id, std::slice::from_ref(agent), env);
        let _gate = if agent.id == "gemini" {
            let turn = super::runner_gemini::gemini_auth_turn().await;
            if turn.is_none() {
                log::debug!("[host] subscription-quota provider=gemini (another Gemini run is still starting)");
                return QuotaProbeOutcome::Failed;
            }
            turn
        } else {
            None
        };
        let result = spawn::exec_capture(&self.program, &args, &probe_env, Duration::from_secs(18)).await;
        drop(_gate);
        if result.code != Some(0) {
            let detail = result.stderr.trim();
            if detail.is_empty() {
                log::debug!("[host] subscription-quota provider={} code={:?}", agent.id, result.code);
            } else {
                log::debug!("[host] subscription-quota provider={} code={:?} ({detail})", agent.id, result.code);
            }
            return QuotaProbeOutcome::Failed;
        }
        let trimmed = result.stdout.trim();
        if trimmed.is_empty() || trimmed == "null" {
            let detail = result.stderr.trim();
            if !detail.is_empty() {
                log::debug!("[host] subscription-quota provider={} empty ({detail})", agent.id);
                // The probe itself logged a failure (timeout, bad exit, or unreadable CLI output) before printing null.
                return QuotaProbeOutcome::Failed;
            }
            return QuotaProbeOutcome::Empty;
        }
        match serde_json::from_str::<SubscriptionQuota>(trimmed) {
            Ok(quota) => QuotaProbeOutcome::Quota(quota),
            Err(_) => QuotaProbeOutcome::Failed,
        }
    }

    /// Build the per-task MCP spec written into the CLI's MCP config.
    #[allow(clippy::too_many_arguments)]
    pub fn spec(&self, server: &str, token: &str, project_id: &str, task_id: Option<&str>, agent: &str, model: Option<&str>, work_dir: &str) -> McpSpec {
        let mut args = self.prefix_args.clone();
        args.push("mcp".into());
        let mut env = BTreeMap::new();
        env.insert("SCARLET_SERVER".into(), server.to_string());
        env.insert("SCARLET_TOKEN".into(), token.to_string());
        env.insert("SCARLET_PROJECT".into(), project_id.to_string());
        if let Some(t) = task_id {
            env.insert("SCARLET_TASK".into(), t.to_string());
        }
        env.insert("SCARLET_AGENT".into(), agent.to_string());
        if let Some(m) = model.filter(|m| !m.is_empty()) {
            env.insert("SCARLET_MODEL".into(), m.to_string());
        }
        env.insert("SCARLET_WORKDIR".into(), work_dir.to_string());
        McpSpec { command: self.program.clone(), args, env, says_ready: true }
    }
}

/// Give an assistant the model list read for it. A model it already has, from the settings, stays its default.
pub(super) fn take_catalog(agent: &mut AgentAvailability, model: Option<String>, options: BTreeMap<String, Value>, models: Option<Vec<String>>, labels: BTreeMap<String, String>) {
    if agent.model.is_none() { agent.model = model; }
    agent.model_options = options;
    agent.models = models;
    agent.model_labels = labels;
}

/// An assistant that could run a task and has no model list: the picker offers no model for it, so nothing can be
/// sent to it.
pub(super) fn lacks_models(agent: &AgentAvailability) -> bool {
    agent.installed && agent.logged_in != Some(false) && agent.models.is_none()
}

/// What detection found, on one log line: "claude 2.1.3 (signed in, subscription, 4 models); codex not installed".
pub(super) fn describe_agents(agents: &[AgentAvailability]) -> String {
    let one = |a: &AgentAvailability| {
        if !a.installed {
            return format!("{} not installed", a.id);
        }
        let version = a.version.as_deref().map(|v| format!(" {v}")).unwrap_or_default();
        let signed = match a.logged_in {
            Some(false) => "signed out",
            Some(true) => "signed in",
            None => "status unknown",
        };
        let auth = a.auth.as_deref().map(|auth| format!(", {auth}")).unwrap_or_default();
        let models = a.models.as_ref().map(|m| format!(", {} models", m.len())).unwrap_or_else(|| ", no model list".into());
        format!("{}{version} ({signed}{auth}{models})", a.id)
    };
    agents.iter().map(one).collect::<Vec<_>>().join("; ")
}
