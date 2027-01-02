//! Updates for an installed release: Scarlet checks the release manifest it was built with, downloads a newer
//! release in the background, verifies its signature and offers to restart into it. Quitting installs it silently on
//! macOS; on Windows and Linux, where installing shows an installer or password prompt, only Restart to update
//! installs it.
//!
//! Only a release build has a manifest to check: CI writes `plugins.updater` (the manifest's address and the public
//! key releases are signed with) into the build's configuration. A build made from source has none, and is updated the
//! way it was built (`updates.rs`).

use std::fs::File;
use std::io::{Read, Seek, Write};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use ring::digest;
use tauri::{AppHandle, Manager};
use tauri_plugin_updater::{OnBeforeRequest, Update, Updater, UpdaterExt};

/// Long enough after launch that the check doesn't compete with opening the project.
const FIRST_CHECK: Duration = Duration::from_secs(20);
const CHECK_EVERY: Duration = Duration::from_secs(5 * 60);

/// How long a release that failed to download, verify or stage waits before it downloads again: the next check after
/// the first failure, then an hour, then six hours.
fn retry_after(failures: u32) -> Duration {
    match failures {
        0 | 1 => CHECK_EVERY,
        2 => Duration::from_secs(60 * 60),
        _ => Duration::from_secs(6 * 60 * 60),
    }
}

/// Whether `version` failed recently enough that it waits rather than downloading again.
fn waits(failed: &Option<(String, u32, Instant)>, version: &str, now: Instant) -> bool {
    failed.as_ref().is_some_and(|(failed, failures, at)| failed == version && now.duration_since(*at) < retry_after(*failures))
}

/// Which Linux package manager manages an installed Scarlet release.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum LinuxPackageManager {
    /// Ubuntu/Debian `.deb` installed with `apt-get` (`install-update.sh ... deb`).
    Apt,
    /// Fedora `.rpm` installed with `dnf` (`install-update.sh ... rpm`).
    Dnf,
}

impl LinuxPackageManager {
    fn detect() -> Option<Self> {
        if !cfg!(target_os = "linux") {
            return None;
        }
        // A Fedora machine can have apt installed too. Ask who owns the installed executable
        // before choosing both the download and the installer. Avoid spawning tools on each poll.
        static MANAGER: std::sync::OnceLock<Option<LinuxPackageManager>> = std::sync::OnceLock::new();
        *MANAGER.get_or_init(|| Self::detect_from(
            Path::new(LINUX_APT).exists(),
            Path::new(LINUX_DNF5).exists() || Path::new(LINUX_DNF).exists(),
            |manager| {
                let (program, flag) = match manager {
                    Self::Apt => ("/usr/bin/dpkg-query", "-S"),
                    Self::Dnf => ("/usr/bin/rpm", "-qf"),
                };
                std::process::Command::new(program)
                    .args([flag, LINUX_INSTALLED_EXE])
                    .output()
                    .is_ok_and(|out| out.status.success())
            },
        ))
    }

    fn detect_from(has_apt: bool, has_dnf: bool, owns: impl Fn(Self) -> bool) -> Option<Self> {
        match (has_apt, has_dnf) {
            (true, false) => Some(Self::Apt),
            (false, true) => Some(Self::Dnf),
            (true, true) => match (owns(Self::Apt), owns(Self::Dnf)) {
                (true, false) => Some(Self::Apt),
                (false, true) => Some(Self::Dnf),
                _ => None,
            },
            (false, false) => None,
        }
    }

    fn target(self) -> &'static str {
        match (self, cfg!(target_arch = "aarch64")) {
            (Self::Apt, false) => "linux-x86_64-deb",
            (Self::Apt, true) => "linux-aarch64-deb",
            (Self::Dnf, false) => "linux-x86_64-rpm",
            (Self::Dnf, true) => "linux-aarch64-rpm",
        }
    }

    fn format(self) -> &'static str {
        match self {
            Self::Apt => "deb",
            Self::Dnf => "rpm",
        }
    }

    fn matches_magic(self, bytes: &[u8]) -> bool {
        match self {
            Self::Apt => bytes.starts_with(b"!<arch>\ndebian-binary"),
            Self::Dnf => bytes.starts_with(&[0xED, 0xAB, 0xEE, 0xDB]),
        }
    }

    fn bad_magic_error(self) -> &'static str {
        match self {
            Self::Apt => "the release's Ubuntu download isn't a Debian package",
            Self::Dnf => "the release's Fedora download isn't an RPM package",
        }
    }
}

/// Supported Linux package managers for in-app updates (`install-update.sh`). Elsewhere, such as Arch, the system's own
/// package manager installed this copy and updates it.
const LINUX_APT: &str = "/usr/bin/apt-get";
const LINUX_DNF: &str = "/usr/bin/dnf";
const LINUX_DNF5: &str = "/usr/bin/dnf5";

/// Where the Linux packages put the app. A copy anywhere else wasn't installed from them and can't be updated with them.
const LINUX_INSTALLED_EXE: &str = "/usr/bin/scarlet-desktop";

/// The window's words when the editor closed Linux's password prompt instead of installing.
const LINUX_CANCELED: &str = "Update canceled. Choose Restart to update to try again.";

/// The updater sets no time limit of its own, so a server that takes the connection and then goes quiet would hold a
/// check, and every one after it, until Scarlet quits. A release can take many minutes to download on a healthy
/// connection, so only a stalled transfer times out: each successful read starts a fresh interval.
fn stall_limits(idle: Duration) -> OnBeforeRequest {
    Arc::new(move |client| client.connect_timeout(Duration::from_secs(30)).read_timeout(idle))
}

fn updater(app: &AppHandle) -> tauri_plugin_updater::Result<Updater> {
    let builder = app.updater_builder();
    let builder = if cfg!(target_os = "linux") {
        let manager = LinuxPackageManager::detect()
            .ok_or_else(|| std::io::Error::other("Cannot identify the Linux package that installed Scarlet"))?;
        builder.target(manager.target())
    } else {
        builder
    };
    let limits = stall_limits(Duration::from_secs(60));
    builder.configure_client(move |client| limits(client)).build()
}

/// Whether this build was made with a release manifest to update from.
pub fn configured(app: &AppHandle) -> bool {
    app.config().plugins.0.get("updater").is_some_and(|updater| updater.get("pubkey").is_some())
}

/// Why this copy can't replace itself, when it can't. A Mac app opened from its disk image or from Downloads before it
/// was moved runs from a read-only copy that macOS made, and an update would go nowhere.
pub fn cannot_update_in_place(exe: &Path) -> Option<&'static str> {
    cannot_update_with(exe, LinuxPackageManager::detect())
}

fn cannot_update_with(exe: &Path, linux_pkg: Option<LinuxPackageManager>) -> Option<&'static str> {
    let path = exe.to_string_lossy();
    if cfg!(target_os = "macos") && path.contains("/AppTranslocation/") {
        return Some("it runs from a copy macOS made because it wasn't moved to Applications");
    }
    if cfg!(target_os = "macos") && path.starts_with("/Volumes/") && exe.ancestors().find(|p| p.extension().is_some_and(|ext| ext == "app"))
        .and_then(Path::parent).is_some_and(|parent| tempfile::tempfile_in(parent).is_err()) {
        return Some("it runs from a read-only volume");
    }
    if cfg!(target_os = "linux") && exe != Path::new(LINUX_INSTALLED_EXE) {
        return Some("it wasn't installed from Scarlet's Linux package");
    }
    if cfg!(target_os = "linux") && linux_pkg.is_none() {
        return Some("your system's package manager installed it, so it updates from there");
    }
    None
}

#[derive(Default)]
struct Inner {
    /// A verified release that installs on restart, and where its package is.
    ready: Option<(Update, Arc<Package>)>,
    /// The release being downloaded: its version, bytes received, total size if known, and release notes.
    downloading: Option<(String, u64, Option<u64>, Option<String>)>,
    installing: bool,
    /// The release whose download last failed, how many times in a row, and when.
    failed: Option<(String, u32, Instant)>,
    /// The editor chose Restart to update on Windows, where the release installs as Scarlet exits.
    relaunch: bool,
    /// What the last periodic check said in the log, so a check every few minutes writes only what changed.
    noted: Option<String>,
}

/// Log what a periodic check found when it differs from what the last one said.
fn note(inner: &mut Inner, line: String) {
    if remember_note(inner, line) {
        log::info!("{}", inner.noted.as_deref().unwrap_or_default());
    }
}

/// Log a periodic check error only when it differs from what the last check logged, so transient network outages don't spam every 5 minutes.
fn note_warn(inner: &mut Inner, line: String) {
    if remember_note(inner, line) {
        log::warn!("{}", inner.noted.as_deref().unwrap_or_default());
    }
}

fn remember_note(inner: &mut Inner, line: String) -> bool {
    if inner.noted.as_deref() == Some(line.as_str()) {
        return false;
    }
    inner.noted = Some(line);
    true
}

#[derive(Default)]
pub struct ReleaseUpdates {
    inner: Arc<Mutex<Inner>>,
    wake: tokio::sync::Notify,
    /// One check at a time, whether the timer or the editor asked for it.
    checking: tokio::sync::Mutex<()>,
}

/// What the window shows: the version that installs on restart, and the one under way with how much of it is here.
pub struct Status {
    pub ready: Option<String>,
    pub downloading: Option<(String, f64)>,
}

impl ReleaseUpdates {
    pub fn changelog(&self, version: &str) -> String {
        let inner = self.inner.lock().unwrap();
        inner.ready.as_ref().filter(|(update, _)| update.version == version)
            .and_then(|(update, _)| update.body.clone())
            .or_else(|| inner.downloading.as_ref().filter(|(downloading, _, _, _)| downloading == version)
                .and_then(|(_, _, _, notes)| notes.clone()))
            .unwrap_or_default()
    }

    pub fn status(&self) -> Status {
        let inner = self.inner.lock().unwrap();
        Status {
            ready: inner.ready.as_ref().map(|(update, _)| update.version.clone()),
            downloading: inner.downloading.as_ref().map(|(version, received, total, _)| (version.clone(), share(*received, *total))),
        }
    }
}

/// How much of a download is here, as a share. Without a size from the server it stays at the start.
fn share(received: u64, total: Option<u64>) -> f64 {
    match total {
        Some(total) if total > 0 => (received as f64 / total as f64).clamp(0.0, 1.0),
        _ => 0.0,
    }
}

/// Check now and then for as long as the app runs, and download what's newer.
pub fn start(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let updates = app.state::<ReleaseUpdates>();
        tokio::select! { _ = tokio::time::sleep(FIRST_CHECK) => {}, _ = updates.wake.notified() => {} }
        loop {
            if let Err(error) = check(&app).await {
                note_warn(&mut updates.inner.lock().unwrap(), format!("release update: {error}"));
            }
            tokio::select! { _ = tokio::time::sleep(CHECK_EVERY) => {}, _ = updates.wake.notified() => {} }
        }
    });
}

/// The newest release the manifest offers, when it is newer than this one, downloaded and verified.
async fn check(app: &AppHandle) -> Result<Option<String>, String> {
    let updates = app.state::<ReleaseUpdates>();
    let _one = updates.checking.lock().await;
    let found = updater(app).map_err(|e| format!("no updater: {e}"))?.check().await.map_err(|e| format!("check failed: {e}"))?;
    let Some(update) = found else {
        note(&mut updates.inner.lock().unwrap(), format!("release update: none newer than {}", app.package_info().version));
        return Ok(None);
    };
    let version = update.version.clone();
    if let Some(ready) = updates.status().ready {
        if ready.parse::<semver::Version>().ok() >= version.parse::<semver::Version>().ok() {
            note(&mut updates.inner.lock().unwrap(), format!("release update: found {version}; {ready} is already ready to install"));
            return Ok(Some(ready));
        }
    }
    {
        let mut inner = updates.inner.lock().unwrap();
        if waits(&inner.failed, &version, Instant::now()) {
            let failures = inner.failed.as_ref().map_or(0, |(_, failures, _)| *failures);
            let line = format!(
                "release update: found {version}; skipped for now, its download failed {failures} time(s) in a row (waits up to {} between tries)",
                crate::util::human_duration(retry_after(failures))
            );
            note(&mut inner, line);
            return Ok(None);
        }
        inner.downloading = Some((version.clone(), 0, None, update.body.clone()));
        // The download writes its own lines. Whatever the next check finds is news again.
        inner.noted = None;
    }
    log::info!("release update: downloading {version} (running {})", update.current_version);
    let started = Instant::now();
    let progress = updates.inner.clone();
    // The package is checked against the release's signature before it comes back.
    let downloaded = update.download(move |chunk, total| {
        if let Some((_, received, size, _)) = progress.lock().unwrap().downloading.as_mut() {
            *received += chunk as u64;
            *size = total;
        }
    }, || {}).await;
    let took = crate::util::human_duration(started.elapsed());
    let size = downloaded.as_ref().map_or(0, Vec::len);
    let kept = downloaded.map_err(|e| format!("download of {version} failed after {took}: {e}")).and_then(|bytes| keep(&bytes));
    let mut inner = updates.inner.lock().unwrap();
    inner.downloading = None;
    let file = match kept {
        Ok(file) => file,
        Err(error) => {
            let failures = match &inner.failed {
                Some((failed, failures, _)) if *failed == version => failures + 1,
                _ => 1,
            };
            inner.failed = Some((version, failures, Instant::now()));
            return Err(error);
        }
    };
    inner.failed = None;
    // The release on offer until now gives way to the newer one.
    if !inner.installing {
        inner.ready = Some((update, file));
        log::info!("release update: {version} is ready to install (downloaded {size} bytes in {took})");
    }
    Ok(Some(version))
}

/// A release that was downloaded and checked against its signature. Its file disappears when the process exits, including
/// after the Windows installer takes over. Other programs the editor runs can still reach it meanwhile, so it is installed
/// only while it is what was checked.
struct Package {
    file: Mutex<File>,
    sha256: String,
}

fn sha256(bytes: &[u8]) -> String {
    digest::digest(&digest::SHA256, bytes).as_ref().iter().map(|byte| format!("{byte:02x}")).collect()
}

fn keep(bytes: &[u8]) -> Result<Arc<Package>, String> {
    let mut file = tempfile::tempfile().map_err(|e| e.to_string())?;
    file.write_all(bytes).map_err(|e| format!("couldn’t stage the update: {e}"))?;
    Ok(Arc::new(Package { file: Mutex::new(file), sha256: sha256(bytes) }))
}

impl Package {
    fn read(&self) -> Result<Vec<u8>, String> {
        let mut file = self.file.lock().unwrap();
        file.rewind().map_err(|e| e.to_string())?;
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes).map_err(|e| e.to_string())?;
        if sha256(&bytes) != self.sha256 {
            return Err("the update changed after Scarlet checked it".into());
        }
        Ok(bytes)
    }
}

fn install(update: Update, package: &Package) -> Result<(), String> {
    let bytes = package.read()?;
    if cfg!(target_os = "linux") {
        let manager = LinuxPackageManager::detect()
            .ok_or_else(|| "your system's package manager installed it, so it updates from there".to_owned())?;
        return linux_install(manager, &bytes, &package.sha256);
    }
    update.install(bytes).map_err(|e| e.to_string())
}

/// What installs the release on Linux (Ubuntu `.deb` or Fedora `.rpm`), as root. The Linux desktop workflow installs a
/// newer package over the installed one with this same script.
const LINUX_INSTALL: &str = include_str!("../linux/install-update.sh");

/// Install the verified `.deb` or `.rpm`, asking for the editor's password with polkit (`pkexec`). The package goes to
/// the script through a pipe, never as a file the editor's other programs could swap while the prompt is up.
fn linux_install(manager: LinuxPackageManager, bytes: &[u8], sha256: &str) -> Result<(), String> {
    if !manager.matches_magic(bytes) {
        return Err(manager.bad_magic_error().into());
    }
    let mut child = std::process::Command::new("/usr/bin/pkexec")
        .args(["/bin/sh", "-c", LINUX_INSTALL, "scarlet-update", sha256, manager.format()])
        .stdin(std::process::Stdio::piped()).spawn().map_err(|e| format!("couldn’t start pkexec: {e}"))?;
    // A closed prompt or a failed install stops reading early; how it ended says why.
    let sent = child.stdin.take().map(|mut stdin| stdin.write_all(bytes));
    let status = child.wait().map_err(|e| format!("couldn’t wait for pkexec: {e}"))?;
    match status.code() {
        Some(0) => Ok(()),
        // pkexec's answer when the editor closed the password prompt.
        Some(126) => Err(LINUX_CANCELED.into()),
        Some(127) => Err("pkexec couldn’t get permission to install".into()),
        _ => Err(format!("installing the package ended with {status}{}", match sent {
            Some(Err(error)) => format!(" ({error})"),
            _ => String::new(),
        })),
    }
}

fn install_failure_for_os(os: &str, error: &str) -> String {
    match os {
        "macos" => "Couldn’t install the update. Try again, or quit Scarlet to install it.".into(),
        "linux" if error == LINUX_CANCELED => LINUX_CANCELED.into(),
        _ => "Couldn’t install the update. Try again.".into(),
    }
}

/// What the window says when a release didn't install.
fn install_failure(error: &str) -> String {
    install_failure_for_os(std::env::consts::OS, error)
}

/// The editor asked whether there is an update. Answers with the newest version there is, which then downloads if it
/// isn't here yet, or none when this one is the newest.
pub async fn check_now(app: &AppHandle) -> Result<Option<String>, String> {
    let updates = app.state::<ReleaseUpdates>();
    let found = updater(app).map_err(|e| e.to_string())?.check().await.map_err(|e| {
        log::warn!("release update: check failed: {e}");
        "Couldn’t check for updates. Check your connection, then try again.".to_owned()
    })?;
    let mut inner = updates.inner.lock().unwrap();
    match found.map(|update| update.version) {
        Some(version) => {
            let here = inner.ready.as_ref().is_some_and(|(update, _)| update.version == version)
                || inner.downloading.as_ref().is_some_and(|(downloading, _, _, _)| *downloading == version);
            if here {
                log::info!("release update: check asked from Settings found {version}, already here");
            } else {
                log::info!("release update: check asked from Settings found {version}; downloading it");
                // The editor asked: a release that failed before downloads again now.
                inner.failed.take_if(|(failed, _, _)| *failed == version);
                updates.wake.notify_one();
            }
            Ok(Some(version))
        }
        // The manifest has nothing newer than this version, though one may already be here from earlier.
        None => {
            let ready = inner.ready.as_ref().map(|(update, _)| update.version.clone());
            match &ready {
                Some(ready) => log::info!("release update: check asked from Settings found nothing newer; {ready} is ready to install"),
                None => log::info!("release update: check asked from Settings found none newer than {}", app.package_info().version),
            }
            Ok(ready)
        }
    }
}

/// Run the engine and the browser graphics are drawn in once, unseen, right after a version is installed at `app`.
///
/// macOS checks a newly written program the first time it runs, 1.2 s for the engine and 1.4 s for the browser, and an
/// update writes both anew. The check now begins while the app is still on its way out: the engine was ready 1.2 s after
/// an install instead of 1.7 to 2.1, and the first graphic's browser started at once (M3 Ultra, 2026-12-16). They run
/// one after the other, since two checks at a time held up the app's own. Each prints a few lines and ends. If one can't
/// run, the next start takes as long as it did before.
#[cfg(target_os = "macos")]
fn run_once_unseen(app: &Path) {
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};
    let Some(programs) = app.parent() else { return };
    // `help` and not `--help`: the engine takes an argument that starts with dashes as one for its server.
    let run = Command::new("/bin/sh")
        .args(["-c", r#""$1" help; "$2" --version"#, "sh"])
        .arg(programs.join("scarlet-engine"))
        .arg(programs.join("../Resources/scarlet-browser/chrome-headless-shell"))
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        // In a group of its own, it goes on once this app has gone.
        .process_group(0)
        .spawn();
    if let Err(error) = run {
        log::warn!("release update: couldn't run the new version's programs ahead of its start: {error}");
    }
}

/// Run what was just installed in this app's place once, unseen, so that its next start needn't wait for macOS.
fn prepare_first_start() {
    #[cfg(target_os = "macos")]
    if let Ok(app) = std::env::current_exe() {
        run_once_unseen(&app);
    }
}

/// Install the release that is ready and restart into it. `version` is the one the window offered.
pub fn restart(app: &AppHandle, version: &str) -> Result<(), String> {
    let updates = app.state::<ReleaseUpdates>();
    let (update, file) = {
        let mut inner = updates.inner.lock().unwrap();
        let offered = inner.ready.clone().filter(|(update, _)| update.version == version && !inner.installing);
        match offered {
            Some(ready) => {
                inner.installing = true;
                if cfg!(windows) {
                    inner.relaunch = true;
                }
                ready
            }
            None => {
                log::warn!("restart to install {version} refused: it is no longer the release that's ready");
                return Err("This update is no longer ready. Scarlet will check again.".into());
            }
        }
    };
    log::info!("restarting to install {version}");
    if cfg!(windows) {
        // The installer replaces the engine too, so it runs once the exit has stopped the host and engine. The exit
        // ends in `install_on_quit`, which starts it and reopens Scarlet when it's done.
        app.exit(0);
        return Ok(());
    }
    let started = Instant::now();
    let installed = install(update, &file);
    if let Err(error) = installed {
        log::error!("release update: installing {version} failed: {error}");
        updates.inner.lock().unwrap().installing = false;
        return Err(install_failure(&error));
    }
    log::info!("release update: installed {version} in {}; restarting", crate::util::human_duration(started.elapsed()));
    prepare_first_start();
    // The exit stops the host and engine, then the new version opens in this one's place.
    app.request_restart();
    Ok(())
}

/// Helper executables that live under Scarlet's own Windows install folder and can hold a file lock during
/// silent NSIS updates if an orphaned copy (e.g. an MCP subprocess, transcription worker, or media tool) outlived
/// the main child.
#[cfg_attr(not(windows), allow(dead_code))]
const WINDOWS_UPDATE_HELPER_EXES: &[&str] = &[
    "scarlet-engine.exe",
    "whisper-cli.exe",
    "ffmpeg.exe",
    "ffprobe.exe",
    "chrome-headless-shell.exe",
    "scarlet-net.exe",
    "scarlet-frames.exe",
];

#[cfg_attr(not(windows), allow(dead_code))]
fn normalize_windows_path(path: &Path) -> String {
    let raw = path.to_string_lossy().replace('/', "\\");
    raw.strip_prefix(r"\\?\").unwrap_or(&raw).trim_end_matches('\\').to_ascii_lowercase()
}

/// Whether `exe_path` is a Scarlet helper executable running from inside `install_dir`.
#[cfg_attr(not(windows), allow(dead_code))]
fn is_install_dir_helper(install_dir: &Path, exe_path: &Path) -> bool {
    let dir = normalize_windows_path(install_dir);
    let exe = normalize_windows_path(exe_path);
    let Some(name) = exe.rsplit('\\').next() else { return false };
    if !WINDOWS_UPDATE_HELPER_EXES.contains(&name) {
        return false;
    }
    if dir.is_empty() || exe.len() <= dir.len() {
        return false;
    }
    exe.starts_with(&dir) && exe.as_bytes().get(dir.len()) == Some(&b'\\')
}

/// On Windows, terminate any remaining Scarlet helper processes running from this install directory so the
/// NSIS updater can overwrite `scarlet-engine.exe` and bundled tools cleanly instead of leaving stale versions.
/// Runs up to three passes so a child spawned right before its parent exits is stopped before NSIS starts.
#[cfg(windows)]
fn stop_install_dir_helpers() {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::path::PathBuf;
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, TerminateProcess, WaitForSingleObject,
        PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
    };

    let Ok(current) = std::env::current_exe() else { return };
    let Some(install_dir) = current.parent() else { return };
    let self_pid = std::process::id();

    for pass in 0..3 {
        // SAFETY: standard Win32 process snapshot; closed before returning.
        let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if snapshot == INVALID_HANDLE_VALUE || snapshot.is_null() {
            return;
        }
        let mut stopped = 0usize;
        let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut ok = unsafe { Process32FirstW(snapshot, &mut entry) } != 0;
        while ok {
            let pid = entry.th32ProcessID;
            if pid != 0 && pid != self_pid {
                let nul = entry.szExeFile.iter().position(|&c| c == 0).unwrap_or(entry.szExeFile.len());
                let name = OsString::from_wide(&entry.szExeFile[..nul]).to_string_lossy().to_ascii_lowercase();
                if WINDOWS_UPDATE_HELPER_EXES.contains(&name.as_str()) {
                    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | PROCESS_SYNCHRONIZE, 0, pid) };
                    if !handle.is_null() {
                        let mut buf = vec![0u16; 1024];
                        let mut len = buf.len() as u32;
                        let queried = unsafe { QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len) } != 0;
                        if queried {
                            let exe = PathBuf::from(OsString::from_wide(&buf[..len as usize]));
                            if is_install_dir_helper(install_dir, &exe) {
                                log::info!("[desktop] release-update-stop-helper pass={pass} name={name} pid={pid}");
                                stopped += 1;
                                unsafe {
                                    if TerminateProcess(handle, 1) != 0 {
                                        WaitForSingleObject(handle, 2000);
                                    }
                                }
                            }
                        }
                        unsafe { CloseHandle(handle); }
                    }
                }
            }
            ok = unsafe { Process32NextW(snapshot, &mut entry) } != 0;
        }
        unsafe { CloseHandle(snapshot); }
        if stopped == 0 {
            break;
        }
        // Give Windows a brief moment to release file handles and catch any freshly spawned child on the next pass.
        std::thread::sleep(Duration::from_millis(200));
    }
}

/// Whether exiting Scarlet should run the staged release installer on a given target OS.
///
/// - macOS replaces the app bundle silently in the background on quit unless Restart to update already ran it.
/// - Windows launches an NSIS or MSI installer window (with Cancel disabled in passive mode), so only an explicit
///   Restart to update (`relaunch`) installs it; closing Scarlet normally just quits.
/// - Ubuntu runs `pkexec apt-get install` during Restart to update and skips exit installs so closing Scarlet
///   never pops up an unexpected password prompt.
fn should_install_on_exit(os: &str, relaunch: bool, installing: bool) -> bool {
    match os {
        "macos" => !installing,
        "windows" => relaunch,
        _ => false,
    }
}

/// Called on exit, once the host and engine have stopped.
/// On macOS, quitting installs a ready release silently in the background. On Windows, only Restart to update
/// runs the installer so closing Scarlet never pops up Scarlet Setup unexpectedly. On Ubuntu, Restart to update
/// already installed it before exiting.
pub fn install_on_quit(app: &AppHandle) {
    let Some(updates) = app.try_state::<ReleaseUpdates>() else { return };
    let (update, file, relaunch) = {
        let mut inner = updates.inner.lock().unwrap();
        let relaunch = inner.relaunch;
        if !should_install_on_exit(std::env::consts::OS, relaunch, inner.installing) {
            return;
        }
        let Some((update, file)) = inner.ready.take() else { return };
        inner.installing = true;
        (update, file, relaunch)
    };
    let version = update.version.clone();
    let why = if relaunch { "restart" } else { "quit" };
    #[cfg(windows)]
    stop_install_dir_helpers();
    // On Windows a successful install ends the app here, and the installer reopens it when the editor asked to restart.
    let installed = install(update.restart_after_install(relaunch), &file);
    match installed {
        Ok(()) => {
            log::info!("release update: installed {version} on {why}");
            prepare_first_start();
        }
        Err(error) => {
            log::error!("release update: installing {version} on {why} failed: {error}");
            if relaunch {
                // The editor asked to come back: they come back to the version they had.
                tauri::process::restart(&app.env());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_a_download_only_against_the_size_the_server_gave() {
        assert_eq!(share(0, Some(200)), 0.0);
        assert_eq!(share(50, Some(200)), 0.25);
        assert_eq!(share(250, Some(200)), 1.0);
        assert_eq!(share(50, None), 0.0);
        assert_eq!(share(50, Some(0)), 0.0);
    }

    #[test]
    fn a_release_that_failed_waits_longer_each_time_until_a_newer_one_is_offered() {
        let at = Instant::now();
        let failed = |failures| Some(("0.1.409".to_owned(), failures, at));
        let after = |minutes: u64| at + Duration::from_secs(minutes * 60);
        assert!(!waits(&None, "0.1.409", after(0)));
        assert!(waits(&failed(1), "0.1.409", after(4)));
        assert!(!waits(&failed(1), "0.1.409", after(5)));
        assert!(waits(&failed(2), "0.1.409", after(59)));
        assert!(!waits(&failed(2), "0.1.409", after(60)));
        assert!(waits(&failed(3), "0.1.409", after(359)));
        assert!(waits(&failed(9), "0.1.409", after(359)));
        assert!(!waits(&failed(9), "0.1.409", after(360)));
        assert!(!waits(&failed(9), "0.1.410", after(0)));
    }

    #[tokio::test]
    async fn a_server_that_goes_quiet_ends_the_request_and_a_slow_download_carries_on() {
        // The updater sets up TLS before its first request. A secure socket that leads nowhere does it here.
        let _ = tokio_tungstenite::client_async_tls("wss://localhost", tokio::io::empty()).await;
        let idle = Duration::from_secs(1);
        let client = stall_limits(idle)(Default::default()).no_proxy().build().unwrap();

        // The connection is taken, and nobody ever answers.
        let quiet = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let request = client.get(format!("http://{}", quiet.local_addr().unwrap())).send();
        let answer = tokio::time::timeout(Duration::from_secs(30), request).await.expect("still waiting for an answer");
        assert!(answer.unwrap_err().is_timeout());

        let slow = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", slow.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut socket, _) = slow.accept().unwrap();
            assert!(socket.read(&mut [0; 1024]).unwrap() > 0);
            write!(socket, "HTTP/1.1 200 OK\r\nContent-Length: 8\r\n\r\n").unwrap();
            for byte in b"released" {
                std::thread::sleep(Duration::from_millis(200));
                socket.write_all(&[*byte]).unwrap();
            }
        });
        let started = Instant::now();
        assert_eq!(client.get(url).send().await.unwrap().text().await.unwrap(), "released");
        assert!(started.elapsed() > idle);
        server.join().unwrap();
    }

    #[test]
    fn a_mac_copy_that_macos_moved_or_mounted_cannot_replace_itself() {
        let translocated = Path::new("/private/var/folders/x/AppTranslocation/ABC/d/Scarlet.app/Contents/MacOS/scarlet-desktop");
        let mounted = Path::new("/Volumes/Scarlet/Scarlet.app/Contents/MacOS/scarlet-desktop");
        let installed = Path::new("/Applications/Scarlet.app/Contents/MacOS/scarlet-desktop");
        // On Ubuntu only the package's own copy updates itself, so a copy anywhere else, these included, can't.
        let elsewhere = cfg!(target_os = "macos") || cfg!(target_os = "linux");
        assert_eq!(cannot_update_in_place(translocated).is_some(), elsewhere);
        assert_eq!(cannot_update_in_place(mounted).is_some(), elsewhere);
        if !cfg!(target_os = "linux") {
            assert!(cannot_update_in_place(installed).is_none());
            assert!(cannot_update_in_place(Path::new(r"C:\Users\me\AppData\Local\Scarlet\scarlet-desktop.exe")).is_none());
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn an_installed_versions_engine_and_then_its_browser_run_once_unseen() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let (contents, said, go) = (dir.path().join("It's \"Scarlet\".app/Contents"), dir.path().join("said"), dir.path().join("go"));
        let program = |at: &str, script: &str| {
            let path = contents.join(at);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, format!("#!/bin/sh\n{script}\n")).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        let (said_at, go_at) = (said.display(), go.display());
        // The engine's run ends once this test has moved on, and gives up after five seconds if it never does.
        program("MacOS/scarlet-engine", &format!(
            "n=0; while [ ! -e '{go_at}' ] && [ $n -lt 100 ]; do sleep 0.05; n=$((n+1)); done\n\
             [ -e '{go_at}' ] || echo 'waited for' >> '{said_at}'\necho \"engine $* home=$HOME\" >> '{said_at}'\nexit 1"));
        program("Resources/scarlet-browser/chrome-headless-shell", &format!("echo \"browser $* home=$HOME\" >> '{said_at}'"));

        run_once_unseen(&contents.join("MacOS/scarlet-desktop"));
        std::fs::write(&go, "").unwrap();
        let until = Instant::now() + Duration::from_secs(20);
        let read = || std::fs::read_to_string(&said).unwrap_or_default();
        while read().lines().count() < 2 && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20));
        }
        // One after the other, though the first failed, with nothing of this app's own environment.
        assert_eq!(read(), "engine help home=\nbrowser --version home=\n");
    }

    #[test]
    fn only_the_copy_the_linux_package_installed_updates_itself() {
        assert!(cannot_update_with(Path::new("/usr/bin/scarlet-desktop"), Some(LinuxPackageManager::Apt)).is_none());
        assert!(cannot_update_with(Path::new("/usr/bin/scarlet-desktop"), Some(LinuxPackageManager::Dnf)).is_none());
        let unpacked = Path::new("/home/me/Downloads/scarlet/usr/bin/scarlet-desktop");
        assert_eq!(cannot_update_with(unpacked, Some(LinuxPackageManager::Apt)).is_some(), cfg!(target_os = "linux"));
        assert_eq!(cannot_update_with(unpacked, Some(LinuxPackageManager::Dnf)).is_some(), cfg!(target_os = "linux"));
    }

    #[test]
    fn a_linux_copy_without_apt_or_dnf_leaves_updates_to_its_package_manager() {
        // Arch and other distributions install Scarlet with their own package manager, which can't take a .deb or .rpm.
        let installed = Path::new("/usr/bin/scarlet-desktop");
        assert_eq!(cannot_update_with(installed, None).is_some(), cfg!(target_os = "linux"));
        assert!(cannot_update_with(installed, Some(LinuxPackageManager::Apt)).is_none());
        assert!(cannot_update_with(installed, Some(LinuxPackageManager::Dnf)).is_none());
    }

    #[test]
    fn linux_installs_releases_with_apt_or_dnf_so_new_dependencies_come_too() {
        assert!(LINUX_INSTALL.contains("/usr/bin/apt-get install -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confnew"));
        assert!(LINUX_INSTALL.contains("/usr/bin/dnf install -y"));
        assert!(LINUX_INSTALL.contains("/usr/bin/dnf5 install -y"));
        assert!(linux_install(LinuxPackageManager::Apt, b"<html>not a package</html>", "").unwrap_err().contains("isn't a Debian package"));
        assert!(linux_install(LinuxPackageManager::Dnf, b"<html>not a package</html>", "").unwrap_err().contains("isn't an RPM package"));
        assert_eq!(LinuxPackageManager::detect_from(true, false, |_| unreachable!()), Some(LinuxPackageManager::Apt));
        assert_eq!(LinuxPackageManager::detect_from(false, true, |_| unreachable!()), Some(LinuxPackageManager::Dnf));
        assert_eq!(LinuxPackageManager::detect_from(false, false, |_| unreachable!()), None);
        assert!(LinuxPackageManager::Apt.matches_magic(b"!<arch>\ndebian-binary\n"));
        assert!(LinuxPackageManager::Dnf.matches_magic(&[0xED, 0xAB, 0xEE, 0xDB, 0x03, 0x00]));
        assert!(!LinuxPackageManager::Dnf.matches_magic(b"!<arch>\ndebian-binary\n"));
    }

    #[test]
    fn two_package_managers_use_the_owner_of_scarlet_or_leave_updates_to_the_system() {
        use LinuxPackageManager::{self as Manager, Apt, Dnf};
        for owner in [Apt, Dnf] {
            let installed = Manager::detect_from(true, true, |candidate| candidate == owner);
            assert_eq!(installed, Some(owner));
            assert_eq!(installed.unwrap().target().ends_with("-rpm"), owner == Dnf);
        }
        assert_eq!(Manager::detect_from(true, true, |_| true), None);
        assert_eq!(Manager::detect_from(true, true, |_| false), None);
    }

    /// Ubuntu's install script compares this with what `sha256sum` prints, so its form matters as much as its value.
    #[test]
    fn a_releases_fingerprint_is_the_one_every_other_sha256_gives() {
        use sha2::Digest;
        assert_eq!(sha256(b""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
        assert_eq!(sha256(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        let bytes: Vec<u8> = (0..300_007u32).map(|n| ((n * 31) >> 3) as u8).collect();
        for length in [1, 55, 56, 63, 64, 65, 4096, bytes.len()] {
            assert_eq!(sha256(&bytes[..length]), format!("{:x}", sha2::Sha256::digest(&bytes[..length])), "{length} bytes");
        }
    }

    #[test]
    fn a_release_changed_after_it_was_checked_is_not_installed() {
        let package = keep(b"the release").unwrap();
        assert_eq!(package.read().unwrap(), b"the release");
        assert_eq!(package.read().unwrap(), b"the release");
        let mut file = package.file.lock().unwrap();
        file.rewind().unwrap();
        file.write_all(b"The").unwrap();
        drop(file);
        assert!(package.read().unwrap_err().contains("changed after Scarlet checked it"));
    }

    #[test]
    fn exit_only_installs_on_quit_on_macos_and_on_explicit_restart_on_windows() {
        // macOS replaces the app bundle silently on normal quit, unless Restart to update already installed it.
        assert!(should_install_on_exit("macos", false, false));
        assert!(!should_install_on_exit("macos", false, true));
        // Windows never runs Scarlet Setup on normal quit; only Restart to update sets relaunch = true.
        assert!(!should_install_on_exit("windows", false, false));
        assert!(!should_install_on_exit("windows", false, true));
        assert!(should_install_on_exit("windows", true, true));
        // Ubuntu installs via pkexec during Restart to update and never installs on exit.
        assert!(!should_install_on_exit("linux", false, false));
        assert!(!should_install_on_exit("linux", false, true));
        assert!(!should_install_on_exit("linux", true, true));
    }

    #[test]
    fn a_failed_install_says_what_to_do_on_each_system() {
        assert!(install_failure_for_os("macos", "anything").contains("quit Scarlet to install it"));
        assert_eq!(install_failure_for_os("windows", "anything"), "Couldn’t install the update. Try again.");
        assert_eq!(install_failure_for_os("linux", LINUX_CANCELED), LINUX_CANCELED);
        assert_eq!(install_failure_for_os("linux", "apt-get install ended with exit status: 100"), "Couldn’t install the update. Try again.");
        assert_eq!(install_failure("anything"), install_failure_for_os(std::env::consts::OS, "anything"));
    }

    #[test]
    fn windows_update_only_matches_helper_processes_inside_its_own_install_folder() {
        let dir = Path::new(r"C:\Users\ed\AppData\Local\Scarlet");
        assert!(is_install_dir_helper(dir, Path::new(r"C:\Users\ed\AppData\Local\Scarlet\scarlet-engine.exe")));
        assert!(is_install_dir_helper(dir, Path::new(r"C:\Users\ed\AppData\Local\Scarlet\whisper-cli.exe")));
        assert!(is_install_dir_helper(dir, Path::new(r"\\?\C:\Users\ed\AppData\Local\Scarlet\whisper-gpu\whisper-cli.exe")));
        assert!(is_install_dir_helper(dir, Path::new(r"C:\Users\ed\AppData\Local\Scarlet\ffmpeg.exe")));
        assert!(is_install_dir_helper(dir, Path::new(r"C:\Users\ed\AppData\Local\Scarlet\ffprobe.exe")));
        assert!(is_install_dir_helper(dir, Path::new(r"C:\Users\ed\AppData\Local\Scarlet\chrome-headless-shell\chrome-headless-shell.exe")));
        assert!(is_install_dir_helper(dir, Path::new(r"C:\Users\ed\AppData\Local\Scarlet\scarlet-net.exe")));
        assert!(is_install_dir_helper(dir, Path::new(r"C:\Users\ed\AppData\Local\Scarlet\scarlet-frames.exe")));
        // Never matches the desktop app itself, unrelated binaries, or another copy (such as a review build).
        assert!(!is_install_dir_helper(dir, Path::new(r"C:\Users\ed\AppData\Local\Scarlet\scarlet-desktop.exe")));
        assert!(!is_install_dir_helper(dir, Path::new(r"C:\Users\ed\AppData\Local\Scarlet Review\scarlet-engine.exe")));
        assert!(!is_install_dir_helper(dir, Path::new(r"C:\Windows\System32\cmd.exe")));
    }

    #[test]
    fn windows_nsis_config_registers_preinstall_and_preuninstall_helper_hooks() {
        let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        let win_cfg: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(manifest_dir.join("tauri.windows.conf.json")).unwrap(),
        ).unwrap();
        let hooks_rel = win_cfg["bundle"]["windows"]["nsis"]["installerHooks"].as_str().unwrap();
        assert_eq!(hooks_rel, "windows/hooks.nsh");
        let hooks = std::fs::read_to_string(manifest_dir.join(hooks_rel)).unwrap();
        assert!(hooks.contains("!macro NSIS_HOOK_PREINSTALL"));
        assert!(hooks.contains("!macro NSIS_HOOK_PREUNINSTALL"));
        assert!(hooks.contains("SCARLET_INSTDIR"));
        assert!(hooks.contains("Sysnative"));
        assert!(hooks.contains("Stop-Process"));
    }

    #[test]
    fn windows_installer_stops_only_scarlets_own_programs_at_their_full_paths() {
        let hooks = std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("windows/hooks.nsh")).unwrap();
        let command = hooks.lines().find(|line| line.trim_start().starts_with("nsExec::ExecToLog")).unwrap();
        // The app and every helper the in-app update stops, each where the package puts it.
        assert!(command.contains("'${MAINBINARYNAME}.exe'"));
        for helper in WINDOWS_UPDATE_HELPER_EXES {
            assert!(command.contains(&format!("'{helper}'")) || command.contains(&format!("\\{helper}'")), "{helper}");
        }
        assert!(command.contains(r"'whisper-gpu\whisper-cli.exe'"));
        assert!(command.contains(r"'chrome-headless-shell\chrome-headless-shell.exe'"));
        // Never every program under the install folder: the editor may install into one other programs share.
        assert!(!command.contains("StartsWith") && command.contains("$$own -contains $$_.Path"));
        // NSIS strings end at 1024 characters, so a longer command would be cut short and stop nothing.
        let expanded = command.split('`').nth(1).unwrap().replace("$$", "$").replace("${MAINBINARYNAME}", "scarlet-desktop")
            .replace("\"$1\"", r#""C:\Windows\Sysnative\WindowsPowerShell\v1.0\powershell.exe""#);
        assert!(expanded.len() < 1000, "{} characters", expanded.len());
    }

    #[test]
    fn windows_installer_clears_every_program_it_copies_last() {
        let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        let hooks = std::fs::read_to_string(manifest_dir.join("windows/hooks.nsh")).unwrap();
        let config: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(manifest_dir.join("tauri.windows.conf.json")).unwrap(),
        ).unwrap();
        for program in config["bundle"]["externalBin"].as_array().unwrap() {
            let name = program.as_str().unwrap().rsplit('/').next().unwrap();
            assert!(hooks.contains(&format!("!insertmacro _ScarletClearProgram \"{name}.exe\"")), "{name}");
        }
        // Cleared once its own copies have stopped, and before the installer copies anything.
        let install = hooks.split("!macro NSIS_HOOK_PREINSTALL").nth(1).unwrap().split("!macroend").next().unwrap();
        assert!(install.find("_ScarletStopInstallDirProcesses").unwrap() < install.find("_ScarletClearPrograms").unwrap());
    }

    #[test]
    fn repeated_periodic_update_messages_are_deduplicated_until_status_changes() {
        let mut inner = Inner::default();
        assert!(remember_note(&mut inner, "release update: check failed: timeout".into()));
        assert!(!remember_note(&mut inner, "release update: check failed: timeout".into()));
        assert!(remember_note(&mut inner, "release update: none newer than 0.1.797".into()));
        assert!(remember_note(&mut inner, "release update: check failed: timeout".into()));
    }

    #[test]
    fn exposes_release_notes_while_a_download_is_under_way() {
        let updates = ReleaseUpdates::default();
        updates.inner.lock().unwrap().downloading = Some(("0.1.1531".into(), 10, Some(100), Some("## Today\n\n- Fresh fix.\n".into())));
        assert_eq!(updates.changelog("0.1.1531"), "## Today\n\n- Fresh fix.\n");
        assert_eq!(updates.changelog("0.1.1530"), "");
    }
}
