//! One-click sign-in for the agent CLIs with the user's own subscription:
//! runs `claude auth login --claudeai` (Claude Pro/Max), `codex login`
//! (ChatGPT plan), or `agy acp --login` (Google AI / Gemini) headless.
//! Claude and Codex open the system browser themselves and print a fallback URL;
//! `agy acp --login` prints a Google sign-in URL (which Scarlet opens in the
//! browser) and accepts the authorization code on stdin. Progress is emitted on
//! `agent-login://status`; on success the agent list is re-detected.

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tauri_plugin_opener::OpenerExt;
use tokio::io::{AsyncRead, AsyncWriteExt};
use tokio::process::ChildStdin;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

use super::detect::{api_key_vars, strip_vars, SUBSCRIPTION};
use super::types::AgentAvailability;
use super::spawn::command::{build_command, runner_spec};
use super::spawn::resolve_cli;
use super::manager::HostManager;
use crate::util::{child_env, kill_tree, lossy_lines};

/// How long a sign-in may wait for the browser round-trip.
pub const LOGIN_TIMEOUT: Duration = Duration::from_secs(10 * 60);

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LoginStatus {
    pub agent: String,
    /// "waiting" | "done" | "failed" | "cancelled"
    pub state: String,
    /// Sign-in page, in case the browser didn't open on its own.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// The CLI accepts a pasted authorization code (Claude's manual fallback and Gemini's OAuth code).
    pub accepts_code: bool,
    /// Why it failed, or, while it waits, what the CLI answered to a pasted code it can't use.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    /// Only this fixed category may accompany the selected provider in a usage report.
    #[serde(skip_serializing_if = "Option::is_none")]
    failure_reason: Option<LoginFailure>,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum LoginFailure {
    Timeout,
    Unconfirmed,
    ProcessExit,
    Network,
    CallbackInUse,
    AccessDenied,
    MissingGitBash,
    Incompatible,
}

fn exit_reason(message: &str) -> LoginFailure {
    let detail = message.to_ascii_lowercase();
    let mentions = |examples: &[&str]| examples.iter().any(|text| detail.contains(text));
    if mentions(&["eaddrinuse", "address already in use", "os error 10048", "only one usage of each socket address"]) {
        LoginFailure::CallbackInUse
    } else if mentions(&["requires git-bash", "could not find git-bash", "requires git bash"]) {
        LoginFailure::MissingGitBash
    } else if mentions(&["access is denied", "permission denied", "os error 5)", "eacces", "eperm"]) {
        LoginFailure::AccessDenied
    } else if mentions(&["unknown option", "unexpected argument", "unrecognized subcommand", "unknown flag"]) {
        LoginFailure::Incompatible
    } else if super::runner_gemini::is_network_error(&detail) {
        LoginFailure::Network
    } else {
        LoginFailure::ProcessExit
    }
}

impl LoginStatus {
    /// The login process can exit cleanly without completing the browser exchange.
    /// Either a pasted code or an automatic callback can establish the subscription.
    fn verify(&mut self, agents: &[AgentAvailability]) {
        if self.state != "done" { return; }
        let provider = match self.agent.as_str() {
            "claude" => "Claude",
            "codex" => "ChatGPT",
            "gemini" => "Google",
            _ => return,
        };
        // Older Claude and Codex versions can confirm sign-in without naming the plan.
        // A key discovered again after the browser closes never proves that sign-in.
        if !agents.iter().any(|a| {
            a.id == self.agent && a.installed && a.logged_in == Some(true)
                && (a.auth.as_deref() == Some(SUBSCRIPTION) || (a.auth.is_none() && self.agent != "gemini"))
        }) {
            self.state = "failed".into();
            self.failure_reason = Some(LoginFailure::Unconfirmed);
            self.message = Some(format!("Couldn’t confirm your {provider} sign-in. Please try again."));
        }
    }
}

/// CLI binary and arguments that start a subscription sign-in.
pub fn login_command(agent: &str) -> Option<(&'static str, &'static [&'static str])> {
    match agent {
        "claude" => Some(("claude", &["auth", "login", "--claudeai"])),
        "codex" => Some(("codex", &["login"])),
        "gemini" => Some(("agy", &["acp", "--login", "--disable-telemetry"])),
        _ => None,
    }
}

/// First http(s) URL in a line of CLI output.
pub fn extract_url(line: &str) -> Option<String> {
    static RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r#"https?://[^\s"'<>]+"#).unwrap());
    RE.find(line).map(|m| m.as_str().trim_end_matches(['.', ')', ',']).to_string())
}

/// The local callback server Codex announces is not the sign-in page.
fn is_sign_in_url(url: &str) -> bool {
    !(url.starts_with("http://localhost") || url.starts_with("http://127.0.0.1"))
}

struct Session {
    stdin: Option<Arc<Mutex<ChildStdin>>>,
    cancel: CancellationToken,
    status: LoginStatus,
    /// A code was pasted, so what the CLI says next answers it.
    code_sent: bool,
    /// What Claude printed on its error output, since the last code if one was pasted.
    errors: Arc<StdMutex<Vec<String>>>,
}

impl Session {
    /// Claude keeps waiting after a code it can't use (one copied without its second half, say) and says so only on
    /// its error output. Dropped, the row spins on as if nothing was pasted.
    fn answer_code(&mut self, attempt: &CancellationToken) -> bool {
        if &self.cancel != attempt || attempt.is_cancelled() || self.status.state != "waiting" || !self.code_sent {
            return false;
        }
        self.status.message = Some(self.errors.lock().unwrap().join("\n"));
        true
    }

    fn report(&mut self, attempt: &CancellationToken, mut status: LoginStatus) -> bool {
        if &self.cancel != attempt || self.status.state != "waiting" {
            return false;
        }
        if attempt.is_cancelled() {
            if status.state == "waiting" { return false; }
            status.state = "cancelled".into();
            status.url = None;
            status.message = None;
            status.failure_reason = None;
        }
        if status.state != "waiting" {
            self.stdin = None;
        }
        self.status = status;
        true
    }
}

pub struct LoginManager {
    app: AppHandle,
    home: PathBuf,
    host: Arc<HostManager>,
    sessions: StdMutex<HashMap<String, Session>>,
}

impl LoginManager {
    pub fn new(app: AppHandle, home: PathBuf, host: Arc<HostManager>) -> Self {
        LoginManager { app, home, host, sessions: StdMutex::new(HashMap::new()) }
    }

    fn report(&self, attempt: &CancellationToken, status: LoginStatus) {
        let mut sessions = self.sessions.lock().unwrap();
        if let Some(session) = sessions.get_mut(&status.agent) {
            if session.report(attempt, status) {
                crate::util::note_emit("agent-login://status", self.app.emit("agent-login://status", &session.status));
            }
        }
    }

    fn answer_code(&self, attempt: &CancellationToken, agent: &str) {
        if let Some(session) = self.sessions.lock().unwrap().get_mut(agent) {
            if session.answer_code(attempt) {
                log::warn!("{agent} sign-in: the pasted code was not accepted");
                crate::util::note_emit("agent-login://status", self.app.emit("agent-login://status", &session.status));
            }
        }
    }

    pub fn status(&self, agent: &str) -> Option<LoginStatus> {
        self.sessions.lock().unwrap().get(agent).map(|s| s.status.clone())
    }

    /// Start (or restart) the sign-in for `agent`. Returns once the CLI is running.
    pub async fn start(self: &Arc<Self>, agent: &str) -> Result<LoginStatus> {
        let (name, args) = login_command(agent).ok_or_else(|| anyhow!("{agent} has no one-click sign-in"))?;
        self.cancel(agent).await;

        // An API key in the environment would make the CLI skip the subscription flow.
        let env = strip_vars(&child_env(&self.home), api_key_vars(agent));
        let bin = resolve_cli(name, &env).with_context(|| format!("install the {name} CLI first"))?;
        let args: Vec<String> = args.iter().map(|s| s.to_string()).collect();
        let spec = runner_spec(&bin, &args, &env)?;
        let mut cmd = build_command(&spec, Some(&self.home), &env);
        cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
        let mut child = cmd.spawn().with_context(|| format!("start {name} sign-in"))?;
        let pid = child.id().ok_or_else(|| anyhow!("no pid"))?;
        let stdin = child.stdin.take().map(|pipe| Arc::new(Mutex::new(pipe)));
        let cancel = CancellationToken::new();

        // Claude prints the sign-in address on one stream and what went wrong on the other.
        let errors: Arc<StdMutex<Vec<String>>> = Arc::new(StdMutex::new(Vec::new()));

        let accepts_code = matches!(agent, "claude" | "gemini");
        let waiting = LoginStatus { agent: agent.to_string(), state: "waiting".into(), url: None, accepts_code, message: None, failure_reason: None };
        {
            let mut sessions = self.sessions.lock().unwrap();
            let session = Session { stdin, cancel: cancel.clone(), status: waiting.clone(), code_sent: false, errors: errors.clone() };
            if let Some(previous) = sessions.insert(agent.to_string(), session) {
                previous.cancel.cancel();
            }
            crate::util::note_emit("agent-login://status", self.app.emit("agent-login://status", &waiting));
        }
        log::info!("{agent} sign-in started (pid {pid})");

        let tail: Arc<StdMutex<Vec<String>>> = Arc::new(StdMutex::new(Vec::new()));
        let url_seen = Arc::new(std::sync::OnceLock::new());
        let readers: Vec<_> = [child.stdout.take().map(|s| (false, Box::new(s) as Box<dyn AsyncRead + Unpin + Send>)), child.stderr.take().map(|s| (true, Box::new(s) as _))]
            .into_iter()
            .flatten()
            .map(|(is_error, r)| {
                let me = self.clone();
                let attempt = cancel.clone();
                let tail = if is_error && agent == "claude" { errors.clone() } else { tail.clone() };
                let url_seen = url_seen.clone();
                let agent = agent.to_string();
                tokio::spawn(async move {
                    let mut lines = lossy_lines(r);
                    while let Ok(Some(line)) = lines.next_line().await {
                        let line = line.trim().to_string();
                        if line.is_empty() {
                            continue;
                        }
                        {
                            let mut t = tail.lock().unwrap();
                            t.push(line.clone());
                            if t.len() > 8 {
                                t.remove(0);
                            }
                        }
                        if is_error && agent == "claude" {
                            me.answer_code(&attempt, &agent);
                        }
                        if let Some(url) = extract_url(&line).filter(|u| is_sign_in_url(u)) {
                            if url_seen.set(url.clone()).is_ok() {
                                if agent == "gemini" && url.starts_with("https://") && me.app.opener().open_url(&url, None::<&str>).is_err() {
                                    log::warn!("{agent} sign-in: could not open the sign-in page in the browser");
                                }
                                me.report(&attempt, LoginStatus { agent: agent.clone(), state: "waiting".into(), url: Some(url), accepts_code, message: None, failure_reason: None });
                            }
                        }
                    }
                })
            })
            .collect();

        let me = self.clone();
        let agent_s = agent.to_string();
        tauri::async_runtime::spawn(async move {
            let outcome = tokio::select! {
                r = child.wait() => Some(r.ok().and_then(|s| s.code())),
                _ = tokio::time::sleep(LOGIN_TIMEOUT) => None,
                _ = cancel.cancelled() => Some(None),
            };
            let cancelled = cancel.is_cancelled();
            if (outcome.is_none() || cancelled) && child.id().is_some() {
                kill_tree(pid).await;
            }
            for mut reader in readers {
                if tokio::time::timeout(Duration::from_secs(2), &mut reader).await.is_err() {
                    reader.abort();
                }
            }
            let url = url_seen.get().cloned();
            let mut st = match outcome {
                _ if cancelled => LoginStatus { agent: agent_s.clone(), state: "cancelled".into(), url, accepts_code, message: None, failure_reason: None },
                None => LoginStatus { agent: agent_s.clone(), state: "failed".into(), url, accepts_code, failure_reason: Some(LoginFailure::Timeout), message: Some("Sign-in timed out. Try again.".into()) },
                Some(Some(0)) => LoginStatus { agent: agent_s.clone(), state: "done".into(), url: None, accepts_code, message: None, failure_reason: None },
                Some(code) => {
                    let mut detail = errors.lock().unwrap().join("\n");
                    if detail.is_empty() {
                        detail = tail.lock().unwrap().join("\n");
                    }
                    let message = if detail.is_empty() { format!("sign-in exited with code {code:?}") } else { detail };
                    LoginStatus { agent: agent_s.clone(), state: "failed".into(), url, accepts_code, failure_reason: Some(exit_reason(&message)), message: Some(message) }
                }
            };
            if st.state != "cancelled" {
                // Publish the refreshed account to the engine and window before reporting success.
                me.host.refresh_and_check(|fresh| st.verify(fresh)).await;
            }
            // Only how it ended: the CLI output can include a sign-in address.
            match outcome {
                _ if cancelled => log::info!("{agent_s} sign-in cancelled"),
                None => log::warn!("{agent_s} sign-in timed out after {}", crate::util::human_duration(LOGIN_TIMEOUT)),
                Some(Some(0)) if st.state == "done" => log::info!("{agent_s} sign-in done"),
                Some(Some(0)) => log::warn!("{agent_s} sign-in could not be confirmed"),
                Some(code) => log::warn!("{agent_s} sign-in failed (exit code {code:?})"),
            }
            me.report(&cancel, st);
        });
        Ok(waiting)
    }

    /// Paste the authorization code shown by the browser for Google or Claude.
    pub async fn submit_code(&self, agent: &str, code: &str) -> Result<()> {
        let stdin = {
            let mut sessions = self.sessions.lock().unwrap();
            let session = sessions.get_mut(agent).filter(|s| s.stdin.is_some()).ok_or_else(|| anyhow!("no {agent} sign-in in progress"))?;
            session.code_sent = true;
            session.errors.lock().unwrap().clear();
            // This code has no answer yet: the last one's goes, so the same answer again reads as a new one.
            if session.status.message.take().is_some() {
                crate::util::note_emit("agent-login://status", self.app.emit("agent-login://status", &session.status));
            }
            session.stdin.clone().expect("checked above")
        };
        let mut pipe = stdin.lock().await;
        pipe.write_all(format!("{}\n", code.trim()).as_bytes()).await?;
        pipe.flush().await?;
        Ok(())
    }

    pub async fn cancel(&self, agent: &str) {
        let mut sessions = self.sessions.lock().unwrap();
        if let Some(session) = sessions.get_mut(agent).filter(|s| s.status.state == "waiting") {
            session.cancel.cancel();
            session.stdin = None;
        }
    }

    pub fn cancel_all(&self) {
        for (_, s) in self.sessions.lock().unwrap().drain() {
            s.cancel.cancel();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn google_requires_a_confirmed_subscription_even_after_a_clean_exit() {
        let done = LoginStatus { agent: "gemini".into(), state: "done".into(), url: None, accepts_code: true, message: None, failure_reason: None };
        let confirmed = AgentAvailability {
            id: "gemini".into(), installed: true, logged_in: Some(true), auth: Some(SUBSCRIPTION.into()), ..Default::default()
        };
        for agents in [
            vec![],
            vec![AgentAvailability { id: "claude".into(), ..confirmed.clone() }],
            vec![AgentAvailability { logged_in: None, ..confirmed.clone() }],
            vec![AgentAvailability { logged_in: Some(false), ..confirmed.clone() }],
            vec![AgentAvailability { auth: Some("api_key".into()), ..confirmed.clone() }],
        ] {
            let mut status = done.clone();
            status.verify(&agents);
            assert_eq!(status.state, "failed");
            assert_eq!(status.failure_reason, Some(LoginFailure::Unconfirmed));
            assert!(status.message.unwrap().contains("try again"));
        }
        // Automatic sign-in and the code flow have the same proof. A failed or cancelled
        // attempt stays that way even if the computer still has an earlier subscription.
        for state in ["done", "failed", "cancelled"] {
            let mut status = LoginStatus { state: state.into(), ..done.clone() };
            status.verify(std::slice::from_ref(&confirmed));
            assert_eq!(status.state, state);
        }
    }

    #[test]
    fn a_key_cannot_confirm_browser_sign_in_for_claude_or_chatgpt() {
        for (id, provider) in [("claude", "Claude"), ("codex", "ChatGPT")] {
            let done = LoginStatus { agent: id.into(), state: "done".into(), url: None, accepts_code: false, message: None, failure_reason: None };
            let account = AgentAvailability {
                id: id.into(), installed: true, logged_in: Some(true), auth: Some(super::super::detect::API_KEY.into()), ..Default::default()
            };
            for reports in [vec![], vec![account.clone()], vec![AgentAvailability { logged_in: Some(false), auth: None, ..account.clone() }]] {
                let mut status = done.clone();
                status.verify(&reports);
                assert_eq!(status.state, "failed");
                assert!(status.message.unwrap().contains(provider));
            }
            for auth in [Some(SUBSCRIPTION.into()), None] {
                let mut status = done.clone();
                status.verify(&[AgentAvailability { auth, ..account.clone() }]);
                assert_eq!(status.state, "done");
            }
        }
    }

    #[test]
    fn a_restarted_sign_in_ignores_the_old_address_and_result() {
        let old = CancellationToken::new();
        let current = CancellationToken::new();
        let status = |state: &str, url: Option<&str>| LoginStatus {
            agent: "codex".into(), state: state.into(), url: url.map(String::from), accepts_code: false, message: None, failure_reason: None,
        };
        let waiting = status("waiting", None);
        let mut session = Session { cancel: current.clone(), stdin: None, status: waiting.clone(), code_sent: false, errors: Default::default() };
        for stale in [status("waiting", Some("https://example.com/old")), status("cancelled", None), status("done", None)] {
            assert!(!session.report(&old, stale));
            assert_eq!(session.status, waiting);
        }
        assert!(session.report(&current, status("waiting", Some("https://example.com/new"))));
        let done = status("done", None);
        assert!(session.report(&current, done.clone()));
        assert!(!session.report(&current, status("waiting", Some("https://example.com/late"))));
        assert_eq!(session.status, done);

        // The user can cancel after the CLI exits, while the agent list is still refreshing.
        let mut session = Session { cancel: current.clone(), stdin: None, status: waiting, code_sent: false, errors: Default::default() };
        current.cancel();
        assert!(!session.report(&current, status("waiting", Some("https://example.com/late"))));
        assert!(session.report(&current, done));
        assert_eq!(session.status, status("cancelled", None));
    }

    #[test]
    fn what_claude_says_about_a_pasted_code_shows_while_the_sign_in_waits() {
        let current = CancellationToken::new();
        let waiting = LoginStatus { agent: "claude".into(), state: "waiting".into(), url: Some("https://claude.com/x".into()), accepts_code: true, message: None, failure_reason: None };
        let mut session = Session { cancel: current.clone(), stdin: None, status: waiting.clone(), code_sent: false, errors: Default::default() };
        let says = |session: &mut Session, attempt: &CancellationToken, line: &str| {
            session.errors.lock().unwrap().push(line.into());
            session.answer_code(attempt)
        };
        // Before a code is pasted, a line there is only a notice.
        assert!(!says(&mut session, &current, "A new version is available."));
        assert_eq!(session.status, waiting);
        session.code_sent = true;
        session.errors.lock().unwrap().clear();
        assert!(!session.answer_code(&CancellationToken::new()));
        assert!(says(&mut session, &current, "That doesn't look like the full code."));
        // It still waits, at the same address, for the whole code.
        assert_eq!(session.status, LoginStatus { message: Some("That doesn't look like the full code.".into()), ..waiting.clone() });
        assert!(session.report(&current, LoginStatus { state: "done".into(), url: None, ..waiting }));
        assert!(!says(&mut session, &current, "Too late."));
        assert_eq!(session.status.message, None);
    }

    #[test]
    fn picks_the_sign_in_url_from_cli_output() {
        let claude = "If the browser didn't open, visit: https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c&state=x";
        assert_eq!(extract_url(claude).as_deref(), Some("https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c&state=x"));
        let codex_server = "Starting local login server on http://localhost:1455.";
        assert!(extract_url(codex_server).filter(|u| is_sign_in_url(u)).is_none());
        let codex = "https://auth.openai.com/oauth/authorize?response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback";
        assert_eq!(extract_url(codex).filter(|u| is_sign_in_url(u)).as_deref(), Some(codex));
        assert!(extract_url("Paste code here if prompted >").is_none());
    }

    #[test]
    fn takes_the_address_out_of_the_punctuation_around_it() {
        assert_eq!(extract_url("Open (https://example.com/a).").as_deref(), Some("https://example.com/a"));
        assert_eq!(extract_url("see <https://example.com/x>, then paste").as_deref(), Some("https://example.com/x"));
        assert_eq!(extract_url("url=\"https://example.com/q?a=1\" next").as_deref(), Some("https://example.com/q?a=1"));
        // The first address on a line is the one shown.
        assert_eq!(extract_url("http://one.example/ or https://two.example/").as_deref(), Some("http://one.example/"));
        assert!(extract_url("ftp://example.com and example.com").is_none());
        // Codex's own callback server, by either name, is never offered as the sign-in page.
        assert!(!is_sign_in_url("http://127.0.0.1:1455/auth/callback") && !is_sign_in_url("http://localhost:1455"));
        assert!(is_sign_in_url("https://localhost.example.com/login"));
    }

    #[test]
    fn a_login_failure_category_never_carries_the_providers_words() {
        for (message, reason) in [
            ("Could not bind callback (os error 10048)", "callback_in_use"),
            ("Claude Code on Windows requires git-bash", "missing_git_bash"),
            ("Access is denied. (os error 5)", "access_denied"),
            ("unknown option --sample", "incompatible"),
            ("connection reset", "network"),
            ("secret account details", "process_exit"),
        ] {
            let detail = format!("{message} https://example.com/?code=private");
            assert_eq!(serde_json::to_value(exit_reason(&detail)).unwrap(), reason);
        }
    }

    #[test]
    fn a_status_goes_to_the_window_without_fields_it_has_no_value_for() {
        let waiting = LoginStatus { agent: "claude".into(), state: "waiting".into(), url: None, accepts_code: true, message: None, failure_reason: None };
        assert_eq!(serde_json::to_value(&waiting).unwrap(), serde_json::json!({ "agent": "claude", "state": "waiting", "acceptsCode": true }));
        let failed = LoginStatus { url: Some("https://claude.com/x".into()), state: "failed".into(), failure_reason: Some(LoginFailure::Timeout), message: Some("Sign-in timed out. Try again.".into()), ..waiting };
        let sent = serde_json::to_value(&failed).unwrap();
        assert_eq!(sent["failureReason"], "timeout");
        assert_eq!((&sent["url"], &sent["message"]), (&serde_json::json!("https://claude.com/x"), &serde_json::json!("Sign-in timed out. Try again.")));
    }

    #[test]
    fn claude_codex_and_gemini_have_one_click_sign_in() {
        assert_eq!(login_command("claude").unwrap().1, &["auth", "login", "--claudeai"]);
        assert_eq!(login_command("codex").unwrap(), ("codex", &["login"][..]));
        assert_eq!(login_command("gemini").unwrap(), ("agy", &["acp", "--login", "--disable-telemetry"][..]));
        assert!(login_command("other").is_none());
    }
}
