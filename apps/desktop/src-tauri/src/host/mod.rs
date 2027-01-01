//! The local agent host (port of apps/agent/src/host.ts) running inside the app:
//! registers with the Scarlet server, heartbeats every 30 s, listens on the
//! WebSocket for `task.updated` wake-ups, long-polls `POST /hosts/:id/claim`
//! with the idle runtimes, runs each task through the matching CLI runner,
//! streams events to `POST /tasks/:id/events` and completes the task.
//! Up to `max_parallel` tasks per runtime (claude/codex/gemini) at once, so
//! several threads progress in parallel, and side checks (area and learning
//! checks) in slots of their own (`side_check_slots`), so a request never waits
//! behind itself for its checks; a run is stopped when its CLI goes
//! silent for `stall_minutes` (10), never for being slow unless `timeout_minutes` is set;
//! running tasks are cancelled (completed as `cancelled`) on app exit.
//! The engine builds the prompt (`GET /tasks/:id/prompt`); this host only runs it.

pub mod api;
mod agents;
mod catalog;
mod codex_app_server;
pub mod detect;
pub mod install;
pub mod login;
pub mod manager;
mod process_guard;
pub mod providers;
pub mod runner;
pub mod runner_claude;
pub mod runner_codex;
pub mod runner_gemini;
mod runner_opencode;
pub mod spawn;
mod task_runner;
#[cfg(test)]
mod tests;
pub mod types;
pub mod update;
pub mod usage;
pub mod usage_steps;
mod workspace;

pub use catalog::McpLauncher;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use serde_json::{json, Value};
use tokio::sync::{Mutex, Notify, RwLock};
use tokio_util::sync::CancellationToken;

use crate::config::Paths;
use api::Api;
use catalog::CATALOG_RETRY_WAITS;
use task_runner::log_completion;
use types::{AgentAvailability, CompleteTaskRequest, Task, CLI_AGENTS, EXTRA_PROVIDERS};
use workspace::{prune_task_dirs, TASKS_DIR};

/// How often the host sends a heartbeat to the engine.
const HEARTBEAT_EVERY: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct HostStatus {
    pub host_id: Option<String>,
    pub agents: Vec<AgentAvailability>,
    pub running: Vec<String>,
    /// Per assistant, the request limit reached across projects, only when it can be raised.
    pub request_limits_reached: HashMap<String, usize>,
    pub connected: bool,
    pub name: Option<String>,
    pub error: Option<String>,
    pub mcp_command: Option<String>,
    pub configured: bool,
}

fn platform_string() -> String {
    format!("{} {} (Scarlet desktop)", std::env::consts::OS, std::env::consts::ARCH)
}

/// Completions a stopping host couldn't give the engine because the engine had gone. A crashed engine is started
/// again, and the host started for it sends them once it has registered, so a run the crash cut short carries on at
/// once. Left unsent, the engine takes the run for still under way until its worker has been silent for 90 seconds.
#[derive(Default)]
struct Undelivered {
    completions: StdMutex<Vec<(String, CompleteTaskRequest, Option<String>)>>,
    added: Notify,
}

impl Undelivered {
    fn hand_over(&self, task_id: &str, body: CompleteTaskRequest, model_run: Option<String>) {
        log::info!("task {task_id}: its completion waits for the engine to come back");
        self.completions.lock().unwrap().push((task_id.to_string(), body, model_run));
        self.added.notify_one();
    }
}

/// Sends an event to the window. A closure, so the run loop can be tested without a window.
type Emit = Arc<dyn Fn(&str, Value) + Send + Sync>;

static NEXT_RUN_SEQ: AtomicU64 = AtomicU64::new(1);
static NEXT_WARM_SEQ: AtomicU64 = AtomicU64::new(1);

struct RunningTask {
    project_id: String,
    agent: String,
    cancel: CancellationToken,
    /// For the run time in the completion log line.
    started: std::time::Instant,
    /// Monotonic claim order so overlapping attempts in the same folder do not depend on timer resolution.
    seq: u64,
    /// Set when a newer claim for the same task id replaces this attempt in `running`.
    superseded: AtomicBool,
    /// The folder it works in. Every attempt at one run shares it; warm follow-ups update it when reusing an earlier folder.
    run_dir: StdMutex<PathBuf>,
    /// A side check, counted in the side-check slots rather than the request slots.
    side_check: bool,
}

impl RunningTask {
    fn new(project_id: String, agent: String, cancel: CancellationToken, run_dir: PathBuf) -> Self {
        Self {
            project_id,
            agent,
            cancel,
            started: std::time::Instant::now(),
            seq: NEXT_RUN_SEQ.fetch_add(1, Ordering::SeqCst),
            superseded: AtomicBool::new(false),
            run_dir: StdMutex::new(run_dir),
            side_check: false,
        }
    }

    fn side_check(mut self, yes: bool) -> Self {
        self.side_check = yes;
        self
    }
}

/// A run beside a request that the request waits on: a short check, or a hand-off whose edits join the request, and a
/// skill's revision, which edits no video and waits on no request (`isSideCheck` in packages/shared/src/tasks.ts).
fn is_side_check(kind: &str) -> bool {
    matches!(kind, "learning_check" | "area_check" | "listen_check" | "image_generate" | "instruction_check" | "watch_review_check" | "layer_check" | "layout_check" | "batch_summary" | "hand_off" | "skill_edit")
}

/// Requests each assistant runs at once when desktop.json doesn't say (`maxParallel`).
pub const DEFAULT_MAX_PARALLEL: usize = 4;
/// The most requests each assistant may run at once, from Settings → Advanced → Requests at once
/// (`MAX_PARALLEL_LIMIT` in apps/agent/src/host.ts).
pub const MAX_PARALLEL_LIMIT: usize = 12;

/// Requests each assistant runs at once for a saved `maxParallel`: unset is the default, and it stays within 1 to the limit.
pub fn requests_at_once(saved: Option<usize>) -> usize {
    saved.unwrap_or(DEFAULT_MAX_PARALLEL).clamp(1, MAX_PARALLEL_LIMIT)
}

/// Side checks run at once per runtime beside `max_parallel` requests (`sideCheckSlots` in packages/shared/src/tasks.ts).
fn side_check_slots(max_parallel: usize) -> usize {
    (2 * max_parallel.max(1)).min(12)
}

type RunningTasks = Arc<StdMutex<HashMap<String, Arc<RunningTask>>>>;

fn slot_counts(runs: &HashMap<String, Arc<RunningTask>>, side_check: bool) -> HashMap<String, usize> {
    let mut counts = HashMap::new();
    for run in runs.values().filter(|run| run.side_check == side_check) {
        *counts.entry(run.agent.clone()).or_default() += 1;
    }
    counts
}

async fn heartbeat_workers(api: &Api, host_id: &str, agents: &[AgentAvailability], running: &StdMutex<HashMap<String, Arc<RunningTask>>>) -> Result<(), api::ApiError> {
    let ids: Vec<_> = running.lock().unwrap().keys().cloned().collect();
    let cancelled = api.heartbeat(host_id, agents, &ids).await?;
    let workers = running.lock().unwrap();
    for id in cancelled {
        if let Some(run) = workers.get(&id) { run.cancel.cancel(); }
    }
    Ok(())
}

pub struct HostRuntime {
    emit: Emit,
    api: Api,
    server: String,
    name: String,
    cancel: CancellationToken,
    /// The host is stopping because its engine went away, not because Scarlet quits. A run it cuts short is then a
    /// lost worker's, also when the engine is back in time to hear so from this host.
    engine_lost: AtomicBool,
    agents: RwLock<Vec<AgentAvailability>>,
    detecting: Mutex<()>,
    quota_refreshing: Mutex<()>,
    /// Requests rejected together share one subscription check. No completed result is reused.
    claude_confirmation: StdMutex<Arc<tokio::sync::OnceCell<bool>>>,
    /// When each provider's quota was last refreshed successfully (or reported live).
    last_quota_at: StdMutex<HashMap<String, std::time::Instant>>,
    /// Holds back the limits a run reports to one word to the engine every few seconds (`take_live_quota`).
    live_quota: StdMutex<agents::LiveQuotaBeat>,
    running: RunningTasks,
    host_id: StdMutex<Option<String>>,
    connected: AtomicBool,
    wake: Notify,
    subscriptions_changed: Notify,
    paths: Paths,
    /// Where Claude Code keeps its sessions (`claude_config_dir`). None: nowhere Scarlet can tell, so they are left.
    claude_dir: Option<PathBuf>,
    mcp: McpLauncher,
    models: HashMap<String, String>,
    /// Optional cap on one run. None: a working agent takes as long as it needs.
    timeout: Option<Duration>,
    /// A run whose CLI writes nothing for this long is stopped, and can be resumed.
    stall: Option<Duration>,
    /// How many requests each agent runtime may run at once. Settings changes it while runs go on (`set_max_parallel`).
    max_parallel: AtomicUsize,
    last_error: StdMutex<Option<String>>,
    /// Shared by every runtime the manager starts: one stopping hands its completions to the next.
    undelivered: Arc<Undelivered>,
    /// Delayed CLI session cleanup tasks for warm follow-up folders, keyed by folder path.
    warm_cleanups: Arc<StdMutex<HashMap<PathBuf, (u64, tokio::task::JoinHandle<()>)>>>,
}

impl HostRuntime {
    fn status(&self) -> HostStatus {
        let limit = self.max_parallel();
        let (running, request_limits_reached) = {
            let runs = self.running.lock().unwrap();
            let reached = slot_counts(&runs, false).into_iter()
                .filter(|(agent, count)| limit < MAX_PARALLEL_LIMIT && *count >= limit && !providers::is_local(agent))
                .map(|(agent, _)| (agent, limit))
                .collect();
            (runs.keys().cloned().collect(), reached)
        };
        HostStatus {
            host_id: self.host_id.lock().unwrap().clone(),
            agents: self.agents.try_read().map(|a| a.clone()).unwrap_or_default(),
            running,
            request_limits_reached,
            connected: self.connected.load(Ordering::SeqCst),
            name: Some(self.name.clone()),
            error: self.last_error.lock().unwrap().clone(),
            mcp_command: Some(self.mcp.describe()),
            configured: true,
        }
    }

    /// The status with the assistants as they are now. `status` gives none while they are being written.
    async fn full_status(&self) -> HostStatus {
        let mut s = self.status();
        s.agents = self.agents.read().await.clone();
        s
    }

    fn emit_status(&self) {
        (self.emit)("host://status", serde_json::to_value(self.status()).unwrap_or_default());
    }

    fn set_error(&self, e: Option<String>) {
        *self.last_error.lock().unwrap() = e;
        self.emit_status();
    }

    /// The engine answered. The error an earlier call left in Settings is over, whichever call that was.
    fn reached(&self) {
        let was = self.connected.swap(true, Ordering::SeqCst);
        // A call that failed at the same moment may have left its error after this one last cleared it.
        let stale = self.last_error.lock().unwrap().is_some();
        if !was || stale {
            self.set_error(None);
        }
    }

    // -- registration & heartbeat -------------------------------------------

    /// Register with the assistants as they are now. Gives the list it sent.
    async fn register(&self) -> Result<Vec<AgentAvailability>, api::ApiError> {
        let agents = self.agents.read().await.clone();
        let host = self.api.register_host(&self.name, &platform_string(), &agents).await?;
        *self.host_id.lock().unwrap() = Some(host.id.clone());
        self.connected.store(true, Ordering::SeqCst);
        log::info!(
            "host registered as {} ({}); agents: {}",
            host.id,
            self.name,
            agents.iter().filter(|a| a.installed).map(|a| a.id.as_str()).collect::<Vec<_>>().join(", ")
        );
        self.set_error(None);
        Ok(agents)
    }

    /// Register, trying again until it works. None when the host stopped first; otherwise the list it sent.
    async fn register_until_done(&self) -> Option<Vec<AgentAvailability>> {
        let mut delay = 2u64;
        loop {
            if self.cancel.is_cancelled() {
                return None;
            }
            match self.register().await {
                Ok(sent) => return Some(sent),
                Err(e) => {
                    log::warn!("host register failed: {e}");
                    self.connected.store(false, Ordering::SeqCst);
                    self.set_error(Some(format!("register failed: {e}")));
                    tokio::select! {
                        _ = self.cancel.cancelled() => return None,
                        _ = tokio::time::sleep(Duration::from_secs(delay)) => {}
                    }
                    delay = (delay * 2).min(30);
                }
            }
        }
    }

    async fn heartbeat(&self) {
        let Some(id) = self.host_id.lock().unwrap().clone() else { return };
        let agents = self.agents.read().await.clone();
        match heartbeat_workers(&self.api, &id, &agents, &self.running).await {
            Ok(()) => self.reached(),
            Err(e) => self.lost("heartbeat", &e).await,
        }
    }

    /// A call to the engine failed: say so in Settings, and register again when the engine no longer knows this host.
    async fn lost(&self, what: &str, e: &api::ApiError) {
        log::warn!("{what} failed: {e}");
        self.connected.store(false, Ordering::SeqCst);
        self.set_error(Some(format!("{what} failed: {e}")));
        // Host may have been forgotten by a restarted server: re-register.
        if e.is_status(404) {
            if let Err(e2) = self.register().await {
                log::warn!("re-register failed: {e2}");
            }
        }
    }

    /// Send the completions the host before this one couldn't, as soon as this one has registered, and those it
    /// hands over later, as its runs wind down or hit a brief engine blip. Retries with exponential backoff while
    /// completions remain pending so none deadlock waiting for another item to be added.
    async fn deliver_loop(self: Arc<Self>) {
        let mut backoff = Duration::from_secs(1);
        loop {
            if self.cancel.is_cancelled() {
                return;
            }
            let completions = std::mem::take(&mut *self.undelivered.completions.lock().unwrap());
            let mut retry = Vec::new();
            let mut any_ok = false;
            for (task_id, body, model_run) in completions {
                match self.api.for_run(model_run.as_deref()).complete_task(&task_id, &body).await {
                    Ok(ack) => {
                        any_ok = true;
                        log_completion(&task_id, &body, Some(&ack), 0);
                    }
                    // Gone again or transiently unavailable: keep trying with backoff (and carry over to the next engine).
                    Err(e) if e.status.is_none() || matches!(e.status, Some(408 | 429 | 500 | 502 | 503 | 504)) => {
                        log::warn!("complete failed for task {task_id}: {e}");
                        retry.push((task_id, body, model_run));
                    }
                    Err(e) => log::warn!("complete failed for task {task_id}: {e}"),
                }
            }
            if !retry.is_empty() {
                let mut guard = self.undelivered.completions.lock().unwrap();
                retry.extend(guard.drain(..));
                *guard = retry;
            }
            let pending = !self.undelivered.completions.lock().unwrap().is_empty();
            if any_ok || !pending {
                backoff = Duration::from_secs(1);
            }
            if pending {
                tokio::select! {
                    _ = self.cancel.cancelled() => return,
                    _ = self.undelivered.added.notified() => {}
                    _ = tokio::time::sleep(backoff) => {
                        backoff = (backoff * 2).min(Duration::from_secs(15));
                    }
                }
            } else {
                tokio::select! {
                    _ = self.cancel.cancelled() => return,
                    _ = self.undelivered.added.notified() => {}
                }
            }
        }
    }

    async fn heartbeat_loop(self: Arc<Self>, every: Duration) {
        let mut tick = tokio::time::interval(every);
        // After sleep (where Windows' monotonic clock keeps counting) or a stalled call, send one wake heartbeat
        // and resume the cadence instead of bursting every missed tick back to back.
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        tick.tick().await;
        loop {
            tokio::select! {
                _ = self.cancel.cancelled() => return,
                _ = tick.tick() => self.heartbeat().await,
            }
        }
    }

    // -- websocket wake-ups ---------------------------------------------------

    async fn ws_loop(self: Arc<Self>) {
        loop {
            if self.cancel.is_cancelled() {
                return;
            }
            match tokio_tungstenite::connect_async(self.api.ws_url()).await {
                Ok((mut ws, _)) => {
                    log::info!("host ws connected");
                    // Watch the projects claimed by this host, including claims made after connecting.
                    let mut subscribed = HashSet::<String>::new();
                    let mut refresh = true;
                    'socket: loop {
                        if refresh {
                            let active: HashSet<String> = self.running.lock().unwrap().values().map(|run| run.project_id.clone()).collect();
                            for (action, ids) in [("subscribe", active.difference(&subscribed)), ("unsubscribe", subscribed.difference(&active))] {
                                for id in ids {
                                    let message = json!({"type": action, "projectId": id}).to_string();
                                    if ws.send(tokio_tungstenite::tungstenite::Message::Text(message.into())).await.is_err() { break 'socket; }
                                }
                            }
                            subscribed = active;
                            refresh = false;
                        }
                        tokio::select! {
                            _ = self.cancel.cancelled() => { let _ = ws.close(None).await; return; }
                            _ = self.subscriptions_changed.notified() => refresh = true,
                            msg = ws.next() => {
                                match msg {
                                    Some(Ok(tokio_tungstenite::tungstenite::Message::Text(t))) => self.on_ws_message(t.as_ref()).await,
                                    Some(Ok(_)) => {}
                                    Some(Err(e)) => { log::warn!("host ws error: {e}"); break; }
                                    None => break,
                                }
                            }
                        }
                    }
                    log::info!("host ws closed");
                }
                Err(e) => log::warn!("host ws connect failed: {e}"),
            }
            tokio::select! {
                _ = self.cancel.cancelled() => return,
                _ = tokio::time::sleep(Duration::from_secs(5)) => {}
            }
        }
    }

    /// One message from the engine's WebSocket.
    async fn on_ws_message(self: &Arc<Self>, text: &str) {
        let Ok(v) = serde_json::from_str::<Value>(text) else { return };
        match v.get("type").and_then(Value::as_str) {
            // The subscription is live. Recover any cancellation that preceded it.
            Some("project.subscribed") => self.heartbeat().await,
            Some("host.quota_refresh") => {
                let force = v.get("force").and_then(Value::as_bool).unwrap_or(false);
                let me = self.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = me.refresh_quota(force, None).await;
                });
            }
            Some("host.refresh_agents") => {
                let me = self.clone();
                tauri::async_runtime::spawn(async move {
                    let env = providers::host_env(&me.paths);
                    let _ = me.detect_agents(&env).await;
                    if me.cancel.is_cancelled() {
                        return;
                    }
                    me.heartbeat().await;
                    me.wake.notify_one();
                    me.emit_status();
                    me.check_updates_fresh().await;
                });
            }
            Some("task.updated") => {
                let task = v.get("task");
                let state = task.and_then(|t| t.get("state")).and_then(Value::as_str);
                let id = task.and_then(|t| t.get("id")).and_then(Value::as_str);
                match state {
                    Some("queued") => self.wake.notify_one(),
                    // Cancelled from the UI while running here: stop the CLI (completes as cancelled).
                    Some("cancelled") => {
                        if let Some(id) = id {
                            if let Some(run) = self.running.lock().unwrap().get(id) { run.cancel.cancel(); }
                        }
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }

    // -- claim loop -----------------------------------------------------------

    /// Runtimes with a free request slot (fewer than `max_parallel` requests running), and whether any is full.
    async fn idle_agents(&self) -> (Vec<String>, bool) {
        self.free_slots(false, self.max_parallel()).await
    }

    /// Runtimes with a free side-check slot, and whether any is full.
    async fn check_agents(&self) -> (Vec<String>, bool) {
        self.free_slots(true, side_check_slots(self.max_parallel())).await
    }

    fn max_parallel(&self) -> usize {
        self.max_parallel.load(Ordering::Relaxed)
    }

    /// Run up to `n` requests per runtime from now on. Runs already going keep going when it is lowered: the host
    /// just claims no more until fewer are running. Raised, the claim loop wakes to take the extra work at once.
    pub fn set_max_parallel(&self, n: usize) {
        self.max_parallel.store(n.clamp(1, MAX_PARALLEL_LIMIT), Ordering::Relaxed);
        self.emit_status();
        self.wake.notify_one();
    }

    async fn free_slots(&self, side_check: bool, limit: usize) -> (Vec<String>, bool) {
        let running = slot_counts(&self.running.lock().unwrap(), side_check);
        let agents = self.agents.read().await;
        let mut idle = Vec::new();
        let mut saturated = false;
        let runnable = |a: &AgentAvailability| {
            (side_check && a.model_options.values().any(|o| o.get("outputModalities").is_some()))
                || (CLI_AGENTS.contains(&a.id.as_str()) && a.id != "opencode")
                || ((a.id == "opencode" || EXTRA_PROVIDERS.contains(&a.id.as_str())) && a.models.as_ref().is_some_and(|m| !m.is_empty()))
        };
        for agent in agents.iter().filter(|a| a.installed && a.logged_in != Some(false) && runnable(a)) {
            // A server on this computer shares its one GPU: one request at a time, and beside it one side check, so a
            // request never waits behind itself for its checks.
            let limit = if providers::is_local(&agent.id) { 1 } else { limit };
            if running.get(&agent.id).copied().unwrap_or(0) < limit {
                idle.push(agent.id.clone());
            } else {
                saturated = true;
            }
        }
        (idle, saturated)
    }

    async fn sleep_or_wake(&self, d: Duration) {
        tokio::select! {
            _ = self.cancel.cancelled() => {}
            _ = self.wake.notified() => {}
            _ = tokio::time::sleep(d) => {}
        }
    }

    async fn claim_loop(self: Arc<Self>) {
        const WAIT: u64 = 25;
        while !self.cancel.is_cancelled() {
            let (idle, saturated) = self.idle_agents().await;
            let (checks, checks_full) = self.check_agents().await;
            let saturated = saturated || checks_full;
            if idle.is_empty() && checks.is_empty() {
                self.sleep_or_wake(Duration::from_secs(5)).await;
                continue;
            }
            let Some(host_id) = self.host_id.lock().unwrap().clone() else {
                self.sleep_or_wake(Duration::from_secs(5)).await;
                continue;
            };
            let claimed = tokio::select! {
                _ = self.cancel.cancelled() => break,
                // When a runtime is full, wait locally so its worker can wake us with fresh capacity.
                r = self.api.claim(&host_id, if saturated { 0 } else { WAIT }, &idle, &checks) => r,
            };
            match claimed {
                Ok(Some(task)) => {
                    self.reached();
                    self.clone().launch(task);
                }
                Ok(None) => {
                    self.reached();
                    self.sleep_or_wake(Duration::from_secs(1)).await;
                }
                Err(e) => {
                    if self.cancel.is_cancelled() {
                        break;
                    }
                    self.lost("claim", &e).await;
                    self.sleep_or_wake(Duration::from_secs(5)).await;
                }
            }
        }
    }

    fn launch(self: Arc<Self>, task: Task) {
        let cancel = self.cancel.child_token();
        let run = Arc::new(RunningTask::new(task.project_id.clone(), task.agent.clone(), cancel.clone(), self.run_dir(&task))
            .side_check(is_side_check(&task.kind)));
        if let Some(previous) = self.running.lock().unwrap().insert(task.id.clone(), run.clone()) {
            previous.superseded.store(true, Ordering::SeqCst);
            previous.cancel.cancel();
        }
        self.subscriptions_changed.notify_one();
        self.emit_status();
        let me = self.clone();
        tauri::async_runtime::spawn(async move {
            let id = task.id.clone();
            let agent = task.agent.clone();
            let live_host = me.clone();
            let live_agent = agent.clone();
            let on_quota: runner::QuotaSink = Arc::new(move |quota| {
                live_host.apply_live_quota(&live_agent, quota);
            });
            let model_unavailable = me.run_task_attempt(task, cancel, Some(run.clone()), Some(on_quota)).await;
            // An immediate editor answer can launch the next claim before this run has returned.
            {
                let mut running = me.running.lock().unwrap();
                if running.get(&id).is_some_and(|active| Arc::ptr_eq(active, &run)) {
                    running.remove(&id);
                }
            }
            me.subscriptions_changed.notify_one();
            me.wake.notify_one();
            me.emit_status();
            // If the selected model was rejected as unavailable, refresh the model catalog so the picker stays current.
            if model_unavailable && !me.cancel.is_cancelled() {
                let bg = me.clone();
                tauri::async_runtime::spawn(async move {
                    let env = bg.agent_env();
                    let _ = bg.detect_agents(&env).await;
                    bg.heartbeat().await;
                    bg.emit_status();
                });
            }
            // A side check is small and many finish together: the request they belong to reads the quota when it ends.
            if !me.cancel.is_cancelled() && !run.side_check {
                let bg = me.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = bg.refresh_quota(true, Some(&[agent.as_str()])).await;
                });
            }
        });
    }

    async fn run(self: Arc<Self>) {
        let env = self.agent_env();
        self.run_with(env).await
    }

    /// `run` with the environment the assistants are looked for in. The host registers as soon as the CLIs and the
    /// other providers have answered, and the model lists follow with a heartbeat (`detect_at_launch`), so the engine
    /// has the host (and the completions it carries over) a few seconds sooner after every launch.
    async fn run_with(self: Arc<Self>, env: HashMap<String, String>) {
        let started = std::time::Instant::now();
        let tasks_root = self.paths.work_dir.join(TASKS_DIR);
        let pids = self.paths.work_dir.join("agent-pids");
        let claude_dir = self.claude_dir.clone();
        // Before detection starts Codex on the user's sign-in, which may be waiting for a renewal a crash left behind.
        let left = tasks_root.clone();
        let _ = tokio::task::spawn_blocking(move || runner_codex::settle_sign_ins(&left)).await;
        let cleanup = tokio::task::spawn_blocking(move || {
            spawn::stop_orphans(&pids);
            runner_codex::settle_sign_ins(&tasks_root);
            prune_task_dirs(&tasks_root, std::time::SystemTime::now(), claude_dir.as_deref());
        });
        let (detected, detection) = self.clone().detect_at_launch(env);
        let _ = tokio::join!(detected, cleanup);
        // Register (retry until it works or we are stopped).
        let Some(sent) = self.register_until_done().await else { return };
        log::info!("host registered {} ms after it started", started.elapsed().as_millis());
        // The model lists came in while the registration was on its way, too late for it and too soon for their heartbeat.
        if *self.agents.read().await != sent {
            self.heartbeat().await;
        }
        self.emit_status();
        tauri::async_runtime::spawn(self.clone().deliver_loop());
        tauri::async_runtime::spawn(self.clone().heartbeat_loop(HEARTBEAT_EVERY));
        tauri::async_runtime::spawn(self.clone().ws_loop());
        {
            // A model list missing or a quota unread is asked for once the launch's lists are in.
            let bg = self.clone();
            tauri::async_runtime::spawn(async move {
                let _ = detection.await;
                if bg.cancel.is_cancelled() {
                    return;
                }
                tauri::async_runtime::spawn(bg.clone().catalog_loop(&CATALOG_RETRY_WAITS));
                let _ = bg.refresh_quota(false, None).await;
            });
        }
        self.clone().claim_loop().await;
    }

    /// Cancel running tasks (they complete as cancelled) and stop the loops.
    async fn stop(&self) {
        log::info!("agent host stopping ({} running)", self.running.lock().unwrap().len());
        let started = std::time::Instant::now();
        self.cancel.cancel();
        self.wake.notify_one();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
        while !self.running.lock().unwrap().is_empty() && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let left: Vec<String> = self.running.lock().unwrap().keys().cloned().collect();
        if !left.is_empty() {
            log::warn!("still running 15 s after the stop: {}; ending their CLIs", left.join(", "));
        }
        // Nothing an agent started may outlive the app.
        if let Err(e) = tokio::task::spawn_blocking(spawn::kill_stopped_now).await {
            log::warn!("agent host: ending the stopped CLIs failed: {e}");
        }
        self.connected.store(false, Ordering::SeqCst);
        log::info!("agent host stopped in {}", crate::util::human_duration(started.elapsed()));
    }
}
