use super::*;
use super::command::{build_claude_command, can_run_bare, with_tool_timeout};
use serde_json::{json, Value};
use std::path::Path;
use crate::host::types::{McpSpec, RunnerEvent, Workspace};

fn feed(lines: &[&str], st: &mut ClaudeState) -> Vec<RunnerEvent> {
    lines.iter().flat_map(|l| parse_claude_line(l, st)).collect()
}

fn mcp() -> McpSpec {
    crate::host::runner::testing::sample_mcp()
}

const FIXTURE: [&str; 7] = [
    r#"{"type":"system","subtype":"init","session_id":"s1","model":"claude-opus-4-1","tools":["Bash"],"mcp_servers":[{"name":"scarlet","status":"connected"}]}"#,
    r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Let me look at the project."},{"type":"tool_use","id":"toolu_1","name":"mcp__scarlet__project_get","input":{}}]},"session_id":"s1"}"#,
    r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_1","content":[{"type":"text","text":"{...}"}]}]}}"#,
    r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"toolu_2","name":"mcp__scarlet__timeline_propose","input":{"ops":[{"op":"rippleDelete","start":1,"end":2}],"description":"Cut the pause"}}]}}"#,
    r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_2","is_error":true,"content":"Invalid ops: ..."}]}}"#,
    "not json at all",
    r#"{"type":"result","subtype":"success","is_error":false,"duration_ms":1234,"num_turns":3,"result":"Proposed one change: chg_1.","total_cost_usd":0.05,"usage":{"input_tokens":4,"cache_creation_input_tokens":20,"cache_read_input_tokens":300,"output_tokens":12}}"#,
];

#[test]
fn reports_a_compaction_once_it_happens() {
    let mut st = ClaudeState::default();
    let evs = feed(&[
        r#"{"type":"system","subtype":"status","status":"compacting","session_id":"s1"}"#,
        r#"{"type":"system","subtype":"status","status":"compacting","session_id":"s1"}"#,
        r#"{"type":"system","subtype":"status","status":"requesting","session_id":"s1"}"#,
        r#"{"type":"system","subtype":"compact_boundary","session_id":"s1","compact_metadata":{"trigger":"auto","pre_tokens":161204,"post_tokens":18210}}"#,
        r#"{"type":"system","subtype":"status","status":null,"session_id":"s1"}"#,
    ], &mut st);
    assert_eq!(evs.len(), 2);
    assert_eq!((evs[0].kind.as_str(), evs[0].text.as_str()), ("log", "Compacting context"));
    assert_eq!(evs[0].data, Some(json!({"kind":"compaction","active":true})));
    assert_eq!((evs[1].kind.as_str(), evs[1].text.as_str()), ("log", "Context compacted"));
    assert_eq!(evs[1].data, Some(json!({"kind":"compaction","trigger":"auto","preTokens":161204,"postTokens":18210})));
    assert!(!st.compacting);
    assert!(!st.started);

    // Status returning to null without a boundary (e.g. aborted compaction) still clears the live indicator.
    let cleared = feed(&[
        r#"{"type":"system","subtype":"status","status":"compacting","session_id":"s1"}"#,
        r#"{"type":"system","subtype":"status","status":null,"session_id":"s1"}"#,
    ], &mut st);
    assert_eq!(cleared.len(), 2);
    assert_eq!(cleared[0].data, Some(json!({"kind":"compaction","active":true})));
    assert_eq!(cleared[1].data, Some(json!({"kind":"compaction","active":false})));
    assert!(!st.compacting);
}

#[test]
fn maps_text_tools_errors_and_the_result() {
    let mut st = ClaudeState::default();
    let evs = feed(&FIXTURE, &mut st);
    assert_eq!(evs.iter().map(|e| e.kind.as_str()).collect::<Vec<_>>(), ["log", "log", "tool", "tool", "error", "log", "result"]);
    assert!(evs[0].text.contains("Scarlet MCP connected"));
    assert_eq!(evs[2].text, "scarlet.project_get");
    assert!(evs[3].text.contains("scarlet.timeline_propose {\"ops\""));
    assert!(evs[4].text.contains("Invalid ops"));
    assert_eq!(evs[6].text, "Proposed one change: chg_1.");
    assert_eq!(st.result.as_deref(), Some("Proposed one change: chg_1."));
    assert_eq!(st.mcp_status.as_deref(), Some("connected"));
    assert_eq!(st.session_id.as_deref(), Some("s1"));
}

/// A run with Ollama, LM Studio or OpenRouter reaches most tools through tool_call: each call reads as the call it
/// makes, named as Claude Code names that tool, with that tool's arguments. A question asked through it, which the
/// MCP server refuses, stays a tool_call and never becomes the editor's question.
#[test]
fn a_call_through_tool_call_reads_as_the_tool_it_calls() {
    let mut st = ClaudeState::default();
    let evs = feed(&[
        r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"toolu_1","name":"mcp__scarlet__tool_call","input":{"name":"transcript_get","arguments":{"mediaId":"m1"}}}]}}"#,
        r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_1","is_error":true,"content":"no such media"}]}}"#,
        r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"toolu_2","name":"mcp__scarlet__tool_call","input":{"name":"mcp__scarlet__timeline_get"}}]}}"#,
        r#"{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"toolu_3","name":"mcp__scarlet__tool_call","input":{"name":"task_question","arguments":{"text":"Which take?"}}}]}}"#,
        r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_3","is_error":true,"content":"Ask with task_question itself."}]}}"#,
    ], &mut st);
    assert_eq!(evs.iter().map(|e| e.kind.as_str()).collect::<Vec<_>>(), ["tool", "error", "tool", "tool", "error"]);
    assert_eq!(evs[0], RunnerEvent::with("tool", r#"scarlet.transcript_get {"mediaId":"m1"}"#, json!({"tool":"mcp__scarlet__transcript_get","input":{"mediaId":"m1"},"toolUseId":"toolu_1"})));
    assert_eq!(evs[2], RunnerEvent::with("tool", "scarlet.timeline_get", json!({"tool":"mcp__scarlet__timeline_get","input":{},"toolUseId":"toolu_2"})));
    assert_eq!(evs[3].data.as_ref().unwrap()["tool"], "mcp__scarlet__tool_call");
    assert_eq!(evs[3].data.as_ref().unwrap()["input"], json!({"name":"task_question","arguments":{"text":"Which take?"}}));
    assert!(st.question.is_none() && st.pending_question.is_none() && !st.should_stop && !st.question_posted);
}

#[test]
fn sees_a_resume_that_found_no_session_as_never_started() {
    // Recorded from claude 2.1.316 with --resume <unknown id>.
    let mut st = ClaudeState::default();
    feed(&[r#"{"type":"result","subtype":"error_during_execution","is_error":true,"num_turns":0,"session_id":"3f1c2b9e-0000-4000-8000-000000000000","total_cost_usd":0,"usage":{"input_tokens":0,"output_tokens":0},"errors":["No conversation found with session ID: 3f1c2b9e-0000-4000-8000-000000000000"]}"#], &mut st);
    assert!(!st.started);
    assert_eq!(st.session_id, None);
    assert!(st.result.as_deref().unwrap().contains("No conversation found"));
}

#[test]
fn turns_task_question_into_a_question_and_stops_after_its_tool_result() {
    let mut st = ClaudeState::default();
    let evs = feed(&[r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"q1","name":"mcp__scarlet__task_question","input":{"text":"Keep the cold open?"}}]}}"#], &mut st);
    assert!(evs.is_empty(), "{evs:?}");
    assert_eq!(st.question.as_deref(), Some("Keep the cold open?"));
    assert!(!st.should_stop);
    let evs = feed(&[r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"q1","content":"Question posted"}]}}"#], &mut st);
    // Said once the MCP server has posted it.
    assert_eq!(evs, vec![RunnerEvent::with("question", "Keep the cold open?", json!({"tool":"mcp__scarlet__task_question","toolUseId":"q1"}))]);
    assert_eq!(st.question.as_deref(), Some("Keep the cold open?"));
    assert!(st.question_posted);
    assert!(st.should_stop);
}

#[test]
fn a_question_the_mcp_server_refused_is_no_question_and_the_model_carries_on() {
    let ask = |id: &str, input: Value| json!({"type":"assistant","message":{"content":[{"type":"tool_use","id":id,"name":"mcp__scarlet__task_question","input":input}]}}).to_string();
    let refused = |id: &str| json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":id,"is_error":true,"content":"InputValidationError: text is required"}]}}).to_string();
    let posted = |id: &str| json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":id,"content":"Question posted"}]}}).to_string();
    let mut st = ClaudeState::default();
    // Words under another key: an ordinary call, which the schema refuses. Its raw input never becomes the question.
    let evs = feed(&[&ask("q1", json!({"question":"Keep the cold open?"})), &refused("q1")], &mut st);
    assert_eq!(evs.iter().map(|e| e.kind.as_str()).collect::<Vec<_>>(), ["tool", "error"]);
    assert!(st.question.is_none() && !st.should_stop && !st.question_posted);
    // Empty words, or words that aren't text, are no question either.
    for input in [json!({"text":""}), json!({"text":"   "}), json!({"text":42})] {
        let evs = feed(&[&ask("q2", input.clone())], &mut st);
        assert_eq!(evs[0].kind, "tool", "{input}");
        assert!(st.question.is_none() && st.pending_question.is_none(), "{input}");
    }
    // A question with words that the server still refused: dropped, and the run goes on so the model can ask again.
    let evs = feed(&[&ask("q3", json!({"text":"Keep it?","choices":"bad"})), &refused("q3")], &mut st);
    assert_eq!(evs.iter().map(|e| e.kind.as_str()).collect::<Vec<_>>(), ["error"]);
    assert!(st.question.is_none() && st.pending_question.is_none() && !st.should_stop && !st.question_posted);
    // It asks again, and that one is the editor's.
    let evs = feed(&[&ask("q4", json!({"text":"Keep the cold open?"})), &posted("q4")], &mut st);
    assert_eq!(evs, vec![RunnerEvent::with("question", "Keep the cold open?", json!({"tool":"mcp__scarlet__task_question","toolUseId":"q4"}))]);
    assert!(st.question_posted && st.should_stop);
}

#[test]
fn gives_scarlets_tools_at_least_their_wait_whatever_the_user_set() {
    let timeout = |set: Option<&str>| {
        let env: std::collections::HashMap<String, String> = set.map(|v| ("MCP_TOOL_TIMEOUT".to_string(), v.to_string())).into_iter().collect();
        with_tool_timeout(&env)["MCP_TOOL_TIMEOUT"].clone()
    };
    assert_eq!(timeout(None), "300000");
    // A shorter deadline would cut Scarlet's waits off.
    assert_eq!(timeout(Some("60000")), "300000");
    assert_eq!(timeout(Some("not a number")), "300000");
    // A longer one stays.
    assert_eq!(timeout(Some("900000")), "900000");
}

#[test]
fn reports_error_results_and_a_failed_mcp_server() {
    let mut st = ClaudeState::default();
    let evs = feed(
        &[r#"{"type":"system","subtype":"init","mcp_servers":[{"name":"scarlet","status":"failed"}]}"#, r#"{"type":"result","subtype":"error_max_turns","is_error":true,"result":""}"#],
        &mut st,
    );
    assert_eq!(evs.iter().map(|e| e.kind.as_str()).collect::<Vec<_>>(), ["log", "error", "error"]);
    assert!(st.result_is_error);
    assert_eq!(st.result.as_deref(), Some("error_max_turns"));
    let details = parse_claude_line(r#"{"type":"result","subtype":"error_during_execution","errors":["Sandbox unavailable"]}"#, &mut st);
    assert_eq!(details[0].text, "Sandbox unavailable");
}

#[test]
fn builds_the_command_line_with_files_for_mcp_config_and_system_prompt() {
    let mcp = mcp();
    let cmd = build_claude_command(Some("opus"), None, None, "SYS", "Make the first cut", None, false, false, None, &mcp, "claude", Path::new("/tmp/t"));
    assert_eq!(cmd.args[0], "-p");
    assert_eq!(cmd.stdin.as_deref(), Some("Make the first cut"));
    assert!(cmd.args.windows(2).any(|a| a == ["--tools", "ToolSearch"]));
    assert!(cmd.args.windows(2).any(|a| a == ["--allowedTools", "mcp__scarlet__*,ToolSearch"]));
    assert!(cmd.args.windows(2).any(|a| a == ["--permission-mode", "dontAsk"]));
    assert!(cmd.args.iter().any(|a| a == "--restricted"));
    let option = "--settings={}";
    let hostile = build_claude_command(None, None, None, "SYS", option, None, false, false, None, &mcp, "claude", Path::new("/tmp/t"));
    assert_eq!(hostile.stdin.as_deref(), Some(option));
    assert!(!hostile.args.iter().any(|a| a == option));
    let tuned = build_claude_command(Some("opus"), Some("max"), Some("fast"), "SYS", "x", None, false, false, None, &mcp, "claude", Path::new("/tmp/t"));
    assert_eq!(&tuned.args[tuned.args.len() - 6..tuned.args.len() - 1], &["--model", "opus", "--effort", "max", "--settings"]);
    let settings: Value = serde_json::from_str(tuned.args.last().unwrap()).unwrap();
    assert_eq!(settings["fastMode"], json!(true));
    assert_eq!(settings["sandbox"]["enabled"], json!(true));
    assert_eq!(settings["sandbox"]["allowUnsandboxedCommands"], json!(false));
    // With no shell tool the sandbox guards nothing, so a machine where it can't start still runs.
    assert_eq!(settings["sandbox"].get("failIfUnavailable"), None);
    let (_, mcp_json) = cmd.files.iter().find(|(k, _)| k.ends_with("mcp.json")).unwrap();
    let parsed: Value = serde_json::from_str(mcp_json).unwrap();
    assert_eq!(parsed["mcpServers"]["scarlet"], json!({"command": mcp.command, "args": mcp.args, "env": mcp.env}));
    let long = build_claude_command(None, None, None, "SYS", "line1\nline2", None, false, false, None, &mcp, "claude", Path::new("/tmp/t"));
    assert_eq!(long.args[1], "--output-format");
    assert_eq!(long.stdin.as_deref(), Some("line1\nline2"));
    assert!(!cmd.args.iter().any(|a| a == "--no-session-persistence"));
    // Asked for the agent's plan, the CLI gets its own to-do tools and still nothing else of its own.
    let planned = build_claude_command(None, None, None, "SYS", "line1\nline2", None, false, true, None, &mcp, "claude", Path::new("/tmp/t"));
    assert!(planned.args.windows(2).any(|a| a == ["--tools", "ToolSearch,TaskCreate,TaskUpdate,TodoWrite"]));
    assert_eq!(planned.args.len(), long.args.len());
    let resumed = build_claude_command(None, None, None, "SYS", "The editor answered", Some("s1"), true, false, None, &mcp, "claude", Path::new("/tmp/t"));
    assert_eq!(&resumed.args[..2], &["-p", "--bare"]);
    assert!(resumed.args.join(" ").contains("--permission-mode dontAsk --resume s1 --settings"));
    assert_eq!(resumed.stdin.as_deref(), Some("The editor answered"));
    let key = std::collections::HashMap::from([("ANTHROPIC_API_KEY".to_string(), "sk-ant".to_string())]);
    assert!(can_run_bare(&key));
    assert!(!can_run_bare(&std::collections::HashMap::new()));
}

#[test]
fn reads_the_agents_plan_from_claude_codes_to_do_tools() {
    // Recorded from claude 2.1.316 launched with --tools "TaskCreate,TaskUpdate": its own to-do list, one call a step.
    let use_ = |id: &str, name: &str, input: Value| json!({"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":id,"name":name,"input":input,"caller":{"type":"direct"}}]}}).to_string();
    let done = |id: &str, content: &str, result: Value| json!({"type":"user","message":{"role":"user","content":[{"tool_use_id":id,"type":"tool_result","content":content}]},"tool_use_result":result}).to_string();
    let created = |id: &str, n: &str, subject: &str| done(id, &format!("Task #{n} created successfully: {subject}"), json!({"task":{"id":n,"subject":subject}}));
    let updated = |id: &str, n: &str, to: &str| done(id, &format!("Updated task #{n} status"), json!({"success":true,"taskId":n,"updatedFields":["status"],"statusChange":{"to":to}}));
    let steps = |ev: &RunnerEvent| ev.data.as_ref().unwrap()["steps"].as_array().unwrap().iter()
        .map(|s| format!("{} {}", s["state"].as_str().unwrap(), s["text"].as_str().unwrap())).collect::<Vec<_>>();
    let mut st = ClaudeState::default();
    // Three steps added in one message: the plan is passed on once every one of them has its id.
    let three = json!({"type":"assistant","message":{"role":"assistant","content":[
        {"type":"tool_use","id":"c1","name":"TaskCreate","input":{"subject":"Read the scene","description":"Read the scene"}},
        {"type":"tool_use","id":"c2","name":"TaskCreate","input":{"subject":"Trim the pause","description":"Trim the pause"}},
        {"type":"tool_use","id":"c3","name":"TaskCreate","input":{"subject":"Check the join","description":"Check the join"}}]}}).to_string();
    let made = feed(&[&three, &created("c1", "1", "Read the scene"), &created("c2", "2", "Trim the pause"), &created("c3", "3", "Check the join")], &mut st);
    assert_eq!(made.len(), 1);
    assert_eq!(made[0].kind, "plan");
    assert_eq!(made[0].text, "[ ] Read the scene\n[ ] Trim the pause\n[ ] Check the join");
    assert_eq!(steps(&made[0]), ["pending Read the scene", "pending Trim the pause", "pending Check the join"]);
    // A step changes when the tool says it did, not when the model asks.
    assert!(feed(&[&use_("u1", "TaskUpdate", json!({"taskId":"1","status":"in_progress"}))], &mut st).is_empty());
    let began = feed(&[&updated("u1", "1", "in_progress")], &mut st);
    assert_eq!(steps(&began[0]), ["in_progress Read the scene", "pending Trim the pause", "pending Check the join"]);
    let next = feed(&[
        &use_("u2", "TaskUpdate", json!({"taskId":"1","status":"completed"})), &updated("u2", "1", "completed"),
        &use_("u3", "TaskUpdate", json!({"taskId":"2","status":"in_progress","subject":"Trim the long pause"})), &updated("u3", "2", "in_progress"),
        &use_("u4", "TaskUpdate", json!({"taskId":"3","status":"deleted"})), &done("u4", "Updated task #3 deleted", json!({"success":true,"taskId":"3"})),
    ], &mut st);
    assert_eq!(next.last().unwrap().text, "[x] Read the scene\n[>] Trim the long pause");
    // A refused update, a look at the list and a step it doesn't know change nothing, and none is logged as a Scarlet tool.
    let refused = json!({"type":"user","message":{"role":"user","content":[{"tool_use_id":"u5","type":"tool_result","is_error":true,"content":"No such task"}]}}).to_string();
    assert!(feed(&[
        &use_("u5", "TaskUpdate", json!({"taskId":"2","status":"completed"})), &refused,
        &use_("l1", "TaskList", json!({})), &done("l1", "#1 [completed] Read the scene", Value::Null),
        &use_("u6", "TaskUpdate", json!({"taskId":"9","status":"completed"})), &updated("u6", "9", "completed"),
    ], &mut st).is_empty());

    // The shape Claude Code documents for an older CLI's TodoWrite: the whole list in one call. Not a recording.
    let mut old = ClaudeState::default();
    let todos = json!({"todos":[{"content":"Read the scene","status":"completed"},{"content":"Trim the pause","status":"in_progress"},{"content":"Check the join","status":"pending"}]});
    let evs = feed(&[&use_("t1", "TodoWrite", todos.clone()), &done("t1", "Todos have been modified successfully", Value::Null), &use_("t2", "TodoWrite", todos)], &mut old);
    assert_eq!(evs, vec![RunnerEvent::with("plan", "[x] Read the scene\n[>] Trim the pause\n[ ] Check the join", json!({"steps": [
        {"text":"Read the scene","state":"done"},{"text":"Trim the pause","state":"in_progress"},{"text":"Check the join","state":"pending"}]}))]);
}

#[test]
fn keeps_result_usage_or_sums_messages_when_stopped_early() {
    let mut st = ClaudeState::default();
    feed(&[
        r#"{"type":"system","subtype":"init","model":"claude-opus-5-5","mcp_servers":[{"name":"scarlet","status":"connected"}]}"#,
        r#"{"type":"assistant","message":{"id":"msg_1","content":[{"type":"text","text":"Hi"}],"usage":{"input_tokens":3,"output_tokens":1}}}"#,
        r#"{"type":"result","subtype":"success","is_error":false,"result":"Done","total_cost_usd":0.42,"usage":{"input_tokens":10,"output_tokens":200,"cache_read_input_tokens":3000,"cache_creation_input_tokens":400}}"#,
    ], &mut st);
    let u = claude_run_usage(&st, None).unwrap();
    assert_eq!((u.model.as_deref(), u.input_tokens, u.output_tokens, u.cache_read_tokens, u.cache_write_tokens), (Some("claude-opus-5-5"), 10, 200, 3000, 400));

    let mut st = ClaudeState::default();
    feed(&[
        r#"{"type":"assistant","message":{"id":"msg_1","content":[{"type":"text","text":"a"}],"usage":{"input_tokens":5,"output_tokens":1,"cache_read_input_tokens":100}}}"#,
        r#"{"type":"assistant","message":{"id":"msg_1","content":[{"type":"tool_use","id":"t1","name":"mcp__scarlet__task_question","input":{"text":"Keep?"}}],"usage":{"input_tokens":5,"output_tokens":9,"cache_read_input_tokens":100}}}"#,
        r#"{"type":"assistant","message":{"id":"msg_2","content":[{"type":"text","text":"b"}],"usage":{"input_tokens":2,"output_tokens":4,"cache_creation_input_tokens":50}}}"#,
    ], &mut st);
    let u = claude_run_usage(&st, Some("opus")).unwrap();
    assert_eq!((u.model.as_deref(), u.input_tokens, u.output_tokens, u.cache_read_tokens, u.cache_write_tokens), (Some("opus"), 7, 13, 100, 50));
    assert_eq!(claude_run_usage(&ClaudeState::default(), Some("opus")), None);
}

#[test]
fn counts_what_claude_wrote_as_each_message_ends() {
    // The order of claude 2.1.351 with --include-partial-messages: a tool's result can come before its message ends, and
    // a helper's message comes while the run's own next one is being written. The result leaves the helper out.
    let mut st = ClaudeState::default();
    let seen: Vec<_> = [
        r#"{"type":"stream_event","event":{"type":"message_start","message":{"id":"msg_1","model":"claude-opus-5-5","usage":{"input_tokens":3,"cache_read_input_tokens":20000,"cache_creation_input_tokens":900,"output_tokens":2}}},"parent_tool_use_id":null}"#,
        r#"{"type":"assistant","message":{"id":"msg_1","model":"claude-opus-5-5","content":[{"type":"tool_use","id":"t1","name":"mcp__scarlet__timeline_get","input":{}}],"usage":{"input_tokens":3,"cache_read_input_tokens":20000,"cache_creation_input_tokens":900,"output_tokens":2}},"parent_tool_use_id":null}"#,
        r#"{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]},"parent_tool_use_id":null}"#,
        r#"{"type":"stream_event","event":{"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5000}},"parent_tool_use_id":null}"#,
        r#"{"type":"stream_event","event":{"type":"message_start","message":{"id":"msg_3","model":"claude-opus-5-5","usage":{"input_tokens":3,"cache_read_input_tokens":20900,"cache_creation_input_tokens":100,"output_tokens":2}}},"parent_tool_use_id":null}"#,
        r#"{"type":"assistant","message":{"id":"msg_2","model":"claude-opus-5-5","content":[{"type":"text","text":"It looks fine."}],"usage":{"input_tokens":7,"cache_read_input_tokens":100,"cache_creation_input_tokens":50,"output_tokens":2}},"parent_tool_use_id":"t0"}"#,
        r#"{"type":"stream_event","event":{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3000}},"parent_tool_use_id":null}"#,
        r#"{"type":"result","subtype":"success","is_error":false,"result":"Done","usage":{"input_tokens":6,"cache_read_input_tokens":40900,"cache_creation_input_tokens":1000,"output_tokens":8000}}"#,
    ].iter().map(|line| {
        feed(&[line], &mut st);
        let u = claude_run_usage(&st, None).unwrap();
        (u.input_tokens, u.cache_read_tokens, u.cache_write_tokens, u.output_tokens)
    }).collect();
    assert_eq!(seen, [
        (3, 20000, 900, 2), (3, 20000, 900, 2), (3, 20000, 900, 2), (3, 20000, 900, 5000),
        (6, 40900, 1000, 5002), (13, 41000, 1050, 5004), (13, 41000, 1050, 8002), (13, 41000, 1050, 8002),
    ]);
    assert_eq!(st.message_order, ["msg_1", "msg_3", "msg_2"]);
}

/// Input, output, cache read and cache write tokens.
type Counts = [u64; 4];

/// A message as Claude Code prints it, with the count it began with: its output is hardly there. `helper` is the call
/// that started the helper it is from.
fn message(id: &str, [input, output, read, write]: Counts, helper: Option<&str>) -> String {
    json!({"type":"assistant","parent_tool_use_id":helper,"message":{"id":id,"model":"sample-model","content":[{"type":"text","text":id}],
        "usage":{"input_tokens":input,"output_tokens":output,"cache_read_input_tokens":read,"cache_creation_input_tokens":write}}}).to_string()
}

/// The result line of one turn. A newer Claude Code also says what each model used since the line before.
fn turn_end([input, output, read, write]: Counts, since: Option<&[(&str, Counts)]>) -> String {
    let mut line = json!({"type":"result","subtype":"success","is_error":false,"result":"Done.",
        "usage":{"input_tokens":input,"output_tokens":output,"cache_read_input_tokens":read,"cache_creation_input_tokens":write}});
    if let Some(since) = since {
        line["model_usage_since_last_result"] = since.iter().map(|(model, [input, output, read, write])| (model.to_string(),
            json!({"inputTokens":input,"outputTokens":output,"cacheReadInputTokens":read,"cacheCreationInputTokens":write}))).collect();
    }
    line.to_string()
}

fn counts(usage: Option<AgentUsage>) -> Counts {
    let u = usage.unwrap();
    [u.input_tokens, u.output_tokens, u.cache_read_tokens, u.cache_write_tokens]
}

/// The counts are those of runs of claude 2.1.345: a command or a helper that ends in the background starts another
/// turn, and each turn ends in a result line of its own.
#[test]
fn adds_up_the_turns_and_the_helpers_of_a_run() {
    let used = |lines: &[String]| {
        let mut st = ClaudeState::default();
        feed(&lines.iter().map(String::as_str).collect::<Vec<_>>(), &mut st);
        counts(claude_run_usage(&st, None))
    };
    // A command left in the background. Its turn counts from its first message on.
    let mut run = vec![message("m1", [2000, 3, 0, 10000], None), message("m2", [300, 3, 10000, 3000], None),
        turn_end([2300, 7000, 10000, 13000], Some(&[("sample-model", [2300, 7000, 10000, 13000])]))];
    assert_eq!(used(&run), [2300, 7000, 10000, 13000]);
    run.push(message("m3", [300, 3, 13000, 500], None));
    assert_eq!(used(&run), [2600, 7003, 23000, 13500]);
    run.push(turn_end([300, 700, 13000, 500], Some(&[("sample-model", [300, 700, 13000, 500])])));
    assert_eq!(used(&run), [2600, 7700, 23000, 13500]);

    // A helper's tokens are in no turn's own count.
    let mut run = vec![message("m1", [2000, 3, 0, 10000], None), message("m2", [300, 3, 10000, 1500], None),
        message("h1", [1000, 3, 0, 4000], Some("t1")), message("h2", [200, 3, 4000, 2500], Some("t1")), message("m3", [300, 3, 11500, 900], None),
        turn_end([2300, 2300, 10000, 11500], Some(&[("sample-model", [2600, 2900, 21500, 12400]), ("sample-model-small", [1200, 6000, 4000, 6500])]))];
    assert_eq!(used(&run), [3800, 8900, 25500, 18900]);
    // The next line has nothing new to add.
    run.push(turn_end([300, 600, 11500, 900], Some(&[])));
    assert_eq!(used(&run), [3800, 8900, 25500, 18900]);

    // An older Claude Code gives each turn's own count and no more. The messages count wherever they say more.
    let mut run = vec![message("m1", [2000, 3, 0, 10000], None), turn_end([2300, 7000, 10000, 13000], None), message("m3", [300, 3, 13000, 500], None)];
    assert_eq!(used(&run), [2300, 7000, 13000, 13000]);
    run.push(turn_end([300, 700, 13000, 500], None));
    assert_eq!(used(&run), [2300, 700, 13000, 10500]);
}

/// The engine reads off the largest step whether a follow-up can carry on in the session, and a helper's isn't in it.
#[test]
fn keeps_a_helpers_messages_out_of_the_runs_steps() {
    let mut st = ClaudeState::default();
    feed(&[&message("m1", [100, 3, 0, 60000], None), &message("h1", [4, 3, 0, 130000], Some("t1")), &message("m2", [50, 3, 60100, 1500], None)], &mut st);
    let report = claude_steps_report(&st).unwrap();
    assert_eq!((report.steps, report.peak_context, report.misses), (2, 61650, vec![]));
    assert_eq!(counts(claude_run_usage(&st, None)), [154, 9, 60100, 191500]);
}

#[cfg(unix)]
mod runs {
    use super::super::*;
    use super::{counts, message, turn_end};
    use serde_json::{json, Value};
    use crate::host::runner::testing::{fake_cli, options};

    const INIT: &str = r#"{"type":"system","subtype":"init","session_id":"s1","model":"claude-opus-4-1","mcp_servers":[{"name":"scarlet","status":"connected"}]}"#;
    const TEXT: &str = r#"{"type":"assistant","message":{"id":"msg_1","content":[{"type":"text","text":"Looking at the cut."}],"usage":{"input_tokens":3,"output_tokens":2}}}"#;

    #[tokio::test]
    async fn reports_a_finished_run_with_its_result_session_and_tokens() {
        let dir = tempfile::tempdir().unwrap();
        let result = r#"{"type":"result","subtype":"success","is_error":false,"result":"Cut two pauses.","usage":{"input_tokens":10,"output_tokens":20}}"#;
        let (opts, events) = options("claude", dir.path(), Some(fake_cli(dir.path(), &[INIT, TEXT, result], "exit 0")));
        let run = run_claude(opts).await;
        assert!(run.ok, "{run:?}");
        assert_eq!((run.summary.as_str(), run.error.as_deref(), run.exit_code), ("Cut two pauses.", None, Some(0)));
        assert_eq!(run.session_id.as_deref(), Some("s1"));
        assert_eq!(run.usage.as_ref().map(|u| (u.input_tokens, u.output_tokens)), Some((10, 20)));
        assert!(!run.resume_failed && run.question.is_none());
        // Every line reached the host, in order, followed by the usage_steps summary log.
        assert_eq!(events.lock().unwrap().iter().map(|e| e.kind.as_str()).collect::<Vec<_>>(), ["log", "log", "result", "log"]);
        assert_eq!(events.lock().unwrap().last().and_then(|e| e.data.as_ref()).and_then(|d| d.get("kind")), Some(&json!("usage_steps")));
        // The CLI's own files hold the engine token and the prompt.
        let mcp: Value = serde_json::from_str(&std::fs::read_to_string(dir.path().join(".scarlet/mcp.json")).unwrap()).unwrap();
        assert_eq!(mcp["mcpServers"]["scarlet"]["env"]["SCARLET_TOKEN"], json!("sct_test"));
        assert_eq!(std::fs::read_to_string(dir.path().join(".scarlet/system.md")).unwrap(), "SYSTEM");
    }

    #[tokio::test]
    async fn tells_a_cli_that_died_from_one_that_reported_an_error() {
        let dir = tempfile::tempdir().unwrap();
        // Died without a result: the exit code and what it wrote to stderr are the reason.
        let (opts, _) = options("claude", dir.path(), Some(fake_cli(dir.path(), &[INIT, TEXT], "echo 'API Error: 529 overloaded' >&2; exit 3")));
        let run = run_claude(opts).await;
        assert_eq!((run.ok, run.exit_code), (false, Some(3)));
        assert_eq!(run.error.as_deref(), Some("claude exited with code 3: API Error: 529 overloaded"));
        // What it said before it died is kept as the summary, and its tokens are counted from the messages.
        assert_eq!(run.summary, "Looking at the cut.");
        assert_eq!(run.usage.as_ref().map(|u| (u.input_tokens, u.output_tokens)), Some((3, 2)));

        // An error result is the reason, whatever the exit code.
        let failed = r#"{"type":"result","subtype":"error_max_turns","is_error":true,"result":"Ran out of turns."}"#;
        let (opts, _) = options("claude", dir.path(), Some(fake_cli(dir.path(), &[INIT, failed], "exit 0")));
        let run = run_claude(opts).await;
        assert_eq!((run.ok, run.error.as_deref(), run.resume_failed), (false, Some("Ran out of turns."), false));

        // A result with a failing exit code still counts: the CLI finished its work.
        let done = r#"{"type":"result","subtype":"success","is_error":false,"result":"Done."}"#;
        let (opts, _) = options("claude", dir.path(), Some(fake_cli(dir.path(), &[INIT, done], "exit 1")));
        assert!(run_claude(opts).await.ok);
    }

    #[tokio::test]
    async fn a_resume_that_finds_no_session_asks_for_a_fresh_run_and_keeps_its_error_to_itself() {
        let dir = tempfile::tempdir().unwrap();
        let gone = r#"{"type":"result","subtype":"error_during_execution","is_error":true,"num_turns":0,"errors":["No conversation found with session ID: gone"]}"#;
        let (mut opts, events) = options("claude", dir.path(), Some(fake_cli(dir.path(), &[gone], "exit 1")));
        opts.resume_session = Some("gone".into());
        let run = run_claude(opts).await;
        assert!(!run.ok && run.resume_failed, "{run:?}");
        assert_eq!(run.session_id, None);
        assert!(run.error.as_deref().unwrap().contains("No conversation found"));
        assert!(events.lock().unwrap().is_empty(), "the failed resume showed in the task log");

        // Starting over will not repair rejected credentials, even before the session opens.
        let denied = r#"{"type":"result","subtype":"error_during_execution","is_error":true,"num_turns":0,"errors":["Not logged in · Please run /login"]}"#;
        let (mut opts, _) = options("claude", dir.path(), Some(fake_cli(dir.path(), &[denied], "exit 1")));
        opts.resume_session = Some("s9".into());
        let run = run_claude(opts).await;
        assert!(!run.ok && !run.resume_failed, "{run:?}");
        assert_eq!(run.error.as_deref(), Some("Not logged in · Please run /login"));

        // A resumed session that did open, then failed, is an ordinary failure in that session.
        let failed = r#"{"type":"result","subtype":"error_during_execution","is_error":true,"result":"Tool crashed"}"#;
        let (mut opts, events) = options("claude", dir.path(), Some(fake_cli(dir.path(), &[TEXT, failed], "exit 1")));
        opts.resume_session = Some("s9".into());
        let run = run_claude(opts).await;
        assert_eq!((run.resume_failed, run.session_id.as_deref()), (false, Some("s9")));
        assert_eq!(events.lock().unwrap().iter().map(|e| e.kind.as_str()).collect::<Vec<_>>(), ["log", "error", "log"]);
    }

    #[tokio::test]
    async fn sets_1h_cache_ttl_only_on_first_party_extended_runs_and_reports_cache_misses() {
        let dir = tempfile::tempdir().unwrap();
        let m1 = r#"{"type":"assistant","message":{"id":"m1","model":"claude-opus-4-6","usage":{"input_tokens":100,"cache_read_input_tokens":0,"cache_creation_input_tokens":20000,"output_tokens":10},"content":[{"type":"text","text":"s1"}]}}"#;
        let m2 = r#"{"type":"assistant","message":{"id":"m2","model":"claude-opus-4-6","usage":{"input_tokens":50,"cache_read_input_tokens":20100,"cache_creation_input_tokens":2000,"output_tokens":10},"content":[{"type":"text","text":"s2"}]}}"#;
        let m3 = r#"{"type":"assistant","message":{"id":"m3","model":"claude-opus-4-6","usage":{"input_tokens":500,"cache_read_input_tokens":1000,"cache_creation_input_tokens":21000,"output_tokens":10},"content":[{"type":"text","text":"s3"}]}}"#;
        let done = r#"{"type":"result","subtype":"success","is_error":false,"result":"Done."}"#;
        let (mut opts, events) = options("claude", dir.path(), Some(fake_cli(dir.path(), &[INIT, m1, m2, m3, done], "exit 0")));
        opts.extended_cache_ttl = true;
        let run = run_claude(opts).await;
        assert!(run.ok, "{run:?}");
        let usage_ev = events.lock().unwrap().iter().find(|e| e.data.as_ref().and_then(|d| d.get("kind")) == Some(&json!("usage_steps"))).cloned().expect("usage_steps event");
        let data = usage_ev.data.unwrap();
        assert_eq!(data["steps"], json!(3));
        assert_eq!(data["peakContext"], json!(22500));
        assert_eq!(data["misses"].as_array().unwrap().len(), 1);
        assert_eq!(data["misses"][0]["step"], json!(3));

        // Verify ENABLE_PROMPT_CACHING_1H env behavior.
        use std::os::unix::fs::PermissionsExt;
        let bin = dir.path().join("fake-claude-ttl");
        std::fs::write(&bin, "#!/bin/sh\nprintf '{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"result\":\"ttl=%s\"}\\n' \"${ENABLE_PROMPT_CACHING_1H:-unset}\"\n").unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        for (agent, ttl, disabled, expected) in [
            ("claude", true, false, "ttl=1"),
            ("claude", false, false, "ttl=unset"),
            ("openrouter", true, false, "ttl=unset"),
            ("claude", true, true, "ttl=unset"),
        ] {
            let sub = tempfile::tempdir().unwrap();
            let (mut o, _) = options(agent, sub.path(), Some(bin.to_string_lossy().into_owned()));
            o.extended_cache_ttl = ttl;
            if disabled {
                o.env.insert("DISABLE_PROMPT_CACHING".into(), "1".into());
            }
            let r = run_claude(o).await;
            assert!(r.ok, "{r:?}");
            assert_eq!(r.summary, expected);
        }
    }

    #[tokio::test]
    async fn stops_the_cli_once_its_question_is_posted() {
        let dir = tempfile::tempdir().unwrap();
        let ask = r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"q1","name":"mcp__scarlet__task_question","input":{"text":"Keep the cold open?"}}]}}"#;
        let posted = r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"q1","content":"Question posted"}]}}"#;
        // A real CLI would carry on talking. This one would for 30 seconds.
        let (opts, _) = options("claude", dir.path(), Some(fake_cli(dir.path(), &[INIT, ask, posted], "sleep 30")));
        let started = std::time::Instant::now();
        let run = run_claude(opts).await;
        assert!(started.elapsed() < std::time::Duration::from_secs(15), "waited {:?} for a CLI that had asked", started.elapsed());
        assert!(run.ok && run.question_posted, "{run:?}");
        assert_eq!((run.question.as_deref(), run.session_id.as_deref()), (Some("Keep the cold open?"), Some("s1")));
    }

    /// A run of a Claude Code that prints `lines` and stays, until its question or the editor's Stop at "stop here".
    /// `saved` is the session it leaves: files by their path in the run's project folder.
    async fn stopped_run(lines: &[String], saved: &[(&str, String)]) -> RunResult {
        use crate::host::workspace::{claude_project_dir, real_path};
        let dir = tempfile::tempdir().unwrap();
        let (cwd, config) = (dir.path().join("task"), dir.path().join("claude"));
        std::fs::create_dir(&cwd).unwrap();
        let project = claude_project_dir(&real_path(&cwd).unwrap(), &config).unwrap();
        for (name, text) in saved {
            let file = project.join(name);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, text).unwrap();
        }
        let lines: Vec<&str> = std::iter::once(INIT).chain(lines.iter().map(String::as_str)).collect();
        let (mut opts, _) = options("claude", &cwd, Some(fake_cli(dir.path(), &lines, "sleep 30")));
        opts.env.insert("CLAUDE_CONFIG_DIR".into(), config.to_string_lossy().into_owned());
        let stop = opts.cancel.clone();
        opts.on_event = Arc::new(move |ev| if ev.text == "stop here" { stop.cancel() });
        run_claude(opts).await
    }

    /// The counts are those of runs of claude 2.1.345, which prints a message as it begins and saves it as it ended.
    #[tokio::test]
    async fn counts_a_stopped_run_from_the_session_claude_code_saved() {
        let ask = [
            message("m1", [2000, 3, 0, 10000], None), message("m2", [300, 3, 10000, 2000], None), message("m3", [300, 3, 12000, 6500], None),
            json!({"type":"assistant","message":{"id":"m3","content":[{"type":"tool_use","id":"q1","name":"mcp__scarlet__task_question","input":{"text":"Which take?"}}],
                "usage":{"input_tokens":300,"output_tokens":3,"cache_read_input_tokens":12000,"cache_creation_input_tokens":6500}}}).to_string(),
            json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"q1","content":"Question posted"}]}}).to_string(),
        ];
        // The session also holds the run before this one, and its last line was cut short.
        let saved = [message("before", [9000, 9000, 9000, 9000], None), message("m1", [2000, 1200, 0, 10000], None), message("m2", [300, 6000, 10000, 2000], None),
            message("m3", [300, 9000, 12000, 6500], None), message("m3", [300, 9000, 12000, 6500], None), r#"{"type":"assistant","message":{"id":"m3","us"#.into()].join("\n");
        let run = stopped_run(&ask, &[("s1.jsonl", saved)]).await;
        assert_eq!((run.question.as_deref(), counts(run.usage)), (Some("Which take?"), [2600, 16200, 22000, 18500]));
        // Nothing saved: what was printed counts.
        assert_eq!(counts(stopped_run(&ask, &[]).await.usage), [2600, 9, 22000, 18500]);

        // Stopped by the editor in its second turn. The first one's result line has its messages, saved as they are too,
        // and a helper's are saved in a file of its own.
        let (m1, m2) = (message("m1", [2000, 3, 0, 10000], None), message("m2", [300, 3, 10000, 3000], None));
        let turn = turn_end([2300, 7000, 10000, 13000], Some(&[("sample-model", [2300, 7000, 10000, 13000])]));
        let stop = message("stop here", [300, 3, 13000, 500], None);
        let run = stopped_run(&[m1, m2, turn, message("h1", [1000, 3, 0, 4000], Some("t1")), stop], &[
            ("s1.jsonl", [message("m1", [2000, 3000, 0, 10000], None), message("m2", [300, 4000, 10000, 3000], None), message("stop here", [300, 700, 13000, 500], None)].join("\n")),
            ("s1/subagents/agent-1.jsonl", message("h1", [1000, 2500, 0, 4000], None)),
            ("s1/subagents/agent-1.meta.json", "{}".into()),
        ]).await;
        assert!(run.aborted, "{run:?}");
        assert_eq!(counts(run.usage), [3600, 10200, 23000, 17500]);
    }

    #[tokio::test]
    async fn finishes_a_run_whose_question_was_refused_without_asking_the_editor() {
        let dir = tempfile::tempdir().unwrap();
        let ask = r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"q1","name":"mcp__scarlet__task_question","input":{"text":"Keep it?","choices":"bad"}}]}}"#;
        let refused = r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"q1","is_error":true,"content":"InputValidationError: choices must be an array"}]}}"#;
        let done = r#"{"type":"result","subtype":"success","is_error":false,"result":"Kept both takes."}"#;
        let (opts, _) = options("claude", dir.path(), Some(fake_cli(dir.path(), &[INIT, ask, refused, done], "exit 0")));
        let run = run_claude(opts).await;
        assert!(run.ok && run.question.is_none() && !run.question_posted, "{run:?}");
        assert_eq!(run.summary, "Kept both takes.");
    }

    #[tokio::test]
    async fn fails_a_run_whose_scarlet_mcp_server_failed_to_start() {
        let dir = tempfile::tempdir().unwrap();
        let mcp_failed = "Scarlet's MCP server failed to start, so Claude Code had no editing tools.";
        // Recorded from claude 2.1.325: the server failed, and Claude answered without tools and called it a success.
        let failed = r#"{"type":"system","subtype":"init","session_id":"s1","model":"claude-opus-4-1","mcp_servers":[{"name":"scarlet","status":"failed","source":"dynamic"}]}"#;
        let success = r#"{"type":"result","subtype":"success","is_error":false,"result":"I can't reach the project's tools."}"#;
        let (opts, events) = options("claude", dir.path(), Some(fake_cli(dir.path(), &[failed, success], "exit 0")));
        let run = run_claude(opts).await;
        assert_eq!((run.ok, run.error.as_deref(), run.aborted, run.timed_out, run.resume_failed), (false, Some(mcp_failed), false, false, false), "{run:?}");
        assert_eq!((run.summary.as_str(), run.session_id.as_deref()), ("I can't reach the project's tools.", Some("s1")));
        assert_eq!(events.lock().unwrap()[1].text, "Scarlet MCP server status: failed");

        // Nothing useful can follow, so the CLI is stopped instead of left to write for minutes.
        let (opts, _) = options("claude", dir.path(), Some(fake_cli(dir.path(), &[failed, TEXT], "sleep 30")));
        let started = std::time::Instant::now();
        let run = run_claude(opts).await;
        assert!(started.elapsed() < std::time::Duration::from_secs(15), "waited {:?} for a CLI with no tools", started.elapsed());
        assert_eq!((run.ok, run.error.as_deref(), run.aborted, run.timed_out, run.stalled), (false, Some(mcp_failed), false, false, false), "{run:?}");

        // The server's failure is the cause, whatever the CLI made of it afterwards.
        let errored = r#"{"type":"result","subtype":"error_max_turns","is_error":true,"result":"Ran out of turns."}"#;
        let (opts, _) = options("claude", dir.path(), Some(fake_cli(dir.path(), &[failed, errored], "exit 0")));
        assert_eq!(run_claude(opts).await.error.as_deref(), Some(mcp_failed));
        let (opts, _) = options("claude", dir.path(), Some(fake_cli(dir.path(), &[failed], "exit 3")));
        assert_eq!(run_claude(opts).await.error.as_deref(), Some(mcp_failed));

        // A resumed session is the same.
        let (mut opts, _) = options("claude", dir.path(), Some(fake_cli(dir.path(), &[failed, success], "exit 0")));
        opts.resume_session = Some("s1".into());
        let run = run_claude(opts).await;
        assert_eq!((run.ok, run.error.as_deref(), run.resume_failed, run.session_id.as_deref()), (false, Some(mcp_failed), false, Some("s1")), "{run:?}");

        // A question it posted is still a question, and a cancel is still a cancel.
        let ask = r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"q1","name":"mcp__scarlet__task_question","input":{"text":"Keep the cold open?"}}]}}"#;
        let posted = r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"q1","content":"Question posted"}]}}"#;
        let (opts, _) = options("claude", dir.path(), Some(fake_cli(dir.path(), &[failed, ask, posted], "sleep 30")));
        let run = run_claude(opts).await;
        assert!(run.ok && run.question_posted, "{run:?}");
        let (mut opts, _) = options("claude", dir.path(), Some(fake_cli(dir.path(), &[failed, TEXT], "sleep 30")));
        let cancel = opts.cancel.clone();
        opts.on_event = Arc::new(move |_| cancel.cancel());
        let run = run_claude(opts).await;
        assert_eq!((run.ok, run.error.as_deref(), run.aborted), (false, Some("cancelled"), true), "{run:?}");

        // Only a failed server fails the run: one still starting, or not listed at all, keeps today's result.
        let pending = r#"{"type":"system","subtype":"init","session_id":"s1","mcp_servers":[{"name":"scarlet","status":"pending"}]}"#;
        let unlisted = r#"{"type":"system","subtype":"init","session_id":"s1","mcp_servers":[]}"#;
        let no_change = r#"{"type":"result","subtype":"success","is_error":false,"result":"Nothing to change."}"#;
        for init in [INIT, pending, unlisted] {
            let (opts, _) = options("claude", dir.path(), Some(fake_cli(dir.path(), &[init, no_change], "exit 0")));
            let run = run_claude(opts).await;
            assert_eq!((run.ok, run.error.as_deref(), run.summary.as_str()), (true, None, "Nothing to change."), "{init}");
        }
    }

    #[tokio::test]
    async fn says_whether_the_host_or_the_editor_stopped_a_run() {
        let dir = tempfile::tempdir().unwrap();
        let waits = || fake_cli(dir.path(), &[INIT, TEXT], "sleep 30");
        // Silent past the stall window.
        let (mut opts, _) = options("claude", dir.path(), Some(waits()));
        // Long enough for the stand-in to start and speak on a busy machine.
        opts.stall = Some(std::time::Duration::from_secs(8));
        let run = run_claude(opts).await;
        assert_eq!((run.ok, run.error.as_deref(), run.timed_out, run.stalled, run.aborted), (false, Some("stalled"), true, true, false));
        assert_eq!((run.summary.as_str(), run.session_id.as_deref()), ("Looking at the cut.", Some("s1")));
        // Past the optional cap on a whole run.
        let (mut opts, _) = options("claude", dir.path(), Some(waits()));
        opts.timeout = Some(std::time::Duration::from_secs(1));
        let run = run_claude(opts).await;
        assert_eq!((run.error.as_deref(), run.timed_out, run.stalled), (Some("timed out"), true, false));
        // Cancelled by the editor as soon as the CLI spoke.
        let (mut opts, _) = options("claude", dir.path(), Some(waits()));
        let cancel = opts.cancel.clone();
        opts.on_event = Arc::new(move |_| cancel.cancel());
        let run = run_claude(opts).await;
        assert_eq!((run.ok, run.error.as_deref(), run.aborted, run.timed_out), (false, Some("cancelled"), true, false));
        assert_eq!(run.usage.as_ref().map(|u| u.output_tokens), Some(2), "a cancelled run's tokens still count");
    }

    /// Claude Code waits for a command it left running about as long as a run may stay silent. That wait gets to end
    /// first, and when it doesn't, the answer it gave still stands.
    #[tokio::test]
    async fn keeps_the_answer_of_a_run_that_fell_silent_after_giving_it() {
        let done = r#"{"type":"result","subtype":"success","is_error":false,"result":"Tightened the intro."}"#;
        crate::util::test_log::capture();
        let stall = std::time::Duration::from_secs(8);
        let silent = |task: &'static str, lines: Vec<&'static str>| async move {
            let dir = tempfile::tempdir().unwrap();
            let (mut opts, _) = options("claude", dir.path(), Some(fake_cli(dir.path(), &lines, "sleep 30")));
            opts.stall = Some(stall);
            opts.task = Some(task.into());
            let spoke = Arc::new(Mutex::new(std::time::Instant::now()));
            let last = spoke.clone();
            opts.on_event = Arc::new(move |ev| if ev.kind == "result" { *last.lock().unwrap() = std::time::Instant::now() });
            let run = run_claude(opts).await;
            let waited = spoke.lock().unwrap().elapsed();
            (run, waited)
        };
        let ((answered, waited), (working, _)) = tokio::join!(
            silent("tsk_answered", vec![INIT, TEXT, done]), silent("tsk_working", vec![INIT, done, INIT, TEXT]),
        );
        assert_eq!((answered.ok, answered.error.as_deref(), answered.summary.as_str()), (true, None, "Tightened the intro."), "{answered:?}");
        assert!(!answered.stalled && !answered.timed_out, "{answered:?}");
        assert!(waited >= stall + stall / 5, "stopped after {waited:?}");
        // A turn begun since then is work under way again.
        assert_eq!((working.ok, working.error.as_deref(), working.stalled), (false, Some("stalled"), true), "{working:?}");
        // The log gives the silence each was allowed.
        for (task, allowed) in [("tsk_answered", "9s"), ("tsk_working", "8s")] {
            let (_, line) = crate::util::test_log::find(&[&format!("task {task}: process (pid "), "wrote nothing"]).expect("no log line for the run");
            assert!(line.contains(&format!("wrote nothing for {allowed} and was stopped after")), "{line}");
        }
    }

    #[tokio::test]
    async fn fails_before_starting_when_the_cli_or_its_folder_is_missing() {
        let dir = tempfile::tempdir().unwrap();
        let (opts, _) = options("claude", dir.path(), Some(dir.path().join("no-such-cli").to_string_lossy().into_owned()));
        let run = run_claude(opts).await;
        assert!(!run.ok && run.error.as_deref().unwrap().starts_with("spawn "), "{run:?}");
        // The task folder is a file: the CLI's own files can't be written.
        let blocked = dir.path().join("blocked");
        std::fs::write(&blocked, "").unwrap();
        let (opts, _) = options("claude", &blocked, Some(fake_cli(dir.path(), &[INIT], "exit 0")));
        let run = run_claude(opts).await;
        assert!(!run.ok && run.error.is_some() && run.exit_code.is_none(), "{run:?}");
    }

    #[tokio::test]
    async fn retries_without_unsupported_optional_flags_and_remembers_for_that_binary() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let count_file = dir.path().join("invocations");
        let bin = dir.path().join("old-claude");
        let done = r#"{"type":"result","subtype":"success","is_error":false,"result":"Cut the pause."}"#;
        let script = format!(
            r#"#!/bin/sh
echo x >> '{count}'
for arg in "$@"; do
  if [ "$arg" = "--restricted" ]; then
    echo "error: unknown option '--restricted'" >&2
    exit 1
  fi
  if [ "$arg" = "--effort" ]; then
    echo "error: unknown option '--effort'" >&2
    exit 1
  fi
done
printf '%s\n' '{INIT}'
printf '%s\n' '{done}'
"#,
            count = count_file.display(),
        );
        std::fs::write(&bin, script).unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();

        let (mut opts, _) = options("claude", dir.path(), Some(bin.to_string_lossy().into_owned()));
        opts.effort = Some("high".into());
        let first = run_claude(opts).await;
        assert!(first.ok, "{first:?}");
        assert_eq!(first.summary, "Cut the pause.");
        // First run tried with both, dropped --restricted, dropped --effort + its value, then succeeded.
        assert_eq!(std::fs::read_to_string(&count_file).unwrap().lines().count(), 3);

        // Second run on the same binary skips the rejected flags immediately.
        let (mut opts, _) = options("claude", dir.path(), Some(bin.to_string_lossy().into_owned()));
        opts.effort = Some("high".into());
        let second = run_claude(opts).await;
        assert!(second.ok, "{second:?}");
        assert_eq!(std::fs::read_to_string(&count_file).unwrap().lines().count(), 4);

        // Non-optional flags (like --tools) still fail instead of retrying.
        let strict_bin = dir.path().join("very-old-claude");
        std::fs::write(&strict_bin, "#!/bin/sh\necho \"error: unknown option '--tools'\" >&2\nexit 1\n").unwrap();
        std::fs::set_permissions(&strict_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        let (opts, _) = options("claude", dir.path(), Some(strict_bin.to_string_lossy().into_owned()));
        let failed = run_claude(opts).await;
        assert!(!failed.ok);
        assert!(failed.error.as_deref().unwrap().contains("unknown option '--tools'"));
    }

    #[tokio::test]
    async fn falls_back_to_no_shell_when_claude_sandbox_is_unavailable() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("no-sandbox-claude");
        let done = r#"{"type":"result","subtype":"success","is_error":false,"result":"Done without shell."}"#;
        let script = format!(
            r#"#!/bin/sh
# A retry must never inherit a deleted directory on PATH.
case "$PATH" in
  "$MEDIA_DIR":*|"$MEDIA_DIR") test -d "$MEDIA_DIR" || exit 2 ;;
esac
for arg in "$@"; do
  case "$arg" in
    *Bash*)
      echo "Error: sandbox is unavailable (bubblewrap missing)" >&2
      exit 1
      ;;
  esac
done
cat > retry-prompt
printf '%s\n' '{INIT}'
printf '%s\n' '{done}'
"#,
        );
        std::fs::write(&bin, script).unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();

        let (mut opts, _) = options("claude", dir.path(), Some(bin.to_string_lossy().into_owned()));
        let tools = tempfile::tempdir().unwrap();
        let media_dir = tools.path().to_path_buf();
        opts.env.insert("MEDIA_DIR".into(), media_dir.to_string_lossy().into_owned());
        opts.workspace = Some(crate::host::types::Workspace { bin_dir: Some(tools), read_dirs: vec![media_dir.clone()] });
        let called = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let called2 = called.clone();
        opts.prompt_jpeg = Some("b2xk".into());
        opts.prompt_without_shell = Some(std::sync::Arc::new(move || {
            called2.store(true, std::sync::atomic::Ordering::SeqCst);
            Box::pin(async { Some(serde_json::from_value(serde_json::json!({
                "systemPrompt": "SYS_NO_SHELL", "instruction": "INST_NO_SHELL"
            })).unwrap()) })
        }));
        let res = run_claude(opts).await;
        assert!(res.ok, "{res:?}");
        assert_eq!(res.summary, "Done without shell.");
        // A missing picture on the replacement prompt clears the previous one and restores text input.
        assert_eq!(std::fs::read_to_string(dir.path().join("retry-prompt")).unwrap(), "INST_NO_SHELL");
        assert!(!media_dir.exists());
        assert!(called.load(std::sync::atomic::Ordering::SeqCst));
    }
}

#[test]
fn gives_a_request_its_own_tools_with_the_shell_sandboxed_and_the_control_files_closed() {
    let mcp = McpSpec { command: "node".into(), args: vec![], env: BTreeMap::new(), says_ready: false };
    let ws = Workspace { bin_dir: None, read_dirs: vec!["/Applications/Google Chrome.app".into()] };
    let cmd = build_claude_command(None, None, None, "SYS", "x", None, false, false, Some(&ws), &mcp, "claude", Path::new("/w/.scarlet"));
    let after = |flag: &str| cmd.args[cmd.args.iter().position(|a| a == flag).unwrap() + 1].clone();
    assert_eq!(after("--tools"), "ToolSearch,Bash,Read,Write,Edit,Glob,Grep,WebSearch,WebFetch");
    assert_eq!(after("--allowedTools"), "mcp__scarlet__*,ToolSearch,Bash,Read,Write,Edit,Glob,Grep,WebSearch,WebFetch,WebFetch(domain:*)");
    let settings: Value = serde_json::from_str(&after("--settings")).unwrap();
    let mut expected_deny_read = vec!["/w/.scarlet"];
    expected_deny_read.extend(command::CLAUDE_SENSITIVE_DENY_READ);
    assert_eq!(settings, json!({
        "sandbox": { "enabled": true, "allowUnsandboxedCommands": false, "autoAllowBashIfSandboxed": true, "failIfUnavailable": true,
            "network": { "allowedDomains": ["*"] },
            "filesystem": { "denyRead": expected_deny_read, "allowRead": ["/Applications/Google Chrome.app"] } },
        "permissions": { "blockReadsOutsideWorkingDirectories": true, "allow": ["WebFetch(domain:*)"], "deny": ["Read(//w/.scarlet/**)", "Edit(//w/.scarlet/**)"] },
    }));
    let planned = build_claude_command(None, None, None, "SYS", "x", None, false, true, Some(&ws), &mcp, "claude", Path::new("/w/.scarlet"));
    assert_eq!(planned.args[planned.args.iter().position(|a| a == "--tools").unwrap() + 1], "ToolSearch,Bash,Read,Write,Edit,Glob,Grep,WebSearch,WebFetch,TaskCreate,TaskUpdate,TodoWrite");
}

#[test]
fn gives_a_request_one_kind_of_helper_with_only_its_tools_and_refuses_claude_codes_own() {
    // None until 2026-12-13. Allowing only the helper didn't stop Claude Code's own types: each is refused by name.
    let mcp = McpSpec { command: "node".into(), args: vec![], env: BTreeMap::new(), says_ready: false };
    let ws = Workspace { bin_dir: None, read_dirs: vec![] };
    let mut cmd = build_claude_command(None, None, None, "SYS", "x", None, false, false, Some(&ws), &mcp, "claude", Path::new("/w/.scarlet"));
    command::add_helpers(&mut cmd, &["watch_video".into(), "timeline_frame".into()]);
    let after = |flag: &str| cmd.args[cmd.args.iter().position(|a| a == flag).unwrap() + 1].clone();
    assert_eq!(after("--tools"), "ToolSearch,Bash,Read,Write,Edit,Glob,Grep,WebSearch,WebFetch,Agent,Task");
    assert!(!after("--allowedTools").contains("Agent"));
    let agents: Value = serde_json::from_str(&after("--agents")).unwrap();
    assert_eq!(agents.as_object().unwrap().keys().collect::<Vec<_>>(), vec!["helper"]);
    assert_eq!(agents["helper"]["tools"], json!(["mcp__scarlet__watch_video", "mcp__scarlet__timeline_frame"]));
    let refused = after("--disallowedTools");
    let refused: Vec<&str> = refused.split(',').collect();
    for kind in ["claude", "general-purpose", "Explore", "Plan"] {
        assert!(refused.contains(&format!("Agent({kind})").as_str()), "{kind}");
    }
    assert_eq!(refused.len(), 2 * command::CLAUDE_BUILT_IN_HELPERS.len());
    // None given, none added.
    let mut plain = build_claude_command(None, None, None, "SYS", "x", None, false, false, Some(&ws), &mcp, "claude", Path::new("/w/.scarlet"));
    command::add_helpers(&mut plain, &[]);
    assert!(!plain.args.iter().any(|a| a == "--agents"));
}

#[test]
fn stops_a_run_when_a_helper_scarlet_doesnt_give_starts_work() {
    let mut st = ClaudeState::default();
    let call = |id: &str, kind: Option<&str>| {
        let mut input = json!({ "description": "x", "prompt": "y" });
        if let Some(k) = kind { input["subagent_type"] = json!(k); }
        json!({ "type": "assistant", "message": { "id": format!("m_{id}"), "content": [{ "type": "tool_use", "id": id, "name": "Agent", "input": input }] } }).to_string()
    };
    let inside = |parent: &str| json!({ "type": "assistant", "parent_tool_use_id": parent, "message": { "id": format!("m_in_{parent}"), "content": [{ "type": "text", "text": "Looking." }] } }).to_string();
    parse_claude_line(&call("h1", Some("helper")), &mut st);
    parse_claude_line(&inside("h1"), &mut st);
    assert!(!st.should_stop && !st.stray_helper_ran);
    parse_claude_line(&call("s1", Some("some-new-type")), &mut st);
    parse_claude_line(&json!({ "type": "user", "message": { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": "s1", "is_error": true, "content": "denied" }] } }).to_string(), &mut st);
    assert!(!st.should_stop);
    parse_claude_line(&call("s2", None), &mut st);
    parse_claude_line(&inside("s2"), &mut st);
    assert!(st.should_stop && st.stray_helper_ran);
}
