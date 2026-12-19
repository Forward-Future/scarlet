//! Claude Code's `stream-json` lines as the host's runner events, and the state a run keeps from them.

use serde_json::{json, Map, Value};

use super::plan::{flatten_tool_result, plan_call, plan_change, plan_result};
use super::ClaudeState;
use crate::host::runner::parse_json_object;
use crate::host::types::{brief, brief_input, compacting_event, compaction_ended_event, is_question_tool, pretty_tool_name, prune_nulls, question_words, tool_call_target, value_text, RunnerEvent};
use crate::host::usage::{add_usage, claude_usage, claude_usage_since_last_result, AgentUsage};

/// A compaction Claude Code reports once it has happened: what set it off and the context's size before and after.
fn compaction_event(meta: Option<&Value>) -> RunnerEvent {
    let mut data = Map::new();
    data.insert("kind".into(), json!("compaction"));
    for (from, to) in [("trigger", "trigger"), ("pre_tokens", "preTokens"), ("post_tokens", "postTokens")] {
        data.insert(to.into(), meta.and_then(|m| m.get(from)).cloned().unwrap_or(Value::Null));
    }
    RunnerEvent::with("log", "Context compacted", prune_nulls(data))
}

/// Note an API message's tokens. It is reported several times, and only the report that ends it has its real output.
fn note_message(st: &mut ClaudeState, id: &str, usage: AgentUsage) {
    let usage = match st.message_usage.get(id) {
        Some(before) => usage.most(before),
        None => {
            st.message_order.push(id.to_string());
            usage
        }
    };
    st.message_usage.insert(id.to_string(), usage);
}

/// A message's tokens from the events of its stream: what it read as it starts, what it wrote as it ends.
fn note_stream_event(msg: &Value, st: &mut ClaudeState) {
    let Some(event) = msg.get("event") else { return };
    let writer = msg.get("parent_tool_use_id").and_then(Value::as_str).unwrap_or_default();
    match event.get("type").and_then(Value::as_str) {
        Some("message_start") => {
            let Some(id) = event.pointer("/message/id").and_then(Value::as_str) else { return };
            st.streaming.insert(writer.to_string(), id.to_string());
            if !writer.is_empty() {
                st.helper_messages.insert(id.to_string());
            }
            let model = event.pointer("/message/model").and_then(Value::as_str).or(st.model.as_deref());
            if let Some(usage) = claude_usage(event.pointer("/message/usage"), model) {
                note_message(st, id, usage);
            }
        }
        Some("message_delta") => {
            let Some(id) = st.streaming.get(writer).cloned() else { return };
            if let Some(usage) = claude_usage(event.get("usage"), st.model.as_deref()) {
                note_message(st, &id, usage);
            }
        }
        _ => {}
    }
}

/// Parse one stream-json line from `claude -p --output-format stream-json --verbose`.
pub fn parse_claude_line(line: &str, st: &mut ClaudeState) -> Vec<RunnerEvent> {
    let Some(msg) = parse_json_object(line) else {
        return vec![RunnerEvent::new("log", line)];
    };
    let mut events = Vec::new();
    let kind = msg.get("type").and_then(Value::as_str);
    let init = kind == Some("system") && msg.get("subtype").and_then(Value::as_str) == Some("init");
    if init || matches!(kind, Some("assistant" | "user" | "stream_event")) {
        st.started = true;
        st.answered = false;
    }

    if kind == Some("system") {
        if init {
            if let Some(id) = msg.get("session_id").and_then(Value::as_str).filter(|id| !id.is_empty()) {
                st.session_id = Some(id.to_string());
            }
            let servers: Vec<Value> = msg.get("mcp_servers").and_then(Value::as_array).cloned().unwrap_or_default();
            let scarlet = servers.iter().find(|s| s.get("name").and_then(Value::as_str) == Some("scarlet"));
            let status = scarlet.and_then(|s| s.get("status")).map(value_text);
            st.mcp_status = status.clone();
            // This runner offers only Scarlet's tools, so nothing useful can follow.
            if status.as_deref() == Some("failed") {
                st.should_stop = true;
            }
            if let Some(m) = msg.get("model").and_then(Value::as_str).filter(|m| !m.is_empty()) {
                st.model = Some(m.to_string());
            }
            let model = msg.get("model").filter(|m| !m.is_null()).map(|m| format!(" ({})", value_text(m))).unwrap_or_default();
            let mcp = match &status {
                Some(s) => format!("; Scarlet MCP {s}"),
                None => "; Scarlet MCP server not listed".to_string(),
            };
            let mut data = Map::new();
            data.insert("kind".into(), json!("init"));
            // The engine keeps it, so a run cut short by a quit can carry on in this session.
            if let Some(id) = &st.session_id {
                data.insert("sessionId".into(), json!(id));
            }
            data.insert("model".into(), msg.get("model").cloned().unwrap_or(Value::Null));
            data.insert("mcp".into(), Value::Array(servers.clone()));
            events.push(RunnerEvent::with("log", format!("Claude Code session started{model}{mcp}"), prune_nulls(data)));
            if let Some(s) = status {
                if s != "connected" {
                    events.push(RunnerEvent::new("error", format!("Scarlet MCP server status: {s}")));
                }
            }
        } else if msg.get("subtype").and_then(Value::as_str) == Some("status") {
            if msg.get("status").and_then(Value::as_str) == Some("compacting") {
                if !st.compacting {
                    st.compacting = true;
                    events.push(compacting_event());
                }
            } else if st.compacting && msg.get("status").and_then(Value::as_str) != Some("requesting") {
                // "requesting" only says a call to the model went out, which a compaction makes too.
                st.compacting = false;
                events.push(compaction_ended_event());
            }
        } else if msg.get("subtype").and_then(Value::as_str) == Some("compact_boundary") {
            // Claude Code compacted the session's context. The engine logs it and keeps it out of the chat.
            st.compacting = false;
            events.push(compaction_event(msg.get("compact_metadata")));
        }
        return events;
    }

    // A helper Scarlet refused is at work: stop before it can change anything.
    if (kind == Some("assistant") || kind == Some("user"))
        && msg.get("parent_tool_use_id").and_then(Value::as_str).is_some_and(|parent| st.stray_helpers.contains(parent))
    {
        st.stray_helper_ran = true;
        st.should_stop = true;
        return events;
    }
    if kind == Some("assistant") || kind == Some("user") {
        let is_assistant = kind == Some("assistant");
        let message = msg.get("message");
        let content = message.and_then(|m| m.get("content"));
        if let (true, Some(id)) = (is_assistant, message.and_then(|m| m.get("id")).and_then(Value::as_str)) {
            // One API message can arrive as several lines, each with the count it began with. `note_stream_event` has the
            // final one of the run's own, and a result line or the session Claude Code saves (`take_final_counts`) that of
            // a helper's.
            let model = message.and_then(|m| m.get("model")).and_then(Value::as_str).or(st.model.as_deref());
            if let Some(usage) = claude_usage(message.and_then(|m| m.get("usage")), model) {
                note_message(st, id, usage);
                if msg.get("parent_tool_use_id").is_some_and(Value::is_string) {
                    st.helper_messages.insert(id.to_string());
                }
            }
        }
        match content {
            Some(Value::String(s)) => {
                if is_assistant && !s.trim().is_empty() {
                    st.texts.push(s.clone());
                    events.push(RunnerEvent::new("log", s.clone()));
                }
                return events;
            }
            Some(Value::Array(blocks)) => {
                for block in blocks {
                    let btype = block.get("type").and_then(Value::as_str).unwrap_or("");
                    if btype == "text" && is_assistant {
                        let t = block.get("text").map(value_text).unwrap_or_default();
                        if !t.trim().is_empty() {
                            st.texts.push(t.clone());
                            events.push(RunnerEvent::new("log", t));
                        }
                    } else if btype == "tool_use" {
                        let id = block.get("id").map(value_text).unwrap_or_default();
                        let name = block.get("name").map(value_text).unwrap_or_default();
                        // A run with brief tools (Ollama, LM Studio, OpenRouter) reaches most tools through
                        // `tool_call`: the call it makes is what the run did, named as Claude Code names that tool.
                        let through = tool_call_target(&name, block.get("input"));
                        let (name, input) = match &through {
                            Some((tool, arguments)) => (format!("mcp__scarlet__{tool}"), Some(arguments)),
                            None => (name, block.get("input")),
                        };
                        let pretty = pretty_tool_name(&name);
                        if (name == "Agent" || name == "Task")
                            && input.and_then(|i| i.get("subagent_type")).and_then(Value::as_str) != Some(super::command::CLAUDE_HELPER)
                        {
                            st.stray_helpers.insert(id.clone());
                        }
                        let question = question_words(input);
                        if plan_call(&mut st.plan, &name, &id, input) {
                            events.extend(plan_change(&mut st.plan));
                        } else if let (true, Some(text)) = (is_question_tool(Some(&name)), question) {
                            st.pending_question = Some((id, name, text.clone()));
                            st.question = Some(text);
                        } else {
                            let text = format!("{pretty} {}", brief(input)).trim().to_string();
                            let mut data = Map::new();
                            data.insert("tool".into(), Value::String(name));
                            data.insert("input".into(), input.cloned().unwrap_or(Value::Null));
                            data.insert("toolUseId".into(), Value::String(id));
                            events.push(RunnerEvent::with("tool", text, prune_nulls(data)));
                        }
                    } else if btype == "tool_result" {
                        let id = block.get("tool_use_id").map(value_text).unwrap_or_default();
                        let is_error = block.get("is_error").and_then(Value::as_bool).unwrap_or(false);
                        if !is_error && st.stray_helpers.contains(&id) {
                            st.stray_helper_ran = true;
                            st.should_stop = true;
                        }
                        if plan_result(&mut st.plan, &id, is_error, block.get("content"), msg.get("tool_use_result")) {
                            events.extend(plan_change(&mut st.plan));
                        } else if !is_error && st.pending_question.as_ref().is_some_and(|(pid, _, _)| pid == &id) {
                            // The question is the editor's now. Said only once posted, so the host never takes a refused
                            // one for a pause.
                            let (_, tool, text) = st.pending_question.take().unwrap_or_default();
                            st.question_posted = true;
                            st.should_stop = true;
                            events.push(RunnerEvent::with("question", text, json!({ "tool": tool, "toolUseId": id })));
                        } else if is_error {
                            // A question the MCP server refused isn't asked: the model hears why and can ask again.
                            if st.pending_question.as_ref().is_some_and(|(pid, _, _)| pid == &id) {
                                st.pending_question = None;
                                st.question = None;
                            }
                            let flat = flatten_tool_result(block.get("content"));
                            events.push(RunnerEvent::with(
                                "error",
                                format!("Tool error: {}", brief_input(Some(&Value::String(flat)), 400)),
                                json!({ "toolUseId": id }),
                            ));
                        }
                    }
                }
                return events;
            }
            _ => return events,
        }
    }

    if kind == Some("result") {
        let subtype = msg.get("subtype").and_then(Value::as_str).map(str::to_string);
        let is_error = msg.get("is_error").and_then(Value::as_bool).unwrap_or(false) || subtype.as_deref().map(|s| s.starts_with("error")).unwrap_or(false);
        let result = msg.get("result").and_then(Value::as_str).unwrap_or("").to_string();
        st.result = Some(if !result.is_empty() {
            result
        } else if is_error {
            msg.get("errors").and_then(Value::as_array)
                .and_then(|errors| errors.iter().filter_map(Value::as_str).find(|error| !error.is_empty()))
                .or(subtype.as_deref()).unwrap_or("error").to_string()
        } else {
            String::new()
        });
        st.result_is_error = is_error;
        st.answered = !is_error;
        // One line ends each turn, and a command or a helper that ends in the background starts another.
        if let Some(since) = claude_usage_since_last_result(msg.get("model_usage_since_last_result"), st.model.as_deref()) {
            st.usage = add_usage(st.usage.take(), Some(since));
            st.counted = st.message_order.len();
        } else if let Some(usage) = claude_usage(msg.get("usage"), st.model.as_deref()) {
            // An older Claude Code gives the turn's own count, without its helpers (see `claude_run_usage`).
            st.usage = Some(usage);
        }
        let text = match st.result.as_deref() {
            Some(r) if !r.is_empty() => r.to_string(),
            _ => {
                if is_error {
                    "Claude Code ended with an error".into()
                } else {
                    "done".into()
                }
            }
        };
        let mut data = Map::new();
        data.insert("subtype".into(), msg.get("subtype").cloned().unwrap_or(Value::Null));
        data.insert("durationMs".into(), msg.get("duration_ms").cloned().unwrap_or(Value::Null));
        data.insert("turns".into(), msg.get("num_turns").cloned().unwrap_or(Value::Null));
        data.insert("costUsd".into(), msg.get("total_cost_usd").cloned().unwrap_or(Value::Null));
        data.insert("usage".into(), msg.get("usage").cloned().unwrap_or(Value::Null));
        events.push(RunnerEvent::with(if is_error { "error" } else { "result" }, text, prune_nulls(data)));
        return events;
    }

    if kind == Some("stream_event") {
        note_stream_event(&msg, st);
    }
    // Hooks and anything else: ignore quietly.
    events
}
