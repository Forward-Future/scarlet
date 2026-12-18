//! Claude receives the opening message on stdin. A side check can call only Scarlet MCP tools; a request has its shell,
//! file and web tools too.

pub(super) mod command;
mod events;
mod plan;
#[cfg(test)]
mod tests;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::BufRead;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex, OnceLock};

use serde_json::Value;

use super::runner::{cut_short, exit_error, parse_json_object, report_usage, write_files, RunOptions};
use super::spawn::spawn_lines;
use super::usage::{add_usage, claude_usage, AgentUsage};
use super::usage_steps::{report_steps, steps_report, StepTokens, StepsReport};
use super::types::{tail_summary, RunResult, CONTROL_DIR};
use super::workspace::{claude_config_dir, claude_project_dir, real_path};
use command::{build_claude_command, can_run_bare, strip_compat_flag, unsupported_compat_flag, with_tool_timeout, COMPAT_FLAGS};
use events::parse_claude_line;
use plan::ClaudePlan;

/// Identity of a Claude CLI binary on disk so cached flag fallbacks reset as soon as the user updates the CLI.
type BinStamp = (String, u64, u128);

fn bin_stamp(bin: &str) -> BinStamp {
    let meta = std::fs::metadata(bin).ok();
    let len = meta.as_ref().map_or(0, |m| m.len());
    let modified = meta
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos());
    (bin.to_string(), len, modified)
}

fn unsupported_flags_cache() -> &'static Mutex<HashMap<BinStamp, Vec<&'static str>>> {
    static CACHE: OnceLock<Mutex<HashMap<BinStamp, Vec<&'static str>>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Debug, Default, Clone)]
pub struct ClaudeState {
    pub texts: Vec<String>,
    pub result: Option<String>,
    pub result_is_error: bool,
    /// A good result is in and no turn has begun since: the CLI only waits for a command it left running.
    pub answered: bool,
    /// A question call waiting for its result: its tool use id, the tool's name and the words it asks.
    pub pending_question: Option<(String, String, String)>,
    pub question: Option<String>,
    pub question_posted: bool,
    /// Set when the tool_result for the question arrived, or Scarlet's MCP server failed: the runner should stop the process.
    pub should_stop: bool,
    /// Scarlet's MCP server as the init line reported it ("connected", "failed", …), when it was listed.
    pub mcp_status: Option<String>,
    pub session_id: Option<String>,
    /// The CLI opened a session. A resume that finds none fails before this.
    pub started: bool,
    pub model: Option<String>,
    /// What the result lines so far add up to, or an older Claude Code's last one.
    pub usage: Option<AgentUsage>,
    /// How many of the messages, in `message_order`, those lines cover, helpers' included.
    pub counted: usize,
    /// Per API message, by message id: the run's tokens as it works, and all there is of what no result line covers.
    pub message_usage: BTreeMap<String, AgentUsage>,
    /// The API message being written now, by the helper call it is for (empty for the run's own).
    pub streaming: BTreeMap<String, String>,
    /// Chronological order of API message ids observed, for per-step cache-miss analysis.
    pub message_order: Vec<String>,
    /// The messages of helpers, by id: their tokens are the run's, their steps aren't.
    pub helper_messages: HashSet<String>,
    /// The agent's own plan, when the CLI was launched with its to-do tools.
    pub plan: ClaudePlan,
    /// Whether Claude Code is currently compacting the session's context.
    pub compacting: bool,
    /// Helper calls of a type Scarlet doesn't give, by tool use id; one that runs stops the run (`STRAY_HELPER`).
    pub stray_helpers: HashSet<String>,
    pub stray_helper_ran: bool,
}

/// Why a run whose Scarlet MCP server failed has failed: Claude Code carries on without it and calls the run a success.
const MCP_FAILED: &str = "Scarlet's MCP server failed to start, so Claude Code had no editing tools.";
/// Why a run that started a helper Scarlet doesn't give has failed.
pub(crate) const STRAY_HELPER: &str = "Claude Code started a helper Scarlet doesn't give, which could change the edit, so Scarlet stopped the run.";

/// The run's usage: what its result lines add up to, and the messages seen since the last one. An older Claude Code's
/// lines cover one turn and leave helpers out, so there the messages count wherever they say more.
pub fn claude_run_usage(st: &ClaudeState, model: Option<&str>) -> Option<AgentUsage> {
    let seen = st.message_order.iter().skip(st.counted).map(|id| st.message_usage.get(id).cloned()).fold(None, add_usage);
    match (st.usage.clone(), seen) {
        (Some(result), Some(seen)) if st.counted == 0 => Some(result.most(&seen)),
        (counted, seen) => add_usage(counted, seen),
    }
    .map(|u| u.or_model(model))
}

/// Give the messages no result line covers the counts they ended with. A run stopped for its question or by the editor
/// prints no result line, but Claude Code saves each message as it ended: the run's own in its session, and each
/// helper's in a file beside it. A message that isn't there keeps the count it was printed with.
fn take_final_counts(st: &mut ClaudeState, opts: &RunOptions) {
    let open: HashSet<&str> = st.message_order.iter().skip(st.counted).map(String::as_str).collect();
    let Some(session) = st.session_id.as_ref().or(opts.resume_session.as_ref()).filter(|_| !open.is_empty()) else { return };
    let Some(dir) = claude_config_dir(&opts.env, &crate::util::home_dir()).zip(real_path(&opts.cwd)).and_then(|(claude, cwd)| claude_project_dir(&cwd, &claude)) else { return };
    let helpers = std::fs::read_dir(dir.join(session).join("subagents")).into_iter().flatten().flatten().map(|entry| entry.path());
    for path in std::iter::once(dir.join(format!("{session}.jsonl"))).chain(helpers.filter(|path| path.extension().is_some_and(|ext| ext == "jsonl"))) {
        let Ok(file) = std::fs::File::open(path) else { continue };
        for line in std::io::BufReader::new(file).split(b'\n').map_while(Result::ok) {
            // The other lines can hold whole pictures.
            let Some(saved) = std::str::from_utf8(&line).ok().filter(|line| line.contains("\"assistant\"")).and_then(parse_json_object) else { continue };
            let message = saved.get("message").filter(|_| saved.get("type").and_then(Value::as_str) == Some("assistant"));
            let id = message.and_then(|m| m.get("id")).and_then(Value::as_str).filter(|id| open.contains(id));
            let Some(seen) = id.and_then(|id| st.message_usage.get_mut(id)) else { continue };
            if let Some(ended) = claude_usage(message.and_then(|m| m.get("usage")), seen.model.as_deref()).filter(|ended| ended.output_tokens > seen.output_tokens) {
                *seen = ended;
            }
        }
    }
}

/// Per-step context and cache-miss summary from Claude's chronological API messages, helpers' left out.
pub fn claude_steps_report(st: &ClaudeState) -> Option<StepsReport> {
    let steps: Vec<StepTokens> = st
        .message_order
        .iter()
        .filter(|id| !st.helper_messages.contains(*id))
        .enumerate()
        .filter_map(|(idx, id)| st.message_usage.get(id).map(|u| StepTokens::from_usage(u, Some((idx + 1) as u64))))
        .collect();
    steps_report(&steps)
}

/// Whether a pre-start failure indicates Claude Code's OS sandbox couldn't start (for example, Linux without bubblewrap).
fn sandbox_unavailable_failure(stderr: &str, result: Option<&str>) -> bool {
    let combined = format!("{stderr}\n{}", result.unwrap_or("")).to_ascii_lowercase();
    combined.contains("sandbox") && ["unavailable", "bubblewrap", "bwrap", "socat", "not supported", "cannot start", "failed to start"]
        .iter()
        .any(|needle| combined.contains(needle))
}

pub async fn run_claude(mut opts: RunOptions) -> RunResult {
    let bin = match opts.prepare_cli("claude") {
        Ok(b) => b,
        Err(e) => return RunResult::failed(format!("{e:#}")),
    };
    // Keep the launchers alive while they are on PATH, including when a retry disables shell access.
    let mut shell = opts.workspace.is_some();
    // Claude Code has no native OS sandbox on Windows; never expose an unsandboxed shell under `dontAsk`.
    if cfg!(windows) && shell {
        shell = false;
        opts.refresh_prompt_without_shell().await;
    }
    let tmp_dir = opts.cwd.join(CONTROL_DIR);
    let build_cmd = |o: &RunOptions, workspace: Option<&super::types::Workspace>| {
        let mut cmd = build_claude_command(o.model.as_deref(), o.effort.as_deref(), o.service_tier.as_deref(), &o.system_prompt, &o.instruction, o.resume_session.as_deref(), can_run_bare(&o.env), o.plan, workspace, &o.mcp, &bin, &tmp_dir);
        if let Some(jpeg) = &o.prompt_jpeg {
            cmd.args.extend(["--input-format".into(), "stream-json".into()]);
            let message = serde_json::json!({ "type": "user", "message": { "role": "user", "content": [
                { "type": "text", "text": o.instruction },
                { "type": "image", "source": { "type": "base64", "media_type": "image/jpeg", "data": jpeg } }
            ] } });
            cmd.stdin = Some(format!("{message}\n"));
        }
        // A run on Ollama, LM Studio or OpenRouter keeps to it whatever the editor's own Claude Code settings say.
        if let Some(env) = super::providers::settings_env(&o.agent, &o.env) {
            command::add_settings_env(&mut cmd, &env);
        }
        // Helpers watch, hear and read for a request, which has its workspace; a side check has none.
        if workspace.is_some() {
            command::add_helpers(&mut cmd, &o.helper_tools);
        }
        cmd
    };
    let mut cmd = build_cmd(&opts, opts.workspace.as_ref().filter(|_| shell));
    if let Err(e) = write_files(&cmd.files).await {
        return RunResult::failed(format!("{e:#}"));
    }

    let stamp = bin_stamp(&cmd.file);
    if let Some(known) = unsupported_flags_cache().lock().unwrap().get(&stamp).cloned() {
        for flag in known {
            strip_compat_flag(&mut cmd.args, flag);
        }
    }

    for _ in 0..=(COMPAT_FLAGS.len() + 1) {
        let st = Arc::new(Mutex::new(ClaudeState::default()));
        let st2 = st.clone();
        let on_event = opts.on_event.clone();
        let on_usage = opts.on_usage.clone();
        let mut sent_usage = None;
        let model = opts.model.clone();
        let resuming = opts.resume_session.is_some();
        let mut spawn = opts.spawn_options(cmd.stdin.clone());
        let answered = spawn.answered.clone();
        let handler = Box::new(move |line: &str| -> bool {
            let mut s = st2.lock().unwrap();
            for ev in parse_claude_line(line, &mut s) {
                // A resume that finds no session falls back to a fresh run. Keep its error out of the task log.
                if resuming && !s.started && ev.kind == "error" {
                    continue;
                }
                on_event(ev);
            }
            report_usage(&on_usage, &mut sent_usage, claude_run_usage(&s, model.as_deref()));
            answered.store(s.answered, Ordering::Relaxed);
            // The question is posted, or there are no tools: stop the agent instead of letting it ramble.
            std::mem::take(&mut s.should_stop)
        });
        spawn.env = with_tool_timeout(&opts.env);
        if opts.extended_cache_ttl
            && opts.agent == "claude"
            && !spawn.env.contains_key("ENABLE_PROMPT_CACHING_1H")
            && !spawn.env.contains_key("DISABLE_PROMPT_CACHING")
        {
            spawn.env.insert("ENABLE_PROMPT_CACHING_1H".into(), "1".into());
        }
        let mut outcome = match spawn_lines(&cmd.file, &cmd.args, spawn, handler).await {
            Ok(o) => o,
            Err(e) => return RunResult::failed(format!("{e:#}")),
        };

        let mut s = st.lock().unwrap().clone();
        take_final_counts(&mut s, &opts);
        if s.answered {
            // Whichever limit ended that wait, the request was done.
            (outcome.timed_out, outcome.stalled) = (false, false);
        }
        let session = RunResult {
            session_id: s.session_id.clone().or_else(|| opts.resume_session.clone().filter(|_| s.started)),
            usage: claude_run_usage(&s, opts.model.as_deref()),
            ..Default::default()
        };
        if let Some(result) = cut_short(&s.texts, s.question.as_ref(), s.question_posted, &outcome, &session) {
            if let Some(report) = claude_steps_report(&s) {
                report_steps("claude", &report, &opts.on_event);
            }
            return result;
        }
        let mcp_failed = s.mcp_status.as_deref() == Some("failed");
        let ok = !mcp_failed && !s.stray_helper_ran && !s.result_is_error && (outcome.code == Some(0) || s.result.is_some());
        if !ok && !s.started && !mcp_failed && shell && sandbox_unavailable_failure(&outcome.stderr, s.result.as_deref()) {
            log::warn!("claude sandbox unavailable; retrying without shell tools");
            shell = false;
            opts.refresh_prompt_without_shell().await;
            cmd = build_cmd(&opts, None);
            if let Some(known) = unsupported_flags_cache().lock().unwrap().get(&stamp).cloned() {
                for flag in known {
                    strip_compat_flag(&mut cmd.args, flag);
                }
            }
            if let Err(e) = write_files(&cmd.files).await {
                return RunResult::failed(format!("{e:#}"));
            }
            continue;
        }
        if !ok && !s.started && !mcp_failed && !s.result_is_error {
            if let Some(flag) = unsupported_compat_flag(&outcome.stderr) {
                if strip_compat_flag(&mut cmd.args, flag) {
                    let mut cache = unsupported_flags_cache().lock().unwrap();
                    let entry = cache.entry(stamp.clone()).or_default();
                    if !entry.contains(&flag) {
                        entry.push(flag);
                    }
                    log::warn!("claude CLI rejected {flag}; retrying without it");
                    continue;
                }
            }
        }
        if let Some(report) = claude_steps_report(&s) {
            report_steps("claude", &report, &opts.on_event);
        }
        let summary = match s.result.as_deref() {
            Some(r) if !r.is_empty() => r.to_string(),
            _ => tail_summary(&s.texts),
        };
        let error = if ok {
            None
        } else if s.stray_helper_ran {
            Some(STRAY_HELPER.into())
        } else if mcp_failed {
            Some(MCP_FAILED.into())
        } else if s.result_is_error {
            s.result.clone()
        } else {
            Some(exit_error("claude", &outcome))
        };
        let resume_failed = !ok && opts.resume_session.is_some() && !s.started && !error.as_deref().is_some_and(super::task_runner::is_auth_error);
        return RunResult { ok, summary, error, exit_code: outcome.code, resume_failed, ..session };
    }
    RunResult::failed("claude exited before starting")
}
