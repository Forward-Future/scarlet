//! Keep the editor's Claude Code, Codex and Gemini (Antigravity CLI) current, as T3 Code does. Now and then Scarlet
//! looks up the newest published version of each installed CLI, and Settings offers to update one that is behind.
//! An update goes the way the CLI was installed, in place, so it never leaves a second copy behind the first on PATH:
//!
//! - Claude Code and the Antigravity CLI update themselves (`claude update`, `agy update`), whichever way they came.
//! - Codex installed with npm is updated by npm in the folder it is in (Scarlet's own or the editor's).
//! - Codex installed with Homebrew is updated by Homebrew.
//! - Codex installed standalone (by Scarlet or OpenAI's official installer) is updated in place with Scarlet's checked
//!   copy of that installer.
//! - Any other Codex (the one inside the ChatGPT app, say) updates with whatever brought it, and Scarlet offers nothing.

use std::collections::HashMap;
use std::ffi::OsStr;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex as StdMutex};
use std::time::{Duration, Instant};

use tokio::sync::Mutex;

use super::detect::cli_binary;
use super::install::{install_env, install_failure_reason, install_spawn_options, npm_package, run_native_installer, INSTALL_LOCK};
use super::spawn::{find_on_path, real_codex, resolve_cli, spawn_lines, SpawnLinesOptions, SpawnOutcome};
use super::types::{AgentAvailability, CLI_AGENTS};
use crate::util::{child_env, env_remove_ci, stderr_tail_line, CLI_AUTO_UPDATE_OFF};

/// How often Scarlet looks for newer versions while it stays open.
pub const CHECK_EVERY: Duration = Duration::from_secs(6 * 60 * 60);
/// A lookup that failed (offline, say) is tried again this much sooner.
const RETRY_AFTER_FAILURE: Duration = Duration::from_secs(30 * 60);
/// Minimum wait between forced registry checks from manual model refreshes.
const MIN_FORCE_RECHECK: Duration = Duration::from_secs(30);
const NPM_REGISTRY: &str = "https://registry.npmjs.org";
/// Where the Antigravity CLI's own installer reads the newest build for each platform.
const AGY_MANIFESTS: &str = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";

/// How a CLI that is installed gets its update.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Updater {
    /// The CLI updates itself, whichever way it was installed.
    SelfUpdate,
    /// An npm install, updated by npm in the prefix it is in.
    Npm { prefix: PathBuf },
    /// A Homebrew formula or cask.
    Homebrew,
    /// A standalone install managed by OpenAI's official Codex installer (`codex.sh` / `codex.ps1`).
    Standalone { codex_home: PathBuf, install_dir: Option<PathBuf> },
}

impl Updater {
    fn kind(&self) -> &'static str {
        match self {
            Self::SelfUpdate => "self",
            Self::Npm { .. } => "npm",
            Self::Homebrew => "homebrew",
            Self::Standalone { .. } => "standalone",
        }
    }
}

fn from_homebrew(real: &Path) -> bool {
    real.components().any(|c| matches!(c.as_os_str().to_str(), Some("Cellar" | "Caskroom")))
}

// A self-updater can use the same package manager as Codex. Keep writes to each
// manager serialized, even when the request came from a second window.
fn package_manager_lock(agent: &str, binary: &Path, updater: &Updater) -> Option<&'static Mutex<()>> {
    static NPM: Mutex<()> = Mutex::const_new(());
    static BREW: Mutex<()> = Mutex::const_new(());
    match updater {
        Updater::Npm { .. } => Some(&NPM),
        Updater::Homebrew => Some(&BREW),
        Updater::SelfUpdate if npm_package(agent).and_then(|p| npm_prefix(binary, p)).is_some() => Some(&NPM),
        Updater::SelfUpdate if std::fs::canonicalize(binary).is_ok_and(|real| from_homebrew(&real)) => Some(&BREW),
        _ => None,
    }
}

/// How the CLI at `binary` can be updated, or None when Scarlet can't do it in place.
pub fn updater_for(agent: &str, binary: &Path) -> Option<Updater> {
    match agent {
        "claude" | "gemini" => Some(Updater::SelfUpdate),
        "codex" => {
            let package = npm_package(agent)?;
            if let Some(prefix) = npm_prefix(binary, package) {
                return Some(Updater::Npm { prefix });
            }
            let real = real_codex(binary)?;
            if from_homebrew(&real) {
                return Some(Updater::Homebrew);
            }
            let parent_real = binary.parent().and_then(|p| std::fs::canonicalize(p).ok());
            standalone_codex_from(binary, &real, parent_real.as_deref(), cfg!(windows))
        }
        _ => None,
    }
}

fn eq_component(name: Option<&OsStr>, expected: &str) -> bool {
    name.and_then(OsStr::to_str).is_some_and(|s| s.eq_ignore_ascii_case(expected))
}

fn strip_windows_verbatim(path: &Path) -> PathBuf {
    let Some(raw) = path.to_str() else { return path.to_path_buf() };
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{unc}"))
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        path.to_path_buf()
    }
}

fn has_standalone_components(path: &Path) -> bool {
    let parts: Vec<&str> = path.components().filter_map(|c| c.as_os_str().to_str()).collect();
    parts.windows(2).any(|w| w[0].eq_ignore_ascii_case("packages") && w[1].eq_ignore_ascii_case("standalone"))
}

fn codex_home_from_release_dir(dir: &Path) -> Option<PathBuf> {
    let release_dir = if eq_component(dir.file_name(), "bin") { dir.parent()? } else { dir };
    let release_name = release_dir.file_name().and_then(OsStr::to_str)?;
    if release_name.is_empty() || release_name.eq_ignore_ascii_case("releases") {
        return None;
    }
    let releases = release_dir.parent()?;
    if !eq_component(releases.file_name(), "releases") {
        return None;
    }
    let standalone = releases.parent()?;
    if !eq_component(standalone.file_name(), "standalone") {
        return None;
    }
    let packages = standalone.parent()?;
    if !eq_component(packages.file_name(), "packages") {
        return None;
    }
    let codex_home = packages.parent()?;
    if codex_home.as_os_str().is_empty() {
        return None;
    }
    Some(strip_windows_verbatim(codex_home))
}

fn codex_home_from_release_binary(path: &Path) -> Option<PathBuf> {
    if !eq_component(path.file_name(), "codex") && !eq_component(path.file_name(), "codex.exe") {
        return None;
    }
    codex_home_from_release_dir(path.parent()?)
}

/// Detect OpenAI's standalone Codex layout (`<codex_home>/packages/standalone/releases/<ver>-<target>[/bin]/codex[.exe]`)
/// reached via its managed visible link/junction or `packages/standalone/current`. A copy pinned directly inside
/// `releases/<ver>` or a legacy non-junction Windows folder is left alone so the updater never fails or updates a
/// different path than the one Scarlet runs.
fn standalone_codex_from(binary: &Path, real: &Path, parent_real: Option<&Path>, require_junction_parent: bool) -> Option<Updater> {
    // A path pointing directly at a versioned release folder won't move when `current` is updated.
    if codex_home_from_release_binary(binary).is_some() {
        return None;
    }
    let codex_home = codex_home_from_release_binary(real)?;
    if require_junction_parent {
        let parent_home = parent_real.and_then(codex_home_from_release_dir)?;
        if !parent_home.to_string_lossy().eq_ignore_ascii_case(&codex_home.to_string_lossy()) {
            return None;
        }
    }
    let parent = binary.parent()?;
    let clean_parent = strip_windows_verbatim(parent);
    let standalone_root = codex_home.join("packages").join("standalone");
    let install_dir = if has_standalone_components(&clean_parent) || clean_parent.starts_with(&standalone_root) {
        None
    } else {
        Some(clean_parent)
    };
    Some(Updater::Standalone { codex_home, install_dir })
}

/// The npm prefix `binary` was installed into, when npm put it there: on Windows the `.cmd` sits in the prefix beside
/// `node_modules`; elsewhere `prefix/bin/codex` links to `prefix/lib/node_modules/@openai/codex/…`. pnpm, bun and Volta
/// keep their own layouts and are left to themselves.
fn npm_prefix(binary: &Path, package: &str) -> Option<PathBuf> {
    let beside = binary.parent()?;
    if beside.join("node_modules").join(package).join("package.json").is_file() {
        return Some(beside.to_path_buf());
    }
    let real = std::fs::canonicalize(binary).ok()?;
    let package_dir = real.ancestors().find(|p| p.ends_with(Path::new("node_modules").join(package)))?;
    let mut node_modules = package_dir.to_path_buf();
    for _ in Path::new(package).components() {
        node_modules.pop();
    }
    let lib = node_modules.parent()?;
    (lib.file_name()? == "lib").then(|| lib.parent().map(Path::to_path_buf)).flatten()
}

/// Whether `latest` is a newer version than `installed`. A version that can't be read is never newer.
pub fn is_newer(latest: &str, installed: &str) -> bool {
    match (semver::Version::parse(latest), semver::Version::parse(installed)) {
        (Ok(l), Ok(i)) => l > i,
        _ => false,
    }
}

/// Whether `installed` is at least `target`. Unparseable versions match only when identical.
pub fn is_at_least(installed: &str, target: &str) -> bool {
    if installed == target {
        return true;
    }
    match (semver::Version::parse(installed), semver::Version::parse(target)) {
        (Ok(i), Ok(t)) => i >= t,
        _ => false,
    }
}

struct Lookup {
    at: Instant,
    latest: Option<String>,
}

/// The last lookup per agent, so a refresh or a second window doesn't ask the registry again.
static LATEST: LazyLock<StdMutex<HashMap<String, Lookup>>> = LazyLock::new(Default::default);
/// The newest version an agent's own updater ran for and left as it was: its channel or tap is behind the registry,
/// and offering the same update again would do nothing. A newer version is offered as usual.
static ALREADY_TRIED: LazyLock<StdMutex<HashMap<String, String>>> = LazyLock::new(Default::default);

/// Take `latest` as the newest published version of `agent`, as a lookup just made would: a test asks no registry.
#[cfg(test)]
pub(crate) fn remember_latest(agent: &str, latest: Option<&str>) {
    LATEST.lock().unwrap().insert(agent.to_string(), Lookup { at: Instant::now(), latest: latest.map(str::to_string) });
}

/// The newest published version of the agent's CLI, from the last lookup while it is fresh.
pub async fn latest_version(agent: &str) -> Option<String> {
    latest_version_inner(agent, false).await
}

async fn latest_version_inner(agent: &str, force: bool) -> Option<String> {
    if let Some(l) = LATEST.lock().unwrap().get(agent) {
        let fresh_for = if force {
            MIN_FORCE_RECHECK
        } else if l.latest.is_some() {
            CHECK_EVERY
        } else {
            RETRY_AFTER_FAILURE
        };
        if l.at.elapsed() < fresh_for {
            return l.latest.clone();
        }
    }
    let latest = fetch_latest(agent).await;
    match &latest {
        Some(v) => log::info!("{agent}: the newest published version is {v}"),
        None => log::info!("{agent}: could not look up the newest published version"),
    }
    LATEST.lock().unwrap().insert(agent.to_string(), Lookup { at: Instant::now(), latest: latest.clone() });
    latest
}

async fn fetch_latest(agent: &str) -> Option<String> {
    let url = match agent {
        "claude" | "codex" => format!("{NPM_REGISTRY}/{}/latest", npm_package(agent)?),
        "gemini" => format!("{AGY_MANIFESTS}/{}.json", agy_platform()?),
        _ => return None,
    };
    let client = reqwest::Client::builder().https_only(true).timeout(Duration::from_secs(15)).build().ok()?;
    let body: serde_json::Value = client.get(&url).send().await.ok()?.error_for_status().ok()?.json().await.ok()?;
    let version = body.get("version")?.as_str()?.trim();
    semver::Version::parse(version).ok().map(|_| version.to_string())
}

/// The Antigravity CLI's name for this platform in its release manifests.
fn agy_platform() -> Option<String> {
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        "linux" => "linux",
        "windows" => "windows",
        _ => return None,
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "amd64",
        "aarch64" => "arm64",
        _ => return None,
    };
    Some(format!("{os}_{arch}"))
}

/// The update to offer for `agent`: the newest published version, when it is newer than the one installed, Scarlet
/// can install it the way this copy was installed, and the CLI's own updater hasn't already left that version alone.
pub fn offer(agent: &AgentAvailability, latest: Option<&str>, binary: Option<&Path>) -> Option<String> {
    let latest = latest?;
    let installed = agent.version.as_deref()?;
    if !agent.installed || !is_newer(latest, installed) {
        return None;
    }
    if ALREADY_TRIED.lock().unwrap().get(&agent.id).map(String::as_str) == Some(latest) {
        return None;
    }
    updater_for(&agent.id, binary?)?;
    Some(latest.to_string())
}

/// The copy of `agent`'s CLI an update is for: the one Scarlet found and runs (`resolve_cli`), which on Windows isn't
/// always the first on PATH. An update aimed at a shim Scarlet passes over could never start.
fn installed_cli(agent: &str, env: &HashMap<String, String>) -> Option<String> {
    resolve_cli(cli_binary(agent), env).ok()
}

/// Whether Scarlet can update the installed copy of `agent` in place.
pub fn is_updatable(agent: &str, home: &Path) -> bool {
    if matches!(agent, "claude" | "gemini") {
        return true;
    }
    installed_cli(agent, &child_env(home)).is_some_and(|binary| updater_for(agent, Path::new(&binary)).is_some())
}

/// The update to offer for each installed agent in `agents`, by id, looked up as needed.
pub async fn offers(agents: &[AgentAvailability], env: &HashMap<String, String>) -> Vec<(String, Option<String>)> {
    offers_inner(agents, env, false).await
}

/// Same as `offers`, bypassing the 6-hour cache (subject to a short cooldown) after an explicit refresh.
pub async fn offers_fresh(agents: &[AgentAvailability], env: &HashMap<String, String>) -> Vec<(String, Option<String>)> {
    offers_inner(agents, env, true).await
}

async fn offers_inner(agents: &[AgentAvailability], env: &HashMap<String, String>, force: bool) -> Vec<(String, Option<String>)> {
    let mut out = Vec::new();
    for agent in agents {
        // Ollama, LM Studio and OpenRouter aren't CLIs Scarlet updates.
        let offer = if agent.id != "opencode" && agent.installed && agent.version.is_some() && CLI_AGENTS.contains(&agent.id.as_str()) {
            let latest = latest_version_inner(&agent.id, force).await;
            let binary = installed_cli(&agent.id, env).map(PathBuf::from);
            offer(agent, latest.as_deref(), binary.as_deref())
        } else {
            None
        };
        out.push((agent.id.clone(), offer));
    }
    out
}

/// The update ran and the CLI is still at `installed`: don't offer `latest` again (see `ALREADY_TRIED`).
pub fn note_unchanged(agent: &str, installed: Option<&str>) {
    let Some(latest) = LATEST.lock().unwrap().get(agent).and_then(|l| l.latest.clone()) else { return };
    if installed.is_some_and(|v| is_newer(&latest, v)) {
        log::info!("{agent}: its updater left it at {} with {latest} published; not offering {latest} again", installed.unwrap_or("?"));
        ALREADY_TRIED.lock().unwrap().insert(agent.to_string(), latest);
    }
}

/// Held while an update of `CLI_AGENTS[i]` is running, so two callers never update the same CLI at once.
static UPDATING: [Mutex<()>; CLI_AGENTS.len()] = [const { Mutex::const_new(()) }; CLI_AGENTS.len()];
/// Held for a CLI while npm or Homebrew replaces it. npm takes the old copy away before it downloads the new one.
static REPLACING: [Mutex<()>; CLI_AGENTS.len()] = [const { Mutex::const_new(()) }; CLI_AGENTS.len()];

/// Wait for an update of the program a run for `run_agent` starts. Call it with the run already in the running list: the
/// update refuses when it finds one there, so neither waits for the other.
pub(super) async fn settled(run_agent: &str) {
    for (index, cli) in CLI_AGENTS.iter().enumerate() {
        if super::manager::runs_on(run_agent, cli) {
            drop(REPLACING[index].lock().await);
        }
    }
}

/// Update the installed CLI for `agent` in place. The caller detects the CLIs again afterwards to read the new version.
pub async fn update(agent: &str, home: &Path, is_running: impl Future<Output = bool>) -> Result<(), String> {
    update_in(agent, home, child_env(home), is_running).await
}

pub(super) async fn update_in(agent: &str, home: &Path, env: HashMap<String, String>, is_running: impl Future<Output = bool>) -> Result<(), String> {
    let Some(index) = CLI_AGENTS.iter().position(|id| *id == agent) else {
        return Err("Scarlet can't update this assistant.".into());
    };
    let _provider = UPDATING[index].try_lock().map_err(|_| "Scarlet is already updating it.")?;
    let _install = INSTALL_LOCK.read().await;
    let Some(binary) = installed_cli(agent, &env) else {
        return Err("It isn't installed on this computer anymore. Install it again from Settings.".into());
    };
    let Some(updater) = updater_for(agent, Path::new(&binary)) else {
        return Err("Scarlet can't update this copy. Update it the way you installed it.".into());
    };
    let _manager = match package_manager_lock(agent, Path::new(&binary), &updater) {
        Some(lock) => Some(lock.lock().await),
        None => None,
    };
    // A run that starts from here on waits (`settled`). The other updaters put a finished copy in place, so with those a
    // run can go on with the old one.
    let _replacing = match &_manager {
        Some(_) => Some(REPLACING[index].lock().await),
        None => None,
    };
    // Ask after any wait for another installer, just before starting the update.
    if is_running.await {
        return Err("Scarlet is editing with it right now. Update it once that edit is done.".into());
    }
    log::info!("[update] cli-start provider={agent} via={}", updater.kind());
    log::info!("updating {agent} at {binary} ({updater:?})");
    let options = |cwd: PathBuf, env: HashMap<String, String>| -> SpawnLinesOptions { install_spawn_options(cwd, env, None) };
    let started = |spawned: anyhow::Result<SpawnOutcome>| -> Result<SpawnOutcome, String> {
        spawned.map_err(|e| {
            log::warn!("cannot update {agent}: the updater did not start: {e:#}");
            "The update couldn't start. Try again.".to_string()
        })
    };
    let outcome = match &updater {
        Updater::SelfUpdate => {
            let mut update_env = env;
            if agent == "gemini" {
                let vars: Vec<&str> = CLI_AUTO_UPDATE_OFF.iter().map(|(name, _)| *name).collect();
                env_remove_ci(&mut update_env, &vars);
            }
            started(spawn_lines(&binary, &["update".to_string()], options(home.to_path_buf(), update_env), Box::new(log_line(agent))).await)?
        }
        Updater::Npm { prefix } => {
            let npm_name = if cfg!(windows) { "npm.cmd" } else { "npm" };
            // The npm beside the install first (nvm and Homebrew keep one per Node), then whichever is on PATH.
            let own = if cfg!(windows) { prefix.join(npm_name) } else { prefix.join("bin").join(npm_name) };
            let npm = own.is_file().then(|| own.to_string_lossy().into_owned()).or_else(|| find_on_path(npm_name, &env));
            let Some(npm) = npm else {
                return Err("Updating Codex needs Node.js, which isn't on this computer anymore.".into());
            };
            let package = format!("{}@latest", npm_package(agent).unwrap_or_default());
            let args = ["install", "--global", "--registry=https://registry.npmjs.org", "--no-fund", "--no-audit", &package].map(String::from);
            started(spawn_lines(&npm, &args, options(prefix.clone(), install_env(env, prefix)), Box::new(log_line(agent))).await)?
        }
        Updater::Homebrew => {
            let Some(brew) = find_on_path("brew", &env) else {
                return Err("Codex came from Homebrew, which Scarlet can't find. Update it with Homebrew.".into());
            };
            let args = ["upgrade", "codex"].map(String::from);
            started(spawn_lines(&brew, &args, options(home.to_path_buf(), env), Box::new(log_line(agent))).await)?
        }
        Updater::Standalone { codex_home, install_dir } => {
            // The installer's own prompts answer "no" on their own, and it updates the copy where it is.
            let mut extra = vec![
                ("CODEX_NON_INTERACTIVE", "1".to_string()),
                ("CODEX_HOME", codex_home.to_string_lossy().into_owned()),
            ];
            if let Some(dir) = install_dir {
                extra.push(("CODEX_INSTALL_DIR", dir.to_string_lossy().into_owned()));
            }
            run_native_installer(agent, "update", home, env, &extra, Box::new(log_line(agent))).await?
        }
    };
    if outcome.code != Some(0) {
        let detail = stderr_tail_line(&outcome.stderr);
        if let Some(detail) = detail.as_deref() {
            log::warn!("{agent} update stderr: {detail}");
        }
        let reason = detail.as_deref().and_then(crate::logs::safe_error_code)
            .map(|code| format!(" code={code}")).unwrap_or_default();
        if let Some(code) = outcome.code {
            log::warn!("[update] cli-failed provider={agent} via={} exitCode={code}{reason}", updater.kind());
        } else {
            log::warn!("[update] cli-failed provider={agent} via={}{reason}", updater.kind());
        }
        return Err(update_failure_reason(&outcome).into());
    }
    log::info!("[update] cli-finished provider={agent} via={}", updater.kind());
    Ok(())
}

fn is_update_in_progress(stderr: &str) -> bool {
    let lower = stderr.to_ascii_lowercase();
    lower.contains("update already in progress") || lower.contains("update is already in progress")
}

fn update_failure_reason(outcome: &SpawnOutcome) -> &'static str {
    if !outcome.timed_out && is_update_in_progress(&outcome.stderr) {
        return "Another update is already running. Try again in a moment.";
    }
    install_failure_reason(outcome, "The update didn't finish. Check your connection and try again.")
}

/// What an updater prints goes to the log, so a failed update can be read there.
fn log_line(agent: &str) -> impl FnMut(&str) -> bool + Send + 'static {
    let agent = agent.to_string();
    move |line: &str| {
        if !line.trim().is_empty() {
            log::info!("{agent} update: {}", line.trim());
        }
        false
    }
}

/// The locks above are the whole program's, so tests that hold an update take turns.
#[cfg(test)]
pub(super) static UPDATE_TEST: Mutex<()> = Mutex::const_new(());

#[cfg(test)]
mod tests {
    use super::*;

    fn installed(id: &str, version: &str) -> AgentAvailability {
        AgentAvailability { id: id.into(), installed: true, version: Some(version.into()), ..Default::default() }
    }

    #[test]
    fn a_newer_version_is_one_semver_puts_after_the_installed_one() {
        assert!(is_newer("2.1.330", "2.1.329"));
        assert!(is_newer("0.171.0", "0.50.0"));
        assert!(!is_newer("2.1.329", "2.1.329"));
        assert!(!is_newer("0.171.0", "0.172.0-alpha.1"));
        assert!(is_newer("1.0.0", "1.0.0-beta.2"));
        assert!(!is_newer("not a version", "1.0.0"));
        assert!(!is_newer("1.0.1", "unknown"));
        assert!(is_at_least("2.1.330", "2.1.329"));
        assert!(is_at_least("2.1.329", "2.1.329"));
        assert!(!is_at_least("2.1.328", "2.1.329"));
        assert!(is_at_least("1.0.0", "1.0.0-beta.2"));
        assert!(!is_at_least("1.0.0-beta.2", "1.0.0"));
        assert!(is_at_least("custom-build", "custom-build"));
        assert!(!is_at_least("custom-a", "custom-b"));
    }

    #[test]
    fn claude_and_gemini_update_themselves_wherever_they_are() {
        let anywhere = Path::new("/nowhere/claude");
        assert_eq!(updater_for("claude", anywhere), Some(Updater::SelfUpdate));
        assert_eq!(updater_for("gemini", Path::new("/nowhere/agy")), Some(Updater::SelfUpdate));
        assert_eq!(updater_for("other", anywhere), None);
    }

    #[test]
    fn codex_from_npm_updates_in_the_prefix_it_is_in() {
        let dir = tempfile::tempdir().unwrap();
        let prefix = std::fs::canonicalize(dir.path()).unwrap();
        // Windows: the shim sits in the prefix beside node_modules.
        std::fs::create_dir_all(prefix.join("node_modules/@openai/codex")).unwrap();
        std::fs::write(prefix.join("node_modules/@openai/codex/package.json"), "{}").unwrap();
        std::fs::write(prefix.join("codex.cmd"), "").unwrap();
        assert_eq!(updater_for("codex", &prefix.join("codex.cmd")), Some(Updater::Npm { prefix: prefix.clone() }));

        #[cfg(unix)]
        {
            // Elsewhere: prefix/bin/codex links into prefix/lib/node_modules.
            let package = prefix.join("lib/node_modules/@openai/codex/bin");
            std::fs::create_dir_all(&package).unwrap();
            std::fs::write(package.join("codex.js"), "").unwrap();
            std::fs::create_dir_all(prefix.join("bin")).unwrap();
            std::os::unix::fs::symlink(package.join("codex.js"), prefix.join("bin/codex")).unwrap();
            assert_eq!(updater_for("codex", &prefix.join("bin/codex")), Some(Updater::Npm { prefix: prefix.clone() }));

            // Homebrew's cask, and a copy inside an app, which Scarlet leaves to what brought it.
            let cask = prefix.join("Caskroom/codex/0.171.0");
            std::fs::create_dir_all(&cask).unwrap();
            std::fs::write(cask.join("codex-aarch64-apple-darwin"), "").unwrap();
            std::fs::create_dir_all(prefix.join("homebrew/bin")).unwrap();
            std::os::unix::fs::symlink(cask.join("codex-aarch64-apple-darwin"), prefix.join("homebrew/bin/codex")).unwrap();
            assert_eq!(updater_for("codex", &prefix.join("homebrew/bin/codex")), Some(Updater::Homebrew));
            // A version manager from Homebrew, under the name of a tool it manages: Homebrew knows no Codex there.
            let mise = prefix.join("Cellar/mise/2026.12.1/bin/mise");
            std::fs::create_dir_all(mise.parent().unwrap()).unwrap();
            std::fs::write(&mise, "").unwrap();
            std::fs::create_dir_all(prefix.join("shims")).unwrap();
            std::os::unix::fs::symlink(&mise, prefix.join("shims/codex")).unwrap();
            assert_eq!(updater_for("codex", &prefix.join("shims/codex")), None);
            let app = prefix.join("ChatGPT.app/Contents/Resources/codex-cli/bin");
            std::fs::create_dir_all(&app).unwrap();
            std::fs::write(app.join("codex"), "").unwrap();
            assert_eq!(updater_for("codex", &app.join("codex")), None);
            // pnpm's global store has node_modules without npm's lib/ layout.
            let pnpm = prefix.join("pnpm/global/5/node_modules/@openai/codex/bin");
            std::fs::create_dir_all(&pnpm).unwrap();
            std::fs::write(pnpm.join("codex.js"), "").unwrap();
            assert_eq!(updater_for("codex", &pnpm.join("codex.js")), None);
        }
    }

    #[test]
    fn offers_a_newer_version_only_when_scarlet_can_install_it_and_not_one_its_updater_left_alone() {
        let claude = installed("claude", "2.1.329");
        let path = Path::new("/home/editor/.local/bin/claude");
        assert_eq!(offer(&claude, Some("2.1.330"), Some(path)).as_deref(), Some("2.1.330"));
        assert_eq!(offer(&claude, Some("2.1.329"), Some(path)), None);
        assert_eq!(offer(&claude, None, Some(path)), None);
        assert_eq!(offer(&claude, Some("2.1.330"), None), None);
        assert_eq!(offer(&AgentAvailability { version: None, ..claude.clone() }, Some("2.1.330"), Some(path)), None);
        // A Codex Scarlet can't update in place is never offered one.
        assert_eq!(offer(&installed("codex", "0.50.0"), Some("0.171.0"), Some(Path::new("/nowhere/codex"))), None);

        // The updater ran and left Gemini where it was: the same version isn't offered again, a newer one is.
        let gemini = installed("gemini", "1.5.14");
        let agy = Path::new("/home/editor/.local/bin/agy");
        LATEST.lock().unwrap().insert("gemini".into(), Lookup { at: Instant::now(), latest: Some("1.5.15".into()) });
        note_unchanged("gemini", Some("1.5.14"));
        assert_eq!(offer(&gemini, Some("1.5.15"), Some(agy)), None);
        assert_eq!(offer(&gemini, Some("1.5.16"), Some(agy)).as_deref(), Some("1.5.16"));
        ALREADY_TRIED.lock().unwrap().remove("gemini");
    }

    /// On Windows the first copy on PATH can be a shim Scarlet passes over for the program it runs. An update aimed at
    /// the shim never started.
    #[test]
    fn updates_the_copy_scarlet_runs() {
        let dir = tempfile::tempdir().unwrap();
        let (env, program) = crate::host::runner::testing::shadowed_cli(dir.path(), "claude");
        let found = installed_cli("claude", &env).map(PathBuf::from).expect("the program on PATH");
        assert_eq!(found.parent(), program.parent(), "found {}", found.display());
        assert_eq!(updater_for("claude", &found), Some(Updater::SelfUpdate));
        std::fs::remove_file(&program).unwrap();
        assert_eq!(installed_cli("claude", &env), None);
    }

    #[test]
    fn standalone_codex_updates_in_place_on_unix_and_windows_layouts() {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();

        #[cfg(unix)]
        {
            // Standard macOS/Linux package layout: ~/.local/bin/codex -> ~/.codex/packages/standalone/current/bin/codex
            // -> ~/.codex/packages/standalone/releases/<ver>-<target>/bin/codex.
            let codex_home = root.join(".codex");
            let release = codex_home.join("packages/standalone/releases/0.160.0-aarch64-apple-darwin");
            std::fs::create_dir_all(release.join("bin")).unwrap();
            std::fs::write(release.join("bin/codex"), "").unwrap();
            let current = codex_home.join("packages/standalone/current");
            std::os::unix::fs::symlink(&release, &current).unwrap();
            let local_bin = root.join(".local/bin");
            std::fs::create_dir_all(&local_bin).unwrap();
            std::os::unix::fs::symlink(current.join("bin/codex"), local_bin.join("codex")).unwrap();

            assert_eq!(
                updater_for("codex", &local_bin.join("codex")),
                Some(Updater::Standalone { codex_home: codex_home.clone(), install_dir: Some(local_bin.clone()) }),
            );
            assert_eq!(
                offer(&installed("codex", "0.160.0"), Some("0.172.0"), Some(&local_bin.join("codex"))).as_deref(),
                Some("0.172.0"),
            );
            // Reached through packages/standalone/current directly: updates codex_home without overriding install_dir.
            assert_eq!(
                updater_for("codex", &current.join("bin/codex")),
                Some(Updater::Standalone { codex_home: codex_home.clone(), install_dir: None }),
            );
            // A hardcoded path directly inside a versioned release folder won't move when `current` updates.
            assert_eq!(updater_for("codex", &release.join("bin/codex")), None);

            // Legacy standalone layout without a `bin/` subfolder.
            let legacy_home = root.join(".codex-legacy");
            let legacy_release = legacy_home.join("packages/standalone/releases/0.155.0-x86_64-unknown-linux-musl");
            std::fs::create_dir_all(&legacy_release).unwrap();
            std::fs::write(legacy_release.join("codex"), "").unwrap();
            let legacy_current = legacy_home.join("packages/standalone/current");
            std::os::unix::fs::symlink(&legacy_release, &legacy_current).unwrap();
            let custom_bin = root.join("custom-bin");
            std::fs::create_dir_all(&custom_bin).unwrap();
            std::os::unix::fs::symlink(legacy_current.join("codex"), custom_bin.join("codex")).unwrap();
            assert_eq!(
                updater_for("codex", &custom_bin.join("codex")),
                Some(Updater::Standalone { codex_home: legacy_home, install_dir: Some(custom_bin) }),
            );

            // Daemon-only package layout is not the standalone CLI install.
            let daemon_release = codex_home.join("packages/app-server-daemon/releases/0.160.0-aarch64-apple-darwin/bin");
            std::fs::create_dir_all(&daemon_release).unwrap();
            std::fs::write(daemon_release.join("codex"), "").unwrap();
            let daemon_bin = root.join("daemon-bin");
            std::fs::create_dir_all(&daemon_bin).unwrap();
            std::os::unix::fs::symlink(daemon_release.join("codex"), daemon_bin.join("codex")).unwrap();
            assert_eq!(updater_for("codex", &daemon_bin.join("codex")), None);
        }

        // Windows junction layout (tested across platforms via standalone_codex_from):
        // LocalAppData/Programs/OpenAI/Codex/bin (junction) -> .codex/packages/standalone/releases/<ver>/bin.
        let win_bin = Path::new("/users/alice/AppData/Local/Programs/OpenAI/Codex/bin/codex.exe");
        let win_real_dir = Path::new("/users/alice/.codex/packages/standalone/releases/0.160.0-x86_64-pc-windows-msvc/bin");
        let win_real = win_real_dir.join("codex.exe");
        assert_eq!(
            standalone_codex_from(win_bin, &win_real, Some(win_real_dir), true),
            Some(Updater::Standalone {
                codex_home: PathBuf::from("/users/alice/.codex"),
                install_dir: Some(PathBuf::from("/users/alice/AppData/Local/Programs/OpenAI/Codex/bin")),
            }),
        );
        // Legacy Windows layout without `bin/` subfolder.
        let win_legacy_dir = Path::new("/users/alice/.codex/packages/standalone/releases/0.155.0-x86_64-pc-windows-msvc");
        assert_eq!(
            standalone_codex_from(win_bin, &win_legacy_dir.join("codex.exe"), Some(win_legacy_dir), true),
            Some(Updater::Standalone {
                codex_home: PathBuf::from("/users/alice/.codex"),
                install_dir: Some(PathBuf::from("/users/alice/AppData/Local/Programs/OpenAI/Codex/bin")),
            }),
        );
        // On Windows, a lone file symlink inside a non-junction directory is refused so codex.ps1 won't fail Ensure-Junction.
        assert_eq!(
            standalone_codex_from(win_bin, &win_real, Some(Path::new("/users/alice/AppData/Local/Programs/OpenAI/Codex/bin")), true),
            None,
        );
        // Legacy non-junction Windows standalone directory is also left alone so codex.ps1 won't fail non-interactively.
        assert_eq!(
            standalone_codex_from(win_bin, win_bin, Some(Path::new("/users/alice/AppData/Local/Programs/OpenAI/Codex/bin")), true),
            None,
        );
        // Direct pinned release binary on Windows is left alone.
        assert_eq!(standalone_codex_from(&win_real, &win_real, Some(win_real_dir), true), None);

        // Windows verbatim prefixes from canonicalize() are stripped before passing CODEX_HOME to PowerShell.
        assert_eq!(strip_windows_verbatim(Path::new(r"\\?\C:\Users\alice\.codex")), PathBuf::from(r"C:\Users\alice\.codex"));
        assert_eq!(strip_windows_verbatim(Path::new(r"\\?\UNC\server\share\.codex")), PathBuf::from(r"\\server\share\.codex"));
    }

    #[tokio::test]
    async fn independent_updates_overlap_but_shared_npm_and_duplicate_updates_do_not() {
        use crate::host::runner::testing::shadowed_cli;
        let _one = UPDATE_TEST.lock().await;
        let dir = tempfile::tempdir().unwrap();
        let (env, claude) = shadowed_cli(dir.path(), "claude");
        let (_, codex) = shadowed_cli(dir.path(), "codex");
        let modules = codex.parent().unwrap().join("node_modules");
        let package = |name: &str| {
            let path = modules.join(name);
            std::fs::create_dir_all(&path).unwrap();
            std::fs::write(path.join("package.json"), "{}").unwrap();
        };
        package("@openai/codex");

        // Hold Codex at the last check before launch. Every other check reports an active edit,
        // so this exercises the real reservations and never runs an installer.
        let mut codex_update = Box::pin(update_in("codex", dir.path(), env.clone(), std::future::pending()));
        assert!(futures_util::poll!(&mut codex_update).is_pending());
        let check = |id| update_in(id, dir.path(), env.clone(), async { true });
        let mut independent = std::pin::pin!(check("claude"));
        let editing = Err("Scarlet is editing with it right now. Update it once that edit is done.".to_string());
        assert_eq!(futures_util::poll!(&mut independent), std::task::Poll::Ready(editing.clone()));
        assert!(INSTALL_LOCK.try_write().is_err(), "a fresh install must wait for updates");
        let mut duplicate = std::pin::pin!(check("codex"));
        assert!(matches!(futures_util::poll!(&mut duplicate), std::task::Poll::Ready(Err(e)) if e.contains("already updating")));
        assert_eq!(claude.parent(), codex.parent());
        package("@anthropic-ai/claude-code");
        let mut shared = std::pin::pin!(check("claude"));
        assert!(futures_util::poll!(&mut shared).is_pending(), "two npm updates must not race");
        drop(codex_update);
        assert_eq!(shared.await, editing);
    }

    #[test]
    fn explains_when_another_update_is_already_running() {
        let said = |stderr: &str| update_failure_reason(&SpawnOutcome { code: Some(1), stderr: stderr.into(), ..Default::default() });
        assert_eq!(said("Error: update already in progress\n"), "Another update is already running. Try again in a moment.");
        assert_eq!(said("Another update is already in progress."), "Another update is already running. Try again in a moment.");
        assert_eq!(said("No space left on device"), "Free some disk space and try installing again.");
        assert_eq!(said("unexpected error"), "The update didn't finish. Check your connection and try again.");
        let timed_out = SpawnOutcome { timed_out: true, killed: true, stderr: "Error: update already in progress".into(), ..Default::default() };
        assert_eq!(update_failure_reason(&timed_out), "Installation timed out. Check your connection and try again.");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn gemini_update_drops_auto_update_flag_and_logs_stderr_on_failure() {
        use std::os::unix::fs::PermissionsExt;
        use crate::host::runner::testing::shadowed_cli;
        let _one = UPDATE_TEST.lock().await;
        crate::util::test_log::capture();
        let dir = tempfile::tempdir().unwrap();
        let (mut env, agy) = shadowed_cli(dir.path(), "agy");
        env.insert("AGY_CLI_DISABLE_AUTO_UPDATE".into(), "1".into());
        let seen = dir.path().join("seen-env");
        std::fs::write(&agy, format!(
            "#!/bin/sh\nprintf '%s' \"${{AGY_CLI_DISABLE_AUTO_UPDATE-unset}}\" > \"{}\"\necho 'Error: update already in progress' >&2\nexit 1\n",
            seen.display(),
        )).unwrap();
        std::fs::set_permissions(&agy, std::fs::Permissions::from_mode(0o755)).unwrap();

        let err = update_in("gemini", dir.path(), env, async { false }).await.unwrap_err();
        assert_eq!(err, "Another update is already running. Try again in a moment.");
        assert_eq!(std::fs::read_to_string(&seen).unwrap(), "unset");
        let (level, line) = crate::util::test_log::find(&["gemini update stderr:", "Error: update already in progress"]).expect("missing stderr log");
        assert_eq!(level, log::Level::Warn, "{line}");
        let (level, line) = crate::util::test_log::find(&["[update] cli-failed provider=gemini via=self exitCode=1 code=update-in-progress"]).expect("missing cli-failed code");
        assert_eq!(level, log::Level::Warn, "{line}");
    }

    #[tokio::test]
    async fn refuses_an_assistant_it_does_not_update() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(update_in("@openai/codex", dir.path(), HashMap::new(), async { false }).await.err().as_deref(), Some("Scarlet can't update this assistant."));
    }
}
