//! The command line Claude Code runs with: its tools, settings, MCP configuration and environment.

use std::collections::BTreeMap;
use std::path::Path;

use serde_json::json;

use crate::host::runner::RunnerCommand;
use crate::host::types::{McpSpec, Workspace};

/// Claude Code's own to-do tools, which Scarlet reads the agent's plan from and never calls. TaskCreate adds one step
/// and its result names the step's id; TaskUpdate changes one step by id. A Claude Code from before those has
/// TodoWrite, which takes the whole list. `--tools` takes the names a CLI knows and passes over the rest.
pub const CLAUDE_PLAN_TOOLS: &str = "TaskCreate,TaskUpdate,TodoWrite";
/// Claude Code's own tools a request's agent has beside Scarlet's: a shell, files and the web.
pub const CLAUDE_WORKSPACE_TOOLS: [&str; 8] = ["Bash", "Read", "Write", "Edit", "Glob", "Grep", "WebSearch", "WebFetch"];
/// Claude Code's tool search: Scarlet's tools are listed by name and each one's definition loads, whole, when the model
/// looks it up. Without it every definition is sent on every turn and a description is cut at 4,096 characters
/// (`CLAUDE_TOOL_SEARCH` in the TypeScript runner says more).
pub const CLAUDE_TOOL_SEARCH: &str = "ToolSearch";
/// Credential stores and Scarlet's own data directories that a sandboxed shell must never read.
pub const CLAUDE_SENSITIVE_DENY_READ: [&str; 10] = [
    "~/.ssh",
    "~/.aws",
    "~/.gnupg",
    "~/.kube",
    "~/.codex",
    "~/.config/gh",
    "~/.netrc",
    "~/.npmrc",
    "~/Library/Application Support/com.forwardfuture.scarlet/data",
    "~/.local/share/com.forwardfuture.scarlet/data",
];

/// MCP config JSON for Claude Code (`--mcp-config`).
pub fn mcp_config_json(mcp: &McpSpec) -> String {
    let v = json!({ "mcpServers": { "scarlet": { "command": mcp.command, "args": mcp.args, "env": mcp.env } } });
    serde_json::to_string_pretty(&v).unwrap()
}

/// Claude Code's MCP deadline for Scarlet's tools, in milliseconds.
const TOOL_TIMEOUT_MS: u64 = 300_000;

/// Scarlet's tools wait up to `toolWaitSeconds` (capabilities.ts) for evidence still being measured, a margin under
/// 300 s, past Claude Code's default MCP deadline. A longer deadline the user set stays; a shorter one would cut those
/// waits off, so it is raised.
pub(super) fn with_tool_timeout(env: &std::collections::HashMap<String, String>) -> std::collections::HashMap<String, String> {
    let mut env = env.clone();
    let theirs = env.get("MCP_TOOL_TIMEOUT").and_then(|v| v.trim().parse::<f64>().ok()).filter(|ms| ms.is_finite() && *ms > 0.0);
    let ms = theirs.map(|ms| (ms.floor() as u64).max(TOOL_TIMEOUT_MS)).unwrap_or(TOOL_TIMEOUT_MS);
    env.insert("MCP_TOOL_TIMEOUT".into(), ms.to_string());
    env
}

/// `--bare` reads only ANTHROPIC_API_KEY or a cloud provider, never a subscription login, so it is added only where
/// one of those is set. On a subscription run it is `--restricted`, which every run has, that keeps the user's hooks,
/// plugins and CLAUDE.md out.
pub fn can_run_bare(env: &std::collections::HashMap<String, String>) -> bool {
    ["ANTHROPIC_API_KEY", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"].iter().any(|k| env.get(*k).is_some_and(|v| !v.is_empty()))
}

/// Optional flags Scarlet passes to newer Claude Code CLIs that older versions reject on startup.
/// Each entry pairs the flag name with whether it takes a separate value argument.
pub(super) const COMPAT_FLAGS: [(&str, bool); 7] = [
    ("--include-partial-messages", false),
    ("--restricted", false),
    ("--bare", false),
    ("--disable-slash-commands", false),
    ("--exclude-dynamic-system-prompt-sections", false),
    ("--system-prompt-snapshot", true),
    ("--effort", true),
];

/// If stderr says Claude Code rejected one of Scarlet's optional compatibility flags before starting a session,
/// return that flag name so the runner can drop it and retry.
pub(super) fn unsupported_compat_flag(stderr: &str) -> Option<&'static str> {
    let lower = stderr.to_ascii_lowercase();
    if !["unknown option", "unrecognized option", "unexpected argument", "unknown flag", "unrecognized flag"]
        .iter()
        .any(|needle| lower.contains(needle))
    {
        return None;
    }
    COMPAT_FLAGS.iter().map(|(flag, _)| *flag).find(|flag| {
        let needle = flag.to_ascii_lowercase();
        lower.match_indices(&needle).any(|(idx, _)| {
            let before = lower[..idx].chars().next_back();
            let after = lower[idx + needle.len()..].chars().next();
            before.is_none_or(|c| !c.is_ascii_alphanumeric() && c != '-')
                && after.is_none_or(|c| !c.is_ascii_alphanumeric() && c != '-')
        })
    })
}

/// Remove `flag` (and its value argument, when it takes one) from `args`. Returns true if anything was removed.
pub(super) fn strip_compat_flag(args: &mut Vec<String>, flag: &str) -> bool {
    let takes_value = COMPAT_FLAGS.iter().find(|(f, _)| *f == flag).is_some_and(|(_, v)| *v);
    let before = args.len();
    let mut out = Vec::with_capacity(args.len());
    let mut i = 0;
    while i < args.len() {
        if args[i] == flag {
            i += if takes_value { 2 } else { 1 };
            continue;
        }
        if takes_value && args[i].starts_with(&format!("{flag}=")) {
            i += 1;
            continue;
        }
        out.push(args[i].clone());
        i += 1;
    }
    *args = out;
    args.len() < before
}

/// The one helper type a request's agent may start: it has Scarlet's tools that only watch, hear and read.
pub const CLAUDE_HELPER: &str = "helper";
/// Claude Code's helper tool, by its name now and before.
const CLAUDE_HELPER_TOOLS: [&str; 2] = ["Agent", "Task"];
/// Claude Code's own helper types, refused by name: each would have every tool of the run, Scarlet's saving tools
/// included. Allowing only the helper doesn't stop them (claude 2.1.341, 2026-12-13); a type not named here that runs
/// anyway stops the run (`stray_helpers`).
pub const CLAUDE_BUILT_IN_HELPERS: [&str; 9] = ["claude", "general-purpose", "Explore", "Plan", "statusline-setup", "claude-code-guide", "fork", "web-fetch", "output-style-setup"];
const HELPER_ABOUT: &str = "Watches, hears and reads parts of the edit and its recordings with Scarlet's tools and reports what it finds, so several stretches can be checked at once. It changes nothing.";
const HELPER_PROMPT: &str = "You look at and listen to the parts of a video edit you are asked about with the tools you have, and report what you find, plainly and with times. You cannot change the edit.";

/// Give a request's run its helpers: one type, with the Scarlet tools named, and Claude Code's own types refused.
pub fn add_helpers(cmd: &mut RunnerCommand, helper_tools: &[String]) {
    if helper_tools.is_empty() {
        return;
    }
    let Some(at) = cmd.args.iter().position(|a| a == "--tools").map(|i| i + 1) else { return };
    let Some(tools) = cmd.args.get(at).cloned() else { return };
    cmd.args[at] = format!("{tools},{}", CLAUDE_HELPER_TOOLS.join(","));
    let helper = json!({ CLAUDE_HELPER: { "description": HELPER_ABOUT, "prompt": HELPER_PROMPT,
        "tools": helper_tools.iter().map(|t| format!("mcp__scarlet__{t}")).collect::<Vec<_>>() } });
    let refused = CLAUDE_HELPER_TOOLS.iter().flat_map(|tool| CLAUDE_BUILT_IN_HELPERS.iter().map(move |kind| format!("{tool}({kind})"))).collect::<Vec<_>>().join(",");
    cmd.args.extend(["--agents".into(), helper.to_string(), "--disallowedTools".into(), refused]);
}

/// Put `env` in the command's `--settings`, where it wins over the editor's own Claude Code settings.
pub fn add_settings_env(cmd: &mut RunnerCommand, env: &BTreeMap<String, String>) {
    let Some(at) = cmd.args.iter().position(|a| a == "--settings").map(|i| i + 1) else { return };
    let Some(mut settings) = cmd.args.get(at).and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok()) else { return };
    settings["env"] = json!(env);
    cmd.args[at] = settings.to_string();
}

/// Build the exact command line (pure, for tests and for reporting).
#[allow(clippy::too_many_arguments)]
pub fn build_claude_command(model: Option<&str>, effort: Option<&str>, service_tier: Option<&str>, system_prompt: &str, instruction: &str, resume_session: Option<&str>, bare: bool, plan: bool, workspace: Option<&Workspace>, mcp: &McpSpec, bin: &str, tmp_dir: &Path) -> RunnerCommand {
    let mcp_config_path = tmp_dir.join("mcp.json");
    let system_path = tmp_dir.join("system.md");
    // Tool search, a request's own shell, file and web tools, and Claude Code's to-do list when the engine asks for the
    // agent's plan. A side check has only tool search.
    let mut tools: Vec<&str> = vec![CLAUDE_TOOL_SEARCH];
    if workspace.is_some() { tools.extend(CLAUDE_WORKSPACE_TOOLS); }
    if plan { tools.extend(CLAUDE_PLAN_TOOLS.split(',')); }
    let tools = tools.join(",");
    let mut allowed = vec!["mcp__scarlet__*", CLAUDE_TOOL_SEARCH];
    if workspace.is_some() { allowed.extend(CLAUDE_WORKSPACE_TOOLS); allowed.push("WebFetch(domain:*)"); }
    let allowed = allowed.join(",");
    let mut args: Vec<String> = vec!["-p".into()];
    if bare {
        args.push("--bare".into());
    }
    args.extend(
        [
            "--output-format",
            "stream-json",
            "--verbose",
            // A message's own lines carry the count it opened with; its real output comes only in these events.
            "--include-partial-messages",
            "--mcp-config",
            &mcp_config_path.to_string_lossy(),
            "--strict-mcp-config",
            "--restricted",
            "--disable-slash-commands",
            "--exclude-dynamic-system-prompt-sections",
            "--system-prompt-snapshot",
            "on",
            "--tools",
            &tools,
            "--allowedTools",
            &allowed,
            "--append-system-prompt-file",
            &system_path.to_string_lossy(),
            "--permission-mode",
            "dontAsk",
        ]
        .iter()
        .map(|s| s.to_string()),
    );
    // Sessions persist so a run paused on a question can continue with the answer.
    if let Some(id) = resume_session {
        args.extend(["--resume".into(), id.to_string()]);
    }
    if let Some(m) = model {
        args.push("--model".into());
        args.push(m.to_string());
    }
    if let Some(e) = effort {
        args.push("--effort".into());
        args.push(e.to_string());
    }
    // A request's shell runs in Claude Code's sandbox, writing only in the task folder; it reaches any web address
    // (`WebFetch(domain:*)` opens the sandbox's proxy to every host) and reads nothing outside the task folder but the
    // programs its launchers point at. The control files (which hold Scarlet's token) and local credential stores are
    // closed to every tool. When the shell is enabled, `failIfUnavailable` refuses to fall back silently to an
    // unsandboxed shell (the runner falls back to no-shell mode instead).
    let mut settings = json!({ "sandbox": { "enabled": true, "allowUnsandboxedCommands": false } });
    if let Some(ws) = workspace {
        let control = tmp_dir.to_string_lossy().replace('\\', "/");
        settings["sandbox"]["autoAllowBashIfSandboxed"] = json!(true);
        settings["sandbox"]["failIfUnavailable"] = json!(true);
        // A shell's `curl` was refused every host until the sandbox's own list named them all (2026-11-21).
        settings["sandbox"]["network"] = json!({ "allowedDomains": ["*"] });
        let mut deny_read: Vec<String> = vec![tmp_dir.to_string_lossy().into_owned()];
        deny_read.extend(CLAUDE_SENSITIVE_DENY_READ.iter().map(|p| (*p).to_string()));
        settings["sandbox"]["filesystem"] = json!({ "denyRead": deny_read });
        if !ws.read_dirs.is_empty() {
            settings["sandbox"]["filesystem"]["allowRead"] = json!(ws.read_dirs.iter().map(|d| d.to_string_lossy().into_owned()).collect::<Vec<_>>());
        }
        let rule = format!("//{}/**", control.trim_start_matches('/'));
        settings["permissions"] = json!({ "blockReadsOutsideWorkingDirectories": true, "allow": ["WebFetch(domain:*)"], "deny": [format!("Read({rule})"), format!("Edit({rule})")] });
    }
    if let Some(tier) = service_tier { settings["fastMode"] = json!(tier == "fast"); }
    args.extend(["--settings".into(), settings.to_string()]);
    let mut files = BTreeMap::new();
    files.insert(mcp_config_path, mcp_config_json(mcp));
    files.insert(system_path, system_prompt.to_string());
    RunnerCommand { file: bin.to_string(), args, stdin: Some(instruction.to_string()), files }
}
