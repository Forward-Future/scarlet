//! The assistants a host offers: finding them, their model lists and their subscription quota.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::stream::{FuturesUnordered, StreamExt};
use tokio::sync::oneshot;

use super::catalog::{describe_agents, is_quota_eligible, lacks_models, take_catalog, QuotaProbeOutcome};
use super::types::{AgentAvailability, SubscriptionQuota};
use super::{detect, providers, update, HostRuntime, HostStatus};
use crate::util::{child_env, unix_now, unix_secs_from_iso};

/// How long cached subscription quota stays fresh before a non-forced refresh re-probes.
const QUOTA_TTL: Duration = Duration::from_secs(60);

/// A run's CLI reports its limits several times a minute. A change reaches the engine and the window at most this often.
pub(super) const LIVE_QUOTA_EVERY: Duration = Duration::from_secs(5);

/// When the engine and the window last heard of a limit a run reported, and whether a word about one is on its way.
#[derive(Default)]
pub(super) struct LiveQuotaBeat {
    last: Option<Instant>,
    scheduled: bool,
}

/// The same limits, whenever they were read.
fn same_quota(old: Option<&SubscriptionQuota>, new: &SubscriptionQuota) -> bool {
    old.is_some_and(|old| SubscriptionQuota { fetched_at: String::new(), ..old.clone() } == SubscriptionQuota { fetched_at: String::new(), ..new.clone() })
}

/// True when any bucket carries a valid reset timestamp that has already passed.
pub(super) fn quota_has_expired_bucket(quota: &SubscriptionQuota, now_secs: i64) -> bool {
    quota.buckets.iter().any(|b| {
        b.resets_at
            .as_deref()
            .and_then(unix_secs_from_iso)
            .is_some_and(|secs| secs > 0 && secs <= now_secs)
    })
}

impl HostRuntime {
    /// Startup, sign-in and the picker can all request a fresh snapshot. `env` is the host's (`agent_env`): Ollama,
    /// LM Studio and OpenRouter are asked about beside the CLIs, and come after them.
    pub(super) async fn detect_agents(&self, env: &HashMap<String, String>) -> Option<String> {
        self.detect_agents_then(env, None, |_| {}).await
    }

    /// `detect_agents`, telling `detected` as soon as the CLIs and the other providers have answered, while the CLIs'
    /// model lists are still being read. At launch the host registers then, and the lists follow (`detect_at_launch`).
    pub(super) async fn detect_agents_then(
        &self,
        env: &HashMap<String, String>,
        detected: Option<oneshot::Sender<()>>,
        check_fresh: impl FnOnce(&[AgentAvailability]) + Send,
    ) -> Option<String> {
        let _detecting = self.detecting.lock().await;
        let cli_env = providers::cli_env(env);
        let (clis_found, clis_heard) = oneshot::channel::<()>();
        let (extra_found, extra_heard) = oneshot::channel::<()>();
        let clis = async {
            let mut found = detect::detect(&cli_env, &self.paths.home, &self.models).await;
            detect::resolve_interrupted_claude(&mut found, &cli_env, &self.agents.read().await);
            let _ = clis_found.send(());
            self.mcp.load_catalogs(&mut found, &cli_env, &self.paths.custom_claude_models(), &self.paths.custom_gemini_models()).await;
            found
        };
        let extra = async {
            let extra = providers::detect(env, &self.models).await;
            let _ = extra_found.send(());
            extra
        };
        let tell = async {
            if let Some(detected) = detected {
                let _ = tokio::join!(clis_heard, extra_heard);
                let _ = detected.send(());
            }
        };
        let (mut found, extra, ()) = tokio::join!(clis, extra, tell);
        let claude = found.iter().any(|a| a.id == "claude" && a.installed);
        found.extend(providers::through_claude(extra, claude));
        // A previous login can keep working through an outage, but cannot prove a new sign-in.
        check_fresh(&found);
        log::info!("assistants: {}", describe_agents(&found));
        let mut agents = self.agents.write().await;
        let mut failed = Vec::new();
        for agent in found.iter_mut() {
            // The update offered for this version stands until the next lookup (`check_updates`).
            if let Some(old) = agents.iter().find(|a| a.id == agent.id && a.version == agent.version) {
                agent.latest_version = old.latest_version.clone();
            }
            // A timed-out sign-in check during a later refresh preserves a previously confirmed login.
            if agent.installed && agent.logged_in.is_none() {
                if let Some(old) = agents.iter().find(|a| a.id == agent.id && a.logged_in == Some(true)) {
                    agent.logged_in = old.logged_in;
                    if agent.auth.is_none() {
                        agent.auth = old.auth.clone();
                    }
                } else if agent.id == "claude" {
                    agent.logged_in = Some(false);
                }
            }
            if is_quota_eligible(agent) {
                if let Some(old) = agents.iter().find(|a| a.id == agent.id) {
                    agent.quota = old.quota.clone();
                    if agent.plan.is_none() {
                        agent.plan = old.plan.clone();
                    }
                }
            } else {
                agent.quota = None;
            }
            if lacks_models(agent) {
                // A successful empty list replaces the old one. A failed probe keeps the last catalog the editor could use.
                if let Some(old) = agents.iter().find(|a| a.id == agent.id && a.models.is_some()) {
                    take_catalog(agent, old.model.clone(), old.model_options.clone(), old.models.clone(), old.model_labels.clone());
                }
                failed.push(providers::label(&agent.id).to_string());
            }
        }
        let error = (!failed.is_empty()).then(|| format!("Couldn't refresh models for {}. Try again.", failed.join(", ")));
        *agents = found;
        error
    }

    /// Whether this provider's cached quota is within `QUOTA_TTL` and none of its reset windows have elapsed.
    fn is_agent_quota_fresh(&self, agent: &AgentAvailability, now_secs: i64) -> bool {
        let fresh_at = self.last_quota_at.lock().unwrap().get(&agent.id).is_some_and(|at| at.elapsed() < QUOTA_TTL);
        if !fresh_at {
            return false;
        }
        match agent.quota.as_ref() {
            Some(quota) => !quota_has_expired_bucket(quota, now_secs),
            None => true,
        }
    }

    /// Probe subscription quota for eligible providers (cached per provider for 60 s unless `force` is true or a bucket
    /// reset has elapsed). Each provider publishes its update as soon as its own probe finishes instead of waiting on
    /// slower CLIs, and failed probes do not mark the provider fresh.
    pub(super) async fn refresh_quota(&self, force: bool, only: Option<&[&str]>) -> HostStatus {
        let _refreshing = self.quota_refreshing.lock().await;
        if self.cancel.is_cancelled() {
            return self.full_status().await;
        }
        let mut stripped = false;
        let current = {
            let mut agents = self.agents.write().await;
            let mut times = self.last_quota_at.lock().unwrap();
            for agent in agents.iter_mut() {
                if !is_quota_eligible(agent) {
                    times.remove(&agent.id);
                    if agent.quota.take().is_some() {
                        stripped = true;
                    }
                }
            }
            agents.clone()
        };
        if stripped {
            self.heartbeat().await;
            self.emit_status();
        }
        let now_secs = unix_now().as_secs() as i64;
        let targets: Vec<AgentAvailability> = current
            .iter()
            .filter(|a| {
                is_quota_eligible(a)
                    && only.is_none_or(|ids| ids.contains(&a.id.as_str()))
                    && (force || !self.is_agent_quota_fresh(a, now_secs))
            })
            .cloned()
            .collect();
        if targets.is_empty() {
            return self.full_status().await;
        }
        let env = child_env(&self.paths.home);
        let mut probes: FuturesUnordered<_> = targets
            .into_iter()
            .map(|agent| {
                let env = &env;
                async move {
                    let had_quota = agent.quota.is_some();
                    let id = agent.id.clone();
                    let outcome = self.mcp.load_quota(&agent, env).await;
                    (id, had_quota, outcome)
                }
            })
            .collect();
        while let Some((id, had_quota, outcome)) = probes.next().await {
            if self.cancel.is_cancelled() {
                break;
            }
            match outcome {
                QuotaProbeOutcome::Quota(quota) => {
                    let mut updated = false;
                    {
                        let mut agents = self.agents.write().await;
                        if let Some(agent) = agents.iter_mut().find(|a| a.id == id && is_quota_eligible(a)) {
                            if agent.plan.is_none() {
                                agent.plan = quota.plan.clone();
                            }
                            agent.quota = Some(quota);
                            updated = true;
                        }
                    }
                    if updated {
                        self.last_quota_at.lock().unwrap().insert(id, Instant::now());
                        self.heartbeat().await;
                        self.emit_status();
                    }
                }
                QuotaProbeOutcome::Empty => {
                    if !had_quota {
                        self.last_quota_at.lock().unwrap().insert(id, Instant::now());
                    }
                }
                QuotaProbeOutcome::Failed => {}
            }
        }
        self.full_status().await
    }

    /// Look up the newest version of each installed CLI and offer the ones Scarlet can update (`update::offers`).
    pub(super) async fn check_updates(&self) {
        self.check_updates_inner(false).await;
    }

    /// Look up the newest version of each installed CLI immediately (bypassing the 6-hour cache) after a refresh.
    pub(super) async fn check_updates_fresh(&self) {
        self.check_updates_inner(true).await;
    }

    async fn check_updates_inner(&self, force: bool) {
        let current = self.agents.read().await.clone();
        let env = child_env(&self.paths.home);
        let offers = if force { update::offers_fresh(&current, &env).await } else { update::offers(&current, &env).await };
        if self.cancel.is_cancelled() {
            return;
        }
        let mut changed = false;
        {
            let mut agents = self.agents.write().await;
            for agent in agents.iter_mut() {
                // An assistant detected again meanwhile at another version waits for the next lookup.
                let Some((_, offer)) = offers.iter().find(|(id, _)| *id == agent.id) else { continue };
                let was = current.iter().find(|a| a.id == agent.id).and_then(|a| a.version.clone());
                if agent.version == was && agent.latest_version != *offer {
                    agent.latest_version = offer.clone();
                    changed = true;
                }
            }
        }
        if changed {
            self.emit_status();
        }
    }

    /// Look for newer CLIs at start and every few hours while Scarlet stays open.
    pub(super) async fn update_check_loop(self: Arc<Self>) {
        loop {
            self.check_updates().await;
            tokio::select! {
                _ = self.cancel.cancelled() => return,
                _ = tokio::time::sleep(update::CHECK_EVERY) => {}
            }
        }
    }

    /// Apply a live quota update streamed during an active run (e.g. Codex `account/rateLimits/updated`).
    pub(super) fn apply_live_quota(self: &Arc<Self>, agent_id: &str, quota: SubscriptionQuota) {
        let me = self.clone();
        let id = agent_id.to_string();
        tauri::async_runtime::spawn(async move {
            me.take_live_quota(&id, quota, LIVE_QUOTA_EVERY).await;
        });
    }

    /// Keep the limits a run reported. The same limits read again are kept without a word: the next regular heartbeat
    /// carries the time they were read. A change reaches the engine and the window at once, unless they heard of
    /// one less than `every` ago: then once that time is up, with the latest limits.
    pub(super) async fn take_live_quota(&self, id: &str, quota: SubscriptionQuota, every: Duration) {
        if self.cancel.is_cancelled() {
            return;
        }
        {
            let mut agents = self.agents.write().await;
            let Some(agent) = agents.iter_mut().find(|a| a.id == id && is_quota_eligible(a)) else {
                return;
            };
            let unchanged = same_quota(agent.quota.as_ref(), &quota) && (agent.plan.is_some() || quota.plan.is_none());
            if agent.plan.is_none() {
                agent.plan = quota.plan.clone();
            }
            agent.quota = Some(quota);
            self.last_quota_at.lock().unwrap().insert(id.to_string(), Instant::now());
            if unchanged {
                return;
            }
        }
        let wait = {
            let mut beat = self.live_quota.lock().unwrap();
            if beat.scheduled {
                // A word is already on its way, and it takes the limits as they are then.
                return;
            }
            beat.scheduled = true;
            beat.last.map_or(Duration::ZERO, |at| every.saturating_sub(at.elapsed()))
        };
        if !wait.is_zero() {
            tokio::select! {
                _ = self.cancel.cancelled() => {}
                _ = tokio::time::sleep(wait) => {}
            }
        }
        {
            let mut beat = self.live_quota.lock().unwrap();
            beat.scheduled = false;
            beat.last = Some(Instant::now());
        }
        if self.cancel.is_cancelled() {
            return;
        }
        self.heartbeat().await;
        self.emit_status();
    }

    /// Detect the assistants at launch, in the background. The receiver hears as soon as the CLIs and the other
    /// providers have answered, so the host can register while the CLIs' model lists are read. Until those are in,
    /// the host offers nothing, to the engine or the window: an assistant without its list would look as if its list
    /// couldn't be read, and a task for a model nobody could check would be taken. Once they are in, the engine (when
    /// the host has registered) and the window are told, and the claim loop is woken.
    pub(super) fn detect_at_launch(self: Arc<Self>, env: HashMap<String, String>) -> (oneshot::Receiver<()>, tauri::async_runtime::JoinHandle<()>) {
        let (detected, heard) = oneshot::channel();
        let handle = tauri::async_runtime::spawn(async move {
            let started = Instant::now();
            let _ = self.detect_agents_then(&env, Some(detected), |_| {}).await;
            if self.cancel.is_cancelled() {
                return;
            }
            log::info!("assistants ready to take work {} ms after the host started", started.elapsed().as_millis());
            // Not registered yet: the registration carries them.
            self.heartbeat().await;
            self.wake.notify_one();
            self.emit_status();
            tauri::async_runtime::spawn(self.clone().update_check_loop());
        });
        (heard, handle)
    }

    /// Ask again for the model list of each assistant that has none. True while one is still without.
    pub(super) async fn load_missing_catalogs(&self) -> bool {
        let mut asked: Vec<AgentAvailability> = self.agents.read().await.iter().filter(|a| lacks_models(a)).cloned().collect();
        if asked.is_empty() {
            return false;
        }
        let before = asked.clone();
        self.mcp.load_catalogs(&mut asked, &child_env(&self.paths.home), &self.paths.custom_claude_models(), &self.paths.custom_gemini_models()).await;
        let (read, resolved_signed_out, left, assistants) = {
            let mut agents = self.agents.write().await;
            let mut read = false;
            let mut resolved_signed_out = false;
            for (probed, found) in before.iter().zip(asked) {
                if found.models.is_some() {
                    // A refresh or a sign-in that finished meanwhile has the newer answer. Only an assistant still
                    // without a list takes this one.
                    let Some(agent) = agents.iter_mut().find(|a| a.id == found.id && lacks_models(a)) else { continue };
                    if agent.logged_in.is_none() && found.logged_in.is_some() {
                        agent.logged_in = found.logged_in;
                        if agent.auth.is_none() {
                            agent.auth = found.auth;
                        }
                    }
                    if agent.plan.is_none() && found.plan.is_some() {
                        agent.plan = found.plan;
                    }
                    take_catalog(agent, found.model, found.model_options, found.models, found.model_labels);
                    read = true;
                } else if found.logged_in == Some(false) {
                    // A rejection also supersedes a positive models probe, unless the account
                    // has changed during the retry (for example, a new sign-in just finished).
                    let Some(agent) = agents.iter_mut().find(|a| *a == probed) else { continue };
                    agent.logged_in = Some(false);
                    agent.auth = None;
                    agent.quota = None;
                    resolved_signed_out = true;
                }
            }
            (read, resolved_signed_out, agents.iter().any(lacks_models), describe_agents(&agents))
        };
        // A host that has stopped tells nobody: its engine may be gone, and the window shows the host after it.
        if (read || resolved_signed_out) && !self.cancel.is_cancelled() {
            if read {
                log::info!("model list read on a later try; assistants: {assistants}");
            } else {
                log::info!("assistant status read on a later try; assistants: {assistants}");
            }
            self.heartbeat().await;
            self.wake.notify_one();
            self.emit_status();
        }
        left
    }

    /// A model list that could not be read at launch is asked for again after each of `waits`. With none, the
    /// picker offers no model for the assistant, and nothing can be sent to it until Refresh models or a restart.
    /// Ends once no assistant is without a list, or when the host stops.
    pub(super) async fn catalog_loop(self: Arc<Self>, waits: &'static [Duration]) {
        for wait in waits {
            tokio::select! {
                _ = self.cancel.cancelled() => return,
                _ = tokio::time::sleep(*wait) => {}
            }
            if !self.load_missing_catalogs().await {
                return;
            }
        }
    }
}
