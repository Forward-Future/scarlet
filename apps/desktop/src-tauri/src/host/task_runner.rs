//! Single-task execution lifecycle on `HostRuntime`: workspace preparation, event
//! forwarding, live token reporting, completion retries, question delivery, and cleanup.

use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

use super::api::{self, Api};
use super::catalog::QuotaProbeOutcome;
use super::detect;
use super::runner::{self, run_agent, RunOptions};
use super::runner_codex;
use super::runner_gemini;
use super::types::{self, CompleteTaskRequest, McpSpec, RunResult, RunnerEvent, Task, TaskEvent};
use super::usage;
use super::workspace::{self, real_path, remove_claude_sessions, remove_control_files, remove_token_file, TASKS_DIR};
use super::{HostRuntime, RunningTask, NEXT_WARM_SEQ};
use crate::util::{child_env, now_iso, unix_now, unix_secs_from_iso};

/// Save one event of a run with the engine, which shows it in the window.
async fn send_event(api: &Api, task_id: &str, started_at: Option<&str>, ev: &TaskEvent) {
    if let Err(e) = api.post_task_event(task_id, started_at, ev).await {
        log::warn!("task {task_id}: post event failed: {e}");
    }
}

pub(super) struct Prepared {
    pub(super) system_prompt: String,
    pub(super) instruction: String,
    pub(super) prompt_jpeg: Option<String>,
    pub(super) resume_session: Option<String>,
    pub(super) extended_cache_ttl: bool,
    pub(super) plan: bool,
    pub(super) helper_tools: Vec<String>,
    pub(super) refused_tool: Option<String>,
    /// The harness's own shell, file and web tools, for a request (`workspace` on the engine's prompt).
    pub(super) workspace: Option<types::Workspace>,
    /// The same prompt for the run relaunched without its harness's shell.
    pub(super) prompt_without_shell: runner::PromptWithoutShell,
    pub(super) cwd: PathBuf,
    pub(super) mcp: McpSpec,
}

fn remove_cli_sessions(task_id: &str, dir: &Path, real: Option<&Path>, claude_dir: Option<&Path>) {
    if let (Some(real), Some(claude_dir)) = (real, claude_dir) {
        if let Err(e) = remove_claude_sessions(real, claude_dir) {
            log::warn!("task {task_id}: could not remove its Claude sessions: {e}");
        }
    }
    let codex_home = runner_codex::codex_home_dir(dir);
    if std::fs::symlink_metadata(&codex_home).is_ok_and(|m| m.is_dir()) {
        runner_codex::settle_sign_in(&codex_home);
        if let Err(e) = std::fs::remove_dir_all(&codex_home) {
            log::warn!("task {task_id}: could not remove its Codex home: {e}");
        }
    }
    let mut open_code = dir.as_os_str().to_os_string();
    open_code.push(".opencode");
    if std::fs::symlink_metadata(&open_code).is_ok_and(|m| m.is_dir()) {
        if let Err(e) = std::fs::remove_dir_all(&open_code) {
            log::warn!("task {task_id}: could not remove its OpenCode folder: {e}");
        }
    }
    let gemini_dir = runner_gemini::gemini_dir(dir);
    if std::fs::symlink_metadata(&gemini_dir).is_ok_and(|m| m.is_dir()) {
        if let Err(e) = std::fs::remove_dir_all(&gemini_dir) {
            log::warn!("task {task_id}: could not remove its Gemini folder: {e}");
        }
    }
}

impl HostRuntime {
    async fn post_event(&self, task: &Task, kind: &str, text: String, data: Option<Value>) {
        let task_id = &task.id;
        let ev = TaskEvent { task_id: Some(task_id.to_string()), at: Some(now_iso()), kind: kind.to_string(), text, data };
        send_event(&self.api.for_run(task.model_run.as_deref()), task_id, task.started_at.as_deref(), &ev).await;
    }

    /// Where a run's events go: the sink its runner writes to, and the task that sends them on in order to the engine.
    /// An event's time is taken as the CLI writes it, not when its turn to be sent comes. Behind a slow engine a
    /// backlog would otherwise carry the one instant it was sent at, later than events the engine saved meanwhile.
    pub(super) fn forward_events(&self, api: Api, task_id: &str, started_at: Option<String>) -> (runner::EventSink, tokio::task::JoinHandle<()>) {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<(String, RunnerEvent)>();
        let consumer = {
            let task_id = task_id.to_string();
            tokio::spawn(async move {
                while let Some((at, ev)) = rx.recv().await {
                    if ev.kind == "question" {
                        continue; // the MCP server posts the question event itself
                    }
                    if ev.kind == "result" {
                        continue; // summary goes in complete()
                    }
                    let tev = TaskEvent { task_id: Some(task_id.clone()), at: Some(at), kind: ev.kind.clone(), text: ev.text.clone(), data: ev.data.clone() };
                    send_event(&api, &task_id, started_at.as_deref(), &tev).await;
                }
            })
        };
        let sink: runner::EventSink = Arc::new(move |ev| {
            let _ = tx.send((now_iso(), ev.for_engine()));
        });
        (sink, consumer)
    }

    #[cfg(test)]
    pub(super) async fn complete(&self, task: &Task, state: &str, summary: Option<String>, error: Option<String>) {
        let dir = self.run_dir(task);
        self.finish_attempt_in_dir(task, state, summary, error, false, None, None, &dir).await
    }

    #[cfg(test)]
    pub(super) async fn finish(&self, task: &Task, state: &str, summary: Option<String>, error: Option<String>, stopped: bool) {
        let dir = self.run_dir(task);
        self.finish_attempt_in_dir(task, state, summary, error, stopped, None, None, &dir).await
    }

    fn cancel_warm_cleanup(&self, dir: &Path) {
        if let Some((_, handle)) = self.warm_cleanups.lock().unwrap().remove(dir) {
            handle.abort();
        }
    }

    pub(super) async fn complete_attempt(&self, task: &Task, state: &str, summary: Option<String>, error: Option<String>, run: Option<&Arc<RunningTask>>) {
        let dir = run.map(|r| r.run_dir.lock().unwrap().clone()).unwrap_or_else(|| self.run_dir(task));
        self.finish_attempt_in_dir(task, state, summary, error, false, None, run, &dir).await
    }

    async fn finish_attempt_in_dir(&self, task: &Task, state: &str, summary: Option<String>, error: Option<String>, stopped: bool, session_id: Option<String>, run: Option<&Arc<RunningTask>>, dir: &Path) {
        let task_id = &task.id;
        let interrupted = stopped || (state == "cancelled" && self.cancel.is_cancelled());
        let body = CompleteTaskRequest {
            state: state.into(),
            if_started_at: task.started_at.clone(),
            summary,
            error,
            interrupted,
            engine_lost: interrupted && self.engine_lost.load(Ordering::SeqCst),
            session_id: session_id.filter(|s| !s.trim().is_empty()),
        };
        // A post the engine misses is tried again. Forgotten here, the task stays running there until the engine
        // calls it interrupted and runs the finished request a second time. A copy does no harm: the engine ignores
        // the completion of an attempt it has already ended.
        let mut ack = None;
        let mut retryable_error = false;
        for attempt in 1..=3 {
            match self.api.for_run(task.model_run.as_deref()).complete_task(task_id, &body).await {
                Ok(response) => {
                    ack = Some(response);
                    retryable_error = false;
                    break;
                }
                Err(e) => {
                    retryable_error = e.status.is_none() || matches!(e.status, Some(408 | 429 | 500 | 502 | 503 | 504));
                    log::warn!("complete failed for task {task_id}: {e}");
                }
            }
            if attempt == 3 || !retryable_error {
                break;
            }
            // One try while the host stops: quitting doesn't wait on an engine that may already be gone.
            tokio::select! {
                _ = self.cancel.cancelled() => break,
                _ = tokio::time::sleep(Duration::from_millis(250 * attempt)) => {}
            }
        }
        // A host stops when its engine goes. One started again stops it too, and the host started for it sends what
        // this one couldn't, as the work of a lost worker: a run whose own work crashes the engine stops resuming after
        // a few tries. If this host is still alive and the engine hit a transient outage, `deliver_loop` keeps trying
        // in the background so the finished run is never dropped or repeated.
        let landed = ack.is_some();
        let elapsed_ms = run
            .map(|r| r.started.elapsed().as_millis())
            .or_else(|| self.running.lock().unwrap().get(task_id).map(|r| r.started.elapsed().as_millis()))
            .unwrap_or_default();
        log_completion(task_id, &body, ack.as_ref(), elapsed_ms);
        let handover = (!landed && retryable_error).then(|| CompleteTaskRequest {
            engine_lost: if self.cancel.is_cancelled() { true } else { body.engine_lost },
            ..body
        });
        let carries_on = ack.as_ref().is_some_and(|ack| ack.session_carries_on == Some(true) || ack.state.as_deref() == Some("waiting_for_user"));
        let warm_secs = ack
            .as_ref()
            .and_then(|ack| ack.session_warm_until.as_deref())
            .and_then(unix_secs_from_iso)
            .map(|until| until - unix_now().as_secs() as i64)
            .filter(|secs| *secs > 0);
        if self.newer_attempt_in_dir(task, run, dir) {
            log::info!("task {task_id}: left its folder to a newer attempt at the same run");
            if let Some(body) = handover {
                self.undelivered.hand_over(task_id, body, task.model_run.clone());
            }
            return;
        }
        // Resolve before the folder can go: Claude Code names its project folder after the real path.
        let real = if task.agent == "claude" || super::providers::is_extra_provider(&task.agent) { real_path(dir) } else { None };
        if let Err(e) = remove_control_files(dir) {
            log::warn!("task {task_id}: could not clean its folder: {e}");
        }
        self.remove_copied_opencode_auth_if_owner(task, run, dir).await;
        // A run the host cut short keeps its CLI session: the attempt that resumes it carries on there.
        // So does one whose completion never landed: the engine takes it for interrupted and resumes it.
        // So does one the engine handed to a later attempt, as a pause does, though the host never stopped it.
        // So does one whose question is still open, though the host took the run for done: the answer carries on in it.
        // A completed project-edit session with `sessionWarmUntil` stays warm briefly for a follow-up request.
        // The folder's prune removes it if nothing ever does.
        let session_stays = !landed || interrupted || carries_on;
        if !session_stays && !self.newer_attempt_in_dir(task, run, dir) {
            if let (Some(secs), false) = (warm_secs, self.cancel.is_cancelled()) {
                self.cancel_warm_cleanup(dir);
                let wait = Duration::from_secs(((secs as u64).saturating_add(60)).min(15 * 60));
                let cancel = self.cancel.clone();
                let dir_buf = dir.to_path_buf();
                let task_id_owned = task_id.clone();
                let claude_dir = self.claude_dir.clone();
                let running = self.running.clone();
                let warm_cleanups = self.warm_cleanups.clone();
                let seq = NEXT_WARM_SEQ.fetch_add(1, Ordering::SeqCst);
                let handle = tokio::spawn(async move {
                    tokio::select! {
                        _ = cancel.cancelled() => return,
                        _ = tokio::time::sleep(wait) => {}
                    }
                    {
                        let mut map = warm_cleanups.lock().unwrap();
                        if map.get(&dir_buf).is_some_and(|(id, _)| *id == seq) {
                            map.remove(&dir_buf);
                        }
                    }
                    if running.lock().unwrap().values().any(|r| *r.run_dir.lock().unwrap() == dir_buf) {
                        return;
                    }
                    remove_cli_sessions(&task_id_owned, &dir_buf, real.as_deref(), claude_dir.as_deref());
                });
                self.warm_cleanups.lock().unwrap().insert(dir.to_path_buf(), (seq, handle));
            } else {
                self.cancel_warm_cleanup(dir);
                remove_cli_sessions(task_id, dir, real.as_deref(), self.claude_dir.as_deref());
            }
        }
        // Handed over once its folder is clean: the attempt that resumes the run works in the same folder.
        if let Some(body) = handover {
            self.undelivered.hand_over(task_id, body, task.model_run.clone());
        }
    }

    /// Remove the sign-in the OpenCode runner copied into the isolated home, leaving the session the resumed
    /// attempt carries on in. The desktop host calls it after every OpenCode process exits, before posting a
    /// question or retrying a failed resume, so a cancel or retry never leaves the copy behind. The next spawn
    /// recreates it from the current sign-in. The method rechecks `newer_attempt_in_dir` before each attempt,
    /// so a newer attempt that starts during backoff keeps its copy.
    pub(super) async fn remove_copied_opencode_auth_if_owner(&self, task: &Task, run: Option<&Arc<RunningTask>>, dir: &Path) {
        if task.agent != "opencode" {
            return;
        }
        let mut home = dir.as_os_str().to_os_string();
        home.push(".opencode");
        let auth = PathBuf::from(home).join("data").join("opencode").join("auth.json");
        for attempt in 1..=3 {
            if self.newer_attempt_in_dir(task, run, dir) {
                return;
            }
            match tokio::fs::remove_file(&auth).await {
                Ok(()) => return,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return,
                Err(e) if attempt == 3 => {
                    log::warn!("task {}: could not remove its copied OpenCode sign-in: {e}", task.id);
                    return;
                }
                Err(_) if attempt == 1 => tokio::time::sleep(Duration::from_millis(25)).await,
                Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
            }
        }
    }

    /// An attempt the editor stopped can still be winding down when the attempt that resumes it is at work in the
    /// folder they share. The folder and its CLI session are then the newer attempt's, to clean when it ends.
    fn newer_attempt_in_dir(&self, task: &Task, run: Option<&Arc<RunningTask>>, dir: &Path) -> bool {
        let running = self.running.lock().unwrap();
        let same_dir = |other: &Arc<RunningTask>| *other.run_dir.lock().unwrap() == dir;
        match run {
            Some(mine) => {
                mine.superseded.load(Ordering::SeqCst)
                    || running.values().any(|other| !Arc::ptr_eq(other, mine) && same_dir(other) && other.seq > mine.seq)
            }
            None => running
                .get(&task.id)
                .is_some_and(|mine| running.values().any(|other| same_dir(other) && other.seq > mine.seq)),
        }
    }

    /// Hand the editor the question the run stopped on. Once the engine has it the run is paused, not over: its
    /// folder and CLI session stay for the attempt that carries on with the answer, which writes its control files
    /// again. The file holding the engine token goes now, rather than at the folder's prune two weeks on.
    pub(super) async fn ask_editor(&self, task: &Task, question: &str, session_id: Option<&str>, cancel: &CancellationToken, run: Option<&Arc<RunningTask>>) {
        let api = self.api.for_run(task.model_run.as_deref());
        let dir = run.map(|r| r.run_dir.lock().unwrap().clone()).unwrap_or_else(|| self.run_dir(task));
        self.remove_copied_opencode_auth_if_owner(task, run, &dir).await;
        // Confirm with the engine even when a provider reported tool success.
        for attempt in 1..=3 {
            let posted = tokio::select! {
                _ = cancel.cancelled() => return,
                r = api.post_task_question(task, question, session_id) => r,
            };
            match posted {
                Ok(waiting) => {
                    log_question(task, if waiting { "waiting" } else { "not_waiting" });
                    if !self.newer_attempt_in_dir(task, run, &dir) {
                        if let Err(e) = remove_token_file(&dir) {
                            log::warn!("task {}: could not remove the file with its token: {e}", task.id);
                        }
                    }
                    return;
                }
                Err(e) if attempt == 3 => {
                    let error = format!("Could not deliver the editor question: {e}");
                    log_question(task, "undelivered");
                    log::warn!("task {}: {error}", task.id);
                    return self.finish_attempt_in_dir(task, "failed", None, Some(error), false, session_id.map(str::to_string), run, &dir).await;
                }
                Err(_) => tokio::time::sleep(Duration::from_millis(250 * attempt)).await,
            }
        }
    }

    /// Record tokens for every outcome, including a cancel or a pause for a question.
    async fn record_usage(&self, task: &Task, usage: Option<&usage::AgentUsage>) {
        if let Some(usage) = usage {
            if let Err(e) = self.api.for_run(task.model_run.as_deref()).post_task_usage(&task.id, task.started_at.as_deref(), usage).await {
                log::warn!("task {}: usage report failed: {e}", task.id);
            }
        }
    }

    /// The folder a run works in. Every attempt at an interrupted run shares the first attempt's folder,
    /// and a warm follow-up shares its warm session owner's folder.
    pub(super) fn run_dir(&self, task: &Task) -> PathBuf {
        let owner = task
            .session_workspace_id
            .as_deref()
            .or(task.resume_root_id.as_deref())
            .unwrap_or(&task.id);
        self.task_dir(&task.project_id, owner)
    }

    /// One folder per task id, so a task resumed after a question finds its CLI session again.
    /// The native host only connects to its own engine data directory. Its
    /// loopback port may change when the app restarts between task attempts.
    pub(super) fn task_dir(&self, project_id: &str, task_id: &str) -> PathBuf {
        let scope = serde_json::to_vec(&[project_id, task_id]).expect("task scope");
        self.paths.work_dir.join(TASKS_DIR).join(format!("{:x}", Sha256::digest(scope)))
    }

    #[cfg(test)]
    pub async fn run_task(&self, task: Task, cancel: CancellationToken) {
        let _ = self.run_task_attempt(task, cancel, None, None).await;
    }

    /// Returns `true` when the attempt failed because the requested model is unavailable, so the host can refresh
    /// the agent's model catalog in the background.
    pub(super) async fn run_task_attempt(&self, task: Task, cancel: CancellationToken, run: Option<Arc<RunningTask>>, on_quota: Option<runner::QuotaSink>) -> bool {
        log::info!("[host] task-started task={} kind={}", task.id, task.kind);
        // Before the prompt is asked for, so that it says how the project is once the run can start.
        tokio::select! {
            _ = cancel.cancelled() => {}
            _ = super::update::settled(&task.agent) => {}
        }
        if cancel.is_cancelled() {
            self.complete_attempt(&task, "cancelled", None, Some("host shutting down".into()), run.as_ref()).await;
            return false;
        }

        let prepared = match self.prepare_for_run(&task, false, run.as_ref()).await {
            Ok(p) => p,
            Err(e) => {
                self.post_event(&task, "error", format!("Could not prepare task: {e}"), None).await;
                self.complete_attempt(&task, "failed", None, Some(e.to_string()), run.as_ref()).await;
                return false;
            }
        };
        let mut active_dir = prepared.cwd.clone();
        if let Some(r) = &run {
            *r.run_dir.lock().unwrap() = active_dir.clone();
        }

        // Events: forwarded in order by a consumer task so completion waits for them.
        let (raw_sink, consumer) = self.forward_events(self.api.for_run(task.model_run.as_deref()), &task.id, task.started_at.clone());
        let last_error: Arc<std::sync::Mutex<Option<String>>> = Arc::new(std::sync::Mutex::new(None));
        let sink: runner::EventSink = {
            let last_error = last_error.clone();
            Arc::new(move |ev| {
                if ev.kind == "error" {
                    if let Ok(mut slot) = last_error.lock() {
                        *slot = Some(ev.text.clone());
                    }
                }
                raw_sink(ev);
            })
        };

        let env = detect::runner_env(&task.agent, &self.agents.read().await, &self.agent_env());
        let model = task.model.clone().or_else(|| self.models.get(&task.agent).cloned());
        // Persist the start before the CLI can have side effects. A dead desktop's unstarted claim can be resumed.
        let start = TaskEvent { task_id: Some(task.id.clone()), at: Some(now_iso()), kind: "log".into(), text: "Starting the editing agent.".into(), data: None };
        if let Err(e) = self.api.for_run(task.model_run.as_deref()).post_task_event(&task.id, task.started_at.as_deref(), &start).await {
            self.finish_attempt_in_dir(&task, "failed", None, Some(e.to_string()), false, None, run.as_ref(), &active_dir).await;
            return false;
        }
        // Tokens so far, sent to the engine while the agent works, for the count beside Stop.
        let live = LiveUsage::start(self.api.for_run(task.model_run.as_deref()), task.id.clone(), task.started_at.clone());
        let options = |p: Prepared| RunOptions {
            agent: task.agent.clone(),
            model: model.clone(),
            effort: task.effort.clone(),
            service_tier: task.service_tier.clone().or_else(|| task.fast.filter(|f| *f).map(|_| "fast".into())),
            system_prompt: p.system_prompt,
            instruction: p.instruction,
            prompt_jpeg: p.prompt_jpeg,
            resume_session: p.resume_session,
            extended_cache_ttl: p.extended_cache_ttl,
            plan: p.plan,
            helper_tools: p.helper_tools,
            refused_tool: p.refused_tool,
            workspace: p.workspace,
            prompt_without_shell: Some(p.prompt_without_shell),
            cwd: p.cwd,
            mcp: p.mcp,
            on_event: sink.clone(),
            on_usage: Some(live.sink()),
            on_quota: on_quota.clone(),
            cancel: cancel.clone(),
            timeout: self.timeout,
            stall: self.stall,
            bin: None,
            env: env.clone(),
            task: Some(task.id.clone()),
        };
        let mut result = run_agent(options(prepared)).await;
        self.remove_copied_opencode_auth_if_owner(&task, run.as_ref(), &active_dir).await;
        log_exit(&task.id, result.exit_code);
        // One report per claim replaces the last, so a failed resume's tokens go with the fresh run's.
        let mut usage = result.usage.clone();
        if result.resume_failed && !cancel.is_cancelled() {
            // The CLI no longer has the session. Start over with the answers in the prompt.
            log::info!("[host] task-restarted task={} reason=resume_failed", task.id);
            match self.prepare_for_run(&task, true, run.as_ref()).await {
                Ok(p) => {
                    if p.cwd != active_dir && !self.newer_attempt_in_dir(&task, run.as_ref(), &active_dir) {
                        let _ = remove_control_files(&active_dir);
                    }
                    active_dir = p.cwd.clone();
                    if let Some(r) = &run {
                        *r.run_dir.lock().unwrap() = active_dir.clone();
                    }
                    live.set_base(usage.clone());
                    if let Ok(mut slot) = last_error.lock() {
                        *slot = None;
                    }
                    result = run_agent(options(p)).await;
                    self.remove_copied_opencode_auth_if_owner(&task, run.as_ref(), &active_dir).await;
                    log_exit(&task.id, result.exit_code);
                }
                Err(e) => {
                    drop(sink);
                    drain_events(&task.id, consumer).await;
                    live.stop().await;
                    self.record_usage(&task, usage.as_ref()).await;
                    self.post_event(&task, "error", format!("Could not prepare task: {e}"), None).await;
                    self.finish_attempt_in_dir(&task, "failed", None, Some(e.to_string()), false, None, run.as_ref(), &active_dir).await;
                    return false;
                }
            }
            usage = usage::add_usage(usage, result.usage.clone());
        }
        // Completion waits for the forwarded events.
        drop(sink);
        drain_events(&task.id, consumer).await;
        // The final report comes after the last live one, so it is the one the engine keeps.
        live.stop().await;
        // Record tokens for every outcome, including a cancel or a pause for a question.
        self.record_usage(&task, usage.as_ref()).await;

        match self.checked_outcome(&task.agent, &result, &cancel).await {
            Outcome::Cancelled { summary } => {
                self.finish_attempt_in_dir(&task, "cancelled", summary, Some("cancelled".into()), false, result.session_id.clone(), run.as_ref(), &active_dir).await;
                false
            }
            Outcome::Question(q) => {
                self.ask_editor(&task, &q, result.session_id.as_deref(), &cancel, run.as_ref()).await;
                false
            }
            Outcome::Done { summary } => {
                self.finish_attempt_in_dir(&task, "done", Some(summary), None, false, result.session_id.clone(), run.as_ref(), &active_dir).await;
                false
            }
            Outcome::Failed { error, summary, stopped } => {
                let code = crate::logs::safe_error_code(&error).unwrap_or_else(|| "unknown".into());
                let exit = result.exit_code.map(|n| format!(" exitCode={n}")).unwrap_or_default();
                log::warn!("[host] task-failed task={} code={code}{exit}", task.id);
                let model_unavailable = is_model_unavailable_error(&error);
                let auth_failed = is_auth_error(&error);
                let error = plain_auth_error(&task.agent, &error).unwrap_or(error);
                if auth_failed {
                    self.mark_agent_signed_out(&task.agent).await;
                }
                let already_emitted = last_error.lock().ok().and_then(|s| s.clone()).as_deref() == Some(error.as_str());
                if !already_emitted {
                    self.post_event(&task, "error", error.clone(), None).await;
                }
                self.finish_attempt_in_dir(&task, "failed", summary, Some(error), stopped, result.session_id.clone(), run.as_ref(), &active_dir).await;
                model_unavailable
            }
        }
    }

    /// Prepare the task folder, fetch the engine's prompt and build the MCP spec (mirrors host.ts `prepare`).
    /// `fresh` skips resuming the CLI session that asked a question or stayed warm.
    #[cfg(test)]
    pub(super) async fn prepare(&self, task: &Task, fresh: bool) -> anyhow::Result<Prepared> {
        self.prepare_for_run(task, fresh, None).await
    }

    pub(super) async fn prepare_for_run(&self, task: &Task, fresh: bool, run: Option<&Arc<RunningTask>>) -> anyhow::Result<Prepared> {
        // Resumed attempts share the folder, its artifacts and its CLI session. Each gets its own MCP identity.
        let mut cwd = if fresh {
            self.task_dir(&task.project_id, task.resume_root_id.as_deref().unwrap_or(&task.id))
        } else {
            self.run_dir(task)
        };
        crate::config::private_directory(&cwd)?;
        let mut artifacts = cwd.join("artifacts");
        crate::config::private_directory(&artifacts)?;
        let mut work_dir = artifacts.to_string_lossy().to_string();
        let api = self.api.for_run(task.model_run.as_deref());
        let prompt = api.task_prompt(&task.id, &work_dir, fresh, self.timeout).await?;
        if let (false, Some(ws_id)) = (fresh, prompt.session_workspace_id.as_deref()) {
            let warm_dir = self.task_dir(&task.project_id, ws_id);
            if warm_dir != cwd {
                cwd = warm_dir;
                crate::config::private_directory(&cwd)?;
                artifacts = cwd.join("artifacts");
                crate::config::private_directory(&artifacts)?;
                work_dir = artifacts.to_string_lossy().to_string();
            }
        }
        // Claim ownership of the resolved workspace before cancelling delayed cleanup or creating control files,
        // so a finishing predecessor sees this attempt in `cwd` and leaves the folder untouched.
        if let Some(r) = run {
            *r.run_dir.lock().unwrap() = cwd.clone();
        }
        self.cancel_warm_cleanup(&cwd);

        let model = task.model.clone().or_else(|| self.models.get(&task.agent).cloned());
        let mut mcp = self.mcp.spec(api.base(), api.token(), &task.project_id, Some(&task.id), &task.agent, model.as_deref(), &work_dir);
        if task.kind == "image_generate" {
            mcp.env.insert("SCARLET_IMAGE_GENERATION".into(), "1".into());
        }
        if let Some(started_at) = &task.started_at {
            mcp.env.insert("SCARLET_TASK_STARTED_AT".into(), started_at.clone());
        }
        // A request's agent gets its harness's own tools, and launchers for the programs this machine has. An engine from
        // before them leaves `workspace` out, and the run has Scarlet's tools only, as it did.
        let workspace = if prompt.workspace {
            Some(workspace::workspace_tools(&cwd, self.paths.resource_dir.as_deref(), &child_env(&self.paths.home))?)
        } else {
            None
        };
        let (api, task_id, timeout) = (api, task.id.clone(), self.timeout);
        let prompt_without_shell: runner::PromptWithoutShell = std::sync::Arc::new(move || {
            let (api, task_id, work_dir) = (api.clone(), task_id.clone(), work_dir.clone());
            Box::pin(async move {
                match api.task_prompt_without_shell(&task_id, &work_dir, fresh, timeout).await {
                    Ok(prompt) => Some(prompt),
                    Err(e) => {
                        let code = crate::logs::safe_error_code(&e.to_string()).unwrap_or_else(|| "unknown".into());
                        log::warn!("[host] prompt-without-shell task={task_id} outcome=unavailable code={code}");
                        None
                    }
                }
            })
        });
        Ok(Prepared { system_prompt: prompt.system_prompt, instruction: prompt.instruction, prompt_jpeg: prompt.prompt_jpeg, resume_session: prompt.resume_session, extended_cache_ttl: prompt.extended_cache_ttl, plan: prompt.plan, helper_tools: prompt.helper_tools, refused_tool: prompt.refused_tool, workspace, prompt_without_shell, cwd, mcp })
    }

    /// A failed task may have used an old login. Check the subscription in a new Claude process before
    /// invalidating it for every project. Neither a local login record nor cached limits prove it still works.
    pub(super) async fn checked_outcome(&self, agent: &str, result: &RunResult, cancel: &CancellationToken) -> Outcome {
        let mut answer = outcome(result, cancel.is_cancelled(), self.timeout, self.stall);
        let Outcome::Failed { error, summary, .. } = &mut answer else { return answer };
        if agent != "claude" || !is_auth_error(error) {
            return answer;
        }
        let subscription = self.agents.read().await.iter().find(|a| {
            a.id == agent && a.installed && a.logged_in == Some(true) && a.auth.as_deref() == Some(detect::SUBSCRIPTION)
        }).cloned();
        let Some(subscription) = subscription else { return answer };
        let check = {
            let mut active = self.claude_confirmation.lock().unwrap();
            if active.initialized() {
                *active = Arc::default();
            }
            active.clone()
        };
        let mcp = self.mcp.clone();
        let env = child_env(&self.paths.home);
        // Each task can stop waiting independently. The bounded probe still finishes saving the login.
        let probe = tokio::spawn(async move {
            *check.get_or_init(|| async {
                matches!(mcp.load_quota(&subscription, &env).await, QuotaProbeOutcome::Quota(q) if !q.buckets.is_empty())
            }).await
        });
        let checked = tokio::select! {
            biased;
            _ = cancel.cancelled() => return outcome(result, true, self.timeout, self.stall),
            checked = probe => checked,
        };
        if matches!(checked, Ok(true)) {
            // Do not replay the edit. The engine also uses this error to decide whether to disconnect Claude.
            if summary.as_deref() == Some(error.as_str()) {
                *summary = None;
            }
            *error = "Claude couldn’t finish this request. Try again.".into();
        }
        answer
    }

    /// Mark a CLI assistant signed out immediately after a run fails with an auth error so this host stops claiming
    /// doomed tasks for it, side-check listeners stop choosing it, and Settings/picker offer sign-in right away.
    pub(super) async fn mark_agent_signed_out(&self, agent_id: &str) {
        if !super::types::CLI_AGENTS.contains(&agent_id) {
            return;
        }
        let changed = {
            let mut agents = self.agents.write().await;
            match agents.iter_mut().find(|a| a.id == agent_id && a.installed) {
                Some(agent) if agent.logged_in != Some(false) || agent.quota.is_some() => {
                    agent.logged_in = Some(false);
                    agent.quota = None;
                    true
                }
                _ => false,
            }
        };
        if changed {
            self.last_quota_at.lock().unwrap().remove(agent_id);
            log::warn!("[host] auth-invalidated");
            if !self.cancel.is_cancelled() {
                self.heartbeat().await;
                self.emit_status();
            }
        }
    }
}

fn log_exit(task: &str, exit_code: Option<i32>) {
    let exit = exit_code.map(|n| format!(" exitCode={n}")).unwrap_or_default();
    log::info!("[host] task-ended task={task}{exit}");
}

pub(super) fn log_completion(task_id: &str, request: &CompleteTaskRequest, ack: Option<&api::CompletionAck>, elapsed_ms: u128) {
    let state = ack.and_then(|ack| ack.state.as_deref()).filter(|state| {
        matches!(*state, "queued" | "claimed" | "running" | "waiting_for_user" | "done" | "failed" | "cancelled")
    });
    let superseded = request.if_started_at.as_deref().zip(ack.and_then(|ack| ack.started_at.as_deref()))
        .is_some_and(|(requested, saved)| requested != saved);
    let outcome = match (ack, state) {
        (None, _) => "undelivered",
        _ if superseded => "superseded",
        (Some(_), None) => "unconfirmed",
        (_, Some(state)) if state == request.state => "accepted",
        _ => "changed",
    };
    let level = if outcome == "undelivered" || state == Some("failed") { log::Level::Warn } else { log::Level::Info };
    let attempt = request.if_started_at.as_deref().unwrap_or("unknown");
    let changes = ack.map_or(0, |ack| ack.change_ids.len());
    let reason = if request.state == "failed" {
        request.error.as_deref().and_then(crate::logs::safe_error_code)
            .map(|code| format!(" code={code}")).unwrap_or_default()
    } else { String::new() };
    log::log!(level, "[host] completion task={task_id} attempt={attempt} requested={} state={} outcome={outcome} elapsedMs={elapsed_ms} changes={changes}{reason}",
        request.state, state.unwrap_or("unknown"));
}

fn log_question(task: &Task, outcome: &str) {
    let level = if outcome == "undelivered" { log::Level::Warn } else { log::Level::Info };
    let attempt = task.started_at.as_deref().unwrap_or("unknown");
    log::log!(level, "[host] question task={} attempt={attempt} outcome={outcome}", task.id);
}

/// True when `haystack` contains `needle` as a standalone ASCII word (not embedded inside digits or letters).
fn has_ascii_word(haystack: &str, needle: &str) -> bool {
    let bytes = haystack.as_bytes();
    let mut start = 0;
    while let Some(pos) = haystack[start..].find(needle) {
        let abs = start + pos;
        let before_ok = abs == 0 || !bytes[abs - 1].is_ascii_alphanumeric();
        let after = abs + needle.len();
        let after_ok = after == bytes.len() || !bytes[after].is_ascii_alphanumeric();
        if before_ok && after_ok {
            return true;
        }
        start = abs + needle.len();
    }
    false
}

/// True when an agent error indicates the CLI is signed out or its token/credentials were rejected.
/// Mirrors `agent_not_signed_in` in `apps/server/src/telemetry/failureReason.ts`.
pub(super) fn is_auth_error(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    const PHRASES: &[&str] = &[
        "not logged in",
        "not signed in",
        "please run /login",
        "please log in",
        "please login",
        "please sign in",
        "log in again",
        "login again",
        "sign in again",
        "run /login",
        "run agy login",
        "run codex login",
        "run claude login",
        "invalid api key",
        "invalid api_key",
        "invalid api-key",
        "invalid x-api-key",
        "invalid bearer",
        "invalid authentication",
        "authentication_error",
        "authentication required",
        "authentication failed",
        "authentication error",
        "failed to authenticate",
        "unauthenticated",
        "not authenticated",
        "unauthorized",
        "unauthorised",
        "missing bearer or basic authentication",
        "token has expired",
        "token expired",
        "token has been revoked",
        "token is invalid",
        "credentials are missing",
        "credentials are invalid",
        "credentials are expired",
        "credentials missing",
        "credentials invalid",
        "credentials expired",
    ];
    PHRASES.iter().any(|needle| lower.contains(needle))
        || has_ascii_word(&lower, "401")
        || lower.contains(" /login")
        || lower.starts_with("/login")
}

/// Replace raw CLI/HTTP auth dumps with a clear sentence telling the editor which model to sign back in to.
pub(super) fn plain_auth_error(agent: &str, error: &str) -> Option<String> {
    if !is_auth_error(error) {
        return None;
    }
    let name = match agent {
        "claude" => "Claude Code",
        "codex" => "Codex",
        "gemini" => "Gemini",
        "opencode" => return Some("Run opencode auth login in a terminal, then refresh models in Scarlet.".into()),
        _ => return None,
    };
    Some(format!("Not signed in to {name}. Sign in to {name} in Settings, then try again."))
}

/// True when an agent error reports that the selected model isn't available for this account/CLI.
pub(super) fn is_model_unavailable_error(error: &str) -> bool {
    let lower = error.to_ascii_lowercase();
    (lower.contains("model")
        && (lower.contains("not found")
            || lower.contains("not supported")
            || lower.contains("not available")
            || lower.contains("does not exist")
            || lower.contains("may not exist")
            || lower.contains("unavailable")
            || lower.contains("not have access")))
        || lower.contains("model_not_found")
        || lower.contains("no such model")
}

/// What the host does with a run that has ended.
#[derive(Debug, PartialEq)]
pub(super) enum Outcome {
    Cancelled { summary: Option<String> },
    /// The agent asked the editor something: the task pauses, it doesn't complete.
    Question(String),
    Done { summary: String },
    /// `stopped`: the host cut the run short, so the editor can resume it from what it saved.
    Failed { error: String, summary: Option<String>, stopped: bool },
}

/// Read it off the runner's result. `cancelled`: the task or the host was stopped while it ran.
/// A question is the result's alone: the runner drops one the MCP server refused or that had no words, and a copy
/// kept from the CLI's output would post it to the editor all the same.
pub(super) fn outcome(result: &RunResult, cancelled: bool, timeout: Option<Duration>, stall: Option<Duration>) -> Outcome {
    let summary = (!result.summary.is_empty()).then(|| result.summary.clone());
    if cancelled || result.aborted {
        return Outcome::Cancelled { summary };
    }
    if let Some(question) = result.question.clone() {
        return Outcome::Question(question);
    }
    if result.ok {
        return Outcome::Done { summary: summary.unwrap_or_else(|| "Done.".into()) };
    }
    // Say why the host stopped it: a bare "timed out" reads like a stalled tool or network call.
    let error = match (result.stalled, result.timed_out, timeout) {
        (true, _, _) => stalled_reason(stall.unwrap_or_default()),
        (false, true, Some(limit)) => timed_out_reason(limit),
        _ => result.error.clone().unwrap_or_else(|| "agent failed".into()),
    };
    Outcome::Failed { error, summary, stopped: result.timed_out }
}

/// Completion waits for the events still on their way to the engine, but not for ever.
pub(super) async fn drain_events(task_id: &str, consumer: tokio::task::JoinHandle<()>) {
    if tokio::time::timeout(Duration::from_secs(30), consumer).await.is_err() {
        log::warn!("task {task_id}: its events were still being sent after 30 s; completing without the rest");
    }
}

fn minutes(d: Duration) -> String {
    let m = d.as_secs().div_ceil(60).max(1);
    format!("{m} minute{}", if m == 1 { "" } else { "s" })
}

/// The task error for a run stopped at the optional `timeout_minutes` cap. The app reads the minutes from it.
pub(super) fn timed_out_reason(limit: Duration) -> String {
    format!("timed out after {}, the limit for one agent run", minutes(limit))
}

/// The task error for a run stopped because its agent went silent. The app reads the minutes from it.
pub(super) fn stalled_reason(stall: Duration) -> String {
    format!("stalled: the agent wrote nothing for {}", minutes(stall))
}

/// A run's token count so far, sent to the engine at most every two seconds while the agent works. Each report
/// replaces the last for the same claim, as the final one does.
struct LiveUsage {
    base: Arc<StdMutex<Option<usage::AgentUsage>>>,
    latest: Arc<StdMutex<Option<usage::AgentUsage>>>,
    changed: Arc<tokio::sync::Notify>,
    done: CancellationToken,
    sender: StdMutex<Option<tokio::task::JoinHandle<()>>>,
}

impl LiveUsage {
    fn start(api: api::Api, task_id: String, started_at: Option<String>) -> Self {
        let latest: Arc<StdMutex<Option<usage::AgentUsage>>> = Arc::default();
        let changed = Arc::new(tokio::sync::Notify::new());
        let done = CancellationToken::new();
        let sender = {
            let (latest, changed, done) = (latest.clone(), changed.clone(), done.clone());
            tokio::spawn(async move {
                loop {
                    tokio::select! {
                        _ = changed.notified() => {}
                        _ = done.cancelled() => break,
                    }
                    let Some(now) = latest.lock().unwrap().take() else { continue };
                    if let Err(e) = api.post_task_usage(&task_id, started_at.as_deref(), &now).await {
                        log::debug!("task {task_id}: live usage report failed: {e}");
                    }
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_secs(2)) => {}
                        _ = done.cancelled() => break,
                    }
                }
            })
        };
        LiveUsage { base: Arc::default(), latest, changed, done, sender: StdMutex::new(Some(sender)) }
    }

    /// What the runner reports, added to the tokens of an earlier attempt in the same claim.
    fn sink(&self) -> runner::UsageSink {
        let (base, latest, changed) = (self.base.clone(), self.latest.clone(), self.changed.clone());
        Arc::new(move |u| {
            *latest.lock().unwrap() = usage::add_usage(base.lock().unwrap().clone(), Some(u));
            changed.notify_one();
        })
    }

    fn set_base(&self, base: Option<usage::AgentUsage>) {
        *self.base.lock().unwrap() = base;
    }

    /// Waits for a report in flight, so none lands after the final one.
    async fn stop(&self) {
        self.done.cancel();
        let sender = self.sender.lock().unwrap().take();
        if let Some(sender) = sender {
            let _ = sender.await;
        }
    }
}
