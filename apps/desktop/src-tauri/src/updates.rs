use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

/// Where this copy of Scarlet gets its updates. A release build checks the release manifest it was built with. A build
/// made from source in `/Applications` is updated by the local main updater, which builds GitHub `main` (see
/// `scripts/update-macos.py`); on a Mac that has that updater turned on, it keeps the app even when a release was
/// installed over it. Any other copy (a dev build, a review build, the Windows PC's launcher builds) shows no updates.
#[derive(Clone, Copy, PartialEq, Eq, Debug, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Local,
    Release,
}

pub fn source(app: &AppHandle) -> Option<Source> {
    let local = socket_path(app).is_some();
    let local_enabled = local && local_updater_enabled(app);
    if local_enabled { return Some(Source::Local); }
    if crate::release_updates::configured(app) {
        let exe = std::env::current_exe().ok()?;
        if let Some(reason) = crate::release_updates::cannot_update_in_place(&exe) {
            log::warn!("release updates are off for this copy: {reason}");
            return None;
        }
        return Some(Source::Release);
    }
    (local && option_env!("SCARLET_RELEASE_CHANNEL").is_none()).then_some(Source::Local)
}

/// The local main updater's login item is installed (`update-macos.py enable`).
fn local_updater_enabled(app: &AppHandle) -> bool {
    let label = format!("{}.main-updater.plist", app.config().identifier);
    crate::util::home_dir().join("Library/LaunchAgents").join(label).exists()
}

pub fn socket_path(app: &AppHandle) -> Option<PathBuf> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    // A development build can be pointed at a stand-in updater folder to show each state of the update button.
    #[cfg(debug_assertions)]
    if let Some(folder) = std::env::var_os("SCARLET_UPDATER_DIR") {
        return Some(PathBuf::from(folder).join("ready.sock"));
    }
    let config = app.config();
    let bundle = format!("{}.app", config.product_name.as_deref()?);
    let macos = Path::new("/Applications").join(bundle).join("Contents/MacOS");
    if std::env::current_exe().ok()?.parent()? != macos {
        return None;
    }
    // Each separately named review build has its own updater namespace.
    let cache = app.path().app_cache_dir().ok()?;
    Some(cache.with_file_name(format!("{}.main-updater.noindex", config.identifier)).join("ready.sock"))
}

fn valid_revision(value: &str) -> bool {
    value.len() == 40 && value.bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

fn parse_release_version(value: &str) -> Option<(u128, u128, u128)> {
    let mut parts = value.split('.');
    let (Some(a), Some(b), Some(c), None) = (parts.next(), parts.next(), parts.next(), parts.next()) else {
        return None;
    };
    let valid_part = |part: &str| {
        !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()) && (part.len() == 1 || !part.starts_with('0'))
    };
    if !valid_part(a) || !valid_part(b) || !valid_part(c) {
        return None;
    }
    Some((a.parse().ok()?, b.parse().ok()?, c.parse().ok()?))
}

fn valid_release_version(value: &str) -> bool {
    parse_release_version(value).is_some()
}

/// The updater has no socket while idle. Report real polling faults, and rate-limit repeated ones.
type FaultKey = (&'static str, &'static str, i32);

fn update_faults() -> std::sync::MutexGuard<'static, std::collections::HashMap<FaultKey, Instant>> {
    use std::sync::{LazyLock, Mutex};
    static LAST: LazyLock<Mutex<std::collections::HashMap<FaultKey, Instant>>> = LazyLock::new(|| Mutex::new(std::collections::HashMap::new()));
    LAST.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// A fault is logged when it starts and then at most hourly while it lasts: a killed updater's leftovers would
/// otherwise repeat on every poll. A stage that works again forgets its faults, so the next one is logged at once.
fn update_fault(stage: &'static str, reason: &'static str, code: i32) {
    let mut last = update_faults();
    let key = (stage, reason, code);
    let at = Instant::now();
    if last.get(&key).is_some_and(|last| at.duration_since(*last) < Duration::from_secs(3600)) { return; }
    last.insert(key, at);
    log::warn!("[update] local-updater-failed stage={stage} reason={reason} code={code}");
}

fn update_recovered(stage: &'static str) {
    update_faults().retain(|(faulted, _, _), _| *faulted != stage);
}

#[cfg(target_os = "macos")]
async fn exchange(app: &AppHandle, operation: &'static str, message: String) -> Option<String> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let path = socket_path(app)?;
    let reply = async {
        let mut socket = tokio::net::UnixStream::connect(path).await.map_err(|e| ("connect", e))?;
        socket.write_all(message.as_bytes()).await.map_err(|e| ("write", e))?;
        let mut response = String::new();
        socket.take(65).read_to_string(&mut response).await.map_err(|e| ("read", e))?;
        Ok(response.trim_end().to_owned())
    };
    match tokio::time::timeout(Duration::from_secs(5), reply).await {
        Err(_) => update_fault(operation, "timeout", 0),
        Ok(Err(("connect", error))) if operation != "restart" && error.kind() == std::io::ErrorKind::NotFound => {},
        Ok(Err((stage, error))) => update_fault(operation, stage, error.raw_os_error().unwrap_or(0)),
        Ok(Ok(response)) => {
            let expected = match operation {
                "ready" => valid_revision(&response),
                "check" => response == "ok",
                "restart" => matches!(response.as_str(), "accepted" | "stale"),
                _ => false,
            };
            if expected { update_recovered(operation); } else { update_fault(operation, "invalid_reply", 0); }
            return expected.then_some(response);
        }
    }
    None
}

#[cfg(not(target_os = "macos"))]
async fn exchange(_app: &AppHandle, _operation: &'static str, _message: String) -> Option<String> {
    None
}

#[tauri::command]
pub async fn latest_update_revision(app: AppHandle) -> Result<String, String> {
    let mut git = tokio::process::Command::new("git");
    crate::util::hide_console(&mut git);
    git.args(["ls-remote", "--exit-code", "https://github.com/Forward-Future/scarlet.git", "refs/heads/main"])
        .current_dir(std::env::temp_dir())
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "Never")
        .env("GIT_ASKPASS", "")
        .env("SSH_ASKPASS", "")
        .kill_on_drop(true);
    let output = tokio::time::timeout(std::time::Duration::from_secs(30), git.output()).await
        .map_err(|_| {
            log::warn!("update check: git ls-remote gave no answer in 30 s");
            "The update check timed out. Try again."
        })?
        .map_err(|e| {
            log::warn!("update check: could not run git: {e}");
            "Couldn’t run Git to check for updates. Make sure Git is installed."
        })?;
    if !output.status.success() {
        let said = crate::util::stderr_tail_line(&String::from_utf8_lossy(&output.stderr)).unwrap_or_default();
        log::warn!("update check: git ls-remote failed ({}): {said}", output.status);
        return Err("Couldn’t check for updates. Check your connection and Git access to the Scarlet repository, then try again.".into());
    }
    let revision = main_revision(&String::from_utf8_lossy(&output.stdout)).ok_or_else(|| {
        log::warn!("update check: git ls-remote named no revision for main ({} bytes)", output.stdout.len());
        "GitHub returned an unexpected revision. Try again.".to_owned()
    })?;
    // A worker offering an older build can fetch main now, even between its scheduled checks.
    let _ = exchange(&app, "check", format!("check {revision}\n")).await;
    Ok(revision)
}

/// The revision `git ls-remote` printed for main: one line, the revision, a tab and the branch.
fn main_revision(stdout: &str) -> Option<String> {
    stdout.trim_end().split_once('\t')
        .filter(|(revision, name)| valid_revision(revision) && *name == "refs/heads/main")
        .map(|(revision, _)| revision.to_owned())
}

/// A build the updater has under way. `done` and `step` are shares of the whole build: what finished before the
/// current part began, and that part's own share, which is expected to take `step_seconds` from `step_started`.
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateBuild {
    revision: String,
    done: f64,
    step: f64,
    step_started: f64,
    step_seconds: f64,
}

#[derive(serde::Serialize)]
pub struct UpdateStatus {
    /// A verified build that installs on restart.
    pub(crate) ready: Option<String>,
    pub(crate) building: Option<UpdateBuild>,
    pub(crate) source: Option<Source>,
}

/// The updater writes this file while it builds and removes it when the build ends.
fn building(app: &AppHandle) -> Option<UpdateBuild> {
    let path = socket_path(app)?.with_file_name("status.json");
    // No part of a build runs longer than an hour, so an older file was left by an updater that was killed.
    let status = (|| -> std::io::Result<Option<UpdateBuild>> {
        let age = std::fs::metadata(&path)?.modified()?.elapsed().unwrap_or_default();
        if age > Duration::from_secs(3600) {
            update_fault("status", "stale", 0);
            return Ok(None);
        }
        let build = build_status(&std::fs::read(&path)?);
        if build.is_none() { update_fault("status", "invalid_status", 0); } else { update_recovered("status"); }
        Ok(build)
    })();
    match status {
        Ok(build) => build,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => { update_recovered("status"); None }
        Err(error) => {
            update_fault("status", "read", error.raw_os_error().unwrap_or(0));
            None
        }
    }
}

/// The build a status file describes, when it describes one under way.
fn build_status(raw: &[u8]) -> Option<UpdateBuild> {
    let status: serde_json::Value = serde_json::from_slice(raw).ok()?;
    if status.get("state")?.as_str()? != "building" {
        return None;
    }
    let build: UpdateBuild = serde_json::from_value(status).ok()?;
    let shares = [build.done, build.step, build.step_started, build.step_seconds];
    (valid_revision(&build.revision) && shares.iter().all(|n| n.is_finite() && *n >= 0.0)).then_some(build)
}

#[tauri::command]
pub async fn update_status(app: AppHandle) -> UpdateStatus {
    let source = app.try_state::<Source>().map(|source| *source);
    if source == Some(Source::Release) {
        let status = app.state::<crate::release_updates::ReleaseUpdates>().status();
        let building = status.downloading.map(|(version, done)| UpdateBuild { revision: version, done, step: 0.0, step_started: 0.0, step_seconds: 0.0 });
        return UpdateStatus { ready: status.ready, building, source };
    }
    let ready = exchange(&app, "ready", "ready\n".into()).await;
    UpdateStatus { ready, building: building(&app), source }
}

/// The editor asked from Settings: the newest release there is, or none when this is the newest. A release build only.
#[tauri::command]
pub async fn check_for_release(app: AppHandle) -> Result<Option<String>, String> {
    if app.try_state::<Source>().map(|source| *source) != Some(Source::Release) {
        return Err("This copy of Scarlet doesn’t update from releases.".into());
    }
    crate::release_updates::check_now(&app).await
}

/// Format a `YYYY-MM-DD-...md` fragment filename into `"December 5, 2026"`, when present.
fn date_from_changelog_filename(name: &str) -> Option<String> {
    const MONTHS: [&str; 12] = [
        "January", "February", "March", "April", "May", "June",
        "July", "August", "September", "October", "November", "December",
    ];
    let file = name.rsplit(['/', '\\']).next().unwrap_or(name);
    if !file.to_ascii_lowercase().ends_with(".md") || file.len() < 13 {
        return None;
    }
    let bytes = file.as_bytes();
    if bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    let year: u32 = file[0..4].parse().ok()?;
    let month: usize = file[5..7].parse().ok()?;
    let day: u32 = file[8..10].parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    Some(format!("{} {}, {}", MONTHS[month - 1], day, year))
}

/// Append per-PR changelog fragments ahead of `CHANGELOG.md` so the updater's parser sees every new bullet.
fn prepend_changelog_fragments(base: String, mut fragments: Vec<(String, String)>) -> String {
    fragments.retain(|(name, _)| !name.eq_ignore_ascii_case("readme.md"));
    if fragments.is_empty() {
        return base;
    }
    fragments.sort_by(|a, b| b.0.cmp(&a.0));
    let mut out = String::new();
    for (name, content) in fragments {
        let has_heading = content.lines().any(|line| line.trim_start().starts_with("## "));
        if !has_heading {
            if let Some(date) = date_from_changelog_filename(&name) {
                out.push_str("## ");
                out.push_str(&date);
                out.push_str("\n\n");
            }
        }
        out.push_str(content.trim());
        out.push_str("\n\n");
    }
    out.push_str(&base);
    out
}

async fn git_stdout(source: &Path, args: &[&str], timeout: Duration) -> Option<String> {
    let mut git = tokio::process::Command::new("git");
    crate::util::hide_console(&mut git);
    git.args(args).current_dir(source).kill_on_drop(true);
    let output = tokio::time::timeout(timeout, git.output()).await.ok()?.ok()?;
    output.status.success().then(|| String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

/// Map a stable `major.minor.patch` release version to a commit in the local updater's checkout, checking tags first
/// and then walking `package.json` version baselines along first-parent history using `release-version.mjs`'s rule.
async fn resolve_release_commit(source: &Path, version: &str) -> Option<String> {
    let target = parse_release_version(version)?;
    let tag_spec = format!("refs/tags/v{version}^{{commit}}");
    if let Some(commit) = git_stdout(source, &["rev-parse", "--verify", "--quiet", &tag_spec], Duration::from_secs(3)).await {
        if valid_revision(&commit) {
            return Some(commit);
        }
    }
    if git_stdout(source, &["rev-parse", "--is-shallow-repository"], Duration::from_secs(3)).await.as_deref() != Some("false") {
        return None;
    }
    let mut tips = Vec::new();
    for candidate in ["HEAD", "FETCH_HEAD"] {
        let spec = format!("{candidate}^{{commit}}");
        if let Some(commit) = git_stdout(source, &["rev-parse", "--verify", "--quiet", &spec], Duration::from_secs(3)).await {
            if valid_revision(&commit) && !tips.contains(&commit) {
                tips.push(commit);
            }
        }
    }
    for start in tips {
        let mut tip = start;
        for _ in 0..64 {
            let anchor = match git_stdout(
                source,
                &["log", "--first-parent", "-1", "-G", "^  \"version\":", "--format=%H", &tip, "--", "package.json"],
                Duration::from_secs(3),
            ).await {
                Some(found) if valid_revision(&found) => found,
                _ => break,
            };
            let pkg_spec = format!("{anchor}:package.json");
            let pkg = git_stdout(source, &["show", &pkg_spec], Duration::from_secs(3)).await?;
            let base_str = serde_json::from_str::<serde_json::Value>(&pkg).ok()?.get("version")?.as_str()?.to_owned();
            let base = parse_release_version(&base_str)?;
            let range = format!("{anchor}..{tip}");
            let distance: u128 = git_stdout(source, &["rev-list", "--first-parent", "--count", &range], Duration::from_secs(3)).await?.parse().ok()?;
            let top_patch = base.2.checked_add(distance)?;
            if target.0 == base.0 && target.1 == base.1 && target.2 >= base.2 && target.2 <= top_patch {
                let steps_back = top_patch - target.2;
                let spec = if steps_back == 0 {
                    format!("{tip}^{{commit}}")
                } else {
                    format!("{tip}~{steps_back}^{{commit}}")
                };
                if let Some(commit) = git_stdout(source, &["rev-parse", "--verify", "--quiet", &spec], Duration::from_secs(3)).await {
                    if valid_revision(&commit) {
                        return Some(commit);
                    }
                }
            }
            if target > (base.0, base.1, top_patch) {
                break;
            }
            let parents = git_stdout(source, &["rev-list", "--parents", "-n", "1", &anchor], Duration::from_secs(3)).await?;
            let Some(parent) = parents.split_whitespace().nth(1).filter(|p| valid_revision(p)) else { break };
            tip = parent.to_owned();
        }
    }
    None
}

fn parse_cat_file_batch(raw: &[u8], count: usize) -> Vec<Option<String>> {
    let mut results = Vec::with_capacity(count);
    let mut pos = 0;
    for _ in 0..count {
        let Some(nl) = raw[pos..].iter().position(|&b| b == b'\n') else { break };
        let header = String::from_utf8_lossy(&raw[pos..pos + nl]);
        let header = header.strip_suffix('\r').unwrap_or(&header);
        pos += nl + 1;
        if header.ends_with(" missing") {
            results.push(None);
            continue;
        }
        let mut parts = header.split(' ');
        let (Some(_oid), Some(kind), Some(size_str), None) = (parts.next(), parts.next(), parts.next(), parts.next()) else {
            break;
        };
        let Ok(size) = size_str.parse::<usize>() else { break };
        if pos.saturating_add(size) > raw.len() {
            break;
        }
        if kind == "blob" {
            results.push(Some(String::from_utf8_lossy(&raw[pos..pos + size]).into_owned()));
        } else {
            results.push(None);
        }
        pos += size;
        if raw.get(pos) == Some(&b'\n') {
            pos += 1;
        }
    }
    results
}

async fn read_changelog_at_commit(source: &Path, commit: &str) -> Result<String, String> {
    use std::process::Stdio;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let tree_spec = format!("{commit}:changelog");
    let names: Vec<String> = git_stdout(source, &["ls-tree", "--name-only", &tree_spec], Duration::from_secs(3))
        .await
        .map(|list| {
            list.lines()
                .map(str::trim)
                .filter(|name| name.to_ascii_lowercase().ends_with(".md") && !name.eq_ignore_ascii_case("readme.md"))
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();

    let mut input = format!("{commit}:CHANGELOG.md\n");
    for name in &names {
        input.push_str(commit);
        input.push_str(":changelog/");
        input.push_str(name);
        input.push('\n');
    }

    let mut git = tokio::process::Command::new("git");
    crate::util::hide_console(&mut git);
    git.args(["cat-file", "--batch"])
        .current_dir(source)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let mut child = git.spawn().map_err(|err| format!("Couldn't read the update's changelog: {err}"))?;
    let mut stdin = child.stdin.take();
    let mut stdout = child.stdout.take();
    let run = async {
        let write = async {
            if let Some(mut stream) = stdin.take() {
                stream.write_all(input.as_bytes()).await?;
                stream.shutdown().await?;
            }
            std::io::Result::Ok(())
        };
        let read = async {
            let mut buf = Vec::new();
            if let Some(mut stream) = stdout.take() {
                stream.read_to_end(&mut buf).await?;
            }
            std::io::Result::Ok(buf)
        };
        let (write_res, read_res) = tokio::join!(write, read);
        let _ = write_res;
        let bytes = read_res?;
        let status = child.wait().await?;
        std::io::Result::Ok((status, bytes))
    };
    let (status, bytes) = tokio::time::timeout(Duration::from_secs(10), run).await
        .map_err(|_| "Reading the update's changelog took too long.".to_owned())?
        .map_err(|err| format!("Couldn't read the update's changelog: {err}"))?;
    if !status.success() {
        return Ok(String::new());
    }
    let mut parsed = parse_cat_file_batch(&bytes, 1 + names.len()).into_iter();
    let base = parsed.next().flatten().unwrap_or_default();
    let fragments = names.into_iter().zip(parsed)
        .filter_map(|(name, content)| content.map(|text| (name, text)))
        .collect();
    Ok(prepend_changelog_fragments(base, fragments))
}

async fn fetch_release_changelog(version: &str) -> Option<String> {
    if cfg!(test) || option_env!("SCARLET_RELEASE_CHANNEL") == Some("early-access") || !valid_release_version(version) {
        return None;
    }
    let url = format!("https://github.com/Forward-Future/scarlet/releases/download/v{version}/latest.json");
    let client = reqwest::Client::builder()
        .https_only(true)
        .user_agent(concat!("Scarlet/", env!("CARGO_PKG_VERSION")))
        .timeout(Duration::from_secs(10))
        .build()
        .ok()?;
    let body: serde_json::Value = client.get(&url).send().await.ok()?.error_for_status().ok()?.json().await.ok()?;
    if body.get("version").and_then(serde_json::Value::as_str) != Some(version) {
        return None;
    }
    body.get("notes").and_then(serde_json::Value::as_str).map(str::to_owned)
}

/// The changelog of a pending build or stable release, read from the release updater, the local updater's checkout
/// (`CHANGELOG.md` plus `changelog/*.md`), or the published release manifest when a linked computer is ahead.
#[tauri::command]
pub async fn update_changelog(app: AppHandle, revision: String) -> Result<String, String> {
    if let Some(updates) = app.try_state::<crate::release_updates::ReleaseUpdates>() {
        let local = updates.changelog(&revision);
        if !local.is_empty() {
            return Ok(local);
        }
        return Ok(fetch_release_changelog(&revision).await.unwrap_or_default());
    }
    let source = socket_path(&app).map(|socket| socket.with_file_name("source")).filter(|path| path.is_dir());
    if valid_revision(&revision) {
        let Some(source) = source else { return Ok(String::new()) };
        return read_changelog_at_commit(&source, &revision).await;
    }
    if valid_release_version(&revision) {
        if let Some(source) = source {
            if let Some(commit) = resolve_release_commit(&source, &revision).await {
                let text = read_changelog_at_commit(&source, &commit).await?;
                if !text.is_empty() {
                    return Ok(text);
                }
            }
        }
        return Ok(fetch_release_changelog(&revision).await.unwrap_or_default());
    }
    Err("Invalid update revision.".into())
}

#[tauri::command]
pub async fn restart_for_update(app: AppHandle, revision: String) -> Result<(), String> {
    restart_into(app, revision, true).await
}

#[cfg(all(target_os = "macos", any(not(debug_assertions), test)))]
const SIGNING_REQUIREMENT: &str = "identifier \"com.forwardfuture.scarlet\" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = \"7QD2M4T98P\"";

/// Guard against older local `update-macos.py` helpers that still stage ad-hoc-signed builds.
/// Replacing Scarlet with a build lacking its Developer ID identity breaks macOS TCC permissions on every update.
#[cfg(all(target_os = "macos", any(not(debug_assertions), test)))]
async fn verify_local_pending_signature(pending: &Path) -> Result<(), String> {
    use std::process::Stdio;
    let meta = match std::fs::symlink_metadata(pending) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => {
            log::warn!("restart for an update refused: couldn't inspect pending bundle: {error}");
            return Err("Couldn’t verify the pending update’s Mac signature. Try again or switch this Mac to the signed Scarlet release.".into());
        }
    };
    if meta.file_type().is_symlink() {
        log::warn!("restart for an update refused: pending bundle is a symlink");
        return Err("This update isn’t a valid signed Scarlet app. Switch this Mac to the signed Scarlet release instead.".into());
    }
    let mut cmd = tokio::process::Command::new("/usr/bin/codesign");
    cmd.arg("--verify")
        .arg(format!("-R={SIGNING_REQUIREMENT}"))
        .arg(pending)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let status = tokio::time::timeout(Duration::from_secs(10), cmd.status()).await
        .map_err(|_| {
            log::warn!("restart for an update refused: verifying pending signature timed out");
            "Couldn’t verify the pending update’s Mac signature. Try again or switch this Mac to the signed Scarlet release.".to_owned()
        })?
        .map_err(|error| {
            log::warn!("restart for an update refused: couldn't run codesign: {error}");
            "Couldn’t verify the pending update’s Mac signature. Try again or switch this Mac to the signed Scarlet release.".to_owned()
        })?;
    if !status.success() {
        log::warn!("restart for an update refused: pending bundle does not match Scarlet's Developer ID requirement");
        return Err("This update isn’t signed with Scarlet’s Mac developer certificate, so installing it would reset folder permissions. Switch this Mac to the signed Scarlet release instead.".into());
    }
    Ok(())
}

/// Install `revision` and restart into it. Pressed here (`ask`), work under way is named first and the editor can
/// cancel; asked from another of the editor's computers, nobody is here to answer, and that work carries on once
/// Scarlet reopens, as after any restart.
pub async fn restart_into(app: AppHandle, revision: String, ask: bool) -> Result<(), String> {
    if app.try_state::<Source>().is_some_and(|source| *source == Source::Release) {
        log::info!("restart requested via update restart ({revision}){}", if ask { "" } else { " from another computer" });
        if ask && !crate::quit::confirm_if_busy(&app, crate::quit::Leaving::Restart).await {
            log::info!("restart for update {revision} postponed: the editor chose Cancel");
            return Err("Update postponed.".into());
        }
        if ask { crate::quit::flush_saves(&app).await?; }
        return tauri::async_runtime::spawn_blocking(move || crate::release_updates::restart(&app, &revision)).await
            .map_err(|e| {
                log::error!("release update: restart to install did not finish: {e}");
                e.to_string()
            })?;
    }
    if !valid_revision(&revision) {
        log::warn!("restart for an update refused: not a revision");
        return Err("Invalid update revision.".into());
    }
    #[cfg(all(target_os = "macos", not(debug_assertions), not(test)))]
    if app.config().identifier == "com.forwardfuture.scarlet" {
        if let Some(socket) = socket_path(&app) {
            verify_local_pending_signature(&socket.with_file_name("pending")).await?;
        }
    }
    if ask { crate::quit::flush_saves(&app).await?; }
    match exchange(&app, "restart", format!("restart {revision}\n")).await.as_deref() {
        Some("accepted") => {}
        answer => {
            log::warn!("restart to install {revision} refused: the updater answered {answer:?}");
            return Err("This update is no longer ready. Scarlet will check again.".into());
        }
    }
    log::info!("restarting to install {revision}");
    // Normal exit stops the host and engine. The external worker reopens the installed app.
    app.exit(0);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const REVISION: &str = "2221674a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e";

    #[test]
    fn takes_only_a_full_lowercase_revision() {
        assert!(valid_revision(REVISION));
        for bad in ["", "2221674", &REVISION[..39], &format!("{REVISION}0"), &REVISION.to_uppercase(), &REVISION.replace('a', "g"), &format!("{} ", &REVISION[..39]), "restart 22216\naccepted"] {
            assert!(!valid_revision(bad), "accepted {bad:?}");
        }
    }

    #[test]
    fn reads_mains_revision_from_what_git_prints() {
        assert_eq!(main_revision(&format!("{REVISION}\trefs/heads/main\n")).as_deref(), Some(REVISION));
        assert_eq!(main_revision(&format!("{REVISION}\trefs/heads/main")).as_deref(), Some(REVISION));
        // Another branch, a tag, a second line, an abbreviated revision or no answer at all is not main's revision.
        assert_eq!(main_revision(&format!("{REVISION}\trefs/heads/maintenance\n")), None);
        assert_eq!(main_revision(&format!("{REVISION}\trefs/tags/main\n")), None);
        assert_eq!(main_revision(&format!("{REVISION}\trefs/heads/main\n{REVISION}\trefs/heads/other\n")), None);
        assert_eq!(main_revision(&format!("{REVISION} refs/heads/main\n")), None);
        assert_eq!(main_revision("2221674\trefs/heads/main\n"), None);
        assert_eq!(main_revision(""), None);
    }

    #[test]
    fn reads_a_build_under_way_from_the_updaters_status_file() {
        let status = |change: &dyn Fn(&mut serde_json::Value)| {
            let mut status = serde_json::json!({ "state": "building", "revision": REVISION, "done": 0.25, "step": 0.5, "stepStarted": 1_762_600_000.5, "stepSeconds": 240 });
            change(&mut status);
            build_status(status.to_string().as_bytes())
        };
        let build = status(&|_| {}).expect("a build under way");
        assert_eq!((build.revision.as_str(), build.done, build.step, build.step_started, build.step_seconds), (REVISION, 0.25, 0.5, 1_762_600_000.5, 240.0));
        // The window gets it under the names the updater wrote.
        assert_eq!(serde_json::to_value(&build).unwrap()["stepSeconds"], serde_json::json!(240.0));
        // Any other state, a revision that isn't one, a share below zero or a missing figure is no build to show.
        assert!(status(&|s| s["state"] = "failed".into()).is_none());
        assert!(status(&|s| s["state"] = serde_json::Value::Null).is_none());
        assert!(status(&|s| s["revision"] = "main".into()).is_none());
        assert!(status(&|s| s["done"] = (-0.1).into()).is_none());
        assert!(status(&|s| s["step"] = "half".into()).is_none());
        assert!(status(&|s| { s.as_object_mut().unwrap().remove("stepSeconds"); }).is_none());
        assert!(build_status(b"").is_none());
        assert!(build_status(b"{\"state\":\"building\"").is_none());
        assert!(build_status(b"[]").is_none());
    }

    #[test]
    fn combines_changelog_fragments_ahead_of_base_and_ignores_readme() {
        assert_eq!(date_from_changelog_filename("2026-12-05-faster-merges.md").as_deref(), Some("December 5, 2026"));
        assert_eq!(date_from_changelog_filename("README.md"), None);
        let merged = prepend_changelog_fragments(
            "# Changelog\n\n## December 4, 2026\n\n- Old.\n".into(),
            vec![
                ("README.md".into(), "- Ignore me.\n".into()),
                ("2026-12-05-fast.md".into(), "- Fragment item.\n".into()),
            ],
        );
        assert!(merged.starts_with("## December 5, 2026\n\n- Fragment item."));
        assert!(merged.contains("## December 4, 2026\n\n- Old."));
        assert!(!merged.contains("Ignore me"));
    }

    #[test]
    fn validates_stable_release_versions_strictly() {
        for ok in ["0.0.0", "0.1.4", "0.1.1531", "12.34.567"] {
            assert!(valid_release_version(ok), "rejected {ok:?}");
        }
        for bad in ["", "0.1", "0.1.2.3", "v0.1.1531", "01.1.1", "0.01.1", "0.1.01", "0.1.1-beta", "../0.1.1", "0.1.1\n"] {
            assert!(!valid_release_version(bad), "accepted {bad:?}");
        }
    }

    #[tokio::test]
    async fn resolves_release_versions_and_reads_changelog_fragments_in_one_batch() {
        use std::process::Command;
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path();
        let git = |args: &[&str]| {
            let out = Command::new("git")
                .args(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"])
                .args(args)
                .current_dir(repo)
                .output()
                .unwrap();
            assert!(out.status.success(), "git {args:?} failed: {}", String::from_utf8_lossy(&out.stderr));
            String::from_utf8_lossy(&out.stdout).trim().to_owned()
        };
        git(&["init", "-b", "main"]);
        std::fs::write(repo.join("package.json"), "{\n  \"version\": \"0.1.4\"\n}\n").unwrap();
        std::fs::write(repo.join("CHANGELOG.md"), "# Changelog\n\n## December 19, 2026\n\n- Old.\n").unwrap();
        git(&["add", "."]);
        git(&["commit", "-m", "Base 0.1.4"]);
        let v4 = git(&["rev-parse", "HEAD"]);
        std::fs::create_dir(repo.join("changelog")).unwrap();
        std::fs::write(repo.join("changelog/README.md"), "- Ignored.\n").unwrap();
        std::fs::write(repo.join("changelog/2026-12-20-first.md"), "- First release line.\n").unwrap();
        git(&["add", "."]);
        git(&["commit", "-m", "Release 0.1.5"]);
        let v5 = git(&["rev-parse", "HEAD"]);
        std::fs::write(repo.join("changelog/2026-12-20-second.md"), "## December 20, 2026\n\n- Newer main line.\n").unwrap();
        git(&["add", "."]);
        git(&["commit", "-m", "Main 0.1.6"]);
        let v6 = git(&["rev-parse", "HEAD"]);
        // Also test a newer version baseline bump on main and a tagged commit.
        std::fs::write(repo.join("package.json"), "{\n  \"version\": \"0.2.0\"\n}\n").unwrap();
        git(&["add", "package.json"]);
        git(&["commit", "-m", "Bump 0.2.0"]);
        let v20 = git(&["rev-parse", "HEAD"]);
        git(&["tag", "v0.1.5", &v5]);

        assert_eq!(resolve_release_commit(repo, "0.1.4").await.as_deref(), Some(v4.as_str()));
        assert_eq!(resolve_release_commit(repo, "0.1.5").await.as_deref(), Some(v5.as_str()));
        assert_eq!(resolve_release_commit(repo, "0.1.6").await.as_deref(), Some(v6.as_str()));
        assert_eq!(resolve_release_commit(repo, "0.2.0").await.as_deref(), Some(v20.as_str()));
        assert_eq!(resolve_release_commit(repo, "0.2.1").await, None);
        assert_eq!(resolve_release_commit(repo, "0.1.7").await, None);
        assert_eq!(resolve_release_commit(repo, "not-a-version").await, None);

        let text = read_changelog_at_commit(repo, &v5).await.unwrap();
        assert!(text.contains("## December 20, 2026\n\n- First release line."));
        assert!(text.contains("- Old."));
        assert!(!text.contains("Newer main line."));
        assert!(!text.contains("Ignored."));

        assert_eq!(read_changelog_at_commit(repo, REVISION).await.unwrap(), "");
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn rejects_unsigned_or_ad_hoc_pending_local_updates() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        // Missing pending bundle leaves the handshake to answer "stale".
        assert!(verify_local_pending_signature(&dir.path().join("missing.app")).await.is_ok());

        // Unsigned or ad-hoc-signed directories must be rejected so TCC permissions stay intact.
        let unsigned = dir.path().join("Unsigned.app");
        std::fs::create_dir(&unsigned).unwrap();
        let err = verify_local_pending_signature(&unsigned).await.unwrap_err();
        assert!(err.contains("folder permissions"), "{err}");

        // Symlinks are rejected without following them.
        let link = dir.path().join("Link.app");
        symlink(&unsigned, &link).unwrap();
        let err = verify_local_pending_signature(&link).await.unwrap_err();
        assert!(err.contains("signed Scarlet app"), "{err}");
    }
}
