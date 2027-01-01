//! Run a Codex edit over App Server stdio, in a thread kept in the run's private Codex home so an answer or a resume
//! after a quit carries on in it. `codex exec --json`, whose threads are ephemeral, remains available when App Server
//! cannot use Scarlet's isolated configuration.

mod command;
mod events;
mod quota;
mod sign_in;
#[cfg(test)]
mod tests;

use std::path::Path;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use crate::util::{env_get, env_remove_ci, home_dir, now_iso};
use super::codex_app_server::run_app_server;
use super::detect::has_api_key;
use super::runner::{cut_short, exit_error, report_usage, write_files, RunOptions};
use super::spawn::spawn_lines;
use super::usage::AgentUsage;
use super::usage_steps::{report_steps, steps_report, StepTokens};
use super::types::{tail_summary, PlanStep, RunResult};
use command::{app_server_args_with_fallback, build_codex_command_with_fallback, codex_executable};
#[cfg(test)]
use command::build_codex_command;
use events::{app_server_events, parse_codex_line};
use quota::parse_codex_rate_limits_notification;
pub use sign_in::{settle as settle_sign_in, settle_all as settle_sign_ins};
use sign_in::CopiedSignIn;

#[derive(Debug, Default, Clone)]
pub struct CodexState {
    pub texts: Vec<String>,
    pub last_message: Option<String>,
    final_message: Option<String>,
    pub question: Option<String>,
    /// The item of the question call `question` came from, which its result settles.
    question_item: Option<Value>,
    pub question_posted: bool,
    pub should_stop: bool,
    pub failed: Option<String>,
    /// The latest reconnect notice. Codex recovers from most, so it fails the run only if nothing else explains a failure.
    pub retry_notice: Option<String>,
    pub turn_completed: bool,
    pub usage: Option<AgentUsage>,
    turn_requested: bool,
    model: Option<String>,
    /// The thread this run works in: the session a later run of the same task resumes.
    thread_id: Option<String>,
    /// The plan last passed on, so one Codex repeats isn't sent twice.
    pub plan: Option<Vec<PlanStep>>,
    /// Whether this Codex reports a compaction as an item, so its older `thread/compacted` notice isn't a second one.
    compaction_items: bool,
    /// The run carries on in a thread an earlier run left (`thread/resume`).
    resumed: bool,
    /// What a resumed thread had counted before this run, taken off each count it reports: the engine adds one count
    /// per run, so a total that carried the earlier runs' tokens would count them twice.
    usage_base: Option<AgentUsage>,
    /// Last observed thread total usage, to deduplicate repeated token notifications per step.
    last_total_usage: Option<AgentUsage>,
    /// Per-step token snapshots observed via `thread/tokenUsage/updated` `last`, for cache-miss reporting.
    pub steps: Vec<StepTokens>,
}

/// The run's own Codex home, beside its task folder: outside the folder the agent may write to, and the same for every
/// attempt at the task (the folder is keyed by the run's first task id), so a run cut short or paused on a question
/// resumes its thread. The host removes it with the run's other leftovers once the task lands, and the task folders'
/// prune takes one left behind.
pub fn codex_home_dir(run_dir: &Path) -> std::path::PathBuf {
    let name = run_dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    run_dir.with_file_name(format!("{name}.codex"))
}

/// The run's Codex home, and the copied sign-in kept in step there while the run lasts.
struct RunHome {
    path: std::path::PathBuf,
    _copy: Option<CopiedSignIn>,
}

/// Homes of users whose sign-in a test has refused to link, as a standard Windows account does.
#[cfg(test)]
static NO_LINKS: Mutex<Vec<std::path::PathBuf>> = Mutex::new(Vec::new());

/// Share the user's Codex sign-in and its lock with the isolated CODEX_HOME through symbolic links. Standard Windows
/// accounts (without symlink privilege / Developer Mode) can't make those, and Codex won't save a renewed sign-in to a
/// hard-linked file, so there the run gets a copy kept in step with the user's.
fn share_codex_auth(user_home: &Path, home: std::path::PathBuf, allow_copy: bool) -> std::io::Result<RunHome> {
    #[cfg(test)]
    let refused = NO_LINKS.lock().unwrap().iter().any(|h| h == user_home);
    #[cfg(not(test))]
    let refused = false;
    let (auth, own) = (user_home.join("auth.json"), home.join("auth.json"));
    if cfg!(windows) || refused {
        sign_in::release(&home)?;
        if std::fs::symlink_metadata(&own).is_ok() {
            std::fs::remove_file(&own)?;
        }
        #[cfg(windows)]
        let linked = !refused && std::os::windows::fs::symlink_file(&auth, &own).is_ok();
        #[cfg(not(windows))]
        let linked = false;
        if !linked {
            let copy = CopiedSignIn::start(user_home, &home)?;
            return Ok(RunHome { path: home, _copy: Some(copy) });
        }
    } else {
        sign_in::settle(&home);
        link_codex_auth_file(&auth, &own, false, allow_copy)?;
    }
    link_codex_auth_file(&user_home.join("auth.lock"), &home.join("auth.lock"), true, allow_copy)?;
    Ok(RunHome { path: home, _copy: None })
}

/// Link a Codex auth/lock file into the run's isolated CODEX_HOME. Where Windows linked the sign-in but refuses to
/// link its lock, the lock falls back to an NTFS hard link, and optionally a copy for `codex exec`.
pub(super) fn link_codex_auth_file(from: &Path, to: &Path, create_if_missing: bool, allow_copy: bool) -> std::io::Result<()> {
    if std::fs::symlink_metadata(to).is_ok() {
        std::fs::remove_file(to)?;
    }
    #[cfg(unix)]
    {
        let _ = (create_if_missing, allow_copy);
        std::os::unix::fs::symlink(from, to)
    }
    #[cfg(windows)]
    {
        if std::os::windows::fs::symlink_file(from, to).is_ok() {
            return Ok(());
        }
        if create_if_missing && !from.exists() {
            match std::fs::OpenOptions::new().write(true).create_new(true).open(from) {
                Ok(_) => {}
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(err) => return Err(err),
            }
        }
        match std::fs::hard_link(from, to) {
            Ok(()) => Ok(()),
            Err(_) if allow_copy && from.is_file() => {
                std::fs::copy(from, to)?;
                Ok(())
            }
            Err(err) => Err(err),
        }
    }
}

/// App Server reads user configuration from CODEX_HOME. Give it a private directory
/// with the existing login and its write lock linked so Codex still owns token refreshes.
fn isolated_codex_home(opts: &RunOptions) -> std::result::Result<RunHome, &'static str> {
    if has_api_key("codex", &opts.env) {
        return Err("api_key");
    }
    // A task must not be able to supply its own App Server configuration or MCP servers.
    match std::fs::symlink_metadata(opts.cwd.join(".codex")) {
        Ok(_) => return Err("project_config"),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err("isolation_unavailable"),
    }
    let codex_home = env_get(&opts.env, "CODEX_HOME").filter(|home| !home.is_empty()).map(std::path::PathBuf::from)
        .unwrap_or_else(|| home_dir().join(".codex"));
    let codex_home = opts.cwd.join(codex_home).canonicalize().map_err(|_| "home_unavailable")?;
    let auth = codex_home.join("auth.json");
    let metadata = auth.metadata().map_err(|_| "auth_unavailable")?;
    if !metadata.is_file() || metadata.len() == 0 { return Err("auth_unavailable"); }
    let home = codex_home_dir(&opts.cwd);
    crate::config::private_directory(&home).map_err(|_| "isolation_unavailable")?;
    // Only Scarlet writes configuration here. Codex's own state (its threads and their database) stays.
    for config in ["config.toml", "managed_config.toml"] {
        if std::fs::symlink_metadata(home.join(config)).is_ok() { return Err("isolation_unavailable"); }
    }
    // Linked again on each run: the login may have moved since the last one.
    share_codex_auth(&codex_home, home, false).map_err(|_| "isolation_unavailable")
}

/// `codex exec` reads the user's own `AGENTS.md` from their Codex home, even with `--ignore-user-config` and
/// `--ignore-rules`, so their personal instructions for their own chats with Codex would reach the run. It gets the
/// run's own home too, with the file-backed login linked, wherever its login is an API key or that file: a login kept
/// anywhere else stays in the user's home, so the run still signs in.
fn exec_codex_home(opts: &RunOptions) -> Option<RunHome> {
    let user_home = env_get(&opts.env, "CODEX_HOME").filter(|home| !home.is_empty()).map(std::path::PathBuf::from)
        .unwrap_or_else(|| home_dir().join(".codex"));
    let user_home = opts.cwd.join(user_home).canonicalize().ok();
    let auth = user_home.as_ref().map(|home| home.join("auth.json")).filter(|auth| auth.metadata().is_ok_and(|m| m.is_file() && m.len() > 0));
    if auth.is_none() && !has_api_key("codex", &opts.env) { return None; }
    let home = codex_home_dir(&opts.cwd);
    crate::config::private_directory(&home).ok()?;
    if let (Some(user_home), Some(_)) = (user_home, auth) {
        return share_codex_auth(&user_home, home, true).ok();
    }
    Some(RunHome { path: home, _copy: None })
}

async fn try_app_server_once(opts: &RunOptions, bin: &str, home: &Path, mxc_fallback: bool) -> std::result::Result<Option<RunResult>, String> {
    let mut spawn = opts.spawn_options(None);
    env_remove_ci(&mut spawn.env, &["CODEX_HOME", "CODEX_SQLITE_HOME"]);
    spawn.env.insert("CODEX_HOME".into(), home.to_string_lossy().into_owned());
    // The child already starts in the task directory. Passing cwd explicitly on thread/start
    // can make Codex trust a project and load its local configuration.
    // Deliver the static system prompt via `developerInstructions` on `thread/start` (not `AGENTS.md`, which Codex
    // wraps with the unique per-task cwd) and omit it on `thread/resume` so the resumed thread keeps its cached prefix.
    let mut thread = json!({ "model": opts.model, "serviceTier": opts.service_tier });
    let mut input = vec![json!({ "type": "text", "text": opts.instruction, "text_elements": [] })];
    if let Some(jpeg) = &opts.prompt_jpeg {
        input.push(json!({ "type": "image", "url": format!("data:image/jpeg;base64,{jpeg}") }));
    }
    let mut turn = json!({ "input": input });
    if opts.resume_session.is_none() {
        thread["developerInstructions"] = json!(opts.system_prompt);
    }
    if mxc_fallback {
        // This turn uses Scarlet's MCP server. It needs no local environment to discover AGENTS.md.
        if opts.resume_session.is_none() { thread["environments"] = json!([]); }
        turn["environments"] = json!([]);
    }
    let st = Arc::new(Mutex::new(CodexState { resumed: opts.resume_session.is_some(), ..Default::default() }));
    let live_state = st.clone();
    let (on_event, on_usage, on_quota) = (opts.on_event.clone(), opts.on_usage.clone(), opts.on_quota.clone());
    let requested_model = opts.model.clone();
    let show_plan = opts.plan;
    let mut sent_usage = None;
    let executable = codex_executable(bin);
    let outcome = run_app_server(executable.as_deref().unwrap_or(bin), &app_server_args_with_fallback(opts, executable.as_deref(), mxc_fallback), spawn, thread, turn, Box::new(move |method, params| {
        if method == "account/rateLimits/updated" {
            if let (Some(sink), Some(quota)) = (&on_quota, parse_codex_rate_limits_notification(params, &now_iso())) {
                sink(quota);
            }
            return false;
        }
        let mut state = live_state.lock().unwrap();
        for event in app_server_events(method, params, &mut state) {
            if show_plan || event.kind != "plan" { on_event(event); }
        }
        report_usage(&on_usage, &mut sent_usage, state.usage.clone().map(|usage| usage.or_model(requested_model.as_deref())));
        std::mem::take(&mut state.should_stop)
    }), opts.resume_session.as_deref()).await;
    let mut state = std::mem::take(&mut *st.lock().unwrap());
    let outcome = match outcome {
        Ok(outcome) => outcome,
        Err(error) if !state.turn_requested && !opts.cancel.is_cancelled() => {
            let message = format!("{error:#}");
            if !mxc_fallback && is_mxc_unavailable(&message) {
                return Err(message);
            }
            // A missing thread can start afresh. A rejected sign-in would fail again with the same credentials.
            if opts.resume_session.is_some() && !super::task_runner::is_auth_error(&message) {
                log_fallback(opts, super::codex_app_server::fallback_reason(&error));
                return Ok(Some(RunResult { resume_failed: true, error: Some(message), ..Default::default() }));
            }
            if is_terminal_codex_error(&message) {
                return Ok(Some(RunResult::failed(message)));
            }
            log_fallback(opts, super::codex_app_server::fallback_reason(&error));
            return Ok(None);
        }
        Err(error) => {
            if state.failed.is_none() { state.failed = Some(format!("{error:#}")); }
            super::spawn::SpawnOutcome { aborted: opts.cancel.is_cancelled(), ..Default::default() }
        }
    };
    if let Some(report) = steps_report(&state.steps) {
        report_steps("codex", &report, &opts.on_event);
    }
    let last = state.final_message.take().or_else(|| state.last_message.take());
    Ok(Some(codex_result(state, opts.model.as_deref(), &outcome, last, false)))
}

/// Whether Codex rejected Scarlet's Windows MXC sandbox because this machine or CLI does not support MXC
/// (for example Windows 10 or Windows 11 22H2/23H2 prior to Build 26100, or an older Codex CLI).
pub(super) fn is_mxc_unavailable(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("native mxc is unavailable")
        || lower.contains("failed to prepare mxc sandbox")
        || (lower.contains("unknown variant") && lower.contains("mxc"))
}

/// Errors returned by Codex App Server that indicate an account/model/limit or host-sandbox rejection rather than
/// an App Server startup or protocol incompatibility, so falling back to `codex exec` would only repeat the failure.
pub(super) fn is_terminal_codex_error(message: &str) -> bool {
    if is_mxc_unavailable(message) || super::task_runner::is_auth_error(message) {
        return true;
    }
    let lower = message.to_ascii_lowercase();
    lower.contains("not supported when using codex")
        || lower.contains("model_not_found")
        || lower.contains("unsupported model")
        || lower.contains("unknown model")
        || lower.contains("does not exist")
        || lower.contains("not have access")
        || lower.contains("rate limit")
        || lower.contains("usage limit")
}

fn log_fallback(opts: &RunOptions, reason: &str) {
    let task = opts.task.as_deref().unwrap_or("none");
    let attempt = opts.mcp.env.get("SCARLET_TASK_STARTED_AT").map(String::as_str).unwrap_or("unknown");
    let level = if reason == "api_key" { log::Level::Info } else { log::Level::Warn };
    log::log!(level, "[host] codex-fallback task={task} attempt={attempt} reason={reason}");
}

pub async fn run_codex(mut opts: RunOptions) -> RunResult {
    opts.env.extend(opts.mcp.env.clone());
    let bin = match opts.prepare_cli("codex") {
        Ok(b) => b,
        Err(e) => return RunResult::failed(format!("{e:#}")),
    };
    let tmp_dir = opts.cwd.join(".scarlet");
    let _ = tokio::fs::create_dir_all(&tmp_dir).await;
    let mut without_mxc = false;
    // A hard link or an unsettled copy in another task's home would hold up this run's sign-in too.
    if let Some(tasks) = opts.cwd.parent().filter(|dir| dir.file_name().is_some_and(|name| name == super::workspace::TASKS_DIR)) {
        settle_sign_ins(tasks);
    }
    match isolated_codex_home(&opts) {
        Ok(home) => {
            match try_app_server_once(&opts, &bin, &home.path, false).await {
                Ok(Some(result)) => return result,
                Ok(None) => {}
                Err(_) => {
                    without_mxc = true;
                    let task = opts.task.as_deref().unwrap_or("none");
                    log::warn!("[host] codex-mxc-unavailable task={task} fallback=no_shell_unelevated");
                    opts.refresh_prompt_without_shell().await;
                    match try_app_server_once(&opts, &bin, &home.path, true).await {
                        Ok(Some(result)) => return result,
                        Ok(None) => {}
                        Err(message) => return RunResult::failed(message),
                    }
                }
            }
        }
        Err(reason) => {
            log_fallback(&opts, reason);
            // `codex exec` keeps no thread to resume.
            if opts.resume_session.is_some() {
                return RunResult { resume_failed: true, error: Some(format!("Codex could not resume here: {reason}")), ..Default::default() };
            }
        }
    }
    let (result, started) = run_codex_exec(&opts, &bin, &tmp_dir, without_mxc).await;
    if !without_mxc && !started && !result.ok && !opts.cancel.is_cancelled() && result.error.as_deref().is_some_and(is_mxc_unavailable) {
        let task = opts.task.as_deref().unwrap_or("none");
        log::warn!("[host] codex-mxc-unavailable task={task} fallback=exec_no_shell_unelevated");
        opts.refresh_prompt_without_shell().await;
        return run_codex_exec(&opts, &bin, &tmp_dir, true).await.0;
    }
    result
}

async fn run_codex_exec(opts: &RunOptions, bin: &str, tmp_dir: &Path, without_mxc: bool) -> (RunResult, bool) {
    let built = build_codex_command_with_fallback(
        opts.model.as_deref(), opts.effort.as_deref(), opts.service_tier.as_deref(),
        &opts.system_prompt, &opts.instruction, opts.plan, opts.workspace.as_ref(), &opts.mcp, &opts.cwd, bin, tmp_dir, without_mxc,
    );
    if let Err(e) = write_files(&built.cmd.files).await {
        return (RunResult::failed(format!("{e:#}")), false);
    }
    let st = Arc::new(Mutex::new(CodexState::default()));
    let st2 = st.clone();
    let on_event = opts.on_event.clone();
    let on_usage = opts.on_usage.clone();
    let mut sent_usage = None;
    let handler = Box::new(move |line: &str| -> bool {
        let mut s = st2.lock().unwrap();
        for ev in parse_codex_line(line, &mut s) {
            on_event(ev);
        }
        report_usage(&on_usage, &mut sent_usage, s.usage.clone());
        std::mem::take(&mut s.should_stop)
    });
    let mut spawn = opts.spawn_options(built.cmd.stdin.clone());
    let home = exec_codex_home(opts);
    if let Some(home) = &home {
        env_remove_ci(&mut spawn.env, &["CODEX_HOME", "CODEX_SQLITE_HOME"]);
        spawn.env.insert("CODEX_HOME".into(), home.path.to_string_lossy().into_owned());
    }
    let outcome = match spawn_lines(
        &built.cmd.file,
        &built.cmd.args,
        spawn,
        handler,
    )
    .await
    {
        Ok(o) => o,
        Err(e) => return (RunResult::failed(format!("{e:#}")), false),
    };
    let s = st.lock().unwrap().clone();
    let mut last = s.last_message.clone();
    if let Ok(from_file) = tokio::fs::read_to_string(&built.last_message_path).await {
        let t = from_file.trim();
        if !t.is_empty() {
            last = Some(t.to_string());
        }
    }
    let started = s.turn_requested;
    (codex_result(s, opts.model.as_deref(), &outcome, last, true), started)
}

fn codex_result(s: CodexState, model: Option<&str>, outcome: &super::spawn::SpawnOutcome, last: Option<String>, allow_clean_exit: bool) -> RunResult {
    let usage = s.usage.map(|usage| usage.or_model(model));
    // A question carries the thread with it, so the answer resumes it.
    if let Some(result) = cut_short(&s.texts, s.question.as_ref(), s.question_posted, outcome, &RunResult { usage: usage.clone(), session_id: s.thread_id.clone(), ..Default::default() }) {
        return result;
    }
    let ok = s.failed.is_none() && (s.turn_completed || (allow_clean_exit && outcome.code == Some(0)));
    RunResult {
        ok,
        summary: last.unwrap_or_else(|| tail_summary(&s.texts)),
        error: if ok {
            None
        } else {
            Some(s.failed.clone().or_else(|| s.retry_notice.clone()).unwrap_or_else(|| exit_error("codex", outcome)))
        },
        exit_code: outcome.code,
        usage,
        session_id: s.thread_id.clone(),
        ..Default::default()
    }
}
