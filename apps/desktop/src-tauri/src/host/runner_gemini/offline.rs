//! Startup offline/network detection and brief reconnection waits for Gemini (`agy acp`).
//!
//! When the computer is briefly offline (for example switching Wi-Fi or waking from sleep) right as
//! `agy` tries to validate or refresh its Google OAuth token, `agy` logs the DNS/network failure in
//! `<gemini_dir>/antigravity-cli/log/` and replies to `session/new` with `-32000: Authentication required`.
//! Inspecting those fresh log files and probing DNS lets Scarlet tell an offline drop apart from a
//! genuine sign-out, wait briefly for the connection to return, and report a plain message if it does not.

use std::collections::HashMap;
use std::fs::File;
use std::future::Future;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio_util::sync::CancellationToken;

/// Total time budget to wait for internet recovery when Gemini fails at startup while offline.
pub(super) const OFFLINE_RETRY_BUDGET: Duration = Duration::from_secs(20);
/// How often to check whether connectivity has returned while waiting.
pub(super) const OFFLINE_POLL_INTERVAL: Duration = Duration::from_millis(1500);
/// Short settle pause after DNS comes back so routing and TLS are ready before relaunching `agy`.
pub(super) const OFFLINE_SETTLE_DELAY: Duration = Duration::from_millis(500);
/// Timeout for a single DNS probe.
const CONNECTIVITY_PROBE_TIMEOUT: Duration = Duration::from_secs(2);
/// Maximum retries after the first startup failure (3 total startup attempts within the budget).
pub(super) const MAX_STARTUP_OFFLINE_RETRIES: u32 = 2;
/// How long `agy` may take to open a session. The slowest start seen took a little over 15 s. One that hangs, on the
/// keychain or the network, keeps every other Gemini run waiting for its turn.
pub(super) const START_LIMIT: Duration = Duration::from_secs(90);
/// Google's OAuth token endpoint host that `agy` contacts when refreshing credentials.
const GEMINI_AUTH_HOST: &str = "oauth2.googleapis.com:443";
/// Maximum trailing bytes to inspect per `agy` log file.
const MAX_LOG_READ_BYTES: u64 = 64 * 1024;
/// Maximum number of fresh `agy` log files to inspect per failed startup attempt.
const MAX_LOG_FILES: usize = 3;

pub(super) const GEMINI_OFFLINE_ERROR: &str =
    "Couldn’t reach Gemini: check your internet connection, then try again.";
pub(super) const GEMINI_NOT_SIGNED_IN_ERROR: &str =
    "Not signed in to Gemini. Sign in to Gemini in Settings, then try again.";
/// The engine tries an edit again by itself when its model couldn’t be reached, and it tells by these words.
pub(super) const GEMINI_SLOW_START_ERROR: &str =
    "Couldn’t reach Gemini: it took too long to start. Try again.";

pub(super) type ConnectivityProbe =
    Arc<dyn Fn() -> Pin<Box<dyn Future<Output = bool> + Send>> + Send + Sync>;

#[derive(Clone)]
pub(super) struct StartupRetryPolicy {
    pub budget: Duration,
    pub poll_interval: Duration,
    pub settle_delay: Duration,
    pub max_retries: u32,
    pub start_limit: Duration,
    pub probe: ConnectivityProbe,
}

impl Default for StartupRetryPolicy {
    fn default() -> Self {
        Self {
            budget: OFFLINE_RETRY_BUDGET,
            poll_interval: OFFLINE_POLL_INTERVAL,
            settle_delay: OFFLINE_SETTLE_DELAY,
            max_retries: MAX_STARTUP_OFFLINE_RETRIES,
            start_limit: START_LIMIT,
            probe: Arc::new(|| Box::pin(default_connectivity_probe())),
        }
    }
}

async fn default_connectivity_probe() -> bool {
    match tokio::time::timeout(CONNECTIVITY_PROBE_TIMEOUT, tokio::net::lookup_host(GEMINI_AUTH_HOST)).await {
        Ok(Ok(mut addrs)) => addrs.next().is_some(),
        _ => false,
    }
}

/// True when an ACP error looks like a sign-in failure rather than a missing session or bad parameter.
pub(super) fn is_session_auth_error(code: Option<i64>, detail: &str) -> bool {
    let lower = detail.to_ascii_lowercase();
    if lower.contains("session not found") || lower.contains("not found") {
        return false;
    }
    code == Some(-32000) || lower.contains("auth") || lower.contains("not logged in")
}

/// True when `text` directly names a DNS, socket, or offline connectivity error.
pub(in crate::host) fn is_network_error(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    const NEEDLES: &[&str] = &[
        "no such host",
        "enotfound",
        "eai_again",
        "enetunreach",
        "ehostunreach",
        "econnrefused",
        "econnreset",
        "etimedout",
        "network is unreachable",
        "network error",
        "temporary failure in name resolution",
        "failed to connect",
        "could not connect",
        "couldn't connect",
        "couldn’t connect",
        "connection refused",
        "connection reset",
        "connection lost",
        "connection timed out",
        "i/o timeout",
        "tls handshake timeout",
        "dial tcp",
        "offline",
        "internet connection",
    ];
    NEEDLES.iter().any(|needle| lower.contains(needle))
}

/// Snapshot of existing log file sizes in `<gemini_dir>/antigravity-cli/log/` taken right before an attempt starts,
/// so we inspect only bytes written by that attempt and never confuse a retry with an earlier attempt's log.
#[derive(Debug, Default)]
pub(in crate::host) struct LogSnapshot {
    sizes: HashMap<PathBuf, u64>,
}

impl LogSnapshot {
    pub(in crate::host) fn capture(gemini_dir: Option<&Path>) -> Self {
        let mut sizes = HashMap::new();
        let Some(dir) = gemini_dir else {
            return Self { sizes };
        };
        let log_dir = dir.join("antigravity-cli").join("log");
        let Ok(entries) = std::fs::read_dir(&log_dir) else {
            return Self { sizes };
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("log") {
                continue;
            }
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() {
                    sizes.insert(path, meta.len());
                }
            }
        }
        Self { sizes }
    }
}

fn changed_agy_log_tails(gemini_dir: Option<&Path>, before: &LogSnapshot) -> Vec<String> {
    let Some(dir) = gemini_dir else {
        return Vec::new();
    };
    let log_dir = dir.join("antigravity-cli").join("log");
    let Ok(entries) = std::fs::read_dir(&log_dir) else {
        return Vec::new();
    };
    let mut changed: Vec<(std::time::SystemTime, PathBuf, u64)> = entries
        .filter_map(|entry| entry.ok())
        .filter_map(|entry| {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("log") {
                return None;
            }
            let meta = entry.metadata().ok()?;
            if !meta.is_file() {
                return None;
            }
            let len = meta.len();
            let prev_len = before.sizes.get(&path).copied();
            let offset = match prev_len {
                None => 0,
                Some(prev) if len > prev => prev,
                Some(_) => return None,
            };
            let modified = meta.modified().unwrap_or(std::time::SystemTime::UNIX_EPOCH);
            Some((modified, path, offset))
        })
        .collect();
    changed.sort_by(|a, b| b.0.cmp(&a.0));
    changed
        .into_iter()
        .take(MAX_LOG_FILES)
        .filter_map(|(_, path, offset)| read_from_tail(&path, offset, MAX_LOG_READ_BYTES))
        .collect()
}

/// Inspect only new log files or newly appended bytes written inside `<gemini_dir>/antigravity-cli/log/`
/// during this attempt. Returns `true` when `agy` logged a network/DNS failure during OAuth token refresh or validation.
pub(in crate::host) fn agy_log_shows_network_error(gemini_dir: Option<&Path>, before: &LogSnapshot) -> bool {
    changed_agy_log_tails(gemini_dir, before)
        .iter()
        .any(|tail| log_text_shows_auth_network_error(tail))
}

/// Inspect only new log files or newly appended bytes written inside `<gemini_dir>/antigravity-cli/log/`
/// during this attempt. Returns `true` when `agy` already confirmed a saved keyring/OAuth login before exiting or timing out.
pub(in crate::host) fn agy_log_shows_authenticated(gemini_dir: Option<&Path>, before: &LogSnapshot) -> bool {
    changed_agy_log_tails(gemini_dir, before)
        .iter()
        .any(|tail| log_text_shows_authenticated(tail))
}

fn read_from_tail(path: &Path, min_offset: u64, max_bytes: u64) -> Option<String> {
    let mut file = File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    if len <= min_offset {
        return None;
    }
    let start = min_offset.max(len.saturating_sub(max_bytes));
    if start > 0 {
        let _ = file.seek(SeekFrom::Start(start));
    }
    let mut buf = Vec::new();
    file.read_to_end(&mut buf).ok()?;
    Some(String::from_utf8_lossy(&buf).into_owned())
}

pub(super) fn log_text_shows_authenticated(text: &str) -> bool {
    text.lines().any(|line| {
        let lower = line.to_ascii_lowercase();
        lower.contains("oauth: authenticated successfully")
            || lower.contains("chainedauth: authenticated via keyring")
    })
}

pub(super) fn log_text_shows_auth_network_error(text: &str) -> bool {
    for line in text.lines() {
        let lower = line.to_ascii_lowercase();
        // Ignore shutdown telemetry errors (`play.googleapis.com`) that aren't part of auth.
        if lower.contains("play.googleapis.com") {
            continue;
        }
        if lower.contains("token refresh failed due to network error")
            || lower.contains("token validation failed due to network error")
            || lower.contains("network is unreachable")
            || lower.contains("temporary failure in name resolution")
        {
            return true;
        }
        if (lower.contains("oauth2.googleapis.com")
            || lower.contains("keyringauth")
            || lower.contains("oauth"))
            && is_network_error(&lower)
        {
            return true;
        }
        if lower.contains("lookup ") && lower.contains("no such host") {
            return true;
        }
    }
    false
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum WaitOutcome {
    Online,
    StillOffline,
    Cancelled,
}

/// Run one connectivity probe, returning `None` if cancelled before it finishes.
/// When `deadline` is given and expires while the probe is still pending, treats the probe as offline (`Some(false)`).
pub(super) async fn probe_connectivity(
    policy: &StartupRetryPolicy,
    cancel: &CancellationToken,
    deadline: Option<Instant>,
) -> Option<bool> {
    if cancel.is_cancelled() {
        return None;
    }
    match deadline {
        Some(dl) => {
            let remaining = dl.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Some(false);
            }
            tokio::select! {
                biased;
                _ = cancel.cancelled() => None,
                ok = (policy.probe)() => Some(ok),
                _ = tokio::time::sleep(remaining) => Some(false),
            }
        }
        None => tokio::select! {
            biased;
            _ = cancel.cancelled() => None,
            ok = (policy.probe)() => Some(ok),
        },
    }
}

/// Wait until connectivity returns, `deadline` expires, or `cancel` fires.
pub(super) async fn wait_for_connectivity(
    policy: &StartupRetryPolicy,
    deadline: Instant,
    cancel: &CancellationToken,
    skip_initial_probe: bool,
) -> WaitOutcome {
    if !skip_initial_probe {
        match probe_connectivity(policy, cancel, Some(deadline)).await {
            None => return WaitOutcome::Cancelled,
            Some(true) => return settle(policy.settle_delay, deadline, cancel).await,
            Some(false) => {}
        }
    }
    loop {
        if cancel.is_cancelled() {
            return WaitOutcome::Cancelled;
        }
        let now = Instant::now();
        if now >= deadline {
            return WaitOutcome::StillOffline;
        }
        let wait = policy.poll_interval.min(deadline - now);
        tokio::select! {
            biased;
            _ = cancel.cancelled() => return WaitOutcome::Cancelled,
            _ = tokio::time::sleep(wait) => {}
        }
        if Instant::now() >= deadline {
            return WaitOutcome::StillOffline;
        }
        match probe_connectivity(policy, cancel, Some(deadline)).await {
            None => return WaitOutcome::Cancelled,
            Some(true) => return settle(policy.settle_delay, deadline, cancel).await,
            Some(false) => {}
        }
    }
}

async fn settle(delay: Duration, deadline: Instant, cancel: &CancellationToken) -> WaitOutcome {
    if delay.is_zero() {
        return if cancel.is_cancelled() { WaitOutcome::Cancelled } else { WaitOutcome::Online };
    }
    let remaining = deadline.saturating_duration_since(Instant::now());
    let wait = delay.min(remaining);
    if !wait.is_zero() {
        tokio::select! {
            biased;
            _ = cancel.cancelled() => return WaitOutcome::Cancelled,
            _ = tokio::time::sleep(wait) => {}
        }
    }
    if cancel.is_cancelled() { WaitOutcome::Cancelled } else { WaitOutcome::Online }
}
