//! Data model shared with the Scarlet server (subset of packages/shared/src/agents.ts and tasks.ts)
//! plus the runner event types from apps/agent/src/runners/types.ts.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

use crate::util::{js_len, js_slice_prefix};

pub const CLI_AGENTS: [&str; 4] = ["claude", "codex", "gemini", "opencode"];
/// Model servers whose runs go through Claude Code (`host::providers`). Not CLIs: nothing installs, signs in to or
/// updates them, and they have no subscription quota.
pub const EXTRA_PROVIDERS: [&str; 4] = ["ollama", "lmstudio", "openrouter", "custom"];

// ---------------------------------------------------------------------------
// Agents & hosts
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QuotaBucket {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window: Option<String>,
    pub remaining_percent: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionQuota {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<String>,
    #[serde(default)]
    pub buckets: Vec<QuotaBucket>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unlimited: Option<bool>,
    pub fetched_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentAvailability {
    pub id: String,
    pub installed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub logged_in: Option<bool>,
    /// How the CLI is signed in: "subscription" (Claude Pro/Max, ChatGPT plan) or "api_key".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth: Option<String>,
    /// Subscription tier when the CLI reports it (e.g. "max", "pro").
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// A newer published version of the CLI that Scarlet can update it to in place (`host::update`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub models: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub model_labels: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub model_options: BTreeMap<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota: Option<SubscriptionQuota>,
}

#[derive(Deserialize)]
pub struct AgentHost {
    pub id: String,
}

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Task {
    /// Return address on this engine for one attempt owned by a linked project.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_run: Option<String>,
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume_root_id: Option<String>,
    pub project_id: String,
    #[serde(default = "default_kind")]
    pub kind: String,
    pub agent: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// low | medium | high | xhigh | max
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    /// Fast mode (Claude fast mode / Codex fast service tier).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fast: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_tier: Option<String>,
    pub instruction: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    /// Workspace owner task id for a resumed warm follow-up session created by an earlier task.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_workspace_id: Option<String>,
}

fn default_kind() -> String {
    "edit".into()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskEvent {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<String>,
    #[serde(rename = "type")]
    pub kind: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompleteTaskRequest {
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub if_started_at: Option<String>,
    pub interrupted: bool,
    /// Sent by the host started for the engine after the one the run lost. It counts as a lost worker, so a run whose
    /// own work keeps crashing the engine stops resuming by itself.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub engine_lost: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

/// What the engine tells the agent (GET /tasks/:id/prompt).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskPrompt {
    /// Optional base64 JPEG of the current edit's representative pictures, for the opening turn only.
    #[serde(default)]
    pub prompt_jpeg: Option<String>,
    pub system_prompt: String,
    pub instruction: String,
    /// Continue this CLI session with `instruction` (the editor's answer or warm follow-up).
    #[serde(default)]
    pub resume_session: Option<String>,
    /// Workspace owner task id when resuming a warm follow-up session created by an earlier task.
    #[serde(default)]
    pub session_workspace_id: Option<String>,
    /// Request extended (1-hour) prompt-cache TTL on harnesses that support it (Claude `ENABLE_PROMPT_CACHING_1H=1`).
    #[serde(default)]
    pub extended_cache_ttl: bool,
    /// Launch the CLI with its own to-do tool on, so the plan it keeps reaches Scarlet.
    #[serde(default)]
    pub plan: bool,
    /// Scarlet's tools (unprefixed) the run's helper agents may have, where its harness runs helpers. Empty: no helpers.
    #[serde(default)]
    pub helper_tools: Vec<String>,
    /// What to tell a model whose harness ended its turn on a tool Scarlet refused, `{tool}` standing for the tool.
    #[serde(default)]
    pub refused_tool: Option<String>,
    /// Launch the CLI with its harness's own shell, file and web tools beside Scarlet's, the shell sandboxed to the task
    /// folder: every request has them, a side check and a skill's revision don't. An engine from before them leaves it out.
    #[serde(default)]
    pub workspace: bool,
}

/// What a request's agent works with beyond Scarlet's tools (Workspace in apps/agent/src/runners/types.ts): its harness's
/// shell, sandboxed to the task folder and reaching the web, file tools and web search. The editor chose this for every
/// model (2026-11-21).
#[derive(Debug, Default)]
pub struct Workspace {
    /// Host-owned media launchers. Dropping the workspace removes them, even on a failed or interrupted run.
    pub bin_dir: Option<tempfile::TempDir>,
    /// Folders outside the task folder the shell must read to run those programs.
    pub read_dirs: Vec<std::path::PathBuf>,
}

/// The task folder's subfolder of CLI control files, which hold Scarlet's access token: never readable by the agent.
pub const CONTROL_DIR: &str = ".scarlet";

// ---------------------------------------------------------------------------
// Runner events (apps/agent/src/runners/types.ts)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RunnerEvent {
    #[serde(rename = "type")]
    pub kind: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

impl RunnerEvent {
    /// Bound the diagnostic copy before it waits in the event queue. The tool itself receives its full input.
    pub fn for_engine(mut self) -> Self {
        if !matches!(self.kind.as_str(), "tool" | "log" | "error") { return self; }
        if self.text.len() > 64 * 1024 {
            self.text = self.text.chars().take(8192).chain(['…']).collect();
        }
        if self.kind == "tool" {
            if let Some(data) = self.data.as_mut().and_then(Value::as_object_mut) {
                for key in ["input", "command"] {
                    if data.get(key).is_some_and(|v| serde_json::to_vec(v).is_ok_and(|json| json.len() > 64 * 1024)) {
                        data.remove(key);
                        data.insert("truncated".into(), Value::Bool(true));
                    }
                }
            }
        }
        self
    }

    pub fn new(kind: &str, text: impl Into<String>) -> Self {
        RunnerEvent { kind: kind.into(), text: text.into(), data: None }
    }
    pub fn with(kind: &str, text: impl Into<String>, data: Value) -> Self {
        RunnerEvent { kind: kind.into(), text: text.into(), data: Some(data) }
    }
}

/// One step of the agent's own plan, in its words: `state` is "pending", "in_progress" or "done" (PlanStep in @scarlet/shared).
#[derive(Debug, Clone, PartialEq)]
pub struct PlanStep {
    pub text: String,
    pub state: &'static str,
}

/// The agent's plan as its harness just reported it, whole. The engine records it only when it changed.
pub fn plan_event(steps: &[PlanStep]) -> RunnerEvent {
    let mark = |state: &str| match state {
        "done" => "[x]",
        "in_progress" => "[>]",
        _ => "[ ]",
    };
    let text = if steps.is_empty() { "Plan cleared".to_string() } else { steps.iter().map(|s| format!("{} {}", mark(s.state), s.text)).collect::<Vec<_>>().join("\n") };
    let list: Vec<Value> = steps.iter().map(|s| serde_json::json!({ "text": s.text, "state": s.state })).collect();
    RunnerEvent::with("plan", text, serde_json::json!({ "steps": list }))
}

/// Emit a `plan` event when `steps` differs from the last sent plan.
/// When `suppress_initial_empty` is true, an initial empty plan is not emitted.
pub fn record_plan(last: &mut Option<Vec<PlanStep>>, steps: Vec<PlanStep>, suppress_initial_empty: bool) -> Option<RunnerEvent> {
    let unchanged = match last.as_ref() {
        Some(sent) => sent == &steps,
        None => suppress_initial_empty && steps.is_empty(),
    };
    if unchanged {
        return None;
    }
    let event = plan_event(&steps);
    *last = Some(steps);
    Some(event)
}

/// The live status line while a CLI compacts its session's context (COMPACTING in apps/agent/src/runners/types.ts).
pub fn compacting_event() -> RunnerEvent {
    RunnerEvent::with("log", "Compacting context", serde_json::json!({"kind":"compaction","active":true}))
}

/// A compaction that ended without a report of one (COMPACTION_ENDED in apps/agent/src/runners/types.ts).
pub fn compaction_ended_event() -> RunnerEvent {
    RunnerEvent::with("log", "Compacting context", serde_json::json!({"kind":"compaction","active":false}))
}

/// A finished compaction, for a CLI that says nothing more about it (COMPACTED in apps/agent/src/runners/types.ts).
pub fn compacted_event() -> RunnerEvent {
    RunnerEvent::with("log", "Context compacted", serde_json::json!({"kind":"compaction"}))
}

/// Extract a non-empty string slice from an optional JSON value.
pub fn non_empty_str(v: Option<&Value>) -> Option<&str> {
    v.and_then(Value::as_str).filter(|s| !s.is_empty())
}

/// Extract a trimmed, non-empty string from an optional JSON value.
pub fn trimmed_str(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

/// Drop `null` entries from a JSON object map before attaching it to an event.
pub fn prune_nulls(mut m: serde_json::Map<String, Value>) -> Value {
    m.retain(|_, v| !v.is_null());
    Value::Object(m)
}

/// How to launch the Scarlet MCP stdio server for one task.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct McpSpec {
    pub command: String,
    pub args: Vec<String>,
    /// BTreeMap so the generated configs are deterministic.
    pub env: BTreeMap<String, String>,
    /// This server puts down the file `SCARLET_READY_FILE` names once its agent asks for its tools.
    #[serde(skip)]
    pub says_ready: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RunResult {
    pub ok: bool,
    pub summary: String,
    /// Set when the agent called task_question: the host must not complete the task.
    pub question: Option<String>,
    /// Provider-reported success. The engine acknowledges the durable pause.
    pub question_posted: bool,
    pub error: Option<String>,
    pub exit_code: Option<i32>,
    /// The host stopped the run: at its time cap, or because it had gone silent (`stalled`).
    pub timed_out: bool,
    pub stalled: bool,
    pub aborted: bool,
    /// The CLI session this run used, for resuming after a question.
    pub session_id: Option<String>,
    /// The CLI could not open the requested session. Nothing ran; start a fresh run.
    pub resume_failed: bool,
    /// Tokens the CLI reported for this run, when it reported any.
    pub usage: Option<super::usage::AgentUsage>,
}

impl RunResult {
    /// A run that failed before it could report anything else.
    pub fn failed(error: impl Into<String>) -> Self {
        RunResult { ok: false, error: Some(error.into()), ..Default::default() }
    }
}

/// Matches the Scarlet question tool however the CLI namespaces it
/// (mcp__scarlet__task_question, scarlet__task_question, scarlet:task_question, task_question).
pub fn is_question_tool(name: Option<&str>) -> bool {
    let Some(n) = name else { return false };
    if n.is_empty() {
        return false;
    }
    if n == "task_question" || n == "mcp_scarlet_task_question" {
        return true;
    }
    if let Some(prefix) = n.strip_suffix("task_question") {
        return prefix.ends_with("__") || prefix.ends_with('.') || prefix.ends_with('/') || prefix.ends_with(':');
    }
    false
}

/// The words a `task_question` call asks, when it asks any: only a call whose `text` is a string with something in
/// it is a question. Any other is an ordinary call, which the MCP server refuses and the engine would too (`text`
/// can't be empty): taken for a question, one put its raw input before the editor.
pub fn question_words(input: Option<&Value>) -> Option<String> {
    input?.get("text")?.as_str().filter(|text| !text.trim().is_empty()).map(str::to_string)
}

/// Strip the MCP namespace prefix for display: mcp__scarlet__timeline_get -> scarlet.timeline_get
pub fn pretty_tool_name(name: &str) -> String {
    static RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r"^mcp__([^_]+(?:_[^_]+)*?)__(.+)$").unwrap());
    if let Some(m) = RE.captures(name) {
        return format!("{}.{}", &m[1], &m[2]);
    }
    if let Some(rest) = name.strip_prefix("mcp_scarlet_") {
        return format!("scarlet.{rest}");
    }
    for prefix in ["scarlet__", "scarlet/", "scarlet:"] {
        if let Some(rest) = name.strip_prefix(prefix) {
            return format!("scarlet.{rest}");
        }
    }
    name.to_string()
}

/// The Scarlet tool a call through `tool_call` makes, by its bare name ("transcript_get"), with that tool's arguments.
/// `tool_call` is how the MCP server gives a run with brief tools (Gemini, and Ollama, LM Studio and OpenRouter through
/// Claude Code) the tools it doesn't list on their own, so read this way the run's history says what Scarlet did. None
/// for any other call, and for a question: the server refuses one asked through `tool_call`, so it was never asked.
pub fn tool_failed_text(name: &str, detail: Option<&Value>) -> String {
    let text = brief_input(detail, 400);
    if text.is_empty() { format!("{name} failed") } else { format!("{name} failed: {text}") }
}

fn tool_call_object(value: &Value) -> Option<Value> {
    if value.is_object() {
        return Some(value.clone());
    }
    let raw = value.as_str()?.trim();
    if !raw.starts_with('{') {
        return None;
    }
    serde_json::from_str::<Value>(raw).ok().filter(Value::is_object)
}

pub fn tool_call_target(raw_name: &str, input: Option<&Value>) -> Option<(String, Value)> {
    const NAMED: &[&str] = &["name", "Name", "tool", "Tool", "toolName", "ToolName", "tool_name"];
    const GIVEN: &[&str] = &["arguments", "Arguments", "args", "Args", "params", "Params", "parameters", "Parameters", "input"];
    if pretty_tool_name(raw_name) != "scarlet.tool_call" {
        return None;
    }
    let map = input?.as_object()?;
    let named = NAMED.iter().find_map(|k| map.get(*k)?.as_str().map(str::trim).filter(|s| !s.is_empty()))?.to_ascii_lowercase();
    let tool = ["mcp__scarlet__", "mcp_scarlet_", "scarlet__", "scarlet.", "scarlet/", "scarlet:"]
        .iter()
        .find_map(|prefix| named.strip_prefix(prefix))
        .unwrap_or(&named);
    if tool.is_empty() || !tool.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') || is_question_tool(Some(tool)) {
        return None;
    }
    let arguments = GIVEN.iter()
        .find_map(|k| map.get(*k).and_then(tool_call_object))
        .unwrap_or_else(|| {
            let flat: serde_json::Map<String, Value> = map.iter()
                .filter(|(k, _)| *k != "ServerName" && !NAMED.contains(&k.as_str()) && !GIVEN.contains(&k.as_str()))
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect();
            Value::Object(flat)
        });
    Some((tool.to_string(), arguments))
}

/// `briefInput(input, max)`: compact JSON (or the string itself), truncated in UTF-16 units.
pub fn brief_input(input: Option<&Value>, max: usize) -> String {
    let Some(v) = input else { return String::new() };
    let s = match v {
        Value::Null => return String::new(),
        Value::Object(m) if m.is_empty() => return String::new(),
        Value::String(s) => s.clone(),
        other => serde_json::to_string(other).unwrap_or_else(|_| other.to_string()),
    };
    if js_len(&s) > max {
        format!("{}…", js_slice_prefix(&s, max.saturating_sub(1)))
    } else {
        s
    }
}

pub fn brief(input: Option<&Value>) -> String {
    brief_input(input, 160)
}

/// Last-resort extraction of a summary from stream output when the CLI printed no result.
pub fn tail_summary(texts: &[String]) -> String {
    tail_summary_max(texts, 2000)
}

pub fn tail_summary_max(texts: &[String], max: usize) -> String {
    let joined = texts.iter().filter(|t| !t.is_empty()).cloned().collect::<Vec<_>>().join("\n");
    let joined = joined.trim();
    if js_len(joined) > max {
        format!("…{}", crate::util::js_slice_suffix(joined, max))
    } else {
        joined.to_string()
    }
}

/// JavaScript truthiness for a JSON value: absent, null, false, "" and 0 are not.
pub fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Number(n)) => n.as_f64().map(|f| f != 0.0).unwrap_or(true),
        _ => true,
    }
}

/// `String(x)` for a JSON value in a `text` position: strings verbatim, else JSON.
pub fn value_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => "null".into(),
        other => serde_json::to_string(other).unwrap_or_default(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn recognises_the_question_tool_in_every_namespace_style() {
        assert!(is_question_tool(Some("mcp__scarlet__task_question")));
        assert!(is_question_tool(Some("scarlet__task_question")));
        assert!(is_question_tool(Some("task_question")));
        assert!(is_question_tool(Some("scarlet.task_question")));
        assert!(!is_question_tool(Some("mcp__scarlet__task_log")));
        assert!(!is_question_tool(Some("xtask_question")));
        assert!(!is_question_tool(None));
        assert_eq!(pretty_tool_name("mcp__scarlet__timeline_get"), "scarlet.timeline_get");
        assert_eq!(pretty_tool_name("scarlet__x"), "scarlet.x");
        assert_eq!(pretty_tool_name("Bash"), "Bash");
    }

    #[test]
    fn reads_the_tool_a_call_through_tool_call_makes() {
        let target = |name: &str, input: Value| tool_call_target(name, Some(&input));
        let call = json!({"name":"transcript_get","arguments":{"mediaId":"m1"}});
        for through in ["mcp__scarlet__tool_call", "mcp_scarlet_tool_call", "scarlet__tool_call", "scarlet.tool_call"] {
            assert_eq!(target(through, call.clone()), Some(("transcript_get".into(), json!({"mediaId":"m1"}))), "{through}");
        }
        // The tool by any of its names, and with no arguments.
        assert_eq!(target("mcp__scarlet__tool_call", json!({"name":" MCP__Scarlet__Timeline_Get "})), Some(("timeline_get".into(), json!({}))));
        // Any other call, a call that names no tool, and a question, which the server refuses there.
        assert_eq!(target("mcp__scarlet__transcript_get", call.clone()), None);
        assert_eq!(target("mcp__other__tool_call", call), None);
        assert_eq!(tool_call_target("mcp__scarlet__tool_call", None), None);
        for name in [json!(""), json!("../x"), json!(7), json!("task_question"), json!("scarlet.task_question")] {
            assert_eq!(target("mcp__scarlet__tool_call", json!({"name":name,"arguments":{}})), None, "{name}");
        }
    }

    #[test]
    fn oversized_tool_input_leaves_a_small_correlated_progress_event() {
        let input = "カ".repeat(800_000);
        let event = RunnerEvent::with("tool", "graphic_render", serde_json::json!({
            "tool":"graphic_render", "input":{"script": input}, "toolId":"call_1"
        })).for_engine();
        assert_eq!(event.data.unwrap(), serde_json::json!({"tool":"graphic_render","toolId":"call_1","truncated":true}));
        assert_eq!(RunnerEvent::new("question", &input).for_engine().text, input);
    }

    #[test]
    fn brief_input_shapes() {
        assert_eq!(brief(None), "");
        assert_eq!(brief(Some(&json!({}))), "");
        assert_eq!(brief(Some(&json!("hi"))), "hi");
        assert_eq!(brief(Some(&json!({"mediaId":"m1"}))), r#"{"mediaId":"m1"}"#);
        let long = "x".repeat(200);
        let b = brief(Some(&json!(long)));
        assert_eq!(js_len(&b), 160);
        assert!(b.ends_with('…'));
    }

    #[test]
    fn reads_a_task_from_the_least_the_engine_sends() {
        let task: Task = serde_json::from_value(json!({ "id": "tsk_1", "projectId": "prj_1", "agent": "claude", "instruction": "Cut the pauses" })).unwrap();
        assert_eq!(task.kind, "edit");
        assert!(task.model.is_none() && task.effort.is_none() && task.fast.is_none() && task.service_tier.is_none());
        assert!(task.started_at.is_none() && task.resume_root_id.is_none() && task.session_workspace_id.is_none());
        // Fields this host doesn't know are ignored, and the ones it does keep their camelCase names.
        let full: Task = serde_json::from_value(json!({
            "id": "tsk_2", "resumeRootId": "tsk_1", "projectId": "prj_1", "kind": "revise", "agent": "codex", "model": "gpt-5.5", "effort": "high",
            "fast": true, "serviceTier": "fast", "instruction": "x", "startedAt": "2026-11-08T10:00:00.000Z", "state": "running",
            "changeIds": ["chg_1"], "question": null, "summary": null, "createdBy": "usr_1", "needsTranscripts": ["m1"], "sessionWorkspaceId": "tsk_1"
        })).unwrap();
        assert_eq!((full.resume_root_id.as_deref(), full.kind.as_str(), full.service_tier.as_deref(), full.fast), (Some("tsk_1"), "revise", Some("fast"), Some(true)));
        assert_eq!((full.started_at.as_deref(), full.session_workspace_id.as_deref()), (Some("2026-11-08T10:00:00.000Z"), Some("tsk_1")));
        // Without an id, a project or an instruction it is not a task this host can run.
        for missing in ["id", "projectId", "agent", "instruction"] {
            let mut partial = json!({ "id": "t", "projectId": "p", "agent": "claude", "instruction": "x" });
            partial.as_object_mut().unwrap().remove(missing);
            assert!(serde_json::from_value::<Task>(partial).is_err(), "accepted a task without {missing}");
        }
    }

    #[test]
    fn reads_a_prompt_and_a_host() {
        let prompt: TaskPrompt = serde_json::from_str(r#"{"systemPrompt":"SYS","instruction":"Do it"}"#).unwrap();
        assert_eq!((prompt.system_prompt.as_str(), prompt.instruction.as_str(), prompt.resume_session), ("SYS", "Do it", None));
        let resumed: TaskPrompt = serde_json::from_str(r#"{"systemPrompt":"SYS","instruction":"The editor said yes","resumeSession":"s1"}"#).unwrap();
        assert_eq!(resumed.resume_session.as_deref(), Some("s1"));
        assert!(serde_json::from_str::<TaskPrompt>(r#"{"instruction":"no system prompt"}"#).is_err());

        let host: AgentHost = serde_json::from_str(r#"{"id":"host_1","name":"Mac (desktop)","online":true,"agents":[{"id":"codex","models":["example"]}]}"#).unwrap();
        assert_eq!(host.id, "host_1");
        assert!(serde_json::from_str::<AgentHost>(r#"{"name":"Mac (desktop)"}"#).is_err());
    }

    #[test]
    fn sends_events_and_completions_in_the_engines_shape() {
        let event = TaskEvent { task_id: Some("t".into()), at: None, kind: "tool".into(), text: "scarlet.timeline_get".into(), data: None };
        assert_eq!(serde_json::to_value(&event).unwrap(), json!({ "taskId": "t", "type": "tool", "text": "scarlet.timeline_get" }));
        let done = CompleteTaskRequest { state: "done".into(), if_started_at: None, interrupted: false, engine_lost: false, summary: None, error: None, session_id: None };
        assert_eq!(serde_json::to_value(&done).unwrap(), json!({ "state": "done", "interrupted": false }));
        // An assistant that isn't installed says only that. Empty catalogs are left out.
        let missing = AgentAvailability { id: "gemini".into(), ..Default::default() };
        assert_eq!(serde_json::to_value(&missing).unwrap(), json!({ "id": "gemini", "installed": false }));
        let found = AgentAvailability { id: "claude".into(), installed: true, logged_in: Some(true), model_labels: BTreeMap::from([("opus".to_string(), "Opus".to_string())]), ..Default::default() };
        assert_eq!(serde_json::to_value(&found).unwrap(), json!({ "id": "claude", "installed": true, "loggedIn": true, "modelLabels": { "opus": "Opus" } }));
        assert_eq!(serde_json::to_value(RunnerEvent::new("log", "hi")).unwrap(), json!({ "type": "log", "text": "hi" }));
    }

    #[test]
    fn keeps_the_end_of_a_long_summary_and_names_tools_plainly() {
        let texts = vec![String::new(), "first".to_string(), "second".to_string()];
        assert_eq!(tail_summary(&texts), "first\nsecond");
        assert_eq!(tail_summary(&[]), "");
        // Over the limit, the end is what's kept, counted the way the TypeScript host counts.
        assert_eq!(tail_summary_max(&["abcdef".to_string(), "ghij".to_string()], 6), "…f\nghij");
        assert_eq!(tail_summary_max(&["  padded  ".to_string()], 6), "padded");
        assert_eq!((value_text(&json!("text")), value_text(&Value::Null), value_text(&json!({"a":1})), value_text(&json!(4))), ("text".into(), "null".into(), r#"{"a":1}"#.into(), "4".into()));
        // A server name may hold single underscores. The tool is what follows the last double one before it.
        assert_eq!(pretty_tool_name("mcp__my_server__timeline_get"), "my_server.timeline_get");
        assert_eq!(pretty_tool_name("mcp__scarlet__task__sub"), "scarlet.task__sub");
        assert!(!is_question_tool(Some("")));
        assert!(is_question_tool(Some("mcp_scarlet_task_question")) && is_question_tool(Some("scarlet/task_question")));
        // Brief input: null says nothing, and a number or a list is shown as JSON.
        assert_eq!((brief(Some(&Value::Null)), brief(Some(&json!([1, 2]))), brief_input(Some(&json!("abcdef")), 4)), (String::new(), "[1,2]".into(), "abc…".into()));
    }
}
