//! Gemini via Antigravity CLI (`agy acp`), speaking Agent Client Protocol (JSON-RPC 2.0) over stdio.
//! Runs with `--sandbox` and an explicit `session/request_permission` handler: a request's agent may use agy's own
//! shell, file and web tools inside its task folder as well as Scarlet's, and a side check only Scarlet's. Supports model selection,
//! thinking level (`thought_level`) and token usage reporting. After an answer, a quit or a pause the engine
//! asks it to open the run's session again (`session/resume`); a session agy can't open fails the attempt as
//! `resume_failed`, and the run starts afresh with the recap.

mod acp_parse;
mod guard;
#[cfg(test)]
mod guard_tests;
mod offline;
mod transcript;
#[cfg(test)]
mod tests;

pub use acp_parse::{
    acp_mcp_server, build_gemini_command, is_scarlet_mcp_permission, parse_gemini_acp_update, permission_outcome,
    system_prompt_meta, GeminiState,
};
#[cfg(test)]
pub use acp_parse::workspace_permission;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio::sync::{mpsc, OwnedMutexGuard};

use super::detect::has_api_key;
use super::runner::{cut_short, exit_error, parse_json_object, report_usage, EventSink, RunOptions, UsageSink};
use super::spawn::spawn_interactive;
use super::types::{brief_input, non_empty_str, tail_summary, RunResult, RunnerEvent};
use super::usage::{add_usage, gemini_usage, AgentUsage};
use acp_parse::{extract_tool_name, flush_streams, run_permission};
use guard::{clear_config, guard_config, hold_tools, redirect_helpers, Helpers};
pub(in crate::host) use offline::{agy_log_shows_authenticated, agy_log_shows_network_error, is_network_error, LogSnapshot};
use offline::{
    is_session_auth_error, probe_connectivity, wait_for_connectivity, StartupRetryPolicy, WaitOutcome,
    GEMINI_NOT_SIGNED_IN_ERROR, GEMINI_OFFLINE_ERROR, GEMINI_SLOW_START_ERROR,
};
use transcript::{user_gemini_dir, TranscriptUsageTailer};

/// Process-wide gate serializing Gemini (`agy`) startup authentication and probe commands.
///
/// On macOS, `agy` stores its Google OAuth token in the system keychain via `/usr/bin/security -i`
/// (`add-generic-password -U`). Concurrent `agy` processes refreshing an expired access token race on
/// that keychain update (exit 45 / `-25299`), causing `agy` to fall back to a token file inside its
/// `--gemini-dir` and delete the keychain entry. Serializing `agy` auth startup (through `session/new`,
/// plus `agy models`, model-catalog, and quota probes) prevents the race while keeping `session/prompt`
/// turns concurrent.
pub(in crate::host) fn gemini_auth_gate() -> Arc<tokio::sync::Mutex<()>> {
    static GATE: LazyLock<Arc<tokio::sync::Mutex<()>>> =
        LazyLock::new(|| Arc::new(tokio::sync::Mutex::new(())));
    GATE.clone()
}

/// How long a check of the sign-in, the models or the limits waits for its turn at the gate.
const CHECK_WAIT: Duration = Duration::from_secs(15);

#[cfg(test)]
tokio::task_local! {
    /// A shorter `CHECK_WAIT` for one test: the gate is every test's, so none may hold it that long.
    pub(in crate::host) static SHORT_CHECK_WAIT: Duration;
}

/// A check's turn at the gate, or None when it doesn't come in time: a Gemini run stuck on its start may cost what is
/// known of Gemini, not of the other assistants, which are checked with it.
pub(in crate::host) async fn gemini_auth_turn() -> Option<OwnedMutexGuard<()>> {
    let wait = CHECK_WAIT;
    // The other tests' checks queue behind all their runs, which can take longer than that on a busy machine.
    #[cfg(test)]
    let wait = SHORT_CHECK_WAIT.try_with(|short| *short).unwrap_or(4 * wait);
    tokio::time::timeout(wait, gemini_auth_gate().lock_owned()).await.ok()
}

const STOP_GRACE: Duration = Duration::from_secs(2);
/// How many times a run carries on after agy ended Gemini's turn on a tool Scarlet refused.
const MAX_CARRY_ONS: u32 = 4;

/// The name of the tool a permission request is for.
fn permission_tool(params: &Value) -> String {
    params
        .get("toolCall")
        .map(extract_tool_name)
        .unwrap_or_else(|| "tool".to_string())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Step {
    Initialize,
    Authenticate,
    SessionOpen,
    SetModel,
    SetEffort,
    Prompt,
    Done,
    /// The session opened without Scarlet's tools.
    Tools,
}

/// agy gives a session's tools 5 seconds to start. Past that it opens the session without them and says nothing, and the
/// model has none for its whole turn, even when they come up a moment later (agy 1.5.31, 2026-12-15). On a busy Mac a
/// visual pass answered that Scarlet's tools weren't available and ended as if it had finished. So a session that opened
/// without them is closed before anything is asked of the model, and started again this many times in all.
const TOOL_STARTS: u32 = 3;
const NO_TOOLS: &str = "Scarlet's tools took too long to start, so Gemini had nothing to edit with. A very busy computer can cause this. Try again.";

const UNGUARDED: &str = "Gemini didn't start: Scarlet couldn't clear its folder of settings Gemini would run.";

impl Step {
    fn label(self) -> &'static str {
        match self {
            Step::Initialize => "initialize",
            Step::Authenticate => "authenticate",
            Step::SessionOpen => "session_open",
            Step::SetModel => "set_model",
            Step::SetEffort => "set_effort",
            Step::Prompt => "prompt",
            Step::Done => "done",
            Step::Tools => "tools",
        }
    }
}

fn parse_config_options(result: &Value) -> Vec<Value> {
    result
        .get("configOptions")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter(|v| v.is_object()).cloned().collect())
        .unwrap_or_default()
}

/// Default thinking effort Scarlet uses for Gemini runs when the user hasn't picked one.
/// agy defaults `thought_level` to "high" (spending ~20-40 s thinking per tool-loop turn);
/// "medium" matches Codex's default when offered by the session.
const DEFAULT_GEMINI_EFFORT: &str = "medium";

/// Interval for polling `transcript.jsonl` while a prompt turn is active, catching
/// `PLANNER_RESPONSE` writes that flush right after `tool_call` before a slow tool runs.
const TRANSCRIPT_POLL_INTERVAL: Duration = Duration::from_secs(2);

fn config_option_id(opt: &Value) -> Option<&str> {
    non_empty_str(opt.get("id")).or_else(|| non_empty_str(opt.get("configId")))
}

fn config_option_has_value(opt: &Value, value: &str) -> bool {
    let Some(items) = opt.get("options").and_then(Value::as_array) else {
        return false;
    };
    items.iter().any(|item| {
        item.get("value").and_then(Value::as_str) == Some(value)
            || config_option_has_value(item, value)
    })
}

fn find_config_option<'a>(configs: &'a [Value], category: &str, ids: &[&str]) -> Option<&'a Value> {
    configs.iter().find(|c| {
        c.get("category").and_then(Value::as_str) == Some(category)
            || config_option_id(c).is_some_and(|id| ids.contains(&id))
    })
}

#[derive(Debug, Clone)]
struct StartupFailure {
    step: Step,
    code: Option<i64>,
    detail: String,
}

struct AcpSession {
    input: Option<mpsc::UnboundedSender<String>>,
    request_id: u64,
    step: Step,
    tried_api_key_auth: bool,
    startup_failure: Option<StartupFailure>,
    cancel_sent: bool,
    has_api_key: bool,
    cwd: String,
    env: HashMap<String, String>,
    /// The run's own folder for agy's settings and sessions (`gemini_dir`), when it could be made.
    gemini_dir: Option<PathBuf>,
    /// Exact bytes copied from the user's sign-in file into `gemini_dir` before spawning `agy`, if any.
    copied_sign_in: Option<Vec<u8>>,
    /// Held across `agy` startup until `session/new` (or `session/resume`) finishes so concurrent runs
    /// don't race on macOS Keychain updates during token refresh.
    startup_gate: Option<OwnedMutexGuard<()>>,
    mcp_server: Value,
    model_override: Option<String>,
    effort_override: Option<String>,
    resume_session: Option<String>,
    instruction: String,
    prompt_jpeg: Option<String>,
    system_prompt: String,
    /// The engine's words for the turn after a refusal, `{tool}` standing for what was refused.
    refused_tool: Option<String>,
    /// Tools Scarlet refused during the turn under way. agy ends Gemini's turn on a refusal.
    refused: Vec<String>,
    /// The folders a request's programs live in, which its agent may read with agy's own tools, besides its task folder
    /// (`cwd`), where it may also write. None for a side check: Scarlet's tools only.
    read_roots: Option<Vec<String>>,
    /// The one helper this run may start.
    helpers: Helpers,
    carry_ons: u32,
    /// The file Scarlet's tools put down once agy has asked for them.
    ready_file: Option<PathBuf>,
    /// The last start asks the model anyway: an agy that starts the tools later than this one still gets to work.
    last_start: bool,
    /// The session opened without Scarlet's tools, and the model hasn't used one since.
    tools_missing: bool,
    config_options: Vec<Value>,
    has_legacy_models: bool,
    st: GeminiState,
    transcript: TranscriptUsageTailer,
    sent_usage: Option<AgentUsage>,
    on_event: EventSink,
    on_usage: Option<UsageSink>,
}

impl AcpSession {
    fn send(&self, mut message: Value) -> bool {
        if let Some(obj) = message.as_object_mut() {
            obj.insert("jsonrpc".into(), json!("2.0"));
        }
        let Some(ref tx) = self.input else {
            return false;
        };
        tx.send(format!("{message}\n")).is_ok()
    }

    fn send_request(&mut self, method: &str, params: Value) -> bool {
        self.request_id += 1;
        let id = self.request_id;
        self.send(json!({ "id": id, "method": method, "params": params }))
    }

    fn cancel_turn(&mut self) -> bool {
        if self.cancel_sent || self.step == Step::Done {
            return false;
        }
        let Some(ref session_id) = self.st.session_id else {
            return false;
        };
        self.cancel_sent = self.send(json!({
            "method": "session/cancel",
            "params": { "sessionId": session_id }
        }));
        self.cancel_sent
    }

    fn stop_session(&mut self) {
        self.step = Step::Done;
        self.input.take();
    }

    fn preserve_sign_in(&mut self) {
        let Some(ref dir) = self.gemini_dir else {
            return;
        };
        match preserve_sign_in(&self.env, dir, self.copied_sign_in.as_deref()) {
            Ok(Some(saved)) => {
                self.copied_sign_in = Some(saved);
                log::info!("agy: preserved fallback Google sign-in from the run's folder");
            }
            Ok(None) => {}
            Err(e) => {
                log::warn!("agy: could not preserve fallback Google sign-in from the run's folder: {e:#}");
            }
        }
    }

    fn fail_session(&mut self, message: impl Into<String>) {
        let msg = message.into();
        self.st.failed = Some(msg.clone());
        (self.on_event)(RunnerEvent::new("error", msg));
        self.stop_session();
    }

    fn emit_usage(&mut self) {
        let now = self
            .st
            .usage
            .clone()
            .map(|u| u.or_model(self.model_override.as_deref()));
        report_usage(&self.on_usage, &mut self.sent_usage, now);
    }

    fn poll_transcript_usage(&mut self) {
        let model = self.st.model.as_deref().or(self.model_override.as_deref());
        if let Some(live) = self.transcript.poll(model) {
            self.st.turn_usage = Some(live);
            self.st.sync_usage();
        }
    }

    fn send_open_session(&mut self) {
        self.step = Step::SessionOpen;
        let mcp_servers = vec![self.mcp_server.clone()];
        let meta = system_prompt_meta(&self.system_prompt);
        if let Some(ref resume_id) = self.resume_session {
            self.send_request(
                "session/resume",
                json!({ "sessionId": resume_id, "cwd": self.cwd, "mcpServers": mcp_servers, "_meta": meta }),
            );
        } else {
            self.send_request(
                "session/new",
                json!({ "cwd": self.cwd, "mcpServers": mcp_servers, "_meta": meta }),
            );
        }
    }

    fn send_prompt(&mut self) {
        let text = self.instruction.clone();
        self.send_turn(text);
    }

    /// agy loads configuration again at each turn and for each helper: clear it, and close the places it is read from.
    fn keep_clear(&mut self) -> bool {
        if let Err(e) = clear_config(Path::new(&self.cwd), self.gemini_dir.as_deref()) {
            self.fail_session(format!("{UNGUARDED} ({e})"));
            return false;
        }
        if let (Some(dir), Some(id)) = (&self.gemini_dir, &self.st.session_id) {
            if let Err(e) = guard_config(dir, id) {
                log::warn!("agy: couldn't close its configuration folders to the model: {e}");
            }
        }
        true
    }

    fn send_turn(&mut self, text: String) {
        let Some(session_id) = self.st.session_id.clone() else {
            self.fail_session("Gemini session returned no sessionId");
            return;
        };
        if !self.keep_clear() {
            return;
        }
        self.step = Step::Prompt;
        self.refused.clear();
        self.st.turn_error = None;
        let mut prompt = vec![json!({ "type": "text", "text": text })];
        if let Some(jpeg) = self.prompt_jpeg.take() {
            prompt.push(json!({ "type": "image", "mimeType": "image/jpeg", "data": jpeg }));
        }
        self.send_request(
            "session/prompt",
            json!({
                "sessionId": session_id,
                "prompt": prompt,
            }),
        );
    }

    /// agy ends Gemini's turn as soon as Scarlet refuses one of its tools, before the model hears why, and reports the
    /// turn ended as if it were finished. Tell the model what was refused and let it carry on.
    fn carry_on_after_refusal(&mut self) -> bool {
        if self.refused.is_empty() {
            return false;
        }
        let mut names: Vec<String> = Vec::new();
        for name in self.refused.drain(..) {
            if !names.contains(&name) {
                names.push(name);
            }
        }
        let names = names.join(", ");
        if self.carry_ons >= MAX_CARRY_ONS {
            self.fail_session(format!(
                "Gemini stopped after Scarlet refused {names}, a tool that doesn't run in Scarlet, {} times in a row.",
                self.carry_ons + 1
            ));
            return true;
        }
        // The words are the engine's (`refusedTool`): a host writes nothing the model reads.
        let Some(text) = self.refused_tool.as_deref().filter(|words| !words.trim().is_empty()).map(|words| words.replace("{tool}", &names)) else {
            self.fail_session(format!(
                "Gemini stopped after Scarlet refused {names}, and this engine gave no words to carry on with. Update Scarlet's engine."
            ));
            return true;
        };
        self.carry_ons += 1;
        (self.on_event)(RunnerEvent::with(
            "log",
            format!("Scarlet refused {names}: only Scarlet's tools run here. Gemini carries on."),
            json!({ "kind": "tool_refused", "harnessTool": names }),
        ));
        self.send_turn(text);
        true
    }

    fn maybe_set_effort_then_prompt(&mut self) {
        if let Some(thought_opt) = find_config_option(
            &self.config_options,
            "thought_level",
            &["thought_level", "reasoning_effort", "thinking_level"],
        ) {
            let target_effort = self.effort_override.clone().or_else(|| {
                let current = thought_opt.get("currentValue").and_then(Value::as_str);
                (current != Some(DEFAULT_GEMINI_EFFORT)
                    && config_option_has_value(thought_opt, DEFAULT_GEMINI_EFFORT))
                    .then(|| DEFAULT_GEMINI_EFFORT.to_string())
            });
            if let (Some(effort), Some(config_id), Some(session_id)) = (
                target_effort,
                config_option_id(thought_opt).map(String::from),
                self.st.session_id.clone(),
            ) {
                self.step = Step::SetEffort;
                self.send_request(
                    "session/set_config_option",
                    json!({ "sessionId": session_id, "configId": config_id, "value": effort }),
                );
                return;
            }
        }
        self.send_prompt();
    }

    /// Handle one stdout line. Returns `true` when the runner should stop the child (after grace).
    fn on_line(&mut self, line: &str) -> bool {
        let Some(msg) = parse_json_object(line) else {
            (self.on_event)(RunnerEvent::new("log", line));
            return false;
        };

        // Incoming agent -> client request or notification
        if let Some(method) = msg.get("method").and_then(Value::as_str) {
            if let Some(id) = msg.get("id") {
                if method == "session/request_permission" {
                    let params = msg.get("params").unwrap_or(&Value::Null);
                    // A request's agent has agy's own tools inside its folders; a side check has Scarlet's only.
                    let mut allow = match &self.read_roots {
                        Some(read_roots) => run_permission(params, std::slice::from_ref(&self.cwd), read_roots, self.helpers),
                        None => is_scarlet_mcp_permission(params),
                    };
                    if allow && params.pointer("/toolCall/name").and_then(Value::as_str) == Some("invoke_subagent") {
                        allow = self.keep_clear();
                    }
                    if !allow {
                        self.refused.push(permission_tool(params));
                    }
                    if is_scarlet_mcp_permission(params) {
                        self.tools_missing = false;
                    }
                    self.send(json!({
                        "id": id,
                        "result": { "outcome": permission_outcome(params, allow) }
                    }));
                } else {
                    self.send(json!({
                        "id": id,
                        "error": { "code": -32601, "message": "Unsupported by Scarlet" }
                    }));
                }
                return false;
            }
            if method == "session/update" {
                if let Some(update) = msg.pointer("/params/update") {
                    let kind = update.get("sessionUpdate").and_then(Value::as_str).unwrap_or("");
                    for ev in parse_gemini_acp_update(update, &mut self.st) {
                        (self.on_event)(ev);
                    }
                    // A tool that ran ends the streak of refusals: only a run that keeps ending its turns on them stops.
                    if kind == "tool_call_update" && update.get("status").and_then(Value::as_str) == Some("completed") {
                        self.carry_ons = 0;
                    }
                    if matches!(kind, "usage_update" | "tool_call" | "tool_call_update" | "agent_message_chunk") {
                        self.poll_transcript_usage();
                    }
                    self.emit_usage();
                    if self.st.should_stop {
                        self.st.should_stop = false;
                        self.cancel_turn();
                        return true;
                    }
                }
            }
            return false;
        }

        // Response to our pending request
        if msg.get("id").and_then(Value::as_u64) != Some(self.request_id) || self.step == Step::Done {
            return false;
        }

        if let Some(err) = msg.get("error").filter(|v| v.is_object()) {
            let detail = non_empty_str(err.get("message"))
                .map(String::from)
                .unwrap_or_else(|| brief_input(Some(err), 400));
            let detail = if detail.is_empty() { "unknown error".to_string() } else { detail };
            let code = err.get("code").and_then(Value::as_i64);
            if self.step == Step::SessionOpen
                && !self.tried_api_key_auth
                && self.has_api_key
                && is_session_auth_error(code, &detail)
            {
                self.tried_api_key_auth = true;
                self.step = Step::Authenticate;
                self.send_request("authenticate", json!({ "methodId": "gemini-api-key" }));
                return false;
            }
            // Nobody asked for an effort: the run goes on with agy's own rather than failing over Scarlet's default.
            if self.step == Step::SetEffort && self.effort_override.is_none() {
                (self.on_event)(RunnerEvent::new(
                    "log",
                    format!("Gemini could not apply default effort ({detail}); continuing with agy's default."),
                ));
                self.send_prompt();
                return false;
            }
            // Defer startup errors until agy exits and flushes its log so we can distinguish an offline drop
            // (which agy reports as "Authentication required") from a genuine sign-in failure or missing session.
            if matches!(self.step, Step::Initialize | Step::Authenticate | Step::SessionOpen | Step::SetModel) {
                self.startup_failure = Some(StartupFailure { step: self.step, code, detail });
                self.stop_session();
                return true;
            }
            self.fail_session(format!("Gemini {} failed: {detail}", self.step.label()));
            return true;
        }

        let result = msg.get("result").unwrap_or(&Value::Null);
        match self.step {
            Step::Initialize => {
                // Scarlet's prompt reaches Gemini only as an addition to agy's system prompt. An agy that doesn't offer
                // that would drop it without a word, and Gemini would edit with no instructions.
                if result.pointer("/agentCapabilities/promptCapabilities/image") != Some(&Value::Bool(true)) {
                    self.prompt_jpeg = None;
                }
                if result.pointer("/agentCapabilities/_meta/antigravity/systemPrompt/append") != Some(&Value::Bool(true)) {
                    let version = non_empty_str(result.pointer("/agentInfo/version")).map(|v| format!(" {v}")).unwrap_or_default();
                    self.fail_session(format!(
                        "This agy{version} doesn't take Scarlet's instructions (its initialize result lists no systemPrompt.append), so Gemini would edit without them. Update agy."
                    ));
                    return true;
                }
                if let Some(dir) = &self.gemini_dir {
                    if let Err(e) = redirect_helpers(dir, self.helpers, non_empty_str(result.pointer("/agentInfo/version"))) {
                        log::warn!("agy: couldn't point helpers at the run's own: {e}");
                    }
                }
                self.send_open_session();
            }
            Step::Authenticate => {
                self.send_open_session();
            }
            Step::SessionOpen => {
                let session_id = non_empty_str(result.get("sessionId"))
                    .map(String::from)
                    .or_else(|| self.resume_session.clone());
                let Some(session_id) = session_id else {
                    self.fail_session("Gemini session returned no sessionId");
                    return true;
                };
                // Rescue any fallback token `agy` wrote into `--gemini-dir` before releasing the startup gate so the
                // next waiting Gemini run copies it immediately.
                self.preserve_sign_in();
                self.startup_gate.take();
                self.st.session_id = Some(session_id.clone());
                self.tools_missing = self.ready_file.as_ref().is_some_and(|file| !file.exists());
                if self.tools_missing && !self.last_start {
                    self.startup_failure = Some(StartupFailure { step: Step::Tools, code: None, detail: NO_TOOLS.into() });
                    self.stop_session();
                    return true;
                }
                self.transcript.open(&self.env, self.gemini_dir.as_deref(), &session_id, self.resume_session.is_some());
                self.config_options = parse_config_options(result);
                let legacy_models = result.get("models").filter(|v| v.is_object());
                self.has_legacy_models = legacy_models.is_some();
                let model_opt = find_config_option(&self.config_options, "model", &["model"]);
                self.st.model = self
                    .model_override
                    .clone()
                    .or_else(|| model_opt.and_then(|o| non_empty_str(o.get("currentValue"))).map(String::from))
                    .or_else(|| legacy_models.and_then(|m| non_empty_str(m.get("currentModelId"))).map(String::from));

                let mut init_data = serde_json::Map::new();
                init_data.insert("kind".into(), json!("init"));
                if let Some(ref m) = self.st.model {
                    init_data.insert("model".into(), json!(m));
                }
                init_data.insert("sessionId".into(), json!(session_id));
                let init_text = format!(
                    "Gemini session started{}",
                    self.st.model.as_deref().map(|m| format!(" ({m})")).unwrap_or_default()
                );
                (self.on_event)(RunnerEvent::with("log", init_text, Value::Object(init_data)));

                if let Some(model) = self.model_override.clone() {
                    if let Some(config_id) = model_opt.and_then(config_option_id).map(String::from) {
                        self.step = Step::SetModel;
                        self.send_request(
                            "session/set_config_option",
                            json!({ "sessionId": session_id, "configId": config_id, "value": model }),
                        );
                        return false;
                    }
                    if self.has_legacy_models {
                        self.step = Step::SetModel;
                        self.send_request(
                            "session/set_model",
                            json!({ "sessionId": session_id, "modelId": model }),
                        );
                        return false;
                    }
                }
                self.maybe_set_effort_then_prompt();
            }
            Step::SetModel => {
                if let Some(ref m) = self.model_override {
                    self.st.model = Some(m.clone());
                }
                let refreshed = parse_config_options(result);
                if !refreshed.is_empty() {
                    self.config_options = refreshed;
                }
                self.maybe_set_effort_then_prompt();
            }
            Step::SetEffort => {
                let refreshed = parse_config_options(result);
                if !refreshed.is_empty() {
                    self.config_options = refreshed;
                }
                self.send_prompt();
            }
            Step::Prompt => {
                let mut flush_evs = Vec::new();
                flush_streams(&mut self.st, &mut flush_evs);
                for ev in flush_evs {
                    (self.on_event)(ev);
                }
                self.poll_transcript_usage();
                let model = self.st.model.as_deref().or(self.model_override.as_deref());
                let finished_turn = gemini_usage(result.get("usage"), model)
                    .or_else(|| self.st.turn_usage.clone());
                if let Some(turn_usage) = finished_turn {
                    self.st.completed_usage = add_usage(self.st.completed_usage.take(), Some(turn_usage));
                }
                self.st.turn_usage = None;
                self.transcript.reset_turn();
                self.st.sync_usage();
                self.emit_usage();
                let stop_reason = non_empty_str(result.get("stopReason")).unwrap_or("end_turn");
                // A turn Scarlet cancelled itself (a question to stop on, a stall, a time limit, Stop this edit) ended
                // as asked: the host says why the run stopped, so it isn't reported as an error of Gemini's first.
                if stop_reason == "cancelled" && (self.st.question.is_some() || self.cancel_sent) {
                    self.stop_session();
                    return true;
                }
                if stop_reason == "end_turn" && self.carry_on_after_refusal() {
                    return self.step == Step::Done;
                }
                if let Some(error) = self.st.turn_error.take() {
                    self.fail_session(error);
                    return true;
                }
                if self.tools_missing {
                    self.fail_session(NO_TOOLS);
                    return true;
                }
                if matches!(stop_reason, "end_turn" | "max_tokens" | "stop_sequence") {
                    self.st.completed = true;
                    let summary = self.st.last_message.clone().unwrap_or_else(|| "done".to_string());
                    if let Some(usage) = result.get("usage").filter(|v| !v.is_null()) {
                        (self.on_event)(RunnerEvent::with("result", summary, json!({ "usage": usage })));
                    } else {
                        (self.on_event)(RunnerEvent::new("result", summary));
                    }
                    self.stop_session();
                    return true;
                }
                self.fail_session(format!("Gemini ended with stopReason {stop_reason}"));
                return true;
            }
            Step::Done | Step::Tools => {}
        }
        false
    }
}

/// The run's own folder for agy's settings, rules and sessions (`--gemini-dir`), beside its task folder: outside the
/// folder the agent may write to, and the same for every attempt at the task, so a resumed session is still there. The
/// host removes it with the run's other leftovers once the task lands, and the task folders' prune takes one left behind.
pub fn gemini_dir(run_dir: &Path) -> PathBuf {
    let name = run_dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    run_dir.with_file_name(format!("{name}.gemini"))
}

/// `agy` keeps the Google sign-in in the system keychain, or, once it has run over SSH or hit a keychain write
/// failure, in a file in the user's Gemini folder, where a run with a folder of its own doesn't look. Each run gets a
/// copy of that file. It must not be a link: `agy` blanks the file it read when it moves the sign-in back to the
/// keychain, which would sign the user out. Returns the exact bytes copied, if any.
fn copy_sign_in(env: &HashMap<String, String>, gemini_dir: &Path) -> anyhow::Result<Option<Vec<u8>>> {
    let file = Path::new("antigravity-cli").join("antigravity-oauth-token");
    let own = gemini_dir.join(&file);
    match std::fs::read(user_gemini_dir(env).join(&file)) {
        Ok(sign_in) => {
            crate::config::private_directory(&gemini_dir.join("antigravity-cli"))?;
            crate::util::write_file_atomic(&own, &sign_in, false)?;
            Ok(Some(sign_in))
        }
        // Kept in the keychain, or signed out: an earlier attempt's copy must not outlive it.
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => match std::fs::remove_file(&own) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
            _ => Ok(None),
        },
        Err(e) => Err(e.into()),
    }
}

fn has_non_empty_token_field(obj: &serde_json::Map<String, Value>) -> bool {
    ["access_token", "refresh_token"].iter().any(|key| {
        obj.get(*key)
            .and_then(Value::as_str)
            .is_some_and(|v| !v.trim().is_empty())
    })
}

/// True when `bytes` is a JSON object holding a non-empty OAuth access or refresh token (either at the top level or
/// nested under `token`). Blanks or purged JSON (`""`, `{}`, `{"token":null}`) return false so migrating a token back
/// to the keychain never wipes the user's file.
pub(super) fn contains_oauth_token(bytes: &[u8]) -> bool {
    let Ok(Value::Object(map)) = serde_json::from_slice::<Value>(bytes) else {
        return false;
    };
    if has_non_empty_token_field(&map) {
        return true;
    }
    map.get("token")
        .and_then(Value::as_object)
        .is_some_and(has_non_empty_token_field)
}

/// If `agy` fell back to writing a refreshed/migrated OAuth token into the run's ephemeral `--gemini-dir` (which also
/// deletes the keychain entry), copy that token atomically to `~/.gemini/antigravity-cli/antigravity-oauth-token`
/// before the task folder is deleted. Returns `Ok(Some(bytes))` when rescued, `Ok(None)` when nothing changed or no
/// rescue was needed.
pub(super) fn preserve_sign_in(
    env: &HashMap<String, String>,
    gemini_dir: &Path,
    before: Option<&[u8]>,
) -> anyhow::Result<Option<Vec<u8>>> {
    let rel = Path::new("antigravity-cli").join("antigravity-oauth-token");
    let own = gemini_dir.join(&rel);
    let own_meta = match std::fs::symlink_metadata(&own) {
        Ok(meta) if meta.is_file() => meta,
        Ok(_) => return Ok(None),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let own_bytes = match std::fs::read(&own) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    if before == Some(own_bytes.as_slice()) || !contains_oauth_token(&own_bytes) {
        return Ok(None);
    }
    let users = user_gemini_dir(env).join(&rel);
    if own == users {
        return Ok(None);
    }
    if let Ok(users_meta) = std::fs::metadata(&users) {
        if let Ok(users_bytes) = std::fs::read(&users) {
            if users_bytes == own_bytes {
                return Ok(None);
            }
            if contains_oauth_token(&users_bytes) {
                if let (Ok(users_mtime), Ok(own_mtime)) = (users_meta.modified(), own_meta.modified()) {
                    if users_mtime > own_mtime {
                        return Ok(None);
                    }
                }
            }
        }
    }
    if let Some(parent) = users.parent() {
        if !parent.exists() {
            std::fs::create_dir_all(parent)?;
        }
    }
    crate::util::write_file_atomic(&users, &own_bytes, false)?;
    Ok(Some(own_bytes))
}

struct AttemptOutcome {
    result: RunResult,
    startup_failure: Option<StartupFailure>,
    logs_before: LogSnapshot,
}

async fn run_gemini_attempt(opts: &RunOptions, bin: &str, gemini_dir: Option<&Path>, start_limit: Duration, last_start: bool) -> AttemptOutcome {
    let startup_gate = tokio::select! {
        biased;
        _ = opts.cancel.cancelled() => {
            return AttemptOutcome {
                result: RunResult {
                    ok: false,
                    aborted: true,
                    error: Some("cancelled".into()),
                    ..Default::default()
                },
                startup_failure: None,
                logs_before: LogSnapshot::default(),
            };
        }
        guard = gemini_auth_gate().lock_owned() => guard,
    };
    let helpers = match (&opts.workspace, opts.mcp.env.contains_key("SCARLET_IMAGE_GENERATION")) {
        (None, _) => Helpers::None,
        (Some(_), true) => Helpers::Images,
        (Some(_), false) => Helpers::Reader,
    };
    // Before every start: what an earlier attempt left would run outside the sandbox as agy opens the session.
    let prepared = clear_config(&opts.cwd, gemini_dir)
        .and_then(|()| gemini_dir.map_or(Ok(()), |dir| hold_tools(dir, helpers, opts.refused_tool.as_deref())));
    if let Err(e) = prepared {
        let error = format!("{UNGUARDED} ({e})");
        (opts.on_event)(RunnerEvent::new("error", error.clone()));
        return AttemptOutcome { result: RunResult::failed(error), startup_failure: None, logs_before: LogSnapshot::default() };
    }
    let copied_sign_in = match gemini_dir.map(|dir| copy_sign_in(&opts.env, dir)) {
        Some(Ok(bytes)) => bytes,
        Some(Err(e)) => {
            log::warn!("agy: the saved Google sign-in couldn't be copied to the run's folder: {e:#}");
            None
        }
        None => None,
    };
    let logs_before = LogSnapshot::capture(gemini_dir);
    let cmd = build_gemini_command(bin, gemini_dir);

    let (input, lines) = mpsc::unbounded_channel();
    let has_api_key = has_api_key("gemini", &opts.env);

    let mut mcp = opts.mcp.clone();
    // Each start's own: the tools of one that was stopped can come up late, and take up the file as they go.
    let ready_file = gemini_dir
        .filter(|_| mcp.says_ready)
        .map(|dir| dir.join(format!("scarlet-tools-ready-{}", uuid::Uuid::new_v4())));
    if let Some(dir) = gemini_dir {
        mcp.env.insert("SCARLET_GEMINI_DIR".into(), dir.to_string_lossy().into_owned());
    }
    if let Some(ref file) = ready_file {
        mcp.env.insert("SCARLET_READY_FILE".into(), file.to_string_lossy().into_owned());
    }
    let read_roots = opts.workspace.as_ref().map(|ws| {
        let mut dirs: Vec<String> = ws.read_dirs.iter().map(|d| d.to_string_lossy().into_owned()).collect();
        if let Some(dir) = gemini_dir {
            dirs.push(dir.join("antigravity-cli").join("brain").to_string_lossy().into_owned());
        }
        dirs
    });

    let session = AcpSession {
        input: Some(input),
        request_id: 1,
        step: Step::Initialize,
        tried_api_key_auth: false,
        startup_failure: None,
        cancel_sent: false,
        has_api_key,
        cwd: opts.cwd.to_string_lossy().into_owned(),
        env: opts.env.clone(),
        gemini_dir: gemini_dir.map(Path::to_path_buf),
        copied_sign_in,
        startup_gate: Some(startup_gate),
        mcp_server: acp_mcp_server(&mcp),
        model_override: opts.model.clone(),
        effort_override: opts.effort.clone(),
        resume_session: opts.resume_session.clone(),
        instruction: opts.instruction.clone(),
        prompt_jpeg: opts.prompt_jpeg.clone(),
        system_prompt: opts.system_prompt.clone(),
        refused_tool: opts.refused_tool.clone(),
        refused: Vec::new(),
        read_roots,
        helpers,
        carry_ons: 0,
        ready_file,
        last_start,
        tools_missing: false,
        config_options: Vec::new(),
        has_legacy_models: false,
        st: GeminiState::default(),
        transcript: TranscriptUsageTailer::default(),
        sent_usage: None,
        on_event: opts.on_event.clone(),
        on_usage: opts.on_usage.clone(),
    };

    // Start the ACP handshake immediately so the first request is queued on stdin.
    session.send(json!({
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": 1,
            "clientCapabilities": {},
            "clientInfo": { "name": "scarlet", "version": env!("CARGO_PKG_VERSION") }
        }
    }));

    let state = Arc::new(Mutex::new(session));
    let interrupt_state = state.clone();
    let interrupt = Box::new(move || interrupt_state.lock().unwrap().cancel_turn());
    let line_state = state.clone();
    let handler = Box::new(move |line: &str| {
        let mut sess = line_state.lock().unwrap();
        sess.on_line(line) || (sess.step == Step::Done && sess.st.failed.as_deref().is_some_and(|f| f.starts_with(UNGUARDED)))
    });

    let poll_state = state.clone();
    let poll_handle = tokio::spawn(async move {
        let mut ticker = tokio::time::interval(TRANSCRIPT_POLL_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        ticker.tick().await;
        loop {
            ticker.tick().await;
            let mut sess = poll_state.lock().unwrap();
            if sess.step == Step::Done {
                break;
            }
            if sess.step == Step::Prompt {
                sess.poll_transcript_usage();
                sess.emit_usage();
            }
        }
    });

    // Until its session opens a run holds the gate, and agy can hang before that: it is stopped then, so the gate comes
    // free with its process gone.
    let start = opts.cancel.child_token();
    let late = tokio::spawn({
        let (state, start) = (state.clone(), start.clone());
        async move {
            tokio::time::sleep(start_limit).await;
            if state.lock().unwrap().startup_gate.is_some() {
                start.cancel();
            }
        }
    });
    let mut spawn = opts.spawn_options(None);
    spawn.cancel = start.clone();
    let spawn_res = spawn_interactive(
        &cmd.file,
        &cmd.args,
        spawn,
        lines,
        STOP_GRACE,
        interrupt,
        handler,
    )
    .await;
    poll_handle.abort();
    late.abort();
    let outcome = match spawn_res {
        Ok(o) => o,
        Err(e) => {
            return AttemptOutcome {
                result: RunResult::failed(format!("{e:#}")),
                startup_failure: None,
                logs_before,
            };
        }
    };

    let (st, startup_failure) = {
        let mut sess = state.lock().unwrap();
        // Catch any fallback token written mid-run (e.g. a 1-hour OAuth refresh) or during a failed startup
        // before releasing the startup gate or returning to clean up `gemini_dir`.
        sess.preserve_sign_in();
        sess.startup_gate.take();
        let mut remaining = Vec::new();
        flush_streams(&mut sess.st, &mut remaining);
        for ev in remaining {
            (sess.on_event)(ev);
        }
        sess.poll_transcript_usage();
        sess.emit_usage();
        if let Some(report) = sess.transcript.report() {
            super::usage_steps::report_steps("agy", &report, &sess.on_event);
        }
        (sess.st.clone(), sess.startup_failure.take())
    };

    let usage = st.usage.clone().map(|u| u.or_model(opts.model.as_deref()));
    let base = RunResult {
        session_id: st.session_id.clone(),
        usage: usage.clone(),
        ..Default::default()
    };
    if start.is_cancelled() && !opts.cancel.is_cancelled() {
        (opts.on_event)(RunnerEvent::new("error", GEMINI_SLOW_START_ERROR));
        let result = RunResult { exit_code: outcome.code, ..RunResult::failed(GEMINI_SLOW_START_ERROR) };
        return AttemptOutcome { result, startup_failure: None, logs_before };
    }
    if let Some(result) = cut_short(&st.texts, st.question.as_ref(), st.question_posted, &outcome, &base) {
        return AttemptOutcome { result, startup_failure: None, logs_before };
    }
    if startup_failure.is_some() {
        return AttemptOutcome {
            result: RunResult {
                ok: false,
                summary: String::new(),
                exit_code: outcome.code,
                session_id: st.session_id,
                usage,
                ..Default::default()
            },
            startup_failure,
            logs_before,
        };
    }
    let ok = st.failed.is_none() && st.completed;
    let result = RunResult {
        ok,
        summary: st.last_message.unwrap_or_else(|| tail_summary(&st.texts)),
        error: if ok {
            None
        } else {
            Some(st.failed.clone().unwrap_or_else(|| exit_error("agy", &outcome)))
        },
        exit_code: outcome.code,
        session_id: st.session_id,
        usage,
        ..Default::default()
    };
    AttemptOutcome { result, startup_failure: None, logs_before }
}

pub async fn run_gemini(opts: RunOptions) -> RunResult {
    run_gemini_with(opts, StartupRetryPolicy::default()).await
}

async fn run_gemini_with(mut opts: RunOptions, policy: StartupRetryPolicy) -> RunResult {
    let bin = match opts.prepare_cli("agy") {
        Ok(b) => b,
        Err(e) => return RunResult::failed(format!("{e:#}")),
    };
    // agy lets its sandboxed shell write to the temporary folder and nowhere else, whichever folder the session is on or
    // adds: a model that cropped a picture for a card was refused in every edit (agy 1.5.31, macOS, 2026-12-15). So the
    // temporary folder is the one the task's files go in.
    #[cfg(not(windows))]
    if opts.workspace.is_some() {
        opts.env.insert("TMPDIR".into(), opts.cwd.join("artifacts").to_string_lossy().into_owned());
    }
    let gemini_dir = gemini_dir(&opts.cwd);
    let gemini_dir = match crate::config::private_directory(&gemini_dir) {
        Ok(()) => Some(gemini_dir),
        Err(e) => {
            (opts.on_event)(RunnerEvent::new(
                "log",
                format!("Gemini runs with the user's own settings: its own folder couldn't be made ({e})."),
            ));
            None
        }
    };

    let budget = opts.timeout.map_or(policy.budget, |t| policy.budget.min(t));
    let mut deadline: Option<Instant> = None;
    let mut notified_waiting = false;

    for attempt in 0..=policy.max_retries {
        let mut attempt_out = run_gemini_attempt(&opts, &bin, gemini_dir.as_deref(), policy.start_limit, false).await;
        let mut start = 1;
        while attempt_out.startup_failure.as_ref().is_some_and(|f| f.step == Step::Tools) {
            start += 1;
            log::warn!("agy opened its session without Scarlet's tools; starting it again ({start} of {TOOL_STARTS})");
            (opts.on_event)(RunnerEvent::new("log", "Scarlet's tools weren't up when Gemini started, so it starts again."));
            attempt_out = run_gemini_attempt(&opts, &bin, gemini_dir.as_deref(), policy.start_limit, start >= TOOL_STARTS).await;
        }
        let Some(failure) = attempt_out.startup_failure else {
            return attempt_out.result;
        };

        let is_auth_err = matches!(failure.step, Step::SessionOpen | Step::Authenticate)
            && is_session_auth_error(failure.code, &failure.detail);

        let (is_offline, already_probed_offline) = if is_network_error(&failure.detail) {
            (true, false)
        } else if is_auth_err {
            if agy_log_shows_network_error(gemini_dir.as_deref(), &attempt_out.logs_before) {
                (true, false)
            } else {
                match probe_connectivity(&policy, &opts.cancel, None).await {
                    None => {
                        return RunResult {
                            ok: false,
                            aborted: true,
                            error: Some("cancelled".into()),
                            ..attempt_out.result
                        };
                    }
                    Some(false) => (true, true),
                    Some(true) => (false, false),
                }
            }
        } else {
            (false, false)
        };

        if is_offline {
            let dl = *deadline.get_or_insert_with(|| Instant::now() + budget);
            if attempt < policy.max_retries && Instant::now() < dl && !opts.cancel.is_cancelled() {
                if !notified_waiting {
                    notified_waiting = true;
                    (opts.on_event)(RunnerEvent::with(
                        "log",
                        "Waiting for internet connection to reach Gemini…",
                        json!({ "kind": "connection" }),
                    ));
                }
                log::info!(
                    "agy startup failed while offline (attempt {}); waiting for internet connection",
                    attempt + 1
                );
                match wait_for_connectivity(&policy, dl, &opts.cancel, already_probed_offline).await {
                    WaitOutcome::Online => {
                        log::info!("Internet connection restored; retrying Gemini (attempt {})", attempt + 2);
                        continue;
                    }
                    WaitOutcome::Cancelled => {
                        return RunResult {
                            ok: false,
                            aborted: true,
                            error: Some("cancelled".into()),
                            ..attempt_out.result
                        };
                    }
                    WaitOutcome::StillOffline => {}
                }
            }
            (opts.on_event)(RunnerEvent::new("error", GEMINI_OFFLINE_ERROR));
            attempt_out.result.error = Some(GEMINI_OFFLINE_ERROR.to_string());
            return attempt_out.result;
        }

        if failure.step == Step::SessionOpen && opts.resume_session.is_some() && !is_auth_err {
            attempt_out.result.resume_failed = true;
            attempt_out.result.error = Some(format!("Gemini could not resume session: {}", failure.detail));
            return attempt_out.result;
        }

        let msg = if is_auth_err {
            GEMINI_NOT_SIGNED_IN_ERROR.to_string()
        } else if failure.step == Step::SessionOpen {
            format!("Gemini couldn’t start a session: {}", failure.detail)
        } else {
            format!("Gemini {} failed: {}", failure.step.label(), failure.detail)
        };
        (opts.on_event)(RunnerEvent::new("error", msg.clone()));
        attempt_out.result.error = Some(msg);
        return attempt_out.result;
    }

    RunResult::failed(GEMINI_OFFLINE_ERROR)
}
