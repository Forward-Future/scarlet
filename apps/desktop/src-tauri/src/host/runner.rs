//! Runner plumbing shared by the three CLI runners (RunOptions, file writing, dispatch).

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use anyhow::Result;
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use super::spawn::{resolve_cli, SpawnLinesOptions, SpawnOutcome};
use super::types::{tail_summary, McpSpec, RunResult, RunnerEvent, TaskPrompt};

pub type EventSink = Arc<dyn Fn(RunnerEvent) + Send + Sync>;
/// Takes the run's token count so far each time it changes, for a live count while the agent works.
pub type UsageSink = Arc<dyn Fn(super::usage::AgentUsage) + Send + Sync>;
/// Receives live subscription quota snapshots emitted by the CLI during a run.
pub type QuotaSink = Arc<dyn Fn(super::types::SubscriptionQuota) + Send + Sync>;
/// Fetches the engine's system prompt and first message for this run without its harness's shell, or None when the
/// engine can't say.
pub type PromptWithoutShell = Arc<dyn Fn() -> std::pin::Pin<Box<dyn std::future::Future<Output = Option<TaskPrompt>> + Send>> + Send + Sync>;

pub struct RunOptions {
    pub agent: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub service_tier: Option<String>,
    pub system_prompt: String,
    pub instruction: String,
    pub prompt_jpeg: Option<String>,
    /// Continue this CLI session (it asked the question `instruction` answers).
    pub resume_session: Option<String>,
    /// Request extended (1-hour) prompt-cache TTL on harnesses that support it (Claude `ENABLE_PROMPT_CACHING_1H=1`).
    pub extended_cache_ttl: bool,
    /// Launch the CLI with its own to-do tool on. The engine decides (`plan` in the task's prompt).
    pub plan: bool,
    /// Scarlet's tools (unprefixed) the run's helper agents may have (`helperTools` in the task's prompt). Empty: none.
    pub helper_tools: Vec<String>,
    /// The engine's words for a run to carry on with after Scarlet refused one of its harness's own tools, `{tool}`
    /// standing for the tool (`refusedTool` in the task's prompt). Only agy needs telling.
    pub refused_tool: Option<String>,
    /// Per-task workspace. The agent may write temp files here.
    pub cwd: PathBuf,
    /// The harness's own shell, file and web tools, beside Scarlet's, for a request. None for a side check or a skill's
    /// edit, whose runs have Scarlet's tools only.
    pub workspace: Option<super::types::Workspace>,
    /// The engine's prompt for this run without its harness's shell, for a runner that has to relaunch it so (Codex
    /// where Windows has no MXC sandbox): the prompt it was given says the run has one.
    pub prompt_without_shell: Option<PromptWithoutShell>,
    pub mcp: McpSpec,
    pub on_event: EventSink,
    pub on_usage: Option<UsageSink>,
    pub on_quota: Option<QuotaSink>,
    pub cancel: CancellationToken,
    /// Optional cap on the whole run. None lets a working agent take as long as it needs.
    pub timeout: Option<Duration>,
    /// Stop the CLI once it has gone this long without writing anything.
    pub stall: Option<Duration>,
    /// Override the CLI executable (tests, or a non-PATH install).
    pub bin: Option<String>,
    pub env: HashMap<String, String>,
    /// The task this run is for, to name it in the CLI's log lines.
    pub task: Option<String>,
}

impl RunOptions {
    /// Refresh the message as a unit. A newer cut may have a different opening picture, or none at all.
    pub async fn refresh_prompt_without_shell(&mut self) {
        let Some(fetch) = &self.prompt_without_shell else { return };
        let Some(prompt) = fetch().await else { return };
        self.system_prompt = prompt.system_prompt;
        self.instruction = prompt.instruction;
        self.prompt_jpeg = prompt.prompt_jpeg;
    }

    /// Resolve the trusted CLI before adding any media launchers. The CLI's interpreters and
    /// subprocesses must also never search the writable task for a program.
    pub fn prepare_cli(&mut self, default_cli: &str) -> Result<String> {
        self.env = super::workspace::launch_env(&self.cwd, &self.env)?;
        let bin = match &self.bin {
            Some(bin) => bin.clone(),
            None if !self.env.contains_key("PATH") => anyhow::bail!("{default_cli} CLI not found on PATH"),
            None => resolve_cli(default_cli, &self.env)?,
        };
        if let Some(dir) = self.workspace.as_ref().and_then(|w| w.bin_dir.as_ref()) {
            let host = self.env.get("PATH").into_iter().flat_map(std::env::split_paths);
            let path = std::env::join_paths(std::iter::once(dir.path().to_path_buf()).chain(host))?;
            self.env.insert("PATH".into(), path.into_string().map_err(|_| anyhow::anyhow!("invalid program path"))?);
        }
        Ok(bin)
    }

    /// Build `SpawnLinesOptions` mirroring this run's workspace, env, limits and task metadata.
    pub fn spawn_options(&self, stdin: Option<String>) -> SpawnLinesOptions {
        SpawnLinesOptions {
            cwd: self.cwd.clone(),
            env: self.env.clone(),
            stdin,
            cancel: self.cancel.clone(),
            timeout: self.timeout,
            stall: self.stall,
            answered: Default::default(),
            task: self.task.clone(),
        }
    }
}

/// Parse one line of JSONL as a JSON object. Non-JSON or non-object lines return `None`.
pub fn parse_json_object(line: &str) -> Option<Value> {
    match serde_json::from_str(line) {
        Ok(v @ Value::Object(_)) => Some(v),
        _ => None,
    }
}

/// Sends the run's count to `sink` when it differs from the one sent last.
pub fn report_usage(sink: &Option<UsageSink>, last: &mut Option<super::usage::AgentUsage>, now: Option<super::usage::AgentUsage>) {
    if let (Some(sink), Some(now)) = (sink, now) {
        if last.as_ref() != Some(&now) {
            *last = Some(now.clone());
            sink(now);
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct RunnerCommand {
    pub file: String,
    pub args: Vec<String>,
    pub stdin: Option<String>,
    pub files: BTreeMap<PathBuf, String>,
}

pub async fn write_files(files: &BTreeMap<PathBuf, String>) -> Result<()> {
    for (p, content) in files {
        let parent = p.parent().ok_or_else(|| anyhow::anyhow!("missing runner directory"))?;
        tokio::fs::create_dir_all(parent).await?;
        // The task directory has a private ACL on Windows. On Unix tempfile
        // creates the new inode with 0600 even if an older config was public.
        crate::util::write_file_atomic(p, content.as_bytes(), false)?;
    }
    Ok(())
}

/// What a run that paused on a question, or that the host stopped, reports. None when the CLI ended by itself.
/// `base` carries what the run has either way: its tokens, and its session where the CLI keeps one.
pub fn cut_short(texts: &[String], question: Option<&String>, question_posted: bool, outcome: &SpawnOutcome, base: &RunResult) -> Option<RunResult> {
    let base = base.clone();
    if let Some(q) = question {
        return Some(RunResult { ok: true, summary: tail_summary(texts), question: Some(q.clone()), question_posted, exit_code: outcome.code, ..base });
    }
    if outcome.timed_out {
        return Some(RunResult { ok: false, summary: tail_summary(texts), error: Some(if outcome.stalled { "stalled" } else { "timed out" }.into()), timed_out: true, stalled: outcome.stalled, exit_code: outcome.code, ..base });
    }
    if outcome.aborted {
        return Some(RunResult { ok: false, summary: tail_summary(texts), error: Some("cancelled".into()), aborted: true, exit_code: outcome.code, ..base });
    }
    None
}

/// The error of a CLI that ended without saying why: its exit code, then the end of what it wrote to stderr.
pub fn exit_error(cli: &str, outcome: &SpawnOutcome) -> String {
    format!("{cli} exited with code {}{}", outcome.code.map(|c| c.to_string()).unwrap_or("null".into()), stderr_tail(&outcome.stderr))
}

pub(super) fn stderr_tail(stderr: &str) -> String {
    let t = stderr.trim();
    if t.is_empty() {
        String::new()
    } else {
        format!(": {}", crate::util::js_slice_suffix(t, 800))
    }
}

/// Leave Scarlet's own variables out of the CLI. Codex adds its MCP server's variables back itself.
fn workspace_env(env: &HashMap<String, String>) -> HashMap<String, String> {
    env.iter().filter(|(k, _)| !k.to_ascii_uppercase().starts_with("SCARLET_")).map(|(k, v)| (k.clone(), v.clone())).collect()
}

/// Dispatch on `opts.agent`.
pub async fn run_agent(mut opts: RunOptions) -> RunResult {
    // A task may have been claimed just before the provider was switched off.
    if opts.agent == "opencode" && super::providers::opencode_disabled(&opts.env) {
        return RunResult::failed("OpenCode is off. Turn it on in Settings › Providers.");
    }
    let provider = super::providers::is_extra_provider(&opts.agent);
    // A provider's environment is read before Scarlet's own variables leave: a custom endpoint's address and key are
    // among them.
    let provider_env = provider.then(|| super::providers::run_env(&opts.agent, opts.model.as_deref(), &opts.env));
    // An OpenRouter key saved in Settings is for OpenRouter's runs alone.
    if !provider {
        opts.env = super::providers::cli_env(&opts.env);
    }
    // Scarlet's own variables stay out of every CLI, so its shell never holds the token.
    opts.env = workspace_env(&opts.env);
    let invalid_model = opts.model.as_deref().is_some_and(|m| !super::providers::valid_model_id(m));
    let invalid_option = [opts.effort.as_deref(), opts.service_tier.as_deref()].into_iter().flatten().any(|id|
        !id.starts_with(|c: char| c.is_ascii_alphanumeric()) || !id.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)));
    if invalid_model || invalid_option {
        return RunResult::failed("Invalid model or model option");
    }
    match opts.agent.as_str() {
        "claude" => super::runner_claude::run_claude(opts).await,
        "codex" => super::runner_codex::run_codex(opts).await,
        "gemini" => super::runner_gemini::run_gemini(opts).await,
        "opencode" => super::runner_opencode::run(opts).await,
        // Claude Code, pointed at the provider. It takes no effort or speed of Claude's.
        _ if provider => match provider_env.unwrap_or_else(|| Err(format!("no runner for agent \"{}\"", opts.agent))) {
            Ok(env) => {
                if opts.mcp.env.contains_key("SCARLET_IMAGE_GENERATION") {
                    let input = serde_json::json!({
                        "model": opts.model, "agent": opts.agent, "mcp": opts.mcp.env,
                        "url": env.get("ANTHROPIC_BASE_URL"), "token": env.get("ANTHROPIC_AUTH_TOKEN"),
                    });
                    return super::runner_opencode::run_engine_client(opts, "image-run", input, "image generation").await;
                }
                opts.env = workspace_env(&env);
                (opts.effort, opts.service_tier) = (None, None);
                super::runner_claude::run_claude(opts).await
            }
            Err(e) => RunResult::failed(e),
        },
        other => RunResult::failed(format!("no runner for agent \"{other}\"")),
    }
}

/// Stand-ins for the tests of the three runners: a CLI that prints what a real one would, and the options to run it.
#[cfg(test)]
pub(crate) mod testing {
    use super::*;
    use std::sync::Mutex;

    /// Sample Windows-style `McpSpec` used by command-building unit tests across all three runners.
    pub fn sample_mcp() -> McpSpec {
        let mut env = BTreeMap::new();
        env.insert("SCARLET_SERVER".to_string(), "http://localhost:4000".to_string());
        env.insert("SCARLET_TOKEN".to_string(), "a\"b".to_string());
        McpSpec {
            command: "C:\\Program Files\\nodejs\\node.exe".into(),
            args: vec!["C:\\scarlet\\packages\\mcp\\dist\\cli.js".into()],
            env,
            says_ready: false,
        }
    }

    /// A PATH for finding the CLI `name` in, and the program on it that Scarlet can start. On Windows a batch shim
    /// Scarlet can't see through to its program (a Scoop or Volta one) comes first on that PATH; elsewhere nothing can
    /// stand in a program's way, and the folder ahead of it is empty.
    pub fn shadowed_cli(dir: &std::path::Path, name: &str) -> (HashMap<String, String>, std::path::PathBuf) {
        let (shims, programs) = (dir.join("shims"), dir.join("programs"));
        std::fs::create_dir_all(&shims).unwrap();
        std::fs::create_dir_all(&programs).unwrap();
        let program = programs.join(if cfg!(windows) { format!("{name}.exe") } else { name.to_string() });
        if cfg!(windows) {
            std::fs::write(shims.join(format!("{name}.cmd")), format!("@echo off\r\n\"%~dp0..\\apps\\{name}\\current\\{name}.exe\" %*\r\n")).unwrap();
            // A real program, in case the lookup asks Windows whether it is one.
            let cmd = std::env::var("ComSpec").unwrap_or_else(|_| "C:\\Windows\\System32\\cmd.exe".into());
            std::fs::copy(cmd, &program).unwrap();
        } else {
            std::fs::write(&program, "#!/bin/sh\n").unwrap();
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let path = std::env::join_paths([&shims, &programs]).unwrap().to_string_lossy().into_owned();
        (HashMap::from([("PATH".to_string(), path)]), program)
    }

    /// A shell script that takes its prompt on stdin, prints `lines` and then runs `then` ("exit 1", "sleep 30").
    #[cfg(unix)]
    pub fn fake_cli(dir: &std::path::Path, lines: &[&str], then: &str) -> String {
        use std::os::unix::fs::PermissionsExt;
        let script = dir.join("fake-cli");
        std::fs::write(&script, format!("#!/bin/sh\ncat > /dev/null\ncat <<'SCARLET_LINES'\n{}\nSCARLET_LINES\n{then}\n", lines.join("\n"))).unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        script.to_string_lossy().into_owned()
    }

    /// Options for one run in `cwd`, and the events the run reports.
    pub fn options(agent: &str, cwd: &std::path::Path, bin: Option<String>) -> (RunOptions, Arc<Mutex<Vec<RunnerEvent>>>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        let seen = events.clone();
        let mcp = McpSpec {
            command: "scarlet-engine".into(),
            args: vec!["mcp".into()],
            env: BTreeMap::from([("SCARLET_SERVER".to_string(), "http://127.0.0.1:4000".to_string()), ("SCARLET_TOKEN".to_string(), "sct_test".to_string())]),
            says_ready: false,
        };
        let mut env = crate::util::env_map();
        if agent == "gemini" {
            // Away from the real home, whose saved Google sign-in a Gemini run would copy.
            env.insert("HOME".into(), cwd.join("home").to_string_lossy().into_owned());
        }
        let opts = RunOptions {
            agent: agent.into(),
            model: None,
            effort: None,
            service_tier: None,
            system_prompt: "SYSTEM".into(),
            instruction: "Cut the pauses".into(),
            prompt_jpeg: None,
            resume_session: None,
            extended_cache_ttl: false,
            cwd: cwd.to_path_buf(),
            mcp,
            on_event: Arc::new(move |ev| seen.lock().unwrap().push(ev)),
            on_usage: None,
            on_quota: None,
            cancel: CancellationToken::new(),
            timeout: None,
            stall: None,
            bin,
            env,
            task: None,
            plan: false,
            helper_tools: Vec::new(),
            // The engine always gives these words; a host writes none of its own.
            refused_tool: Some("Scarlet refused {tool}. Carry on.".into()),
            workspace: None,
            prompt_without_shell: None,
        };
        (opts, events)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_usage_only_when_the_count_changes() {
        use super::super::usage::AgentUsage;
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink: Option<UsageSink> = Some({ let seen = seen.clone(); Arc::new(move |u: AgentUsage| seen.lock().unwrap().push(u.output_tokens)) });
        let mut last = None;
        let at = |n| Some(AgentUsage { output_tokens: n, ..Default::default() });
        for now in [None, at(5), at(5), at(9), None, at(9)] {
            report_usage(&sink, &mut last, now);
        }
        assert_eq!(*seen.lock().unwrap(), vec![5, 9]);
    }

    #[tokio::test]
    async fn refuses_a_model_or_option_that_could_pass_for_a_cli_flag() {
        let dir = tempfile::tempdir().unwrap();
        let run = |agent: &str, model: Option<&str>, effort: Option<&str>, tier: Option<&str>| {
            let (mut opts, _) = testing::options(agent, dir.path(), None);
            (opts.model, opts.effort, opts.service_tier) = (model.map(String::from), effort.map(String::from), tier.map(String::from));
            // No CLI can be found, so a run that gets past the check ends there.
            opts.env = HashMap::from([("PATH".to_string(), dir.path().to_string_lossy().into_owned())]);
            run_agent(opts)
        };
        for model in ["--settings={}", "-m", "", "opus 4", "opus;rm", "$(id)", "opus\n--bare"] {
            let result = run("claude", Some(model), None, None).await;
            assert_eq!((result.ok, result.error.as_deref()), (false, Some("Invalid model or model option")), "model {model:?}");
        }
        for option in ["--max", "hi gh", "", "x/y", "a:b"] {
            assert_eq!(run("codex", None, Some(option), None).await.error.as_deref(), Some("Invalid model or model option"), "effort {option:?}");
            assert_eq!(run("codex", None, None, Some(option)).await.error.as_deref(), Some("Invalid model or model option"), "tier {option:?}");
        }
        // Real ids pass the check and reach the runner, which then finds no CLI.
        for (agent, model) in [("claude", "claude-opus-4-1[1m]"), ("codex", "gpt-5.5"), ("gemini", "models/gemini-2.5-pro"), ("claude", "us.anthropic.claude-sonnet-4@20250514")] {
            let result = run(agent, Some(model), Some("xhigh"), Some("fast")).await;
            let bin = crate::host::detect::cli_binary(agent);
            assert_eq!(result.error, Some(format!("{bin} CLI not found on PATH")), "{model}");
        }
        let unknown = run("cursor", None, None, None).await;
        assert_eq!((unknown.ok, unknown.error.as_deref()), (false, Some("no runner for agent \"cursor\"")));
    }

    #[tokio::test]
    async fn a_claimed_opencode_task_cannot_start_after_switching_off() {
        let dir = tempfile::tempdir().unwrap();
        let (mut opts, _) = testing::options("opencode", dir.path(), None);
        opts.env.insert("SCARLET_OPENCODE_DISABLED".into(), "1".into());
        assert_eq!(run_agent(opts).await.error.as_deref(), Some("OpenCode is off. Turn it on in Settings › Providers."));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_provider_run_is_claude_code_pointed_at_the_provider() {
        let dir = tempfile::tempdir().unwrap();
        let out = dir.path().join("seen");
        // A Claude Code that notes its arguments and environment, then says nothing.
        let then = format!("printf '%s\\n' \"$@\" > '{0}.args'; env > '{0}.env'", out.display());
        let bin = testing::fake_cli(dir.path(), &[], &then);
        let run = |agent: &str, model: Option<&str>, env: &[(&str, &str)]| {
            let (mut opts, _) = testing::options(agent, dir.path(), Some(bin.clone()));
            opts.model = model.map(String::from);
            (opts.effort, opts.service_tier) = (Some("high".into()), Some("fast".into()));
            opts.env = env.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
            run_agent(opts)
        };
        let read = |ext: &str| std::fs::read_to_string(format!("{}.{ext}", out.display())).unwrap_or_default();
        let base = [("PATH", "/usr/bin:/bin"), ("OLLAMA_HOST", "127.0.0.1:11500"), ("CLAUDE_CODE_OAUTH_TOKEN", "oauth"), ("OPENROUTER_API_KEY", "sk-or-v1-secret"), ("SCARLET_OPENROUTER_KEY_SAVED", "1")];

        run("ollama", Some("qwen3:30b"), &base).await;
        let (args, env) = (read("args"), read("env"));
        for line in ["ANTHROPIC_BASE_URL=http://127.0.0.1:11500", "ANTHROPIC_AUTH_TOKEN=ollama", "ANTHROPIC_API_KEY=", "ANTHROPIC_MODEL=qwen3:30b", "CLAUDE_CODE_SUBAGENT_MODEL=qwen3:30b", "CLAUDE_CODE_ATTRIBUTION_HEADER=0"] {
            assert!(env.lines().any(|l| l == line), "{line} missing from\n{env}");
        }
        assert!(!env.contains("CLAUDE_CODE_OAUTH_TOKEN") && !env.contains("sk-or-v1-secret"), "{env}");
        // The model, and no effort or speed of Claude's. `--settings` keeps the run on Ollama over the editor's own
        // Claude Code settings.
        assert!(args.contains("--model\nqwen3:30b\n") && !args.contains("--effort") && !args.contains("--bare"), "{args}");
        let settings: Value = serde_json::from_str(args.lines().skip_while(|l| *l != "--settings").nth(1).unwrap()).unwrap();
        assert_eq!(settings["env"]["ANTHROPIC_BASE_URL"], "http://127.0.0.1:11500");
        assert_eq!(settings["env"]["ANTHROPIC_DEFAULT_HAIKU_MODEL"], "qwen3:30b");
        assert!(settings.get("fastMode").is_none() && settings["env"].get("ANTHROPIC_AUTH_TOKEN").is_none());

        // OpenRouter's key goes in the environment as the token, never on the command line.
        run("openrouter", Some("openai/gpt-5"), &base).await;
        let (args, env) = (read("args"), read("env"));
        assert!(env.lines().any(|l| l == "ANTHROPIC_AUTH_TOKEN=sk-or-v1-secret") && env.lines().any(|l| l == "ANTHROPIC_BASE_URL=https://openrouter.ai/api"), "{env}");
        assert!(!args.contains("sk-or-v1-secret"), "{args}");

        // A custom endpoint's address and key are Scarlet's own variables, read before those leave the environment: the
        // key reaches Claude Code only as the token, and neither is left under its own name.
        let custom = [("PATH", "/usr/bin:/bin"), ("SCARLET_CUSTOM_URL", "http://127.0.0.1:10100"), ("SCARLET_CUSTOM_API_KEY", "sk-gw-secret")];
        run("custom", Some("claude-sonnet-4-5"), &custom).await;
        let (args, env) = (read("args"), read("env"));
        assert!(env.lines().any(|l| l == "ANTHROPIC_AUTH_TOKEN=sk-gw-secret") && env.lines().any(|l| l == "ANTHROPIC_BASE_URL=http://127.0.0.1:10100"), "{env}");
        assert!(!env.contains("SCARLET_CUSTOM") && !args.contains("sk-gw-secret"), "{env}\n{args}");
        assert_eq!(run("custom", Some("m"), &[("PATH", "/bin")]).await.error.as_deref(), Some(super::super::providers::NO_CUSTOM_URL));

        // Claude's own runs get none of it, nor a key saved for OpenRouter or a custom endpoint.
        run("claude", Some("opus"), &[&base[..], &custom[1..]].concat()).await;
        let (args, env) = (read("args"), read("env"));
        assert!(!env.contains("ANTHROPIC_BASE_URL") && !env.contains("sk-or-v1-secret") && env.contains("CLAUDE_CODE_OAUTH_TOKEN=oauth"), "{env}");
        assert!(!env.contains("sk-gw-secret"), "{env}");
        let settings: Value = serde_json::from_str(args.lines().skip_while(|l| *l != "--settings").nth(1).unwrap()).unwrap();
        assert!(settings.get("env").is_none(), "{settings}");

        // Without a key or a model nothing starts.
        std::fs::remove_file(format!("{}.args", out.display())).unwrap();
        assert_eq!(run("openrouter", Some("openai/gpt-5"), &[("PATH", "/bin")]).await.error.as_deref(), Some(super::super::providers::NO_OPENROUTER_KEY));
        assert_eq!(run("lmstudio", None, &[("PATH", "/bin")]).await.error.as_deref(), Some("Choose a model for LM Studio first."));
        assert!(read("args").is_empty());
    }

    #[tokio::test]
    async fn writes_runner_files_into_new_folders_for_the_owner_alone() {
        let dir = tempfile::tempdir().unwrap();
        let nested = dir.path().join("task").join(".scarlet").join("mcp.json");
        let beside = dir.path().join("task").join("AGENTS.md");
        // An older version left a config anyone could read.
        std::fs::create_dir_all(beside.parent().unwrap()).unwrap();
        std::fs::write(&beside, "old").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&beside, std::fs::Permissions::from_mode(0o644)).unwrap();
        }
        write_files(&BTreeMap::from([(nested.clone(), "{\"token\":\"sct\"}".to_string()), (beside.clone(), "SYSTEM".to_string())])).await.unwrap();
        assert_eq!(std::fs::read_to_string(&nested).unwrap(), "{\"token\":\"sct\"}");
        assert_eq!(std::fs::read_to_string(&beside).unwrap(), "SYSTEM");
        #[cfg(unix)]
        for file in [&nested, &beside] {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(file).unwrap().permissions().mode() & 0o777, 0o600, "{}", file.display());
        }
        // Nothing is left beside them from the write.
        let mut names: Vec<_> = std::fs::read_dir(dir.path().join("task")).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        names.sort();
        assert_eq!(names, [".scarlet", "AGENTS.md"]);
        // A path with no folder to write into is refused, and a folder that is a file fails.
        assert!(write_files(&BTreeMap::from([(PathBuf::new(), String::new())])).await.is_err());
        assert!(write_files(&BTreeMap::from([(beside.join("under-a-file.json"), String::new())])).await.is_err());
    }
}
