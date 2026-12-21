use super::*;
use super::acp_parse::{absolute_path, names_path, SCARLET_TOOLS};
use crate::host::runner::testing::sample_mcp;

/// A task folder inside the test's temporary folder, so the run's own Gemini folder beside it goes with it.
#[cfg(unix)]
fn task_dir(dir: &tempfile::TempDir) -> std::path::PathBuf {
    let task = dir.path().join("task");
    std::fs::create_dir_all(&task).unwrap();
    task
}

/// Parse one JSON-RPC notification line from `agy acp` (or non-JSON output as a log line).
fn parse_gemini_line(line: &str, st: &mut GeminiState) -> Vec<RunnerEvent> {
    let Some(msg) = parse_json_object(line) else {
        return vec![RunnerEvent::new("log", line)];
    };
    if msg.get("method").and_then(Value::as_str) == Some("session/update") {
        if let Some(update) = msg.pointer("/params/update") {
            return parse_gemini_acp_update(update, st);
        }
    }
    Vec::new()
}

fn feed(lines: &[&str], st: &mut GeminiState) -> Vec<RunnerEvent> {
    lines.iter().flat_map(|l| parse_gemini_line(l, st)).collect()
}

const FIXTURE: [&str; 8] = [
    r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"g1","update":{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"Checking transcript"}}}}"#,
    r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"g1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Reading the "}}}}"#,
    r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"g1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"transcript."}}}}"#,
    r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"g1","update":{"sessionUpdate":"tool_call","toolCallId":"c1","name":"mcp__scarlet__transcript_get","rawInput":{"mediaId":"m1"}}}}"#,
    r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"g1","update":{"sessionUpdate":"tool_call_update","toolCallId":"c1","status":"completed"}}}"#,
    r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"g1","update":{"sessionUpdate":"tool_call","toolCallId":"c2","name":"scarlet:task_question","rawInput":{"text":"9:16 or 16:9?"}}}}"#,
    r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"g1","update":{"sessionUpdate":"tool_call_update","toolCallId":"c2","status":"completed","rawOutput":{"ok":true}}}}"#,
    r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"g1","update":{"sessionUpdate":"usage_update","usage":{"inputTokens":1200,"outputTokens":300,"cachedReadTokens":1000}}}}"#,
];

#[test]
fn accumulates_acp_deltas_maps_tools_and_detects_the_question() {
    let mut st = GeminiState { model: Some("gemini-3.1-pro".into()), ..Default::default() };
    let evs = feed(&FIXTURE, &mut st);
    assert_eq!(evs.iter().map(|e| e.kind.as_str()).collect::<Vec<_>>(), ["log", "log", "tool", "question"]);
    assert!(evs[0].text.contains("Checking transcript"));
    assert_eq!(evs[1].text, "Reading the transcript.");
    assert_eq!(evs[2].text, r#"scarlet.transcript_get {"mediaId":"m1"}"#);
    assert_eq!(st.question.as_deref(), Some("9:16 or 16:9?"));
    assert!(st.question_posted);
    assert!(st.should_stop);
    let u = st.usage.unwrap();
    assert_eq!((u.input_tokens, u.output_tokens, u.cache_read_tokens), (1200, 300, 1000));
    assert_eq!(u.model.as_deref(), Some("gemini-3.1-pro"));
}

#[test]
fn a_question_the_mcp_server_refused_or_with_no_words_is_no_question() {
    let update = |u: Value| json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"g1","update":u}}).to_string();
    let ask = |id: &str, input: Value| update(json!({"sessionUpdate":"tool_call","toolCallId":id,"name":"mcp_scarlet_task_question","rawInput":input}));
    let ended = |id: &str, end: Value| {
        let mut u = json!({"sessionUpdate":"tool_call_update","toolCallId":id});
        u.as_object_mut().unwrap().extend(end.as_object().unwrap().clone());
        update(u)
    };
    let kinds = |evs: &[RunnerEvent]| evs.iter().map(|e| e.kind.clone()).collect::<Vec<_>>();
    // No words worth asking: an ordinary call, whatever its result. It never becomes the question.
    for input in [json!({"question":"Which take?"}), json!({"text":""}), json!({"text":"  "}), json!({})] {
        let mut st = GeminiState::default();
        let evs = feed(&[&ask("c1", input.clone()), &ended("c1", json!({"status":"completed","rawOutput":{"ok":true}}))], &mut st);
        assert!(evs.is_empty(), "{input}: {evs:?}");
        assert!(st.question.is_none() && !st.should_stop && !st.question_posted, "{input}");
    }
    // Words the server refused, whichever way it says so: dropped, the refusal logged, and the run goes on.
    for end in [json!({"status":"failed","rawOutput":"text: Required"}), json!({"status":"completed","rawOutput":{"isError":true}})] {
        let mut st = GeminiState::default();
        let evs = feed(&[&ask("c2", json!({"text":"Which take?"})), &ended("c2", end.clone())], &mut st);
        assert_eq!(kinds(&evs), ["error"], "{end}");
        assert_eq!(evs[0].data, Some(json!({"toolId":"c2"})));
        assert!(st.question.is_none() && st.pending_question_id.is_none() && !st.should_stop && !st.question_posted, "{end}");
        // The model asks again, its words coming with the update this time, and that one is the editor's.
        let evs = feed(&[&ask("c3", json!({})), &ended("c3", json!({"status":"completed","rawInput":{"text":"Keep the cold open?"}}))], &mut st);
        assert_eq!(evs, vec![RunnerEvent::with("question", "Keep the cold open?", json!({"tool":"scarlet.task_question","toolId":"c3"}))]);
        assert!(st.question_posted && st.should_stop);
    }
}

/// A call through tool_call reads as the call it makes, in the run's history and in its failures; a question asked
/// through it, which the MCP server refuses, stays a tool_call and never becomes the editor's question.
#[test]
fn a_call_through_tool_call_reads_as_the_tool_it_calls() {
    let update = |u: Value| json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"g1","update":u}}).to_string();
    let mut st = GeminiState::default();
    let evs = feed(
        &[
            &update(json!({"sessionUpdate":"tool_call","toolCallId":"c1","name":"mcp_scarlet_tool_call","rawInput":{"name":"mcp_scarlet_transcript_get","arguments":{"mediaId":"m1"}}})),
            &update(json!({"sessionUpdate":"tool_call_update","toolCallId":"c1","status":"failed","rawOutput":"no such media"})),
            &update(json!({"sessionUpdate":"tool_call","toolCallId":"c2","name":"mcp_scarlet_tool_call","rawInput":{"name":"task_question","arguments":{"text":"Which take?"}}})),
            &update(json!({"sessionUpdate":"tool_call_update","toolCallId":"c2","status":"completed","rawOutput":{"isError":true}})),
        ],
        &mut st,
    );
    assert_eq!(evs[0], RunnerEvent::with("tool", r#"scarlet.transcript_get {"mediaId":"m1"}"#, json!({"tool":"scarlet.transcript_get","input":{"mediaId":"m1"},"toolId":"c1"})));
    assert!(evs[1].text.starts_with("scarlet.transcript_get failed: "), "{:?}", evs[1]);
    assert_eq!(evs[2].kind, "tool");
    assert_eq!(evs[2].data.as_ref().unwrap()["tool"], "scarlet.tool_call");
    assert_eq!(evs.len(), 3);
    assert!(st.question.is_none() && !st.should_stop && !st.question_posted);
}

/// A call through agy's own dispatcher reads as the Scarlet tool it calls, and a question asked through it is the
/// editor's as any other is, whether its words come with the call or with an update to it.
#[test]
fn a_call_through_agys_own_dispatcher_reads_as_the_scarlet_tool_it_calls() {
    let through = |tool: &str, arguments: Value, server: &str| json!({ "ServerName": server, "ToolName": tool, "Arguments": arguments });
    let update = |u: Value| json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"g1","update":u}}).to_string();
    let call = |id: &str, input: Option<&Value>| {
        let mut u = json!({"sessionUpdate":"tool_call","toolCallId":id,"name":"call_mcp_tool","kind":"execute"});
        if let Some(input) = input {
            u["rawInput"] = input.clone();
        }
        update(u)
    };
    let ended = |id: &str, end: Value| {
        let mut u = json!({"sessionUpdate":"tool_call_update","toolCallId":id});
        u.as_object_mut().unwrap().extend(end.as_object().unwrap().clone());
        update(u)
    };
    let mut st = GeminiState::default();
    let evs = feed(
        &[
            &call("c1", Some(&through("transcript_get", json!({"mediaId":"m1"}), "scarlet"))),
            &ended("c1", json!({"status":"failed","rawOutput":"no such media"})),
            &call("c2", Some(&through("tool_call", json!({"name":"mix_list","arguments":{"versionId":"v1"}}), "scarlet"))),
            // The MCP server refuses a question asked through its own tool_call, so that one was never asked.
            &call("c3", Some(&through("tool_call", json!({"name":"task_question","arguments":{"text":"Which take?"}}), "scarlet"))),
            &ended("c3", json!({"status":"completed","rawOutput":{"isError":true}})),
            &call("c4", Some(&through("search", json!({"q":"x"}), "other"))),
        ],
        &mut st,
    );
    let tools: Vec<&Value> = evs.iter().filter(|e| e.kind == "tool").map(|e| &e.data.as_ref().unwrap()["tool"]).collect();
    assert_eq!(tools, ["scarlet.transcript_get", "scarlet.mix_list", "scarlet.tool_call", "call_mcp_tool"]);
    assert_eq!(evs[0], RunnerEvent::with("tool", r#"scarlet.transcript_get {"mediaId":"m1"}"#, json!({"tool":"scarlet.transcript_get","input":{"mediaId":"m1"},"toolId":"c1"})));
    assert!(evs[1].text.starts_with("scarlet.transcript_get failed: "), "{:?}", evs[1]);
    assert_eq!(evs.len(), 5);
    assert!(st.question.is_none() && !st.should_stop && !st.question_posted);

    let ask = through("task_question", json!({"text":"9:16 or 16:9?"}), "scarlet");
    let posted = |input: Option<&Value>| {
        let mut end = json!({"status":"completed","rawOutput":"Question posted"});
        if let Some(input) = input {
            end["rawInput"] = input.clone();
        }
        ended("q1", end)
    };
    for lines in [
        vec![call("q1", Some(&ask)), posted(None)],
        // The words can come with an update, on a call sent without them, still in the dispatcher's wrapper.
        vec![call("q1", None), ended("q1", json!({"status":"in_progress","rawInput":ask})), posted(None)],
        vec![call("q1", Some(&through("task_question", json!({}), "scarlet"))), posted(Some(&ask))],
    ] {
        let mut st = GeminiState::default();
        let evs = feed(&lines.iter().map(String::as_str).collect::<Vec<_>>(), &mut st);
        assert_eq!(evs.last(), Some(&RunnerEvent::with("question", "9:16 or 16:9?", json!({"tool":"scarlet.task_question","toolId":"q1"}))), "{lines:?}");
        assert!(st.question_posted && st.should_stop, "{lines:?}");
    }
}

#[test]
fn maps_plan_updates_and_tool_failures() {
    let mut st = GeminiState::default();
    let evs = feed(
        &[
            r#"{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"plan","entries":[{"content":"Inspect timeline","status":"completed"},{"content":"Trim intro","status":"in_progress"}]}}}"#,
            r#"{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"tool_call","toolCallId":"c1","name":"scarlet__clip_cut"}}}"#,
            r#"{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"tool_call_update","toolCallId":"c1","status":"failed","rawOutput":"clip missing"}}}"#,
        ],
        &mut st,
    );
    assert_eq!(evs.iter().map(|e| e.kind.as_str()).collect::<Vec<_>>(), ["plan", "tool", "error"]);
    assert!(evs[0].text.contains("[x] Inspect timeline"));
    assert!(evs[0].text.contains("[>] Trim intro"));
    assert!(evs[2].text.contains("scarlet.clip_cut failed"));
}

#[test]
fn checks_dispatched_scarlet_mcp_permissions() {
    let input = json!({ "ServerName": "scarlet", "ToolName": "media_frame", "Arguments": { "t": 12 } });
    let params = json!({ "toolCall": { "name": "call_mcp_tool", "kind": "execute", "rawInput": input, "args": input } });
    let roots = ["/w".to_string()];
    assert!(is_scarlet_mcp_permission(&params));
    assert!(workspace_permission(&params, &roots, &[]));
    for (key, value) in [
        ("ServerName", json!("other")), ("ToolName", json!("read_file")), ("ToolName", json!("media_frame/extra")),
        ("Arguments", json!([])), ("server", json!("other")),
    ] {
        let mut changed = params.clone();
        for field in ["rawInput", "args"] {
            changed["toolCall"][field][key] = value.clone();
        }
        assert!(!is_scarlet_mcp_permission(&changed));
        assert!(!workspace_permission(&changed, &roots, &[]));
    }
    for (key, value) in [
        ("name", json!("run_command")), ("toolName", json!("read_file")), ("kind", json!("read")),
        ("_meta", json!({ "mcpServer": "other" })), ("locations", json!([{ "path": "/outside" }])),
        ("rawInput", json!(null)), ("args", json!({ "ServerName": "other" })), ("name", json!(null)),
    ] {
        let mut changed = params.clone();
        changed["toolCall"][key] = value;
        assert!(!is_scarlet_mcp_permission(&changed));
    }
}

/// agy runs a command outside its sandbox when the call asks and the host allows it.
#[test]
fn refuses_a_command_that_asks_to_leave_the_sandbox() {
    let roots = ["/w".to_string()];
    let allow = |call: Value| workspace_permission(&json!({ "toolCall": call }), &roots, &[]);
    let input = |asked: Value| {
        let mut input = json!({ "CommandLine": "ls" });
        input.as_object_mut().unwrap().extend(asked.as_object().unwrap().clone());
        input
    };
    assert!(allow(json!({ "name": "run_command", "kind": "execute", "rawInput": input(json!({ "BypassSandbox": false })) })));
    for asked in [json!({ "BypassSandbox": true }), json!({ "BypassSandbox": "true" }), json!({ "bypass_sandbox": true })] {
        assert!(!allow(json!({ "name": "run_command", "kind": "execute", "rawInput": input(asked.clone()) })), "{asked}");
        assert!(!allow(json!({ "name": "run_command", "kind": "execute", "rawInput": input(json!({})), "args": input(asked.clone()) })), "{asked}");
    }
}

#[test]
fn allows_only_scarlet_mcp_permissions() {
    assert!(is_scarlet_mcp_permission(&json!({ "toolCall": { "name": "mcp__scarlet__timeline_get" } })));
    assert!(is_scarlet_mcp_permission(&json!({ "toolCall": { "name": "scarlet:task_question" } })));
    assert!(is_scarlet_mcp_permission(&json!({ "toolCall": { "_meta": { "mcpServer": "scarlet" }, "name": "timeline_get" } })));
    assert!(!is_scarlet_mcp_permission(&json!({ "toolCall": { "name": "run_shell_command" } })));
    assert!(!is_scarlet_mcp_permission(&json!({ "toolCall": { "name": "write_file" } })));
    // agy names Scarlet's tools `mcp_scarlet_<tool>` to the model (its transcript.jsonl, agy 1.5.13). A request that
    // names no tool is read by its title, which may say more after the name.
    for call in [
        json!({ "name": "mcp_scarlet_project_get" }),
        json!({ "toolName": "mcp_scarlet_dialogue_apply_cuts" }),
        json!({ "title": "mcp_scarlet_timeline_get" }),
        json!({ "title": "scarlet/timeline_propose (2 ops)" }),
        json!({ "title": "  Scarlet.Frame_Contact_Sheet_Batch  " }),
        json!({ "name": "scarlet__tool_help" }),
        json!({ "name": "mcp_scarlet_tool_call" }),
        json!({ "name": "mcp__scarlet__skill_save_edit" }),
        json!({ "name": " ", "title": "scarlet:task_question" }),
    ] {
        assert!(is_scarlet_mcp_permission(&json!({ "toolCall": call })), "{call}");
    }
    // A title is display text: a built-in tool on a file that merely starts with "scarlet" is not Scarlet's, and nor
    // is a built-in tool whose title the model filled with a Scarlet tool's name.
    for call in [
        json!({ "title": "scarlet/notes.md" }),
        json!({ "title": "scarlet.json" }),
        json!({ "title": "scarlet/timeline_get.md" }),
        json!({ "title": "scarlet:project_get/../../.ssh/id_rsa" }),
        json!({ "title": "Write scarlet/timeline_get" }),
        json!({ "name": "scarlet__timeline_getter" }),
        json!({ "name": "mcp_scarlet_run_shell_command" }),
        json!({ "title": "scarlet/" }),
        json!({ "name": "write_file", "title": "mcp_scarlet_timeline_get" }),
        json!({ "_meta": { "mcpServer": "scarlet-notes" }, "title": "scarlet/notes.md" }),
        // Whatever names the call decides it: another server's tool, or one of agy's own, is never Scarlet's.
        json!({ "title": "scarlet: ; id", "kind": "execute" }),
        json!({ "name": "write_file", "title": "scarlet.md", "kind": "edit" }),
        json!({ "_meta": { "mcpServer": "other" }, "title": "mcp__scarlet__timeline_get" }),
        json!({ "_meta": { "mcpServer": "scarlet" }, "server": "other", "title": "mcp_scarlet_timeline_get" }),
        json!({ "name": "mcp_scarlet_timeline_get", "toolName": "run_command" }),
        // A call that names nothing is read by its title only while its kind isn't one of agy's own.
        json!({ "title": "mcp_scarlet_timeline_get", "kind": "execute" }),
        json!({ "title": "mcp_scarlet_timeline_get", "kind": "edit" }),
        json!({ "title": "mcp_scarlet_timeline_get", "kind": "delete" }),
        json!({ "title": "mcp_scarlet_timeline_get", "kind": "move" }),
        json!({ "title": "mcp_scarlet_timeline_get", "kind": "fetch" }),
        json!({ "title": "mcp_scarlet_timeline_get", "kind": "read" }),
        json!({ "title": "mcp_scarlet_timeline_get", "kind": "search" }),
    ] {
        assert!(!is_scarlet_mcp_permission(&json!({ "toolCall": call })), "{call}");
    }
    assert!(is_scarlet_mcp_permission(&json!({ "toolCall": { "title": "mcp_scarlet_timeline_get", "kind": "other" } })));
    // Refused as Scarlet's, its paths are checked as any of agy's own tools' are.
    let token = json!({ "toolCall": { "title": "mcp_scarlet_timeline_get", "kind": "read",
        "locations": [{ "path": "/Users/me/Library/Application Support/com.forwardfuture.scarlet/data/access-token" }] } });
    assert!(!workspace_permission(&token, &["/w".to_string()], &[]));

    let params = json!({
        "options": [
            { "optionId": "allow_1", "kind": "allow_once" },
            { "optionId": "reject_1", "kind": "reject_once" }
        ]
    });
    assert_eq!(permission_outcome(&params, true), json!({ "outcome": "selected", "optionId": "allow_1" }));
    assert_eq!(permission_outcome(&params, false), json!({ "outcome": "selected", "optionId": "reject_1" }));
    assert_eq!(permission_outcome(&json!({}), false), json!({ "outcome": "cancelled" }));
}

/// Scarlet's tools as editingTools.ts lists them, so the copy agy's permission check uses can't drift from them.
#[test]
fn knows_every_tool_scarlet_offers_and_no_other() {
    let source = include_str!("../../../../../../packages/shared/src/editingTools.ts");
    let groups = regex::Regex::new(r"tools:\s*\[([^\]]*)\]").unwrap();
    let names = regex::Regex::new(r#""([a-z0-9_]+)""#).unwrap();
    let mut listed: Vec<&str> = groups.captures_iter(source)
        .flat_map(|group| names.captures_iter(group.get(1).unwrap().as_str()).map(|n| n.get(1).unwrap().as_str()).collect::<Vec<_>>())
        .collect();
    assert!(listed.len() > 40, "read {} tools from editingTools.ts", listed.len());
    // The MCP server adds tool_help, which gives Gemini a tool's whole description, and tool_call, which calls a tool
    // it lists only by name.
    listed.extend(["tool_help", "tool_call"]);
    listed.sort_unstable();
    let mut ours = SCARLET_TOOLS.to_vec();
    ours.sort_unstable();
    assert_eq!(ours, listed, "SCARLET_TOOLS differs from packages/shared/src/editingTools.ts");
}

#[test]
fn builds_acp_command_prompt_meta_and_mcp_server_entry() {
    let mcp = sample_mcp();
    let cmd = build_gemini_command("agy", None);
    assert_eq!(cmd.file, "agy");
    assert_eq!(cmd.args, ["acp", "--sandbox", "--disable-telemetry"]);
    // The run's own Gemini folder keeps the user's personal GEMINI.md and plugin rules out.
    let own = gemini_dir(std::path::Path::new("/w/tasks-v2/tsk_1"));
    assert_eq!(own, std::path::Path::new("/w/tasks-v2/tsk_1.gemini"));
    assert_eq!(build_gemini_command("agy", Some(&own)).args, ["acp", "--sandbox", "--disable-telemetry", "--gemini-dir", own.to_str().unwrap()]);
    assert_eq!(cmd.stdin, None);
    // No GEMINI.md: agy cuts a rule file off at 24,000 bytes.
    assert!(cmd.files.is_empty());
    assert_eq!(
        system_prompt_meta("SYS"),
        json!({ "antigravity": { "systemPrompt": { "append": "SYS" } } })
    );

    let server = acp_mcp_server(&mcp);
    assert_eq!(server["name"], json!("scarlet"));
    assert_eq!(server["command"], json!(mcp.command));
    assert_eq!(server["args"], json!(mcp.args));
    assert_eq!(
        server["env"],
        json!([
            { "name": "SCARLET_SERVER", "value": "http://localhost:4000" },
            { "name": "SCARLET_TOKEN", "value": "a\"b" }
        ])
    );
}

#[test]
fn a_run_gets_its_own_copy_of_a_sign_in_kept_in_a_file() {
    let home = tempfile::tempdir().unwrap();
    let run = tempfile::tempdir().unwrap();
    let env = HashMap::from([("HOME".to_string(), home.path().to_string_lossy().into_owned())]);
    let file = "antigravity-cli/antigravity-oauth-token";
    let (users, own) = (home.path().join(".gemini").join(file), run.path().join(file));

    // Kept in the keychain: there is nothing to copy.
    copy_sign_in(&env, run.path()).unwrap();
    assert!(!own.exists());

    std::fs::create_dir_all(users.parent().unwrap()).unwrap();
    std::fs::write(&users, "first").unwrap();
    copy_sign_in(&env, run.path()).unwrap();
    assert_eq!(std::fs::read_to_string(&own).unwrap(), "first");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&own).unwrap().permissions().mode() & 0o777, 0o600);
    }

    // agy blanks the file it read once the keychain has the sign-in: the user's own must stay as it was.
    std::fs::write(&own, "").unwrap();
    assert_eq!(std::fs::read_to_string(&users).unwrap(), "first");

    // The next attempt takes a newer sign-in, and none once the user signed out.
    std::fs::write(&users, "second").unwrap();
    copy_sign_in(&env, run.path()).unwrap();
    assert_eq!(std::fs::read_to_string(&own).unwrap(), "second");
    std::fs::remove_file(&users).unwrap();
    copy_sign_in(&env, run.path()).unwrap();
    assert!(!own.exists());
}

/// A fake `agy acp` that logs what it is sent. Its first turn asks to run a shell command, which Scarlet refuses,
/// and ends there, as agy does. Unless `refuses_always`, the turn after says what it did.
#[cfg(unix)]
fn fake_agy(dir: &std::path::Path, refuses_always: bool) -> (std::path::PathBuf, std::path::PathBuf) {
    use std::os::unix::fs::PermissionsExt;
    let log_path = dir.join("requests.jsonl");
    let script = dir.join("fake-agy");
    let carry_on = if refuses_always { "never-sent" } else { "Scarlet refused" };
    std::fs::write(
        &script,
        format!(
            r#"#!/bin/sh
while IFS= read -r line; do
  printf '%s\n' "$line" >> '{}'
  id=$(printf '%s' "$line" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
  case "$line" in
    *'"method":"initialize"'*)
      echo '{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":1,"agentCapabilities":{{"promptCapabilities":{{"image":true}},"_meta":{{"antigravity":{{"systemPrompt":{{"append":true}}}}}}}}}}}}'
      ;;
    *'"method":"session/new"'*)
      echo '{{"jsonrpc":"2.0","id":2,"result":{{"sessionId":"s-1","configOptions":[{{"id":"model","category":"model","currentValue":"gemini-3-flash"}},{{"id":"thought_level","category":"thought_level","currentValue":"medium"}}]}} }}'
      ;;
    *'"method":"session/set_config_option"'*'"configId":"model"'*)
      echo '{{"jsonrpc":"2.0","id":3,"result":{{"configOptions":[{{"id":"model","category":"model","currentValue":"gemini-3.1-pro"}},{{"id":"thought_level","category":"thought_level","currentValue":"medium"}}]}} }}'
      ;;
    *'"method":"session/set_config_option"'*'"configId":"thought_level"'*)
      echo '{{"jsonrpc":"2.0","id":4,"result":{{}}}}'
      ;;
    *'"method":"session/prompt"'*'{}'*)
      echo '{{"jsonrpc":"2.0","method":"session/update","params":{{"update":{{"sessionUpdate":"agent_message_chunk","content":{{"type":"text","text":"Trimmed clip."}}}}}} }}'
      echo "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"stopReason\":\"end_turn\",\"usage\":{{\"inputTokens\":500,\"outputTokens\":100,\"cachedReadTokens\":200,\"totalTokens\":800}}}}}}"
      ;;
    *'"method":"session/prompt"'*)
      echo '{{"jsonrpc":"2.0","id":99,"method":"session/request_permission","params":{{"toolCall":{{"name":"mcp__scarlet__timeline_get"}},"options":[{{"optionId":"yes","kind":"allow_once"}},{{"optionId":"no","kind":"reject_once"}}]}} }}'
      echo '{{"jsonrpc":"2.0","id":100,"method":"session/request_permission","params":{{"toolCall":{{"name":"run_shell_command"}},"options":[{{"optionId":"yes","kind":"allow_once"}},{{"optionId":"no","kind":"reject_once"}}]}} }}'
      echo "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"stopReason\":\"end_turn\",\"usage\":{{\"inputTokens\":150,\"outputTokens\":40,\"cachedReadTokens\":800,\"totalTokens\":990}}}}}}"
      ;;
  esac
done
"#,
            log_path.display(),
            carry_on
        ),
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    (script, log_path)
}

#[cfg(unix)]
#[tokio::test]
async fn runs_acp_session_with_model_effort_permissions_and_usage() {
    let dir = tempfile::tempdir().unwrap();
    let (script, log_path) = fake_agy(dir.path(), false);
    let (mut opts, events) = crate::host::runner::testing::options("gemini", &task_dir(&dir), Some(script.to_string_lossy().into_owned()));
    opts.prompt_jpeg = Some("b3BlbmluZw==".into());
    opts.model = Some("gemini-3.1-pro".into());
    opts.effort = Some("high".into());
    opts.instruction = "Trim the clip".into();
    opts.system_prompt = "You are editing a video in Scarlet".into();

    let res = run_gemini(opts).await;
    assert!(res.ok, "unexpected error: {:?}", res.error);
    assert_eq!(res.summary, "Trimmed clip.");
    assert_eq!(res.session_id.as_deref(), Some("s-1"));
    let u = res.usage.unwrap();
    // Both the refused first turn (150 in, 40 out, 800 cache) and the carry-on turn (500 in, 100 out, 200 cache) count.
    assert_eq!((u.input_tokens, u.output_tokens, u.cache_read_tokens), (650, 140, 1000));
    assert_eq!(u.model.as_deref(), Some("gemini-3.1-pro"));

    let sent = std::fs::read_to_string(&log_path).unwrap();
    assert!(sent.contains(r#""systemPrompt":{"append":"You are editing a video in Scarlet"}"#));
    assert!(!dir.path().join("GEMINI.md").exists());
    assert!(sent.contains(r#""configId":"model""#));
    assert!(sent.contains(r#""value":"gemini-3.1-pro""#));
    assert!(sent.contains(r#""configId":"thought_level""#));
    assert!(sent.contains(r#""value":"high""#));
    assert!(sent.contains(r#""id":99"#) && sent.contains(r#""optionId":"yes""#));
    assert!(sent.contains(r#""id":100"#) && sent.contains(r#""optionId":"no""#));
    // agy ended the first turn on the refused shell command: the run carried on, and was told why.
    assert_eq!(sent.matches(r#""method":"session/prompt""#).count(), 2);
    assert_eq!(sent.matches("b3BlbmluZw==").count(), 1);
    assert!(sent.contains(r#""mimeType":"image/jpeg""#));
    assert!(sent.contains("Scarlet refused run_shell_command. Carry on."));
    let events = events.lock().unwrap();
    assert!(events.iter().any(|e| e.kind == "log"
        && e.data.as_ref().is_some_and(|d| d["kind"] == "tool_refused" && d["harnessTool"] == "run_shell_command")));
    assert_eq!(events.iter().filter(|e| e.kind == "result").count(), 1);
}

#[cfg(unix)]
#[tokio::test]
async fn finishes_a_run_whose_question_was_refused_without_asking_the_editor() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let script = dir.path().join("fake-agy-refused-question");
    let init = r#"{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"_meta":{"antigravity":{"systemPrompt":{"append":true}}}}}}"#;
    let ask = r#"{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"tool_call","toolCallId":"q1","name":"mcp_scarlet_task_question","rawInput":{"text":""}}}}"#;
    let refused = r#"{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"tool_call_update","toolCallId":"q1","status":"failed","rawOutput":"text must not be empty"}}}"#;
    let said = r#"{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Kept both takes."}}}}"#;
    std::fs::write(&script, format!(r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*) echo '{init}' ;;
    *'"method":"session/new"'*) echo '{{"jsonrpc":"2.0","id":2,"result":{{"sessionId":"s-q"}}}}' ;;
    *'"method":"session/prompt"'*)
      echo '{ask}'
      echo '{refused}'
      echo '{said}'
      echo '{{"jsonrpc":"2.0","id":3,"result":{{"stopReason":"end_turn"}}}}'
      ;;
  esac
done
"#)).unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    let (opts, _) = crate::host::runner::testing::options("gemini", &task_dir(&dir), Some(script.to_string_lossy().into_owned()));
    let res = run_gemini(opts).await;
    assert!(res.ok && res.question.is_none() && !res.question_posted, "{res:?}");
    assert_eq!(res.summary, "Kept both takes.");
}

/// A run with a stand-in agy whose one turn sends these updates and then ends as finished: its result and its events.
#[cfg(unix)]
async fn run_saying(updates: &[Value]) -> (RunResult, Vec<RunnerEvent>) {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let said = dir.path().join("updates.jsonl");
    let lines: String = updates.iter()
        .map(|update| format!("{}\n", json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "update": update } })))
        .collect();
    std::fs::write(&said, lines).unwrap();
    let script = dir.path().join("fake-agy");
    std::fs::write(&script, format!(r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*) echo '{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":1,"agentCapabilities":{{"_meta":{{"antigravity":{{"systemPrompt":{{"append":true}}}}}}}}}}}}' ;;
    *'"method":"session/new"'*) echo '{{"jsonrpc":"2.0","id":2,"result":{{"sessionId":"s-1"}}}}' ;;
    *'"method":"session/prompt"'*)
      cat '{}'
      echo '{{"jsonrpc":"2.0","id":3,"result":{{"stopReason":"end_turn"}}}}'
      ;;
  esac
done
"#, said.display())).unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    let (opts, events) = crate::host::runner::testing::options("gemini", &task_dir(&dir), Some(script.to_string_lossy().into_owned()));
    let res = run_gemini(opts).await;
    let events = events.lock().unwrap().clone();
    (res, events)
}

#[cfg(unix)]
fn say(text: &str) -> Value {
    json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": text } })
}

#[cfg(unix)]
#[tokio::test]
async fn stops_on_a_question_asked_through_agys_own_dispatcher_and_names_the_session_to_carry_on_in() {
    let (res, events) = run_saying(&[
        json!({ "sessionUpdate": "tool_call", "toolCallId": "c1", "name": "call_mcp_tool", "kind": "execute",
            "rawInput": { "ServerName": "scarlet", "ToolName": "task_question", "Arguments": { "text": "9:16 or 16:9?" } } }),
        json!({ "sessionUpdate": "tool_call_update", "toolCallId": "c1", "status": "completed", "rawOutput": "Question posted" }),
    ]).await;
    assert!(res.ok, "{res:?}");
    assert_eq!((res.question.as_deref(), res.question_posted, res.session_id.as_deref()), (Some("9:16 or 16:9?"), true, Some("s-1")));
    assert!(!events.iter().any(|e| e.kind == "tool"), "{events:?}");
}

#[cfg(unix)]
#[tokio::test]
async fn fails_a_turn_agy_ended_on_an_error_of_its_own_which_it_reports_as_finished() {
    let lost = "\n⚠ There was a network issue connecting to the server, please try again.\n";
    let (res, events) = run_saying(&[say("Designing the graphic."), say(lost)]).await;
    assert!(!res.ok, "{res:?}");
    assert_eq!(res.summary, "Designing the graphic.");
    assert_eq!(res.error.as_deref(), Some("There was a network issue connecting to the server, please try again."));
    assert!(!events.iter().any(|e| e.kind == "result"), "{events:?}");

    // One Gemini got past, and a warning in its own words, aren't how the turn ended.
    let (res, events) = run_saying(&[say(lost), say("Added the chart.")]).await;
    assert!(res.ok, "{res:?}");
    assert_eq!(res.summary, "Added the chart.");
    assert!(events.iter().any(|e| e.kind == "log" && e.text.starts_with("There was a network issue")), "{events:?}");
    let (res, _) = run_saying(&[say("Added it.\n⚠ Check the date.\n")]).await;
    assert!(res.ok, "{res:?}");
}

#[cfg(unix)]
#[tokio::test]
async fn fails_on_a_rejected_request_even_when_agy_splits_the_warning_or_leaves_out_its_newlines() {
    let error = "INVALID_ARGUMENT (code 400): Request contains an invalid argument.";
    let warning = format!("⚠ {error}");
    for chunks in [
        vec![warning.clone()],
        warning.chars().map(String::from).collect(),
        ["  \r\n⚠\u{FE0F} INVA", "LID_ARGUMENT (code 400): ", "Request contains an invalid argument.\r\n"].map(String::from).to_vec(),
        vec![format!("\n{warning}\n"), " \n".into()],
    ] {
        let (res, events) = run_saying(&chunks.iter().map(|chunk| say(chunk)).collect::<Vec<_>>()).await;
        assert!(!res.ok, "{chunks:?}: {res:?}");
        assert_eq!((res.summary.as_str(), res.error.as_deref()), ("", Some(error)), "{chunks:?}");
        assert!(!events.iter().any(|e| e.kind == "result"), "{chunks:?}");
    }

    let (res, _) = run_saying(&[
        say("Added a graphic."),
        json!({ "sessionUpdate": "tool_call", "name": "read_file", "toolCallId": "check" }),
        say(&warning),
        json!({ "sessionUpdate": "agent_thought_chunk", "content": { "type": "text", "text": "\n" } }),
    ]).await;
    assert_eq!((res.ok, res.summary.as_str(), res.error.as_deref()), (false, "Added a graphic.", Some(error)));

    let (res, _) = run_saying(&[say("⚠ "), say(error), say("Added the chart.")]).await;
    assert_eq!((res.ok, res.summary.as_str()), (true, "Added the chart."), "{res:?}");
    for message in ["⚠ Check the date.".to_string(), format!("The provider said: {warning}"), format!("{warning}\nI fixed the input.")] {
        let (res, _) = run_saying(&[say(&message)]).await;
        assert_eq!((res.ok, res.summary.as_str()), (true, message.as_str()), "{res:?}");
    }
}

#[cfg(unix)]
#[tokio::test]
async fn carries_on_after_a_refusal_in_the_engines_words() {
    let dir = tempfile::tempdir().unwrap();
    let (script, log_path) = fake_agy(dir.path(), false);
    let (mut opts, _) = crate::host::runner::testing::options("gemini", &task_dir(&dir), Some(script.to_string_lossy().into_owned()));
    opts.refused_tool = Some("Scarlet refused {tool} here. Carry on with Scarlet's tools only.".into());
    let res = run_gemini(opts).await;
    assert!(res.ok, "{:?}", res.error);
    let sent = std::fs::read_to_string(&log_path).unwrap();
    assert!(sent.contains("Scarlet refused run_shell_command here. Carry on with Scarlet's tools only."), "{sent}");
    assert!(!sent.contains("the scarlet MCP server"), "the host's own words went too: {sent}");
}

#[cfg(unix)]
#[tokio::test]
async fn fails_clearly_with_an_agy_that_wont_take_scarlets_instructions() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let log_path = dir.path().join("requests.jsonl");
    let script = dir.path().join("fake-agy-old");
    // An agy whose initialize offers no systemPrompt.append: it would open the session and drop Scarlet's prompt.
    std::fs::write(&script, format!(r#"#!/bin/sh
while IFS= read -r line; do
  printf '%s\n' "$line" >> '{}'
  case "$line" in
    *'"method":"initialize"'*) echo '{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":1,"agentCapabilities":{{"loadSession":true}},"agentInfo":{{"name":"Antigravity ACP Server","version":"1.4.0"}}}}}}' ;;
    *'"method":"session/new"'*) echo '{{"jsonrpc":"2.0","id":2,"result":{{"sessionId":"s-old"}}}}' ;;
    *'"method":"session/prompt"'*) echo '{{"jsonrpc":"2.0","id":3,"result":{{"stopReason":"end_turn"}}}}' ;;
  esac
done
"#, log_path.display())).unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    let (opts, events) = crate::host::runner::testing::options("gemini", &task_dir(&dir), Some(script.to_string_lossy().into_owned()));
    let res = run_gemini(opts).await;
    assert!(!res.ok);
    let error = res.error.unwrap_or_default();
    assert_eq!(error, "This agy 1.4.0 doesn't take Scarlet's instructions (its initialize result lists no systemPrompt.append), so Gemini would edit without them. Update agy.");
    assert!(!std::fs::read_to_string(&log_path).unwrap().contains("session/new"), "a session was opened without Scarlet's prompt");
    assert!(events.lock().unwrap().iter().any(|e| e.kind == "error" && e.text == error));
}

#[cfg(unix)]
#[tokio::test]
async fn uses_only_the_trimmed_final_message_as_summary() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let script = dir.path().join("fake-agy-multi");
    let earlier = format!("{}and checking the last transition areas.", "Checking transition areas. ".repeat(90));
    let progress = "Framing the benchmark graph demo cleanly inside the Kimi window.";
    let final_reply = format!("Synced and tightened the video.\n\n{}All cuts are ready.", "Detailed follow-up note. ".repeat(100));
    assert!(final_reply.len() > 2000);
    let u1 = serde_json::to_string(&json!({
        "jsonrpc": "2.0", "method": "session/update",
        "params": { "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": format!("\n\n{earlier}") } } }
    }))
    .unwrap();
    let t1 = serde_json::to_string(&json!({
        "jsonrpc": "2.0", "method": "session/update",
        "params": { "update": { "sessionUpdate": "tool_call", "toolCallId": "t1", "name": "mcp__scarlet__timeline_get", "rawInput": {} } }
    }))
    .unwrap();
    let u2 = serde_json::to_string(&json!({
        "jsonrpc": "2.0", "method": "session/update",
        "params": { "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": format!("\n\n{progress}") } } }
    }))
    .unwrap();
    let t2 = serde_json::to_string(&json!({
        "jsonrpc": "2.0", "method": "session/update",
        "params": { "update": { "sessionUpdate": "tool_call", "toolCallId": "t2", "name": "mcp__scarlet__timeline_propose", "rawInput": {} } }
    }))
    .unwrap();
    let u3 = serde_json::to_string(&json!({
        "jsonrpc": "2.0", "method": "session/update",
        "params": { "update": { "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": format!("\n\n{final_reply}\n") } } }
    }))
    .unwrap();
    let lines_path = dir.path().join("updates.jsonl");
    std::fs::write(&lines_path, format!("{u1}\n{t1}\n{u2}\n{t2}\n{u3}\n")).unwrap();
    std::fs::write(
        &script,
        format!(
            r#"#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
  case "$line" in
    *'"method":"initialize"'*) echo '{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":1,"agentCapabilities":{{"_meta":{{"antigravity":{{"systemPrompt":{{"append":true}}}}}}}}}}}}' ;;
    *'"method":"session/new"'*) echo '{{"jsonrpc":"2.0","id":2,"result":{{"sessionId":"s-2"}}}}' ;;
    *'"method":"session/prompt"'*)
      cat '{}'
      echo "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"stopReason\":\"end_turn\"}}}}"
      ;;
  esac
done
"#,
            lines_path.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

    let (opts, events) = crate::host::runner::testing::options("gemini", &task_dir(&dir), Some(script.to_string_lossy().into_owned()));
    let res = run_gemini(opts).await;
    assert!(res.ok, "unexpected error: {:?}", res.error);
    assert_eq!(res.summary, final_reply);
    let events = events.lock().unwrap();
    assert_eq!(events.iter().find(|e| e.kind == "result").map(|e| e.text.as_str()), Some(final_reply.as_str()));
    let logs: Vec<&str> = events.iter().filter(|e| e.kind == "log").map(|e| e.text.as_str()).collect();
    assert_eq!(logs, vec!["Gemini session started", earlier.as_str(), progress, final_reply.as_str()]);
}

#[cfg(unix)]
#[tokio::test]
async fn writes_no_words_of_its_own_for_the_model_after_a_refusal() {
    let dir = tempfile::tempdir().unwrap();
    let (script, log_path) = fake_agy(dir.path(), false);
    let (mut opts, _) = crate::host::runner::testing::options("gemini", &task_dir(&dir), Some(script.to_string_lossy().into_owned()));
    opts.refused_tool = None;
    let res = run_gemini(opts).await;
    assert!(!res.ok);
    assert_eq!(
        res.error.as_deref(),
        Some("Gemini stopped after Scarlet refused run_shell_command, and this engine gave no words to carry on with. Update Scarlet's engine.")
    );
    let sent = std::fs::read_to_string(&log_path).unwrap();
    assert_eq!(sent.matches(r#""method":"session/prompt""#).count(), 1);
}

#[cfg(unix)]
#[tokio::test]
async fn stops_a_run_whose_turns_keep_ending_on_refused_tools() {
    let dir = tempfile::tempdir().unwrap();
    let (script, log_path) = fake_agy(dir.path(), true);
    let (opts, events) = crate::host::runner::testing::options("gemini", &task_dir(&dir), Some(script.to_string_lossy().into_owned()));

    let res = run_gemini(opts).await;
    assert!(!res.ok);
    assert_eq!(
        res.error.as_deref(),
        Some("Gemini stopped after Scarlet refused run_shell_command, a tool that doesn't run in Scarlet, 5 times in a row.")
    );
    let sent = std::fs::read_to_string(&log_path).unwrap();
    assert_eq!(sent.matches(r#""method":"session/prompt""#).count(), 5);
    assert!(!events.lock().unwrap().iter().any(|e| e.kind == "result"));
}

#[cfg(unix)]
#[tokio::test]
async fn streams_live_token_usage_from_agy_transcript_and_skips_prior_steps_on_resume() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("home");
    let cwd = dir.path().join("task");
    std::fs::create_dir_all(&cwd).unwrap();
    // agy writes its transcript in the run's own Gemini folder, not the user's ~/.gemini.
    let transcript = gemini_dir(&cwd).join("antigravity-cli/brain/s-live/.system_generated/logs/transcript.jsonl");
    std::fs::create_dir_all(transcript.parent().unwrap()).unwrap();
    let script = dir.path().join("fake-agy-live");
    std::fs::write(
        &script,
        format!(
            r#"#!/bin/sh
TRANSCRIPT='{}'
while IFS= read -r line; do
  id=$(printf '%s' "$line" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
  case "$line" in
    *'"method":"initialize"'*)
      echo '{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":1,"agentCapabilities":{{"_meta":{{"antigravity":{{"systemPrompt":{{"append":true}}}}}}}}}}}}'
      ;;
    *'"method":"session/new"'*)
      echo '{{"jsonrpc":"2.0","id":2,"result":{{"sessionId":"s-live"}}}}'
      ;;
    *'"method":"session/resume"'*)
      echo '{{"jsonrpc":"2.0","id":2,"result":{{"sessionId":"s-live"}}}}'
      ;;
    *'"method":"session/prompt"'*'resumed'*)
      printf '%s\n' '{{"step_index":10,"type":"PLANNER_RESPONSE","status":"DONE","input_tokens":300,"cache_read_tokens":5000,"output_tokens":40}}' >> "$TRANSCRIPT"
      echo '{{"jsonrpc":"2.0","method":"session/update","params":{{"update":{{"sessionUpdate":"usage_update","used":5340,"size":1048576}}}}}}'
      echo "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"stopReason\":\"end_turn\",\"usage\":{{\"inputTokens\":300,\"outputTokens\":40,\"cachedReadTokens\":5000,\"thoughtTokens\":25,\"totalTokens\":5340}}}}}}"
      ;;
    *'"method":"session/prompt"'*)
      printf '%s\n' '{{"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE","input_tokens":1000,"cache_read_tokens":0,"output_tokens":50}}' >> "$TRANSCRIPT"
      printf '%s' '{{"step_index":2,"type":"PLANNER_RESPONSE","status":"DONE","input_tokens":200,' >> "$TRANSCRIPT"
      echo '{{"jsonrpc":"2.0","method":"session/update","params":{{"update":{{"sessionUpdate":"usage_update","used":1050,"size":1048576}}}}}}'
      echo '{{"jsonrpc":"2.0","id":77,"method":"session/request_permission","params":{{"toolCall":{{"name":"mcp__scarlet__timeline_get"}},"options":[{{"optionId":"yes","kind":"allow_once"}}]}} }}'
      IFS= read -r _perm_reply
      printf '%s\n' '"cache_read_tokens":1000,"output_tokens":30}}' >> "$TRANSCRIPT"
      echo '{{"jsonrpc":"2.0","method":"session/update","params":{{"update":{{"sessionUpdate":"usage_update","used":1230,"size":1048576}}}}}}'
      echo "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"stopReason\":\"end_turn\",\"usage\":{{\"inputTokens\":1200,\"outputTokens\":80,\"cachedReadTokens\":1000,\"thoughtTokens\":60,\"totalTokens\":2280}}}}}}"
      ;;
  esac
done
"#,
            transcript.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

    let (mut opts, _) = crate::host::runner::testing::options("gemini", &cwd, Some(script.to_string_lossy().into_owned()));
    opts.model = Some("gemini-4-neon".into());
    opts.env.insert("HOME".into(), home.to_string_lossy().into_owned());
    let reports: Arc<Mutex<Vec<AgentUsage>>> = Arc::default();
    let reports_sink = reports.clone();
    opts.on_usage = Some(Arc::new(move |u| reports_sink.lock().unwrap().push(u)));

    let res = run_gemini(opts).await;
    assert!(res.ok, "{:?}", res.error);
    let seen = reports.lock().unwrap().clone();
    assert_eq!(seen.len(), 3, "expected 2 live step reports + final authoritative report, got {seen:?}");
    assert_eq!((seen[0].input_tokens, seen[0].cache_read_tokens, seen[0].output_tokens, seen[0].reasoning_tokens), (1000, 0, 50, 0));
    assert_eq!((seen[1].input_tokens, seen[1].cache_read_tokens, seen[1].output_tokens, seen[1].reasoning_tokens), (1200, 1000, 80, 0));
    assert_eq!((seen[2].input_tokens, seen[2].cache_read_tokens, seen[2].output_tokens, seen[2].reasoning_tokens), (1200, 1000, 80, 60));
    assert_eq!(res.usage.as_ref().map(|u| (u.input_tokens, u.cache_read_tokens, u.output_tokens, u.reasoning_tokens)), Some((1200, 1000, 80, 60)));

    // Resuming the same session must skip the earlier claim's steps in transcript.jsonl.
    let (mut resume_opts, _) = crate::host::runner::testing::options("gemini", &cwd, Some(script.to_string_lossy().into_owned()));
    resume_opts.model = Some("gemini-4-neon".into());
    resume_opts.instruction = "resumed turn".into();
    resume_opts.resume_session = Some("s-live".into());
    resume_opts.env.insert("HOME".into(), home.to_string_lossy().into_owned());
    let resume_reports: Arc<Mutex<Vec<AgentUsage>>> = Arc::default();
    let resume_sink = resume_reports.clone();
    resume_opts.on_usage = Some(Arc::new(move |u| resume_sink.lock().unwrap().push(u)));

    let resumed = run_gemini(resume_opts).await;
    assert!(resumed.ok, "{:?}", resumed.error);
    let resumed_seen = resume_reports.lock().unwrap().clone();
    assert_eq!(resumed_seen.len(), 2, "expected 1 live report + 1 final report, got {resumed_seen:?}");
    assert_eq!((resumed_seen[0].input_tokens, resumed_seen[0].cache_read_tokens, resumed_seen[0].output_tokens), (300, 5000, 40));
    assert_eq!((resumed_seen[1].input_tokens, resumed_seen[1].cache_read_tokens, resumed_seen[1].output_tokens, resumed_seen[1].reasoning_tokens), (300, 5000, 40, 25));
}

/// agy opens its sandboxed shell only to its temporary folder.
#[cfg(unix)]
#[tokio::test]
async fn gives_agys_shell_the_folder_the_tasks_files_go_in() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let cwd = task_dir(&dir);
    let script = dir.path().join("agy");
    std::fs::write(&script, format!("#!/bin/sh\nprintf '%s' \"$TMPDIR\" > '{}'\nexit 1\n", dir.path().join("tmpdir").display())).unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    for (shell, expected) in [(true, cwd.join("artifacts")), (false, std::path::PathBuf::from("/tmp"))] {
        let (mut opts, _) = crate::host::runner::testing::options("gemini", &cwd, Some(script.to_string_lossy().into_owned()));
        opts.env.insert("HOME".into(), dir.path().to_string_lossy().into_owned());
        opts.env.insert("TMPDIR".into(), "/tmp".into());
        opts.workspace = shell.then(Default::default);
        run_gemini(opts).await;
        assert_eq!(std::path::PathBuf::from(std::fs::read_to_string(dir.path().join("tmpdir")).unwrap()), expected);
    }
}

#[test]
fn lets_a_request_use_agys_own_tools_inside_its_folders_only() {
    let roots = vec!["/w".to_string(), "/Applications/Google Chrome.app".to_string()];
    let allow = |call: Value| workspace_permission(&json!({ "toolCall": call }), &roots[..1], &roots[1..]);
    assert!(allow(json!({ "name": "mcp__scarlet__timeline_get" })));
    assert!(allow(json!({ "name": "run_shell_command", "rawInput": { "command": "ffmpeg -version" } })));
    assert!(allow(json!({ "name": "write_file", "locations": [{ "path": "/w/artifacts/page.html" }] })));
    assert!(allow(json!({ "name": "web_fetch", "rawInput": { "url": "https://example.com/story" } })));
    assert!(!allow(json!({ "name": "read_file", "rawInput": { "absolute_path": "/Users/me/Library/Application Support/com.forwardfuture.scarlet/data/access-token" } })));
    assert!(!allow(json!({ "name": "read_file", "locations": [{ "path": "/w/../etc/passwd" }] })));
    assert!(!allow(json!({ "name": "read_file", "rawInput": { "path": "~/.ssh/id_rsa" } })));
    assert!(!allow(json!({ "name": "list_dir", "rawInput": { "paths": ["/w/artifacts", "/w2"] } })));
}

#[test]
fn reads_a_relative_path_from_the_task_folder_so_one_that_climbs_out_is_refused() {
    let roots = vec!["/w".to_string(), "/Applications/Google Chrome.app".to_string()];
    let allow = |call: Value| workspace_permission(&json!({ "toolCall": call }), &roots[..1], &roots[1..]);
    // Three folders up from a task folder is Scarlet's own, where its token is kept.
    assert!(!allow(json!({ "name": "read_file", "rawInput": { "path": "../../../agent.json" } })));
    assert!(!allow(json!({ "name": "read_file", "rawInput": { "file_path": "artifacts/../../secret" } })));
    assert!(!allow(json!({ "name": "read_file", "locations": [{ "path": "../secret" }] })));
    // Inside the task folder, a relative path is fine, as are words that only look like one.
    assert!(allow(json!({ "name": "write_file", "rawInput": { "file_path": "artifacts/page.html", "content": "<a href=\"../index.html\">back</a>" } })));
    assert!(allow(json!({ "name": "read_file", "rawInput": { "path": "artifacts/../notes.md" } })));
    assert!(allow(json!({ "name": "read_file", "locations": [{ "path": "artifacts/page.html" }] })));
    assert!(allow(json!({ "name": "run_shell_command", "rawInput": { "command": "cd .. && ls" } })));
}

/// A file that opens with a comment was refused as a path outside the task folder, and the run ended on the refusals.
#[test]
fn takes_text_with_a_line_break_for_what_a_file_holds_not_a_path() {
    let roots = vec!["/w".to_string()];
    let allow = |call: Value| workspace_permission(&json!({ "toolCall": call }), &roots, &[]);
    let write = |content: &str| json!({ "name": "write_file", "rawInput": { "file_path": "artifacts/card.js", "content": content } });
    assert!(allow(write("// The lower third's card.\nexport const card = { width: 640 };\n")));
    assert!(allow(write("/* card */\r\n.card { color: white }")));
    assert!(allow(write("~/ is home\n../ is the folder above")));
    assert!(allow(json!({ "name": "replace", "rawInput": { "file_path": "artifacts/card.js", "edits": [{ "old_string": "// old\nconst a = 1;", "new_string": "// new\nconst a = 2;" }] } })));
    // One line is still a path, with a break at its end too, and what a call says it touches always is.
    assert!(!allow(json!({ "name": "read_file", "rawInput": { "path": "/etc/passwd" } })));
    assert!(!allow(json!({ "name": "read_file", "rawInput": { "path": "/etc/passwd\n" } })));
    assert!(!allow(json!({ "name": "read_file", "rawInput": { "path": "\r\n../../../agent.json\r\n" } })));
    assert!(!allow(json!({ "name": "write_file", "locations": [{ "path": "/etc/hosts" }], "rawInput": { "content": "// a\n// b" } })));
    assert!(!allow(json!({ "name": "write_file", "rawInput": { "file_path": "/etc/hosts", "content": "// a\n// b" } })));
}

/// `\Users\…` and `\\server\share` were never checked on Windows, where they are paths from a root.
#[test]
fn reads_a_path_that_starts_with_a_backslash_as_one_from_a_root_on_windows() {
    for path in ["\\Users\\me\\secret.txt", "\\\\server\\share\\secret.txt", " \\Windows\\win.ini"] {
        assert!(absolute_path(path, true) && names_path(path, true), "{path}");
        // Elsewhere a backslash is no separator: a file's name, or a search's pattern.
        assert!(!absolute_path(path, false) && !names_path(path, false), "{path}");
    }
    for path in ["/etc/passwd", "~/.ssh/id_rsa", "C:\\Users\\me", "c:/Users/me"] {
        assert!(absolute_path(path, true) && absolute_path(path, false), "{path}");
    }
    for path in ["artifacts/page.html", "notes.md", "artifacts\\page.html", "C:notes.md", ""] {
        assert!(!absolute_path(path, true) && !absolute_path(path, false), "{path}");
    }
    // A path that climbs is one on every system, a long text or one with a line break on none.
    assert!(names_path("..\\..\\secret", true) && names_path("..\\..\\secret", false));
    assert!(!names_path("\\title{Cold open}\n\\author{Scarlet}", true));
    assert!(names_path(&format!("/{}", "x".repeat(4094)), false) && !names_path(&format!("/{}", "x".repeat(4095)), false));
    // The request is refused where the path is one.
    let roots = vec!["C:\\work\\task".to_string()];
    let allowed = workspace_permission(&json!({ "toolCall": { "name": "read_file", "rawInput": { "path": "\\Users\\me\\secret.txt" } } }), &roots, &[]);
    assert_eq!(allowed, !cfg!(windows));
}

/// The shell made `notes.txt` a link to Scarlet's own file, and agy's file tool, which no sandbox holds, read the token
/// through it: the check read the path as text. A plain name was never looked at, either.
#[cfg(unix)]
#[test]
fn follows_links_and_hard_links_out_of_the_task_folder_so_a_link_the_shell_made_there_leads_nowhere_else() {
    let base = tempfile::tempdir().unwrap();
    let task = base.path().join("work").join("tsk_1");
    std::fs::create_dir_all(&task).unwrap();
    let token = base.path().join("desktop-session.json");
    std::fs::write(&token, "{\"token\":\"secret\"}").unwrap();
    std::fs::write(task.join("notes.md"), "notes").unwrap();
    std::os::unix::fs::symlink(&token, task.join("notes.txt")).unwrap();
    std::os::unix::fs::symlink(task.join("notes.md"), task.join("b.md")).unwrap();
    std::os::unix::fs::symlink(base.path().join("nowhere.txt"), task.join("c.txt")).unwrap();
    std::fs::hard_link(&token, task.join("d.json")).unwrap();
    let roots = vec![task.to_string_lossy().into_owned()];
    let allow = |call: Value| workspace_permission(&json!({ "toolCall": call }), &roots, &[]);
    let inside = |name: &str| task.join(name).to_string_lossy().into_owned();
    // A link to a file outside, by its full path, by its plain name, or under any key a file tool names a file with.
    assert!(!allow(json!({ "name": "read_file", "locations": [{ "path": inside("notes.txt") }] })));
    assert!(!allow(json!({ "name": "view_file", "rawInput": { "path": "notes.txt" } })));
    assert!(!allow(json!({ "name": "write_file", "rawInput": { "file_path": "notes.txt", "content": "x" } })));
    assert!(!allow(json!({ "name": "list_dir", "rawInput": { "paths": ["notes.md", "notes.txt"] } })));
    // A link to nowhere, which a write would make the file at the far end of, and a second hard link to a file.
    assert!(!allow(json!({ "name": "write_file", "rawInput": { "file_path": "c.txt", "content": "x" } })));
    assert!(!allow(json!({ "name": "read_file", "rawInput": { "absolute_path": inside("d.json") } })));
    // A real file, a new one, one in a new folder, and a link that stays inside are all fine.
    assert!(allow(json!({ "name": "read_file", "rawInput": { "path": "notes.md" } })));
    assert!(allow(json!({ "name": "write_file", "locations": [{ "path": inside("artifacts/page.html") }], "rawInput": { "file_path": "artifacts/page.html" } })));
    assert!(allow(json!({ "name": "read_file", "rawInput": { "path": "b.md" } })));
    assert!(allow(json!({ "name": "list_dir", "rawInput": { "dir_path": "." } })));
}

/// A link to a folder, then `..`: the text tidies to a path inside the task folder, and the system opens one outside it.
#[cfg(unix)]
#[test]
fn reads_a_path_as_the_system_walks_it_too_so_a_link_then_two_dots_leads_nowhere_else() {
    let base = tempfile::tempdir().unwrap();
    let task = base.path().join("work").join("tsk_1");
    let data = base.path().join("app").join("data");
    std::fs::create_dir_all(task.join("sub")).unwrap();
    std::fs::create_dir_all(task.join("deep").join("inner")).unwrap();
    std::fs::create_dir_all(&data).unwrap();
    std::fs::write(data.join("desktop-session.json"), "{\"token\":\"secret\"}").unwrap();
    std::fs::write(task.join("file.txt"), "notes").unwrap();
    std::os::unix::fs::symlink(&data, task.join("d")).unwrap();
    std::os::unix::fs::symlink(task.join("sub"), task.join("in")).unwrap();
    std::os::unix::fs::symlink(task.join("deep").join("inner"), task.join("far")).unwrap();
    std::fs::hard_link(data.join("desktop-session.json"), task.join("deep").join("copy.json")).unwrap();
    let roots = vec![task.to_string_lossy().into_owned()];
    let allow = |call: Value| workspace_permission(&json!({ "toolCall": call }), &roots, &[]);
    let inside = |name: &str| format!("{}/{name}", task.display());
    // Tidied, `d/../data/…` is a file not yet in the task folder. Opened, it is Scarlet's own, through the link.
    assert!(!allow(json!({ "name": "view_file", "rawInput": { "path": "d/../data/desktop-session.json" } })));
    assert!(!allow(json!({ "name": "read_file", "kind": "read", "rawInput": { "absolute_path": inside("d/../data/desktop-session.json") } })));
    assert!(!allow(json!({ "name": "write_file", "kind": "edit", "rawInput": { "file_path": "d/../data/desktop-session.json", "content": "x" } })));
    assert!(!allow(json!({ "name": "write_file", "locations": [{ "path": inside("d/../data/new.json") }] })));
    // The same after a folder that isn't there yet, and onto a second hard link the tidied path never reaches.
    assert!(!allow(json!({ "name": "read_file", "rawInput": { "path": "new/../d/../data/desktop-session.json" } })));
    assert!(!allow(json!({ "name": "read_file", "rawInput": { "path": "far/../copy.json" } })));
    // `..` that stays in the task folder is fine: above a real folder, a link to one inside, and one not made yet.
    assert!(allow(json!({ "name": "read_file", "rawInput": { "path": "sub/../file.txt" } })));
    assert!(allow(json!({ "name": "read_file", "rawInput": { "absolute_path": inside("sub/../file.txt") } })));
    assert!(allow(json!({ "name": "write_file", "rawInput": { "file_path": "in/page.html", "content": "x" } })));
    assert!(allow(json!({ "name": "read_file", "rawInput": { "path": "in/../file.txt" } })));
    assert!(allow(json!({ "name": "write_file", "rawInput": { "file_path": "new/../page.html", "content": "x" } })));
}

/// The same through a request's session: its task folder is where it writes, and its programs' folders are only read.
#[cfg(unix)]
#[tokio::test]
async fn a_requests_session_refuses_a_link_out_of_its_folder_and_a_write_into_its_programs_folder() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let task = task_dir(&dir);
    let programs = dir.path().join("programs");
    std::fs::create_dir_all(&programs).unwrap();
    std::fs::write(programs.join("ffmpeg"), "#!/bin/sh\n").unwrap();
    std::fs::write(dir.path().join("desktop-session.json"), "{\"token\":\"secret\"}").unwrap();
    std::os::unix::fs::symlink(dir.path().join("desktop-session.json"), task.join("notes.txt")).unwrap();
    let ask = |id: u32, call: Value| {
        let options = json!([{ "optionId": "yes", "kind": "allow_once" }, { "optionId": "no", "kind": "reject_once" }]);
        format!("      echo '{}'", json!({ "jsonrpc": "2.0", "id": id, "method": "session/request_permission", "params": { "toolCall": call, "options": options } }))
    };
    let asks = [
        ask(91, json!({ "name": "view_file", "rawInput": { "path": "notes.txt" } })),
        ask(92, json!({ "name": "write_file", "kind": "edit", "rawInput": { "file_path": programs.join("ffmpeg") } })),
        ask(93, json!({ "name": "read_file", "kind": "read", "rawInput": { "file_path": programs.join("ffmpeg") } })),
        ask(94, json!({ "name": "write_file", "kind": "edit", "rawInput": { "file_path": "artifacts/page.html", "content": "<p>Ana</p>" } })),
    ].join("\n");
    let log_path = dir.path().join("requests.jsonl");
    let script = dir.path().join("fake-agy-files");
    std::fs::write(
        &script,
        format!(
            r#"#!/bin/sh
while IFS= read -r line; do
  printf '%s\n' "$line" >> '{}'
  id=$(printf '%s' "$line" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
  case "$line" in
    *'"method":"initialize"'*)
      echo '{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":1,"agentCapabilities":{{"_meta":{{"antigravity":{{"systemPrompt":{{"append":true}}}}}}}}}}}}'
      ;;
    *'"method":"session/new"'*)
      echo '{{"jsonrpc":"2.0","id":2,"result":{{"sessionId":"s-files"}}}}'
      ;;
    *'"method":"session/prompt"'*'Scarlet refused'*)
      echo "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"stopReason\":\"end_turn\"}}}}"
      ;;
    *'"method":"session/prompt"'*)
{}
      echo "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"stopReason\":\"end_turn\"}}}}"
      ;;
  esac
done
"#,
            log_path.display(),
            asks
        ),
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

    let (mut opts, _) = crate::host::runner::testing::options("gemini", &task, Some(script.to_string_lossy().into_owned()));
    opts.workspace = Some(crate::host::types::Workspace { bin_dir: None, read_dirs: vec![programs.clone()] });
    let res = run_gemini(opts).await;
    assert!(res.ok, "unexpected error: {:?}", res.error);
    let sent = std::fs::read_to_string(&log_path).unwrap();
    let answer = |id: u64| {
        let reply = sent.lines().filter_map(|line| serde_json::from_str::<Value>(line).ok()).find(|msg| msg.get("id").and_then(Value::as_u64) == Some(id) && msg.get("result").is_some());
        reply.and_then(|msg| msg.pointer("/result/outcome/optionId").and_then(Value::as_str).map(str::to_string))
    };
    // A link the shell made to Scarlet's own file, read by its plain name; and a program's folder, written to.
    assert_eq!((answer(91).as_deref(), answer(92).as_deref()), (Some("no"), Some("no")));
    // The program's folder read, and the task folder written to.
    assert_eq!((answer(93).as_deref(), answer(94).as_deref()), (Some("yes"), Some("yes")));
}

/// The folders a request's programs live in were one list with its task folder, so a file tool could write into them.
#[test]
fn lets_a_call_only_read_never_write_the_folders_a_requests_programs_live_in() {
    let (write, read) = (vec!["/w".to_string()], vec!["/opt/scarlet-fixture/bin".to_string()]);
    let allow = |call: Value| workspace_permission(&json!({ "toolCall": call }), &write, &read);
    assert!(!allow(json!({ "name": "write_file", "kind": "edit", "rawInput": { "file_path": "/opt/scarlet-fixture/bin/ffmpeg", "content": "x" } })));
    assert!(!allow(json!({ "name": "write_file", "kind": "edit", "locations": [{ "path": "/opt/scarlet-fixture/bin/new" }] })));
    assert!(!allow(json!({ "name": "move", "kind": "move", "rawInput": { "source": "/w/a", "destination": "/opt/scarlet-fixture/bin/ffmpeg" } })));
    assert!(!allow(json!({ "name": "write_file", "rawInput": { "file_path": "/opt/scarlet-fixture/bin/ffmpeg" } })));
    assert!(allow(json!({ "name": "read_file", "kind": "read", "rawInput": { "file_path": "/opt/scarlet-fixture/bin/ffmpeg" } })));
    assert!(allow(json!({ "name": "run_shell_command", "kind": "execute", "rawInput": { "command": "/opt/scarlet-fixture/bin/ffmpeg -version" } })));
    // And when agy leaves `kind` out, a tool that reads, searches or runs a command still has them, and one that edits doesn't.
    assert!(allow(json!({ "name": "read_file", "rawInput": { "Path": "/opt/scarlet-fixture/bin/ffmpeg" } })));
    assert!(allow(json!({ "name": "run_command", "rawInput": { "CommandLine": "/opt/scarlet-fixture/bin/ffmpeg -version" } })));
    assert!(!allow(json!({ "name": "edit_file", "rawInput": { "Path": "/opt/scarlet-fixture/bin/ffmpeg", "Target": "a", "Replacement": "b" } })));
    // `edit_file` puts the text to replace under `Target`: `~50ms` is no path from the home folder.
    assert!(allow(json!({ "name": "edit_file", "kind": "edit", "rawInput": { "Path": "/w/artifacts/page.css", "Target": "~50ms fade", "Replacement": "100ms fade" } })));
    assert!(allow(json!({ "name": "write_file", "kind": "edit", "rawInput": { "file_path": "/w/artifacts/page.html" } })));
    assert!(!allow(json!({ "name": "read_file", "kind": "read", "rawInput": { "file_path": "/etc/passwd" } })));
}

/// A folder given as nothing was read as the root of the disk, which every path is inside.
#[test]
fn reads_a_folder_given_with_steps_in_it_and_leaves_out_one_given_as_nothing() {
    let allow = |call: Value, write: &[&str]| workspace_permission(&json!({ "toolCall": call }), &write.iter().map(|r| r.to_string()).collect::<Vec<_>>(), &[]);
    assert!(allow(json!({ "name": "write_file", "locations": [{ "path": "/w/artifacts/page.html" }] }), &["/w/sub/.."]));
    assert!(!allow(json!({ "name": "read_file", "locations": [{ "path": "/w/../etc/passwd" }] }), &["/w/sub/.."]));
    assert!(!allow(json!({ "name": "list_dir", "rawInput": { "paths": ["/w/artifacts", "/w2"] } }), &["/w/sub/.."]));
    assert!(!allow(json!({ "name": "read_file", "locations": [{ "path": std::env::current_dir().unwrap().to_string_lossy() }] }), &[""]));
    assert!(!allow(json!({ "name": "read_file", "locations": [{ "path": "/etc/passwd" }] }), &["", "   "]));
    // With no folder to read it from, a relative path is refused.
    assert!(!allow(json!({ "name": "read_file", "locations": [{ "path": "notes.md" }] }), &[""]));
}

/// A name longer than any file system takes, in a folder that is there, can't be looked at: it is refused.
#[cfg(unix)]
#[test]
fn refuses_a_path_it_cant_look_at() {
    let task = tempfile::tempdir().unwrap();
    let roots = vec![task.path().to_string_lossy().into_owned()];
    let long = task.path().join("a".repeat(300)).join("b.txt");
    assert!(!workspace_permission(&json!({ "toolCall": { "name": "read_file", "kind": "read", "rawInput": { "path": long.to_string_lossy() } } }), &roots, &[]));
}

#[cfg(unix)]
#[tokio::test]
async fn defaults_unset_effort_to_medium_when_agy_starts_at_high() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let log_path = dir.path().join("requests.jsonl");
    let script = dir.path().join("fake-agy-high-default");
    std::fs::write(
        &script,
        format!(
            r#"#!/bin/sh
while IFS= read -r line; do
  printf '%s\n' "$line" >> '{}'
  id=$(printf '%s' "$line" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
  case "$line" in
    *'"method":"initialize"'*)
      echo '{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":1,"agentCapabilities":{{"_meta":{{"antigravity":{{"systemPrompt":{{"append":true}}}}}}}}}}}}'
      ;;
    *'"method":"session/new"'*)
      echo '{{"jsonrpc":"2.0","id":2,"result":{{"sessionId":"s-eff","configOptions":[{{"id":"thought_level","category":"thought_level","currentValue":"high","options":[{{"value":"low"}},{{"value":"medium"}},{{"value":"high"}}]}}]}}}}'
      ;;
    *'"method":"session/set_config_option"'*)
      echo "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{}}}}"
      ;;
    *'"method":"session/prompt"'*)
      echo "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"stopReason\":\"end_turn\"}}}}"
      ;;
  esac
done
"#,
            log_path.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

    let (opts, _) = crate::host::runner::testing::options("gemini", &task_dir(&dir), Some(script.to_string_lossy().into_owned()));
    assert!(opts.effort.is_none());
    let res = run_gemini(opts).await;
    assert!(res.ok, "unexpected error: {:?}", res.error);
    let sent = std::fs::read_to_string(&log_path).unwrap();
    assert!(sent.contains(r#""method":"session/set_config_option""#));
    assert!(sent.contains(r#""configId":"thought_level""#));
    assert!(sent.contains(r#""value":"medium""#));
}

#[cfg(unix)]
#[tokio::test]
async fn continues_when_default_effort_is_rejected_but_fails_for_explicit_effort() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let script = dir.path().join("fake-agy-reject-effort");
    std::fs::write(
        &script,
        r#"#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
  case "$line" in
    *'"method":"initialize"'*)
      echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"_meta":{"antigravity":{"systemPrompt":{"append":true}}}}}}'
      ;;
    *'"method":"session/new"'*)
      echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s-eff-err","configOptions":[{"id":"thought_level","category":"thought_level","currentValue":"high","options":[{"value":"low"},{"value":"medium"},{"value":"high"}]}]}}'
      ;;
    *'"method":"session/set_config_option"'*)
      echo "{\"jsonrpc\":\"2.0\",\"id\":$id,\"error\":{\"code\":-32602,\"message\":\"thought level unsupported for model\"}}"
      ;;
    *'"method":"session/prompt"'*)
      echo "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"stopReason\":\"end_turn\"}}"
      ;;
  esac
done
"#,
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

    // Unset effort: best-effort default falls back and completes the prompt.
    let (opts, events) = crate::host::runner::testing::options("gemini", &task_dir(&dir), Some(script.to_string_lossy().into_owned()));
    let res = run_gemini(opts).await;
    assert!(res.ok, "unexpected error: {:?}", res.error);
    assert!(events.lock().unwrap().iter().any(|e| e.kind == "log" && e.text.contains("could not apply default effort")));

    // Explicit effort: rejecting it still fails the run clearly.
    let (mut explicit, _) = crate::host::runner::testing::options("gemini", &task_dir(&dir), Some(script.to_string_lossy().into_owned()));
    explicit.effort = Some("low".into());
    let res = run_gemini(explicit).await;
    assert!(!res.ok);
    assert_eq!(res.error.as_deref(), Some("Gemini set_effort failed: thought level unsupported for model"));
}

#[test]
fn detects_agy_auth_network_errors_in_fresh_logs_only() {
    let dir = tempfile::tempdir().unwrap();
    let log_dir = dir.path().join("antigravity-cli").join("log");
    std::fs::create_dir_all(&log_dir).unwrap();

    // Healthy startup + shutdown telemetry error must not count as an auth network error.
    let healthy = log_dir.join("acp-server-1.log");
    std::fs::write(
        &healthy,
        "I1201 14:55:15 keyring.go:64] keyringAuth: loaded token, expiry=2026-12-01 15:54:48 expired=false\n\
         E1201 14:55:15 server.go:5103] Failed to shutdown telemetry client: Post \"https://play.googleapis.com/log\": dial tcp: lookup play.googleapis.com: no such host\n",
    )
    .unwrap();
    assert!(!agy_log_shows_network_error(Some(dir.path()), &LogSnapshot::default()));

    // Real agy offline OAuth refresh failure matches cleanly.
    let before = LogSnapshot::capture(Some(dir.path()));
    let offline = log_dir.join("acp-server-2.log");
    std::fs::write(
        &offline,
        "I1201 14:52:18 keyring.go:64] keyringAuth: loaded token, expiry=2026-12-01 14:54:51 expired=false\n\
         W1201 14:52:18 browser.go:256] token refresh failed due to network error: Post \"https://oauth2.googleapis.com/token\": dial tcp: lookup oauth2.googleapis.com: no such host\n\
         W1201 14:52:18 keyring.go:74] keyringAuth: token validation failed due to network error (token may still be valid)\n",
    )
    .unwrap();
    assert!(agy_log_shows_network_error(Some(dir.path()), &before));

    // Once snapshotted, a subsequent attempt must not mistake the prior attempt's log for its own.
    let after = LogSnapshot::capture(Some(dir.path()));
    assert!(!agy_log_shows_network_error(Some(dir.path()), &after));
}

#[cfg(unix)]
#[tokio::test]
async fn retries_after_offline_agy_auth_error_and_succeeds_when_connection_returns() {
    use std::os::unix::fs::PermissionsExt;
    use std::sync::atomic::{AtomicUsize, Ordering};

    let dir = tempfile::tempdir().unwrap();
    let cwd = task_dir(&dir);
    let attempts_file = dir.path().join("attempts");
    let script = dir.path().join("fake-agy-offline-then-ok");
    std::fs::write(
        &script,
        format!(
            r#"#!/bin/sh
gemini_dir=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--gemini-dir" ]; then
    gemini_dir="$2"
    shift 2
  else
    shift
  fi
done
count=0
if [ -f '{attempts}' ]; then count=$(cat '{attempts}'); fi
count=$((count + 1))
printf '%s' "$count" > '{attempts}'
while IFS= read -r line; do
  id=$(printf '%s' "$line" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
  case "$line" in
    *'"method":"initialize"'*)
      echo '{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":1,"agentCapabilities":{{"_meta":{{"antigravity":{{"systemPrompt":{{"append":true}}}}}}}}}}}}'
      ;;
    *'"method":"session/new"'*)
      if [ "$count" -eq 1 ]; then
        mkdir -p "$gemini_dir/antigravity-cli/log"
        printf 'W1201 browser.go:256] token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": dial tcp: lookup oauth2.googleapis.com: no such host\n' > "$gemini_dir/antigravity-cli/log/acp-server-1.log"
        echo '{{"jsonrpc":"2.0","id":2,"error":{{"code":-32000,"message":"Authentication required"}}}}'
      else
        echo '{{"jsonrpc":"2.0","id":2,"result":{{"sessionId":"s-recovered","configOptions":[]}}}}'
      fi
      ;;
    *'"method":"session/prompt"'*)
      echo '{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"s-recovered","update":{{"sessionUpdate":"agent_message_chunk","content":{{"type":"text","text":"All done."}}}}}}}}'
      echo "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"stopReason\":\"end_turn\"}}}}"
      ;;
  esac
done
"#,
            attempts = attempts_file.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

    // Probe stays offline once, then comes back online on the second check.
    let probes = Arc::new(AtomicUsize::new(0));
    let probes_clone = probes.clone();
    let policy = StartupRetryPolicy {
        budget: Duration::from_secs(2),
        poll_interval: Duration::from_millis(10),
        settle_delay: Duration::from_millis(0),
        max_retries: 2,
        probe: Arc::new(move || {
            let n = probes_clone.fetch_add(1, Ordering::SeqCst);
            Box::pin(async move { n >= 1 })
        }),
        ..Default::default()
    };

    let (opts, events) = crate::host::runner::testing::options("gemini", &cwd, Some(script.to_string_lossy().into_owned()));
    let res = run_gemini_with(opts, policy).await;
    assert!(res.ok, "expected retry to succeed, got {:?}", res.error);
    assert_eq!(res.summary, "All done.");
    assert_eq!(std::fs::read_to_string(&attempts_file).unwrap(), "2");

    let evs = events.lock().unwrap().clone();
    assert!(evs.iter().any(|e| e.kind == "log" && e.data == Some(json!({ "kind": "connection" }))));
    assert!(!evs.iter().any(|e| e.kind == "error"), "transient offline retry must not emit an error event: {evs:?}");
}

#[cfg(unix)]
#[tokio::test]
async fn reports_plain_offline_or_sign_in_errors_and_cancels_offline_wait() {
    use std::os::unix::fs::PermissionsExt;
    use std::sync::atomic::{AtomicUsize, Ordering};

    let dir = tempfile::tempdir().unwrap();
    let script = dir.path().join("fake-agy-auth-fail");
    std::fs::write(
        &script,
        r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"_meta":{"antigravity":{"systemPrompt":{"append":true}}}}}}'
      ;;
    *'"method":"session/new"'*|*'"method":"session/resume"'*)
      echo '{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"Authentication required"}}'
      ;;
  esac
done
"#,
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

    // 1. Computer stays offline past budget -> reports plain offline error, not "Authentication required".
    let offline_policy = StartupRetryPolicy {
        budget: Duration::from_millis(40),
        poll_interval: Duration::from_millis(10),
        settle_delay: Duration::from_millis(0),
        max_retries: 2,
        probe: Arc::new(|| Box::pin(async { false })),
        ..Default::default()
    };
    let (opts, events) = crate::host::runner::testing::options("gemini", &task_dir(&dir), Some(script.to_string_lossy().into_owned()));
    let res = run_gemini_with(opts, offline_policy).await;
    assert!(!res.ok);
    assert_eq!(res.error.as_deref(), Some(GEMINI_OFFLINE_ERROR));
    assert!(events.lock().unwrap().iter().any(|e| e.kind == "error" && e.text == GEMINI_OFFLINE_ERROR));

    // 2. Computer is online -> genuine sign-in failure fails immediately with a plain sign-in message (no wait).
    let probes = Arc::new(AtomicUsize::new(0));
    let probes_clone = probes.clone();
    let online_policy = StartupRetryPolicy {
        budget: Duration::from_secs(5),
        poll_interval: Duration::from_millis(50),
        settle_delay: Duration::from_millis(0),
        max_retries: 2,
        probe: Arc::new(move || {
            probes_clone.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { true })
        }),
        ..Default::default()
    };
    let (opts, events) = crate::host::runner::testing::options("gemini", &task_dir(&dir), Some(script.to_string_lossy().into_owned()));
    let res = run_gemini_with(opts, online_policy).await;
    assert!(!res.ok);
    assert_eq!(res.error.as_deref(), Some(GEMINI_NOT_SIGNED_IN_ERROR));
    assert_eq!(probes.load(Ordering::SeqCst), 1);
    assert!(!events.lock().unwrap().iter().any(|e| e.data == Some(json!({ "kind": "connection" }))));

    // 3. Cancelled while waiting for internet -> returns aborted promptly without waiting out the budget.
    let cancel_policy = StartupRetryPolicy {
        budget: Duration::from_secs(10),
        poll_interval: Duration::from_secs(1),
        settle_delay: Duration::from_millis(0),
        max_retries: 2,
        probe: Arc::new(|| Box::pin(async { false })),
        ..Default::default()
    };
    let (mut opts, _) = crate::host::runner::testing::options("gemini", &task_dir(&dir), Some(script.to_string_lossy().into_owned()));
    let cancel = opts.cancel.clone();
    let prev_sink = opts.on_event.clone();
    opts.on_event = Arc::new(move |ev| {
        if ev.data == Some(json!({ "kind": "connection" })) {
            cancel.cancel();
        }
        prev_sink(ev);
    });
    let started = Instant::now();
    let res = run_gemini_with(opts, cancel_policy).await;
    assert!(res.aborted, "expected aborted result, got {res:?}");
    assert_eq!(res.error.as_deref(), Some("cancelled"));
    assert!(started.elapsed() < Duration::from_secs(2));
}

#[cfg(unix)]
#[tokio::test]
async fn preserves_resumed_session_across_transient_offline_drop() {
    use std::os::unix::fs::PermissionsExt;
    use std::sync::atomic::{AtomicUsize, Ordering};

    let dir = tempfile::tempdir().unwrap();
    let cwd = task_dir(&dir);
    let attempts_file = dir.path().join("resume-attempts");
    let script = dir.path().join("fake-agy-resume-offline");
    std::fs::write(
        &script,
        format!(
            r#"#!/bin/sh
count=0
if [ -f '{attempts}' ]; then count=$(cat '{attempts}'); fi
count=$((count + 1))
printf '%s' "$count" > '{attempts}'
while IFS= read -r line; do
  id=$(printf '%s' "$line" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
  case "$line" in
    *'"method":"initialize"'*)
      echo '{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":1,"agentCapabilities":{{"_meta":{{"antigravity":{{"systemPrompt":{{"append":true}}}}}}}}}}}}'
      ;;
    *'"method":"session/resume"'*)
      if [ "$count" -eq 1 ]; then
        echo '{{"jsonrpc":"2.0","id":2,"error":{{"code":-32000,"message":"Authentication required"}}}}'
      else
        echo '{{"jsonrpc":"2.0","id":2,"result":{{"sessionId":"s-prev","configOptions":[]}}}}'
      fi
      ;;
    *'"method":"session/prompt"'*)
      echo '{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"s-prev","update":{{"sessionUpdate":"agent_message_chunk","content":{{"type":"text","text":"Resumed."}}}}}}}}'
      echo "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"stopReason\":\"end_turn\"}}}}"
      ;;
  esac
done
"#,
            attempts = attempts_file.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

    let probes = Arc::new(AtomicUsize::new(0));
    let probes_clone = probes.clone();
    let policy = StartupRetryPolicy {
        budget: Duration::from_secs(2),
        poll_interval: Duration::from_millis(10),
        settle_delay: Duration::from_millis(0),
        max_retries: 2,
        probe: Arc::new(move || {
            let n = probes_clone.fetch_add(1, Ordering::SeqCst);
            Box::pin(async move { n >= 1 })
        }),
        ..Default::default()
    };
    let (mut opts, _) = crate::host::runner::testing::options("gemini", &cwd, Some(script.to_string_lossy().into_owned()));
    opts.resume_session = Some("s-prev".into());
    let res = run_gemini_with(opts, policy).await;
    assert!(res.ok, "expected resumed session to recover after offline drop, got {:?}", res.error);
    assert!(!res.resume_failed);
    assert_eq!(res.session_id.as_deref(), Some("s-prev"));
    assert_eq!(res.summary, "Resumed.");
}

#[test]
fn preserves_fallback_oauth_token_from_run_folder_without_blanking_or_clobbering_newer_sign_in() {
    assert!(contains_oauth_token(br#"{"access_token":"ya29.a","refresh_token":"1//r"}"#));
    assert!(contains_oauth_token(br#"{"token":{"access_token":"ya29.a","refresh_token":"1//r"},"user_tier":"ultra"}"#));
    assert!(contains_oauth_token(br#"{"refresh_token":"1//only-refresh"}"#));
    for empty in [
        b"".as_slice(),
        b"{}",
        br#"{"token":null}"#,
        br#"{"access_token":"","refresh_token":"   "}"#,
        br#"{"token":{"access_token":""}}"#,
        br#"{"user_tier":"ultra"}"#,
        b"saved sign-in",
    ] {
        assert!(!contains_oauth_token(empty), "expected false for {:?}", String::from_utf8_lossy(empty));
    }

    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("home");
    let own_dir = dir.path().join("task.gemini");
    let user_cli_dir = home.join(".gemini").join("antigravity-cli");
    let own_cli_dir = own_dir.join("antigravity-cli");
    std::fs::create_dir_all(&user_cli_dir).unwrap();
    std::fs::create_dir_all(&own_cli_dir).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&user_cli_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let env = HashMap::from([
        ("HOME".to_string(), home.to_string_lossy().into_owned()),
        ("USERPROFILE".to_string(), home.to_string_lossy().into_owned()),
    ]);
    let own_token = own_cli_dir.join("antigravity-oauth-token");
    let user_token = user_cli_dir.join("antigravity-oauth-token");

    // 1. Fresh fallback token written into `--gemini-dir` is rescued to `~/.gemini` with 0600, leaving dir mode intact.
    let token_v1 = br#"{"access_token":"ya29.v1","refresh_token":"1//r1"}"#;
    std::fs::write(&own_token, token_v1).unwrap();
    assert_eq!(preserve_sign_in(&env, &own_dir, None).unwrap().as_deref(), Some(token_v1.as_slice()));
    assert_eq!(std::fs::read(&user_token).unwrap(), token_v1);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&user_token).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(std::fs::metadata(&user_cli_dir).unwrap().permissions().mode() & 0o777, 0o755);
    }

    // 2. Unchanged token or blanked/purged token in `--gemini-dir` never wipes the user's token.
    assert_eq!(preserve_sign_in(&env, &own_dir, Some(token_v1)).unwrap(), None);
    for blank in [b"".as_slice(), b"{}", br#"{"token":null}"#] {
        std::fs::write(&own_token, blank).unwrap();
        assert_eq!(preserve_sign_in(&env, &own_dir, Some(token_v1)).unwrap(), None);
        assert_eq!(std::fs::read(&user_token).unwrap(), token_v1);
    }

    // 3. A newer valid sign-in already in `~/.gemini` is never clobbered by an older run folder copy.
    let token_v2 = br#"{"access_token":"ya29.v2","refresh_token":"1//r2"}"#;
    let token_stale = br#"{"access_token":"ya29.stale","refresh_token":"1//stale"}"#;
    std::fs::write(&own_token, token_stale).unwrap();
    let older = std::time::SystemTime::now() - Duration::from_secs(60);
    std::fs::File::options().write(true).open(&own_token).unwrap().set_modified(older).unwrap();
    std::fs::write(&user_token, token_v2).unwrap();
    assert_eq!(preserve_sign_in(&env, &own_dir, Some(token_v1)).unwrap(), None);
    assert_eq!(std::fs::read(&user_token).unwrap(), token_v2);

    // 4. A fresher refreshed token written later in `--gemini-dir` DOES update `~/.gemini`.
    let token_v3 = br#"{"token":{"access_token":"ya29.v3","refresh_token":"1//r3"}}"#;
    std::fs::write(&own_token, token_v3).unwrap();
    let newer = std::time::SystemTime::now() + Duration::from_secs(10);
    std::fs::File::options().write(true).open(&own_token).unwrap().set_modified(newer).unwrap();
    assert_eq!(preserve_sign_in(&env, &own_dir, Some(token_v1)).unwrap().as_deref(), Some(token_v3.as_slice()));
    assert_eq!(std::fs::read(&user_token).unwrap(), token_v3);
}

#[cfg(unix)]
#[tokio::test]
async fn serializes_gemini_startup_across_concurrent_runs_while_allowing_parallel_prompts_and_rescuing_fallback_tokens() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("home");
    let task1 = dir.path().join("task1");
    let task2 = dir.path().join("task2");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&task1).unwrap();
    std::fs::create_dir_all(&task2).unwrap();

    let startup_log = dir.path().join("startup.log");
    let seen_token = dir.path().join("run2-seen-token");
    let ready1 = dir.path().join("prompt1.ready");
    let ready2 = dir.path().join("prompt2.ready");
    let script = dir.path().join("fake-agy-concurrent");
    let rescued_json = r#"{"access_token":"ya29.rescued","refresh_token":"1//rescued"}"#;

    std::fs::write(
        &script,
        format!(
            r#"#!/bin/sh
gemini_dir=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--gemini-dir" ]; then
    gemini_dir="$2"
    shift 2
  else
    shift
  fi
done
while IFS= read -r line; do
  id=$(printf '%s' "$line" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
  case "$line" in
    *'"method":"initialize"'*)
      echo '{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":1,"agentCapabilities":{{"_meta":{{"antigravity":{{"systemPrompt":{{"append":true}}}}}}}}}}}}'
      ;;
    *'"method":"session/new"'*)
      printf 'start:%s\n' "$TEST_RUN_ID" >> '{startup_log}'
      if [ "$TEST_RUN_ID" = "1" ]; then
        sleep 0.15
        mkdir -p "$gemini_dir/antigravity-cli"
        printf '%s' '{rescued_json}' > "$gemini_dir/antigravity-cli/antigravity-oauth-token"
      else
        if [ -f "$gemini_dir/antigravity-cli/antigravity-oauth-token" ]; then
          cp "$gemini_dir/antigravity-cli/antigravity-oauth-token" '{seen_token}'
        fi
        sleep 0.15
      fi
      printf 'end:%s\n' "$TEST_RUN_ID" >> '{startup_log}'
      echo "{{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{{\"sessionId\":\"s-$TEST_RUN_ID\",\"configOptions\":[]}}}}"
      ;;
    *'"method":"session/prompt"'*)
      if [ "$TEST_RUN_ID" = "1" ]; then
        : > '{ready1}'
        peer='{ready2}'
      else
        : > '{ready2}'
        peer='{ready1}'
      fi
      # Wait for both runs to be inside session/prompt at the same time (proves the gate was released at session/new).
      waited=0
      while [ ! -f "$peer" ] && [ "$waited" -lt 60 ]; do
        sleep 0.05
        waited=$((waited + 1))
      done
      if [ ! -f "$peer" ]; then
        echo "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"error\":{{\"code\":-32000,\"message\":\"prompts did not overlap\"}}}}"
      else
        echo "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"stopReason\":\"end_turn\"}}}}"
      fi
      ;;
  esac
done
"#,
            startup_log = startup_log.display(),
            rescued_json = rescued_json,
            seen_token = seen_token.display(),
            ready1 = ready1.display(),
            ready2 = ready2.display(),
        ),
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

    let (mut opts1, _) = crate::host::runner::testing::options("gemini", &task1, Some(script.to_string_lossy().into_owned()));
    opts1.env.insert("HOME".into(), home.to_string_lossy().into_owned());
    opts1.env.insert("USERPROFILE".into(), home.to_string_lossy().into_owned());
    opts1.env.insert("TEST_RUN_ID".into(), "1".into());

    let (mut opts2, _) = crate::host::runner::testing::options("gemini", &task2, Some(script.to_string_lossy().into_owned()));
    opts2.env.insert("HOME".into(), home.to_string_lossy().into_owned());
    opts2.env.insert("USERPROFILE".into(), home.to_string_lossy().into_owned());
    opts2.env.insert("TEST_RUN_ID".into(), "2".into());

    let h1 = tokio::spawn(run_gemini(opts1));
    tokio::time::sleep(Duration::from_millis(30)).await;
    let h2 = tokio::spawn(run_gemini(opts2));
    let (res1, res2) = tokio::join!(h1, h2);
    let (res1, res2) = (res1.unwrap(), res2.unwrap());

    assert!(res1.ok, "run 1 failed: {:?}", res1.error);
    assert!(res2.ok, "run 2 failed: {:?}", res2.error);

    let log_lines: Vec<String> = std::fs::read_to_string(&startup_log)
        .unwrap()
        .lines()
        .map(String::from)
        .collect();
    assert_eq!(log_lines, vec!["start:1", "end:1", "start:2", "end:2"]);

    let user_token = home.join(".gemini/antigravity-cli/antigravity-oauth-token");
    assert_eq!(std::fs::read_to_string(&user_token).unwrap(), rescued_json);
    assert_eq!(std::fs::read_to_string(&seen_token).unwrap(), rescued_json);
}

#[cfg(unix)]
#[tokio::test]
async fn cancels_promptly_while_waiting_for_gemini_startup_gate() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("home");
    let task1 = dir.path().join("task1");
    let task2 = dir.path().join("task2");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&task1).unwrap();
    std::fs::create_dir_all(&task2).unwrap();

    let in_startup = dir.path().join("run1.in_startup");
    let release = dir.path().join("run1.release");
    let run2_spawned = dir.path().join("run2.spawned");
    let script = dir.path().join("fake-agy-gate-cancel");

    std::fs::write(
        &script,
        format!(
            r#"#!/bin/sh
if [ "$TEST_RUN_ID" = "2" ]; then
  : > '{run2_spawned}'
fi
while IFS= read -r line; do
  id=$(printf '%s' "$line" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
  case "$line" in
    *'"method":"initialize"'*)
      echo '{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":1,"agentCapabilities":{{"_meta":{{"antigravity":{{"systemPrompt":{{"append":true}}}}}}}}}}}}'
      ;;
    *'"method":"session/new"'*)
      if [ "$TEST_RUN_ID" = "1" ]; then
        : > '{in_startup}'
        waited=0
        while [ ! -f '{release}' ] && [ "$waited" -lt 100 ]; do
          sleep 0.05
          waited=$((waited + 1))
        done
      fi
      echo "{{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{{\"sessionId\":\"s-$TEST_RUN_ID\",\"configOptions\":[]}}}}"
      ;;
    *'"method":"session/prompt"'*)
      echo "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"stopReason\":\"end_turn\"}}}}"
      ;;
  esac
done
"#,
            run2_spawned = run2_spawned.display(),
            in_startup = in_startup.display(),
            release = release.display(),
        ),
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

    let (mut opts1, _) = crate::host::runner::testing::options("gemini", &task1, Some(script.to_string_lossy().into_owned()));
    opts1.env.insert("HOME".into(), home.to_string_lossy().into_owned());
    opts1.env.insert("USERPROFILE".into(), home.to_string_lossy().into_owned());
    opts1.env.insert("TEST_RUN_ID".into(), "1".into());
    let h1 = tokio::spawn(run_gemini(opts1));

    // Wait until run 1 is inside session/new holding the startup gate, which it queues for behind the other tests' runs.
    let wait_start = Instant::now();
    while !in_startup.exists() && wait_start.elapsed() < Duration::from_secs(30) {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(in_startup.exists(), "run 1 never reached session/new");

    let (mut opts2, _) = crate::host::runner::testing::options("gemini", &task2, Some(script.to_string_lossy().into_owned()));
    opts2.env.insert("HOME".into(), home.to_string_lossy().into_owned());
    opts2.env.insert("USERPROFILE".into(), home.to_string_lossy().into_owned());
    opts2.env.insert("TEST_RUN_ID".into(), "2".into());
    let cancel2 = opts2.cancel.clone();
    let h2 = tokio::spawn(run_gemini(opts2));

    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(!run2_spawned.exists(), "run 2 should wait on startup gate before spawning");
    let cancel_started = Instant::now();
    cancel2.cancel();
    let res2 = h2.await.unwrap();
    assert!(res2.aborted, "expected run 2 to abort while waiting on gate, got {res2:?}");
    assert_eq!(res2.error.as_deref(), Some("cancelled"));
    assert!(cancel_started.elapsed() < Duration::from_secs(1));
    assert!(!run2_spawned.exists());

    std::fs::write(&release, "").unwrap();
    let res1 = h1.await.unwrap();
    assert!(res1.ok, "run 1 failed: {:?}", res1.error);
}

/// agy can hang while it opens a session, waiting on the keychain or the network. It held the gate until the ten-minute
/// stall limit, and every other Gemini run waited behind it.
#[cfg(unix)]
#[tokio::test]
async fn ends_a_start_that_never_opens_its_session_and_lets_the_next_run_in() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().unwrap();
    let hangs = dir.path().join("hangs");
    let script = dir.path().join("fake-agy-hangs");
    // It never answers the run that carries on in a session. A new one works.
    std::fs::write(&script, format!(r#"#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
  case "$line" in
    *'"method":"initialize"'*) echo '{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":1,"agentCapabilities":{{"_meta":{{"antigravity":{{"systemPrompt":{{"append":true}}}}}}}}}}}}' ;;
    *'"method":"session/resume"'*) : > '{}' ;;
    *'"method":"session/new"'*) echo '{{"jsonrpc":"2.0","id":2,"result":{{"sessionId":"s-1"}}}}' ;;
    *'"method":"session/prompt"'*) echo "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"stopReason\":\"end_turn\"}}}}" ;;
  esac
done
"#, hangs.display())).unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    let run = |task: &str, resume: Option<&str>| {
        let task = dir.path().join(task);
        std::fs::create_dir_all(&task).unwrap();
        let (mut opts, events) = crate::host::runner::testing::options("gemini", &task, Some(script.to_string_lossy().into_owned()));
        opts.resume_session = resume.map(String::from);
        // Long enough for the stand-in to start and ask for its session on a busy machine.
        let policy = StartupRetryPolicy { start_limit: Duration::from_secs(3), ..Default::default() };
        (tokio::spawn(run_gemini_with(opts, policy)), events)
    };

    let (first, events) = run("task1", Some("s-prev"));
    let asked = Instant::now();
    while !hangs.exists() && asked.elapsed() < Duration::from_secs(30) {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(hangs.exists(), "the first run never asked for its session");
    let (second, _) = run("task2", None);
    // It queues behind the other tests' runs too.
    let second = tokio::time::timeout(Duration::from_secs(60), second).await
        .expect("another request waits for as long as the first can't start").unwrap();
    assert!(second.ok, "{second:?}");

    // It says why, in words the engine reads as a model that couldn't be reached. Its session isn't given up as lost.
    let first = first.await.unwrap();
    assert_eq!((first.ok, first.aborted, first.timed_out, first.resume_failed), (false, false, false, false), "{first:?}");
    assert_eq!(first.error.as_deref(), Some(GEMINI_SLOW_START_ERROR));
    assert!(events.lock().unwrap().iter().any(|e| e.kind == "error" && e.text == GEMINI_SLOW_START_ERROR));
}

#[cfg(unix)]
#[tokio::test]
async fn rescues_mid_run_fallback_token_written_during_prompt() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("home");
    let task = dir.path().join("task");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&task).unwrap();

    let mid_run_json = r#"{"access_token":"ya29.midrun","refresh_token":"1//midrun"}"#;
    let script = dir.path().join("fake-agy-midrun-token");
    std::fs::write(
        &script,
        format!(
            r#"#!/bin/sh
gemini_dir=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--gemini-dir" ]; then
    gemini_dir="$2"
    shift 2
  else
    shift
  fi
done
while IFS= read -r line; do
  id=$(printf '%s' "$line" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
  case "$line" in
    *'"method":"initialize"'*)
      echo '{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":1,"agentCapabilities":{{"_meta":{{"antigravity":{{"systemPrompt":{{"append":true}}}}}}}}}}}}'
      ;;
    *'"method":"session/new"'*)
      echo '{{"jsonrpc":"2.0","id":2,"result":{{"sessionId":"s-mid","configOptions":[]}}}}'
      ;;
    *'"method":"session/prompt"'*)
      mkdir -p "$gemini_dir/antigravity-cli"
      printf '%s' '{mid_run_json}' > "$gemini_dir/antigravity-cli/antigravity-oauth-token"
      echo "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"stopReason\":\"end_turn\"}}}}"
      ;;
  esac
done
"#,
            mid_run_json = mid_run_json,
        ),
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

    let (mut opts, _) = crate::host::runner::testing::options("gemini", &task, Some(script.to_string_lossy().into_owned()));
    opts.env.insert("HOME".into(), home.to_string_lossy().into_owned());
    opts.env.insert("USERPROFILE".into(), home.to_string_lossy().into_owned());
    let res = run_gemini(opts).await;
    assert!(res.ok, "unexpected error: {:?}", res.error);
    let user_token = home.join(".gemini/antigravity-cli/antigravity-oauth-token");
    assert_eq!(std::fs::read_to_string(&user_token).unwrap(), mid_run_json);
}

#[cfg(unix)]
#[tokio::test]
async fn passes_scarlet_gemini_dir_to_mcp_and_allows_read_only_brain_access() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("home");
    let task = dir.path().join("task");
    let recorded = dir.path().join("recorded.jsonl");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&task).unwrap();

    let script = dir.path().join("fake-agy-brain");
    std::fs::write(
        &script,
        format!(
            r#"#!/bin/sh
gemini_dir=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--gemini-dir" ]; then
    gemini_dir="$2"
    shift 2
  else
    shift
  fi
done
while IFS= read -r line; do
  id=$(printf '%s' "$line" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
  case "$line" in
    *'"method":"initialize"'*)
      echo '{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":1,"agentCapabilities":{{"_meta":{{"antigravity":{{"systemPrompt":{{"append":true}}}}}}}}}}}}'
      ;;
    *'"method":"session/new"'*)
      printf '%s\n' "$line" >> '{recorded}'
      echo '{{"jsonrpc":"2.0","id":2,"result":{{"sessionId":"s-brain","configOptions":[]}}}}'
      ;;
    *'"method":"session/prompt"'*)
      if [ "$seen_prompt" != "1" ]; then
        seen_prompt=1
        mkdir -p "$gemini_dir/antigravity-cli/brain/s-brain"
        printf 'ok' > "$gemini_dir/antigravity-cli/brain/s-brain/generated.png"
        echo "{{\"jsonrpc\":\"2.0\",\"id\":91,\"method\":\"session/request_permission\",\"params\":{{\"toolCall\":{{\"toolCallId\":\"t1\",\"kind\":\"read\",\"title\":\"Read image\",\"locations\":[{{\"path\":\"$gemini_dir/antigravity-cli/brain/s-brain/generated.png\"}}]}},\"options\":[{{\"optionId\":\"allow_once\",\"kind\":\"allow_once\"}},{{\"optionId\":\"reject_once\",\"kind\":\"reject_once\"}}]}}}}"
        IFS= read -r perm1
        printf 'READ=%s\n' "$perm1" >> '{recorded}'
        echo "{{\"jsonrpc\":\"2.0\",\"id\":92,\"method\":\"session/request_permission\",\"params\":{{\"toolCall\":{{\"toolCallId\":\"t2\",\"kind\":\"edit\",\"title\":\"Write brain\",\"locations\":[{{\"path\":\"$gemini_dir/antigravity-cli/brain/s-brain/out.png\"}}]}},\"options\":[{{\"optionId\":\"allow_once\",\"kind\":\"allow_once\"}},{{\"optionId\":\"reject_once\",\"kind\":\"reject_once\"}}]}}}}"
        IFS= read -r perm2
        printf 'WRITE=%s\n' "$perm2" >> '{recorded}'
      fi
      echo "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"stopReason\":\"end_turn\"}}}}"
      ;;
  esac
done
"#,
            recorded = recorded.display(),
        ),
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

    let (mut opts, _) = crate::host::runner::testing::options("gemini", &task, Some(script.to_string_lossy().into_owned()));
    opts.workspace = Some(crate::host::types::Workspace { bin_dir: None, read_dirs: Vec::new() });
    opts.env.insert("HOME".into(), home.to_string_lossy().into_owned());
    opts.env.insert("USERPROFILE".into(), home.to_string_lossy().into_owned());
    let res = run_gemini(opts).await;
    assert!(res.ok, "unexpected error: {:?}", res.error);

    let log = std::fs::read_to_string(&recorded).unwrap();
    let mut lines = log.lines();
    let session_new: Value = serde_json::from_str(lines.next().unwrap()).unwrap();
    let expected_gdir = gemini_dir(&task).to_string_lossy().into_owned();
    let env_entries = session_new["params"]["mcpServers"][0]["env"].as_array().unwrap();
    assert!(env_entries.iter().any(|e| e["name"] == "SCARLET_GEMINI_DIR" && e["value"] == expected_gdir));
    let rest: Vec<&str> = lines.collect();
    assert!(rest.iter().any(|l| l.starts_with("READ=") && l.contains("\"optionId\":\"allow_once\"")));
    assert!(rest.iter().any(|l| l.starts_with("WRITE=") && l.contains("\"optionId\":\"reject_once\"")));
}

/// One run with an agy whose session has Scarlet's tools from its `up_on`th start, and whose model uses one when `uses`:
/// how it ended, what agy did in turn, and how often the run said it starts again.
#[cfg(unix)]
async fn run_with_late_tools(up_on: u32, uses: bool, says_ready: bool) -> (RunResult, Vec<String>, usize) {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().unwrap();
    let (home, task, did) = (dir.path().join("home"), dir.path().join("task"), dir.path().join("did"));
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&task).unwrap();
    let script = dir.path().join("fake-agy");
    std::fs::write(
        &script,
        format!(
            r#"#!/bin/sh
while [ $# -gt 0 ]; do
  if [ "$1" = "--gemini-dir" ]; then gemini_dir="$2"; fi
  shift
done
echo start >> '{did}'
starts=$(grep -c start '{did}')
while IFS= read -r line; do
  id=$(printf '%s' "$line" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
  case "$line" in
    *'"method":"initialize"'*)
      echo '{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":1,"agentCapabilities":{{"_meta":{{"antigravity":{{"systemPrompt":{{"append":true}}}}}}}}}}}}'
      ;;
    *'"method":"session/new"'*)
      # Each start is given a file of its own: a stopped one's tools can still take theirs up.
      ready=$(printf '%s' "$line" | grep -o 'scarlet-tools-ready-[0-9a-f-]*' | head -1)
      if [ -z "$ready" ]; then echo unnamed >> '{did}'; ready=none
      elif grep -q "$ready" '{did}.files' 2>/dev/null; then echo reused >> '{did}'; fi
      echo "$ready" >> '{did}.files'
      if [ "$starts" -ge {up_on} ]; then : > "$gemini_dir/$ready"; fi
      echo '{{"jsonrpc":"2.0","id":2,"result":{{"sessionId":"s-tools","configOptions":[]}}}}'
      ;;
    *'"method":"session/prompt"'*)
      echo prompt >> '{did}'
      if [ {uses} = 1 ]; then
        echo '{{"jsonrpc":"2.0","id":91,"method":"session/request_permission","params":{{"toolCall":{{"toolCallId":"t1","name":"call_mcp_tool","kind":"execute","rawInput":{{"ServerName":"scarlet","ToolName":"project_get","Arguments":{{}}}},"args":{{"ServerName":"scarlet","ToolName":"project_get","Arguments":{{}}}}}},"options":[{{"optionId":"allow_once","kind":"allow_once"}},{{"optionId":"reject_once","kind":"reject_once"}}]}}}}'
        IFS= read -r permission
      fi
      echo "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"stopReason\":\"end_turn\"}}}}"
      ;;
  esac
done
"#,
            did = did.display(),
            uses = u8::from(uses),
        ),
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

    let (mut opts, events) = crate::host::runner::testing::options("gemini", &task, Some(script.to_string_lossy().into_owned()));
    opts.workspace = Some(crate::host::types::Workspace { bin_dir: None, read_dirs: Vec::new() });
    opts.env.insert("HOME".into(), home.to_string_lossy().into_owned());
    opts.env.insert("USERPROFILE".into(), home.to_string_lossy().into_owned());
    opts.mcp.says_ready = says_ready;
    let res = run_gemini(opts).await;
    let did = std::fs::read_to_string(&did).unwrap().lines().map(String::from).collect();
    let restarts = events.lock().unwrap().iter().filter(|e| e.text.contains("starts again")).count();
    (res, did, restarts)
}

#[cfg(unix)]
#[tokio::test]
async fn starts_again_when_the_session_opened_without_scarlets_tools() {
    let (res, did, restarts) = run_with_late_tools(2, true, true).await;
    assert!(res.ok, "unexpected error: {:?}", res.error);
    assert_eq!(did, ["start", "start", "prompt"]);
    assert_eq!(restarts, 1);
    let (_, did, _) = run_with_late_tools(1, true, true).await;
    assert_eq!(did, ["start", "prompt"]);
    // A server that doesn't say when it is ready is asked nothing.
    let (res, did, _) = run_with_late_tools(9, false, false).await;
    assert!(res.ok, "unexpected error: {:?}", res.error);
    assert_eq!(did, ["start", "unnamed", "prompt"]);
}

#[cfg(unix)]
#[tokio::test]
async fn fails_with_the_reason_when_scarlets_tools_never_come() {
    let (res, did, _) = run_with_late_tools(9, false, true).await;
    assert!(!res.ok);
    assert!(res.error.unwrap().contains("took too long to start"));
    assert_eq!(did, ["start", "start", "start", "prompt"]);
    // The model had them after all.
    let (res, _, _) = run_with_late_tools(9, true, true).await;
    assert!(res.ok, "unexpected error: {:?}", res.error);
}
