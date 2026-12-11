//! The engine ships the same ACP client used by the standalone agent. Only the task-scoped MCP server receives
//! Scarlet's credentials. The native host supervises the helper and forwards its events like every other runner.
use std::sync::{Arc, Mutex};

use serde::Deserialize;
use serde_json::json;

use super::runner::{cut_short, RunOptions};
use super::spawn::spawn_lines;
use super::types::{RunResult, RunnerEvent};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Message {
    Event(RunnerEvent),
    Result(RunResult),
}

pub(super) async fn run(mut opts: RunOptions) -> RunResult {
    let bin = match opts.prepare_cli("opencode") {
        Ok(bin) => bin,
        Err(_) => return RunResult::failed("OpenCode isn't installed. Install it and refresh models."),
    };
    // McpLauncher supplies the engine executable and any development prefix, followed by the mcp subcommand.
    let mut args = opts.mcp.args.clone();
    if args.pop().as_deref() != Some("mcp") {
        return RunResult::failed("OpenCode needs the Scarlet engine.");
    }
    args.push("opencode-run".to_string());
    let input = json!({
        "bin": bin, "mcp": opts.mcp, "model": opts.model, "resumeSession": opts.resume_session,
        "systemPrompt": opts.system_prompt, "instruction": opts.instruction,
        "stallMs": opts.stall.map_or(0, |d| d.as_millis()),
    });
    let mut launch = opts.spawn_options(Some(input.to_string()));
    // The ACP client sees all activity, including chunks that haven't formed an event for Scarlet yet.
    launch.stall = None;
    let result = Arc::new(Mutex::new(None));
    let received = result.clone();
    let sink = opts.on_event;
    let handler = Box::new(move |line: &str| {
        match serde_json::from_str::<Message>(line) {
            Ok(Message::Event(event)) => sink(event),
            Ok(Message::Result(done)) => *received.lock().unwrap() = Some(done),
            Err(_) => return true,
        }
        false
    });
    let Ok(outcome) = spawn_lines(&opts.mcp.command, &args, launch, handler).await else {
        return RunResult::failed("Scarlet couldn’t start the OpenCode client.");
    };
    let result = result.lock().unwrap().take().unwrap_or_else(|| RunResult::failed("The OpenCode client closed unexpectedly."));
    if let (Some(report), Some(usage)) = (opts.on_usage, &result.usage) {
        report(usage.clone());
    }
    cut_short(std::slice::from_ref(&result.summary), result.question.as_ref(), result.question_posted, &outcome, &result).unwrap_or(result)
}

#[cfg(all(test, unix))]
mod tests {
    use super::super::runner::{run_agent, testing::{fake_cli, options}};

    #[tokio::test]
    async fn native_host_forwards_opencode_events_and_results_without_claude() {
        let dir = tempfile::tempdir().unwrap();
        let (mut opts, events) = options("opencode", dir.path(), Some("opencode".into()));
        opts.mcp.command = fake_cli(dir.path(), &[
            r#"{"event":{"type":"tool","text":"timeline_get"}}"#,
            r#"{"result":{"ok":true,"summary":"Done","sessionId":"ses_1","usage":{"inputTokens":10,"outputTokens":2,"cacheReadTokens":0,"cacheWriteTokens":0,"reasoningTokens":0}}}"#,
        ], "exit 0");
        let result = run_agent(opts).await;
        assert!(result.ok, "{result:?}");
        assert_eq!(result.session_id.as_deref(), Some("ses_1"));
        assert_eq!(result.usage.unwrap().output_tokens, 2);
        assert_eq!(events.lock().unwrap()[0].text, "timeline_get");
    }
}
