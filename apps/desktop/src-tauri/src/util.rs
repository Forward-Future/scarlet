//! Small helpers shared across the app: JavaScript-compatible string slicing
//! (runner summaries match the TypeScript host), command-line splitting, PATH
//! augmentation for GUI launches and hidden child processes on Windows.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// JavaScript `String.prototype.length` (UTF-16 code units).
pub fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// JavaScript `s.slice(0, n)` in UTF-16 code units.
pub fn js_slice_prefix(s: &str, n: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&units)
}

/// JavaScript `s.slice(-n)` in UTF-16 code units.
pub fn js_slice_suffix(s: &str, n: usize) -> String {
    let units: Vec<u16> = s.encode_utf16().collect();
    let start = units.len().saturating_sub(n);
    String::from_utf16_lossy(&units[start..])
}

/// Split a command line the way a shell would for the simple cases we need
/// (`SCARLET_ENGINE_CMD="node C:/path with spaces/cli.js"`): whitespace
/// separated, double or single quotes group, backslash escapes inside double quotes.
pub fn split_command_line(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_single = false;
    let mut in_double = false;
    let mut has_token = false;
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\'' if !in_double => {
                in_single = !in_single;
                has_token = true;
            }
            '"' if !in_single => {
                in_double = !in_double;
                has_token = true;
            }
            '\\' if in_double => {
                if let Some(&n) = chars.peek() {
                    if n == '"' || n == '\\' {
                        cur.push(n);
                        chars.next();
                        continue;
                    }
                }
                cur.push('\\');
            }
            c if c.is_whitespace() && !in_single && !in_double => {
                if has_token {
                    out.push(std::mem::take(&mut cur));
                    has_token = false;
                }
            }
            c => {
                cur.push(c);
                has_token = true;
            }
        }
    }
    if has_token {
        out.push(cur);
    }
    out
}

/// Current environment as a map (Windows keys are case-insensitive; we keep the
/// original case but look `PATH` up case-insensitively where it matters).
/// Entries that are not valid Unicode are skipped: `std::env::vars` would panic on them.
pub fn env_map() -> HashMap<String, String> {
    std::env::vars_os().filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?))).collect()
}

pub fn env_get<'a>(env: &'a HashMap<String, String>, key: &str) -> Option<&'a str> {
    if let Some(v) = env.get(key) {
        return Some(v.as_str());
    }
    if cfg!(windows) {
        return env.iter().find(|(k, _)| k.eq_ignore_ascii_case(key)).map(|(_, v)| v.as_str());
    }
    None
}

/// Remove every environment entry matching any name in `keys`, ignoring ASCII case.
pub fn env_remove_ci(env: &mut HashMap<String, String>, keys: &[&str]) {
    env.retain(|k, _| !keys.iter().any(|name| k.eq_ignore_ascii_case(name)));
}

/// Keep only environment entries whose names match `allowed`, ignoring ASCII case.
pub fn env_filter_allowlist(env: HashMap<String, String>, allowed: &[&str]) -> HashMap<String, String> {
    env.into_iter().filter(|(k, _)| allowed.iter().any(|name| k.eq_ignore_ascii_case(name))).collect()
}

/// Short backoff delays for retrying a Windows file replace/rename blocked briefly by antivirus, Explorer, or a media player.
pub(crate) const WINDOWS_REPLACE_RETRY_DELAYS: &[std::time::Duration] = &[
    std::time::Duration::from_millis(50),
    std::time::Duration::from_millis(150),
    std::time::Duration::from_millis(350),
    std::time::Duration::from_millis(700),
    std::time::Duration::from_millis(1200),
];

/// Whether an I/O error reflects a transient Windows file lock (access denied, sharing violation, or lock violation).
pub(crate) fn is_transient_windows_lock(error: &std::io::Error) -> bool {
    #[cfg(windows)]
    {
        error.kind() == std::io::ErrorKind::PermissionDenied
            || matches!(error.raw_os_error(), Some(5 | 32 | 33))
    }
    #[cfg(not(windows))]
    {
        let _ = error;
        false
    }
}

/// Whether a drive says it doesn't offer the flush it was asked for, rather than that the flush failed.
fn cannot_flush(error: &std::io::Error) -> bool {
    #[cfg(target_os = "macos")]
    if matches!(error.raw_os_error(), Some(libc::ENOTSUP | libc::EOPNOTSUPP | libc::ENOTTY)) {
        return true;
    }
    error.kind() == std::io::ErrorKind::Unsupported || (cfg!(unix) && error.kind() == std::io::ErrorKind::InvalidInput)
}

/// Put a written file on its drive, so a power cut can't take it back. On a Mac this also has the drive empty its own
/// cache, which many network drives don't offer (WebDAV, SMB without Apple's full sync). There an ordinary flush does.
/// A drive that offers neither has the file as written.
pub fn flush_to_drive(file: &std::fs::File) -> std::io::Result<()> {
    flush_or_less(|| file.sync_all(), || {
        // `sync_data` asks a Mac for the same as `sync_all`.
        #[cfg(target_os = "macos")]
        {
            use std::os::fd::AsRawFd;
            if unsafe { libc::fsync(file.as_raw_fd()) } == 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) }
        }
        #[cfg(not(target_os = "macos"))]
        file.sync_data()
    })
}

fn flush_or_less(full: impl FnOnce() -> std::io::Result<()>, ordinary: impl FnOnce() -> std::io::Result<()>) -> std::io::Result<()> {
    match full() {
        Err(e) if cannot_flush(&e) => match ordinary() {
            Err(e) if cannot_flush(&e) => {
                let code = crate::logs::safe_error_code(&e.to_string()).unwrap_or_else(|| "unsupported".into());
                log::warn!("[files] flush-skipped code={code}");
                Ok(())
            }
            flushed => flushed,
        },
        flushed => flushed,
    }
}

/// A virus scanner or a backup can hold a file for a moment, on Windows above all, where a player or Explorer can hold it
/// longer: a refusal of that kind is waited for longest. That a file isn't there is an answer.
pub fn unless_held<T>(mut run: impl FnMut() -> std::io::Result<T>) -> std::io::Result<T> {
    for (tried, delay) in WINDOWS_REPLACE_RETRY_DELAYS.iter().enumerate() {
        match run() {
            Err(e) if is_transient_windows_lock(&e) || (tried < 3 && e.kind() != std::io::ErrorKind::NotFound) => std::thread::sleep(*delay),
            done => return done,
        }
    }
    run()
}

/// Give a finished temporary file its name. It is deleted only once the last try has failed and its path, which comes
/// with the refusal, is let go of.
pub fn persist_file(temp: tempfile::TempPath, path: &Path) -> Result<(), tempfile::PathPersistError> {
    let mut finished = Some(temp);
    unless_held(|| finished.take().unwrap().persist(path).map_err(|e| {
        finished = Some(e.path);
        e.error
    }))
    .map_err(|error| tempfile::PathPersistError { error, path: finished.unwrap() })
}

/// Write `bytes` to a sibling temp file in `path`'s parent directory, optionally fsync, then atomically replace `path`.
pub fn write_file_atomic(path: &Path, bytes: &[u8], sync: bool) -> std::io::Result<()> {
    use std::io::Write;
    let parent = path.parent().ok_or_else(|| std::io::Error::other("missing parent directory"))?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
    tmp.write_all(bytes)?;
    if sync {
        flush_to_drive(tmp.as_file())?;
    }
    // Closed first: some network drives don't rename a file that is open.
    Ok(persist_file(tmp.into_temp_path(), path)?)
}

pub fn assistant_prefix(home: &Path) -> PathBuf {
    home.join(".scarlet").join("assistants")
}

/// Folders under %LOCALAPPDATA% where Windows installs put the assistant CLIs and Node.js.
pub(crate) fn windows_local_app_dirs(local: &Path) -> Vec<PathBuf> {
    vec![
        // Where the official Antigravity CLI (Gemini) installer puts agy.exe, and the folder older builds used.
        local.join("agy").join("bin"),
        local.join("antigravity-cli").join("bin"),
        // Where the official Codex Windows installer puts codex.exe.
        local.join("Programs").join("OpenAI").join("Codex").join("bin"),
        local.join("Microsoft/WinGet/Links"),
        local.join("pnpm"),
        local.join("Programs").join("nodejs"),
        local.join("Volta").join("bin"),
    ]
}

/// The PATH a GUI app inherits on macOS/Linux is minimal; add the places the
/// agent CLIs and node are usually installed so detection and spawning work
/// when Scarlet is launched from the Dock/Finder.
pub fn augmented_path(env: &HashMap<String, String>, home: &Path) -> String {
    search_path(env, home, cfg!(target_os = "linux"))
}

fn search_path(env: &HashMap<String, String>, home: &Path, linux: bool) -> String {
    let sep = if cfg!(windows) { ';' } else { ':' };
    let current = env_get(env, "PATH").unwrap_or("").to_string();
    let mut parts: Vec<String> = current.split(sep).filter(|p| !p.is_empty()).map(String::from).collect();
    let prefix = assistant_prefix(home);
    let assistant_bin = if cfg!(windows) { prefix } else { prefix.join("bin") };
    let mut extra: Vec<PathBuf> = vec![assistant_bin, home.join(".local/bin"), home.join(".opencode/bin"), home.join(".claude").join("local"), home.join(".codex").join("bin")];
    if cfg!(windows) {
        if let Some(appdata) = env_get(env, "APPDATA") {
            extra.push(PathBuf::from(appdata).join("npm"));
        }
        if let Some(local) = env_get(env, "LOCALAPPDATA") {
            extra.extend(windows_local_app_dirs(Path::new(local)));
        }
        extra.push(home.join(".bun").join("bin"));
        extra.push(PathBuf::from("C:\\Program Files\\nodejs"));
    } else {
        for p in ["/usr/local/bin", "/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/bin", "/bin", "/usr/sbin", "/sbin", "/opt/local/bin"] {
            extra.push(PathBuf::from(p));
        }
        extra.push(home.join(".npm-global/bin"));
        extra.push(home.join(".volta/bin"));
        extra.push(home.join(".bun/bin"));
        extra.push(home.join(".local/share/pnpm"));
        extra.push(home.join("Library/pnpm"));
        extra.push(home.join(".cargo/bin"));
        // The ChatGPT desktop app includes a Codex CLI even without a separate CLI installation.
        #[cfg(target_os = "macos")]
        for apps in [home.join("Applications"), PathBuf::from("/Applications")] {
            extra.push(apps.join("ChatGPT.app/Contents/Resources/codex-cli/bin"));
            extra.push(apps.join("Codex.app/Contents/Resources"));
        }
        // nvm / fnm: newest installed node first, by version number (v22.20.0 before v22.9.0), anything else after.
        let number = |v: &PathBuf| -> Option<Vec<u64>> { v.file_name()?.to_str()?.strip_prefix('v')?.split('.').map(|n| n.parse().ok()).collect() };
        for base in [home.join(".nvm/versions/node"), home.join(".local/share/fnm/node-versions")] {
            if let Ok(rd) = std::fs::read_dir(&base) {
                let mut versions: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
                versions.sort_by_cached_key(|v| (number(v), v.clone()));
                versions.reverse();
                let bins = versions.into_iter().filter_map(|v| [v.join("bin"), v.join("installation/bin")].into_iter().find(|bin| bin.is_dir()));
                extra.extend(bins.take(3));
            }
        }
        // Homebrew, mise, asdf and Nix on Linux. An app menu there gives only the system's folders, and no login shell is
        // asked for the rest as on a Mac (`login_shell_path`). Last, so a tool found elsewhere stays the one that runs.
        if linux {
            extra.extend(["/home/linuxbrew/.linuxbrew/bin", "/nix/var/nix/profiles/default/bin"].map(PathBuf::from));
            extra.extend([".linuxbrew/bin", ".local/share/mise/shims", ".asdf/shims", ".nix-profile/bin"].map(|dir| home.join(dir)));
        }
    }
    for e in extra {
        if !e.is_dir() {
            continue;
        }
        let s = e.to_string_lossy().to_string();
        let present = parts.iter().any(|p| {
            if cfg!(windows) {
                p.trim_end_matches(['\\', '/']).eq_ignore_ascii_case(s.trim_end_matches(['\\', '/']))
            } else {
                p.trim_end_matches('/') == s.trim_end_matches('/')
            }
        });
        if !present {
            parts.push(s);
        }
    }
    parts.join(&sep.to_string())
}

/// Environment for child processes: inherited env with an augmented PATH and
/// without the variables that make Claude Code refuse to start inside Claude Code.
pub fn child_env(home: &Path) -> HashMap<String, String> {
    child_env_with(home, true)
}

/// `child_env` for the engine. It finds its media tools through `SCARLET_BIN_DIR` and never starts the agent CLIs,
/// so it takes the login shell's PATH only when the probe has already answered instead of waiting up to 5 s for it.
pub fn engine_env(home: &Path) -> HashMap<String, String> {
    child_env_with(home, false)
}

fn child_env_with(home: &Path, wait_for_login_path: bool) -> HashMap<String, String> {
    let mut env = env_map();
    let key = env.keys().find(|k| k.eq_ignore_ascii_case("PATH")).cloned().unwrap_or_else(|| "PATH".into());
    #[cfg(target_os = "macos")]
    let login = if wait_for_login_path { login_shell_path() } else { LOGIN_PATH.known() };
    #[cfg(not(target_os = "macos"))]
    let _ = wait_for_login_path;
    #[cfg(target_os = "macos")]
    if let Some(login) = login {
        let inherited = env.get(&key).cloned().unwrap_or_default();
        env.insert(key.clone(), if inherited.is_empty() { login.to_string() } else { format!("{login}:{inherited}") });
    }
    let path = augmented_path(&env, home);
    env.insert(key, path);
    env.remove("CLAUDECODE");
    env.remove("CLAUDE_CODE_ENTRYPOINT");
    // The agent CLIs' own usage metrics and error reports to their makers stay off, whatever Scarlet's own setting
    // (Claude Code reads these two; Gemini gets --disable-telemetry and Codex analytics.enabled=false).
    for (name, value) in CLI_TELEMETRY_OFF {
        env.insert(name.into(), value.into());
    }
    // Keep the Antigravity CLI from spawning a silent background update during Scarlet runs and quota checks;
    // explicit in-app updates drop this flag so `agy update` still runs normally.
    for (name, value) in CLI_AUTO_UPDATE_OFF {
        env_remove_ci(&mut env, &[name]);
        env.insert(name.into(), value.into());
    }
    env
}

/// Environment that turns off the agent CLIs' own usage metrics and error reports. See docs/telemetry.md.
pub const CLI_TELEMETRY_OFF: [(&str, &str); 2] = [("DISABLE_TELEMETRY", "1"), ("DISABLE_ERROR_REPORTING", "1")];

/// Environment that turns off the Antigravity CLI's silent background auto-updater while Scarlet runs it.
pub const CLI_AUTO_UPDATE_OFF: [(&str, &str); 1] = [("AGY_CLI_DISABLE_AUTO_UPDATE", "1")];

/// An answer worth asking for again when the first try gave none: kept once found, and until then asked for at most
/// once per `rest`, so a caller never waits on a try another caller just lost.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) struct FoundLater {
    found: std::sync::OnceLock<String>,
    tried: std::sync::Mutex<Option<std::time::Instant>>,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
impl FoundLater {
    pub(crate) const fn new() -> Self {
        Self { found: std::sync::OnceLock::new(), tried: std::sync::Mutex::new(None) }
    }

    /// What was found, without asking.
    pub(crate) fn known(&'static self) -> Option<&'static str> {
        self.found.get().map(String::as_str)
    }

    pub(crate) fn get(&'static self, rest: std::time::Duration, ask: impl FnOnce() -> Option<String>) -> Option<&'static str> {
        if let Some(found) = self.known() {
            return Some(found);
        }
        // Held while asking: callers that arrive meanwhile wait for this answer instead of asking too.
        let mut tried = self.tried.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(found) = self.known() {
            return Some(found);
        }
        if tried.is_some_and(|at| at.elapsed() < rest) {
            return None;
        }
        let answer = ask();
        *tried = Some(std::time::Instant::now());
        let answer = answer?;
        Some(self.found.get_or_init(|| answer).as_str())
    }
}

#[cfg(target_os = "macos")]
static LOGIN_PATH: FoundLater = FoundLater::new();

/// How long a login shell that didn't answer is left alone before the next caller asks it again.
#[cfg(target_os = "macos")]
pub const LOGIN_PATH_RETRY: std::time::Duration = std::time::Duration::from_secs(20);

/// Apps opened from the Dock or Finder get launchd's minimal PATH, not the one
/// the user's shell builds (Homebrew, nvm, asdf, mise, custom installs), so
/// `claude` or `codex` would look missing. Ask the login shell, the way
/// Terminal sees it. Gives up after 5 s (a shell waiting on input, say), and asks again on a later call: a shell
/// too slow to answer as the Mac restarted into an update left Scarlet on the built-in search paths for as long as
/// it stayed open, where it found an old second copy of Claude that was signed out and no Gemini (2026-12-06).
#[cfg(target_os = "macos")]
pub fn login_shell_path() -> Option<&'static str> {
    LOGIN_PATH.get(LOGIN_PATH_RETRY, ask_login_shell_path)
}

#[cfg(target_os = "macos")]
fn ask_login_shell_path() -> Option<String> {
    use std::io::Read;
    const MARK: &str = "__SCARLET_PATH__";
    let shell = std::env::var("SHELL").ok().filter(|s| s.starts_with('/')).unwrap_or_else(|| "/bin/zsh".into());
    let mut child = std::process::Command::new(&shell)
        .args(["-ilc", &format!("printf '{MARK}%s{MARK}' \"$PATH\"")])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .ok()?;
    let mut out = child.stdout.take()?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut s = String::new();
        let _ = out.read_to_string(&mut s);
        let _ = tx.send(s);
    });
    let text = rx.recv_timeout(std::time::Duration::from_secs(5)).ok();
    let _ = child.kill();
    let _ = child.wait();
    let text = text?;
    let start = text.find(MARK)? + MARK.len();
    let end = start + text[start..].find(MARK)?;
    let path = text[start..end].trim();
    (!path.is_empty()).then(|| path.to_string())
}

pub fn home_dir() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("."))
}

/// `CREATE_NO_WINDOW` so console children never flash a window.
#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub fn hide_console(cmd: &mut tokio::process::Command) {
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    {
        let _ = cmd;
    }
}

/// Windows: a job object holding a process and every process it starts, which ends whatever is still in it when it
/// is dropped. A process that ends on Windows leaves its children running, and `taskkill /T` can no longer find them
/// under it. Nothing in the job may break away from it.
#[cfg(windows)]
pub struct ProcessJob(windows_sys::Win32::Foundation::HANDLE);

// SAFETY: a job object's handle may be used and closed from any thread.
#[cfg(windows)]
unsafe impl Send for ProcessJob {}

#[cfg(windows)]
impl ProcessJob {
    /// Put the process in a new job that ends everything in it when closed. The process should have started nothing
    /// yet: what it started before is not in the job.
    pub fn hold(process: std::os::windows::io::RawHandle) -> std::io::Result<Self> {
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        // SAFETY: plain Win32 calls on a handle this owns, with a limit structure of the size given.
        unsafe {
            let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if handle.is_null() {
                return Err(std::io::Error::last_os_error());
            }
            // Closed on every return from here.
            let job = ProcessJob(handle);
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let size = std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32;
            if SetInformationJobObject(job.0, JobObjectExtendedLimitInformation, &limits as *const _ as *const std::ffi::c_void, size) == 0 {
                return Err(std::io::Error::last_os_error());
            }
            if AssignProcessToJobObject(job.0, process as windows_sys::Win32::Foundation::HANDLE) == 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(job)
        }
    }
}

#[cfg(windows)]
impl Drop for ProcessJob {
    fn drop(&mut self) {
        // SAFETY: the handle is this job's own, and is closed once.
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.0);
        }
    }
}

/// How long a Unix process group gets between `kill_tree`'s SIGTERM and its SIGKILL.
pub const KILL_AFTER: std::time::Duration = std::time::Duration::from_secs(5);

/// The process groups of the commands a process is running. Claude Code and Codex give each command one of its own, so
/// a kill of theirs leaves it running, and it then has no parent to be found by.
#[cfg(not(windows))]
pub fn command_groups(pid: u32) -> Vec<u32> {
    // Every process is under these.
    if pid <= 1 {
        return Vec::new();
    }
    let out = std::process::Command::new("ps").args(["-A", "-o", "pid=", "-o", "ppid=", "-o", "pgid="]).output();
    let listed = out.map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default();
    let ids = |row: &str| row.split_whitespace().filter_map(|id| id.parse().ok()).collect::<Vec<u32>>().try_into().ok();
    let rows: Vec<[u32; 3]> = listed.lines().filter_map(ids).collect();
    let mut under = vec![pid];
    let mut at = 0;
    while let Some(&parent) = under.get(at) {
        under.extend(rows.iter().filter(|[_, of, _]| *of == parent).map(|[child, ..]| *child));
        at += 1;
    }
    rows.into_iter().filter(|[child, _, group]| child == group && under[1..].contains(child)).map(|[child, ..]| child).collect()
}

/// Stop a process and everything it spawned (cmd.exe shims start node as a
/// grandchild). Windows: `taskkill /T /F`. Unix: SIGTERM to the process group
/// (agent CLIs start their own MCP servers and node children; `build_command`
/// puts each in its own group) and the process, then SIGKILL after 5 s, which
/// also goes to the commands it hasn't ended by then (`command_groups`).
pub async fn kill_tree(pid: u32) {
    #[cfg(windows)]
    {
        let mut cmd = tokio::process::Command::new("taskkill");
        cmd.args(["/PID", &pid.to_string(), "/T", "/F"]);
        hide_console(&mut cmd);
        cmd.stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
        // A nonzero exit only says the tree had already ended. Not starting at all leaves it running.
        if let Err(e) = cmd.status().await {
            log::warn!("could not run taskkill to stop process {pid}: {e}");
        }
    }
    #[cfg(not(windows))]
    {
        async fn signal(sig: &str, pid: u32) {
            let quiet = || std::process::Stdio::null();
            // A nonzero exit only says nothing was left to signal. Not starting at all leaves the process running.
            if let Err(e) = tokio::process::Command::new("kill").args([sig, "--", &format!("-{pid}")]).stderr(quiet()).status().await {
                log::warn!("could not run kill {sig} for process group {pid}: {e}");
            }
            let _ = tokio::process::Command::new("kill").args([sig, &pid.to_string()]).stderr(quiet()).status().await;
        }
        signal("-TERM", pid).await;
        tokio::spawn(async move {
            tokio::time::sleep(KILL_AFTER).await;
            let commands = tokio::task::spawn_blocking(move || command_groups(pid)).await.unwrap_or_default();
            for pid in commands.into_iter().chain([pid]) {
                signal("-KILL", pid).await;
            }
        });
    }
}

/// A child's output, line by line. Each line is decoded on its own, with any byte that isn't UTF-8 replaced: cmd.exe
/// on a non-English Windows writes its messages in the console's code page, and one such line must not end the
/// reading. Lines end at `\n`, a `\r` before it is dropped, and a last line without an ending is still a line.
pub struct LossyLines<R> {
    reader: tokio::io::BufReader<R>,
    buf: Vec<u8>,
}

pub fn lossy_lines<R: tokio::io::AsyncRead + Unpin>(reader: R) -> LossyLines<R> {
    LossyLines { reader: tokio::io::BufReader::new(reader), buf: Vec::new() }
}

impl<R: tokio::io::AsyncRead + Unpin> LossyLines<R> {
    /// The next line, or None at the end of the output.
    pub async fn next_line(&mut self) -> std::io::Result<Option<String>> {
        use tokio::io::AsyncBufReadExt;
        self.buf.clear();
        if self.reader.read_until(b'\n', &mut self.buf).await? == 0 {
            return Ok(None);
        }
        let mut line = self.buf.as_slice();
        if let Some(rest) = line.strip_suffix(b"\n") {
            line = rest.strip_suffix(b"\r").unwrap_or(rest);
        }
        Ok(Some(String::from_utf8_lossy(line).into_owned()))
    }
}

pub fn now_iso() -> String {
    // RFC 3339 UTC with milliseconds, like `new Date().toISOString()`.
    let d = unix_now();
    let secs = d.as_secs() as i64;
    let millis = d.subsec_millis();
    let (y, mo, da, h, mi, s) = civil_from_unix(secs);
    format!("{y:04}-{mo:02}-{da:02}T{h:02}:{mi:02}:{s:02}.{millis:03}Z")
}

pub fn iso_from_unix_secs(secs: i64) -> String {
    let (y, mo, da, h, mi, s) = civil_from_unix(secs);
    format!("{y:04}-{mo:02}-{da:02}T{h:02}:{mi:02}:{s:02}.000Z")
}

/// Elapsed time for log lines: "850ms", "12s", "45m 2s", "1h 3m".
pub fn human_duration(d: std::time::Duration) -> String {
    let secs = d.as_secs();
    if secs == 0 {
        return format!("{}ms", d.as_millis());
    }
    let (h, m, s) = (secs / 3600, (secs % 3600) / 60, secs % 60);
    match (h, m, s) {
        (0, 0, s) => format!("{s}s"),
        (0, m, 0) => format!("{m}m"),
        (0, m, s) => format!("{m}m {s}s"),
        (h, 0, _) => format!("{h}h"),
        (h, m, _) => format!("{h}h {m}m"),
    }
}

/// Log an event the window didn't get. Status events repeat, so each event name is logged at most once a minute.
pub fn note_emit<T>(event: &str, result: Result<T, impl std::fmt::Display>) {
    use std::sync::{LazyLock, Mutex};
    use std::time::{Duration, Instant};
    let Err(error) = result else { return };
    static LAST: LazyLock<Mutex<HashMap<String, Instant>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
    let mut last = LAST.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let now = Instant::now();
    if last.get(event).is_some_and(|at| now.duration_since(*at) < Duration::from_secs(60)) {
        return;
    }
    last.insert(event.to_string(), now);
    log::warn!("could not send {event} to the window: {error}");
}

/// The last few lines a CLI wrote to stderr, on one log line.
pub fn stderr_tail_line(stderr: &str) -> Option<String> {
    let lines: Vec<&str> = stderr.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    if lines.is_empty() {
        return None;
    }
    let tail = lines[lines.len().saturating_sub(5)..].join(" | ");
    Some(if js_len(&tail) > 800 { format!("…{}", js_slice_suffix(&tail, 800)) } else { tail })
}

/// The time since 1970, UTC. Zero for a clock set before then.
pub(crate) fn unix_now() -> std::time::Duration {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default()
}

pub(crate) fn civil_from_unix(t: i64) -> (i64, u32, u32, u32, u32, u32) {
    let days = t.div_euclid(86_400);
    let rem = t.rem_euclid(86_400);
    let (h, mi, s) = ((rem / 3600) as u32, ((rem % 3600) / 60) as u32, (rem % 60) as u32);
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d, h, mi, s)
}

/// Parse an RFC 3339 / ISO-8601 timestamp (`YYYY-MM-DDTHH:MM:SS[.fff](Z|±HH:MM)`) into Unix seconds.
pub(crate) fn unix_secs_from_iso(raw: &str) -> Option<i64> {
    let s = raw.trim();
    let bytes = s.as_bytes();
    if bytes.len() < 20
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || !matches!(bytes[10], b'T' | b't' | b' ')
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return None;
    }
    let year: i64 = s[0..4].parse().ok()?;
    let month: u32 = s[5..7].parse().ok()?;
    let day: u32 = s[8..10].parse().ok()?;
    let hour: u32 = s[11..13].parse().ok()?;
    let minute: u32 = s[14..16].parse().ok()?;
    let second: u32 = s[17..19].parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    let mut rest = &s[19..];
    if let Some(frac) = rest.strip_prefix('.') {
        let digits = frac.bytes().take_while(|b| b.is_ascii_digit()).count();
        if digits == 0 {
            return None;
        }
        rest = &frac[digits..];
    }
    let tz_offset_secs: i64 = if rest.eq_ignore_ascii_case("Z") {
        0
    } else if rest.len() == 6 && matches!(rest.as_bytes()[0], b'+' | b'-') && rest.as_bytes()[3] == b':' {
        let sign = if rest.as_bytes()[0] == b'-' { -1 } else { 1 };
        let tz_h: i64 = rest[1..3].parse().ok()?;
        let tz_m: i64 = rest[4..6].parse().ok()?;
        if tz_h > 23 || tz_m > 59 {
            return None;
        }
        sign * (tz_h * 3600 + tz_m * 60)
    } else {
        return None;
    };
    // Howard Hinnant's days_from_civil (exact inverse of civil_from_unix).
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let m = month as i64;
    let d = day as i64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * 86_400 + (hour as i64) * 3600 + (minute as i64) * 60 + (second as i64) - tz_offset_secs)
}

/// What the code under test logged, for the tests that check a log line. Every test shares one process and one
/// logger, so a test looks for a line that only it could have caused.
#[cfg(test)]
pub(crate) mod test_log {
    use std::sync::Mutex;

    static LINES: Mutex<Vec<(log::Level, String)>> = Mutex::new(Vec::new());

    struct Capture;

    impl log::Log for Capture {
        fn enabled(&self, _: &log::Metadata) -> bool {
            true
        }
        fn log(&self, record: &log::Record) {
            LINES.lock().unwrap_or_else(|e| e.into_inner()).push((record.level(), record.args().to_string()));
        }
        fn flush(&self) {}
    }

    /// Start keeping log lines. Call it before the code that logs.
    pub fn capture() {
        static ONCE: std::sync::Once = std::sync::Once::new();
        ONCE.call_once(|| {
            log::set_logger(&Capture).expect("no other test logger");
            log::set_max_level(log::LevelFilter::Info);
        });
    }

    /// The first line kept that holds every one of `parts`, with its level.
    pub fn find(parts: &[&str]) -> Option<(log::Level, String)> {
        LINES.lock().unwrap_or_else(|e| e.into_inner()).iter().find(|(_, line)| parts.iter().all(|p| line.contains(p))).cloned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A network drive without Apple's full flush answers it as a terminal does: not supported, though it can be flushed.
    #[cfg(target_os = "macos")]
    #[test]
    fn flushes_a_file_on_a_drive_without_apples_full_flush() {
        let drive = std::fs::OpenOptions::new().read(true).write(true).open("/dev/ptmx").unwrap();
        assert_eq!(drive.sync_all().unwrap_err().raw_os_error(), Some(libc::ENOTTY));
        flush_to_drive(&drive).unwrap();
    }

    #[test]
    fn a_flush_a_drive_does_not_offer_is_no_failure_and_a_failed_one_is() {
        use std::io::{Error, ErrorKind};
        let mut asked = 0;
        flush_or_less(|| Err(Error::new(ErrorKind::Unsupported, "enotsup")), || { asked += 1; Ok(()) }).unwrap();
        #[cfg(target_os = "macos")]
        flush_or_less(|| Err(Error::from_raw_os_error(45)), || { asked += 1; Ok(()) }).unwrap();
        assert_eq!(asked, if cfg!(target_os = "macos") { 2 } else { 1 });
        flush_or_less(|| Err(Error::new(ErrorKind::Unsupported, "not supported")), || Err(Error::new(ErrorKind::Unsupported, "not supported"))).unwrap();
        for full in [Err(Error::new(ErrorKind::PermissionDenied, "denied")), Err(Error::new(ErrorKind::Unsupported, "not supported"))] {
            let refused = flush_or_less(|| full, || Err(Error::new(ErrorKind::PermissionDenied, "denied"))).unwrap_err();
            assert_eq!(refused.kind(), ErrorKind::PermissionDenied);
        }
    }

    #[test]
    fn a_finished_file_that_cannot_take_its_name_comes_back_with_the_refusal() {
        let dir = tempfile::tempdir().unwrap();
        let finished = dir.path().join(".tmp-kept");
        std::fs::write(&finished, b"still-here").unwrap();
        let temp = tempfile::TempPath::try_from_path(&finished).unwrap();
        let refused = persist_file(temp, &dir.path().join("missing-parent").join("out.mp4")).unwrap_err();
        assert_eq!(refused.error.kind(), std::io::ErrorKind::NotFound);
        refused.path.keep().unwrap();
        assert_eq!(std::fs::read(&finished).unwrap(), b"still-here");
    }

    #[test]
    fn a_file_is_saved_though_the_system_refuses_it_its_name_for_a_moment() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("desktop.json");
        // As Windows does while a virus scanner reads the file. Here a folder has the name.
        std::fs::create_dir(&file).unwrap();
        let saved = std::thread::scope(|scope| {
            scope.spawn(|| {
                std::thread::sleep(std::time::Duration::from_millis(20));
                std::fs::remove_dir(&file).unwrap();
            });
            write_file_atomic(&file, b"saved", false)
        });
        saved.unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), b"saved");

        // For good: the refusal is given, and nothing is left beside it.
        std::fs::remove_file(&file).unwrap();
        std::fs::create_dir(&file).unwrap();
        assert!(write_file_atomic(&file, b"again", false).is_err());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn logs_an_event_the_window_did_not_get() {
        test_log::capture();
        note_emit("test://delivered", Ok::<(), &str>(()));
        assert!(test_log::find(&["test://delivered"]).is_none());
        note_emit("test://lost", Err::<(), _>("window gone"));
        let (level, _) = test_log::find(&["could not send test://lost to the window: window gone"]).expect("the lost event was not logged");
        assert_eq!(level, log::Level::Warn);
    }

    #[test]
    fn slices_count_utf16_units() {
        assert_eq!(js_len("a😀"), 3);
        assert_eq!(js_slice_prefix("abcd", 3), "abc");
        assert_eq!(js_slice_suffix("abcd", 2), "cd");
    }

    #[test]
    fn splits_command_lines() {
        assert_eq!(split_command_line(r#"node "C:\with space\cli.js" --x"#), vec!["node", r"C:\with space\cli.js", "--x"]);
        assert_eq!(split_command_line("  a   b "), vec!["a", "b"]);
        assert!(split_command_line("").is_empty());
    }

    #[test]
    fn iso_timestamp_shape() {
        let s = now_iso();
        assert_eq!(s.len(), 24);
        assert!(s.ends_with('Z'));
        assert_eq!(civil_from_unix(0), (1970, 1, 1, 0, 0, 0));
        assert_eq!(civil_from_unix(1_761_782_400), (2025, 10, 30, 0, 0, 0));
    }

    #[test]
    fn formats_durations_and_stderr_for_logs() {
        use std::time::Duration;
        assert_eq!(human_duration(Duration::from_millis(850)), "850ms");
        assert_eq!(human_duration(Duration::from_secs(12)), "12s");
        assert_eq!(human_duration(Duration::from_secs(45 * 60)), "45m");
        assert_eq!(human_duration(Duration::from_secs(45 * 60 + 2)), "45m 2s");
        assert_eq!(human_duration(Duration::from_secs(3780)), "1h 3m");
        assert_eq!(stderr_tail_line("  \n"), None);
        assert_eq!(stderr_tail_line("a\n\nb\nc\nd\ne\nf\n").as_deref(), Some("b | c | d | e | f"));
    }

    #[test]
    fn slices_never_split_a_character_in_two() {
        // An emoji is two UTF-16 units. Cut through, the half is replaced, as JavaScript shows a lone surrogate.
        assert_eq!(js_slice_prefix("a😀b", 3), "a😀");
        assert_eq!(js_slice_prefix("a😀b", 2), "a\u{fffd}");
        assert_eq!(js_slice_suffix("a😀b", 2), "\u{fffd}b");
        assert_eq!(js_slice_prefix("abc", 10), "abc");
        assert_eq!(js_slice_suffix("abc", 10), "abc");
        assert_eq!((js_slice_prefix("abc", 0), js_slice_suffix("abc", 0)), (String::new(), String::new()));
    }

    #[test]
    fn splits_quoted_command_lines_the_way_a_shell_would() {
        // Single quotes group and keep everything inside as typed, a double quote and a backslash included.
        assert_eq!(split_command_line(r#"node '/repo with space/cli.js' 'say "hi"' 'C:\dir'"#), vec!["node", "/repo with space/cli.js", r#"say "hi""#, r"C:\dir"]);
        // Inside double quotes a backslash escapes a quote or itself, and is literal before anything else.
        assert_eq!(split_command_line(r#""a \"quoted\" word" "back\\slash" "C:\new""#), vec![r#"a "quoted" word"#, r"back\slash", r"C:\new"]);
        // A single quote inside double quotes is a character, and quotes join onto the word beside them.
        assert_eq!(split_command_line(r#""it's" --flag="two words" a'b c'd"#), vec!["it's", "--flag=two words", "ab cd"]);
        // An empty pair of quotes is an empty argument, not nothing.
        assert_eq!(split_command_line(r#"engine "" ''"#), vec!["engine", "", ""]);
        // Tabs and newlines separate, and a quote left open runs to the end.
        assert_eq!(split_command_line("a\tb\nc"), vec!["a", "b", "c"]);
        assert_eq!(split_command_line(r#"node "unterminated path"#), vec!["node", "unterminated path"]);
        assert!(split_command_line("   \t ").is_empty());
    }

    #[test]
    fn looks_a_variable_up_by_its_exact_name_except_on_windows() {
        let env = HashMap::from([("Path".to_string(), "C:\\bin".to_string()), ("HOME".to_string(), "/home/editor".to_string())]);
        assert_eq!(env_get(&env, "HOME"), Some("/home/editor"));
        assert_eq!(env_get(&env, "Path"), Some("C:\\bin"));
        assert_eq!(env_get(&env, "PATH"), if cfg!(windows) { Some("C:\\bin") } else { None });
        assert_eq!(env_get(&env, "MISSING"), None);
    }

    #[test]
    fn adds_only_install_folders_that_exist_after_the_inherited_path() {
        let sep = if cfg!(windows) { ";" } else { ":" };
        let home = tempfile::tempdir().unwrap();
        let assistants = if cfg!(windows) { assistant_prefix(home.path()) } else { assistant_prefix(home.path()).join("bin") };
        let local = home.path().join(".local").join("bin");
        let inherited = home.path().join("inherited");
        for dir in [&assistants, &local, &inherited] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let text = |p: &Path| p.to_string_lossy().into_owned();
        // The inherited PATH names a folder twice over: once as is, once with a trailing separator that Scarlet
        // would otherwise add again.
        let env = HashMap::from([("PATH".to_string(), [text(&inherited), String::new(), format!("{}{}", text(&local), std::path::MAIN_SEPARATOR)].join(sep))]);
        let path = augmented_path(&env, home.path());
        let parts: Vec<&str> = path.split(sep).collect();
        // What was inherited stays first and in order, with the empty entry dropped.
        assert_eq!(parts[0], text(&inherited));
        assert_eq!(parts[1].trim_end_matches(std::path::MAIN_SEPARATOR), text(&local));
        // Scarlet's own assistant folder is added once. One that doesn't exist is not added.
        assert_eq!(parts.iter().filter(|p| **p == text(&assistants)).count(), 1);
        assert_eq!(parts.iter().filter(|p| p.trim_end_matches(std::path::MAIN_SEPARATOR) == text(&local)).count(), 1);
        assert!(!parts.contains(&text(&home.path().join(".claude").join("local")).as_str()));
        assert!(parts.iter().all(|p| !p.is_empty()));
        // With no PATH at all it is still built from the install folders.
        let bare = augmented_path(&HashMap::new(), home.path());
        assert!(bare.split(sep).any(|p| p == text(&assistants)), "{bare}");
        // nvm's newest node comes before its older ones.
        if !cfg!(windows) {
            for version in ["v18.20.0", "v22.11.0", "v20.9.0", "v16.0.0"] {
                std::fs::create_dir_all(home.path().join(".nvm/versions/node").join(version).join("bin")).unwrap();
            }
            let path = augmented_path(&HashMap::new(), home.path());
            let nodes: Vec<&str> = path.split(sep).filter(|p| p.contains(".nvm")).map(|p| p.rsplit('/').nth(1).unwrap()).collect();
            assert_eq!(nodes, ["v22.11.0", "v20.9.0", "v18.20.0"], "three newest, newest first");
            // Opened from a menu on Linux, Scarlet is given the system's folders only. Tools that Homebrew, mise, asdf
            // or Nix put on the shell's PATH are found by where those keep them, after everything else.
            let kept = [".linuxbrew/bin", ".local/share/mise/shims", ".asdf/shims", ".nix-profile/bin"].map(|dir| home.path().join(dir));
            for dir in &kept {
                std::fs::create_dir_all(dir).unwrap();
            }
            let menu = HashMap::from([("PATH".to_string(), "/usr/bin:/bin".to_string())]);
            let path = search_path(&menu, home.path(), true);
            let parts: Vec<&str> = path.split(sep).collect();
            assert_eq!(parts[..2], ["/usr/bin", "/bin"]);
            let node = parts.iter().position(|p| p.contains(".nvm"));
            for dir in &kept {
                let at = parts.iter().position(|p| *p == text(dir));
                assert!(at.is_some() && at > node, "{} is not at the end of {path}", dir.display());
            }
            // A Mac's login shell names the ones in use. Codex runs there as the file a link leads to: for mise's, mise.
            let mac = search_path(&menu, home.path(), false);
            assert!(kept.iter().all(|dir| !mac.split(sep).any(|p| p == text(dir))), "{mac}");
        }
    }

    #[cfg(not(windows))]
    #[test]
    fn nvm_and_fnm_keep_the_three_newest_nodes_by_version_number() {
        let home = tempfile::tempdir().unwrap();
        let nvm = home.path().join(".nvm/versions/node");
        let fnm = home.path().join(".local/share/fnm/node-versions");
        // As text, v9 sorts after v24 and v22.9 after v22.20.
        for version in ["v6.17.1", "v8.17.0", "v9.11.2", "v24.11.0"] {
            std::fs::create_dir_all(nvm.join(version).join("bin")).unwrap();
        }
        for version in ["v8.17.0", "v22.9.0", "v22.20.0", "v10.0.0"] {
            std::fs::create_dir_all(fnm.join(version).join("installation/bin")).unwrap();
        }
        // An entry that isn't a version never takes the place of one.
        std::fs::create_dir_all(nvm.join("zz-not-a-version").join("bin")).unwrap();
        // Neither does a newer version without a bin or installation/bin directory: a folder left by an install that stopped, or a file.
        std::fs::create_dir_all(nvm.join("v26.0.0")).unwrap();
        std::fs::write(fnm.join("v26.0.0"), "").unwrap();
        let path = augmented_path(&HashMap::new(), home.path());
        let nodes = |under: &Path| path.split(':').filter_map(|p| Path::new(p).strip_prefix(under).ok()?.iter().next()?.to_str()).collect::<Vec<_>>();
        assert_eq!([nodes(&nvm), nodes(&fnm)], [["v24.11.0", "v9.11.2", "v8.17.0"], ["v22.20.0", "v22.9.0", "v10.0.0"]], "three newest, newest first");
    }

    /// A login shell too slow to answer once is asked again later, not written off for as long as Scarlet stays open.
    #[test]
    fn an_answer_missed_once_is_asked_for_again_after_a_rest_and_kept_once_found() {
        use std::time::Duration;
        let later: &'static FoundLater = Box::leak(Box::new(FoundLater::new()));
        let asked = std::cell::Cell::new(0);
        let ask = |answer: Option<&str>, rest: Duration| {
            later.get(rest, || {
                asked.set(asked.get() + 1);
                answer.map(String::from)
            })
        };
        assert_eq!(ask(None, Duration::ZERO), None);
        // Within the rest nobody waits on another try.
        assert_eq!(ask(Some("/late/bin"), Duration::from_secs(3600)), None);
        assert_eq!((asked.get(), later.known()), (1, None));
        // After it, the next caller asks again, and what it finds is kept.
        assert_eq!(ask(Some("/late/bin"), Duration::ZERO), Some("/late/bin"));
        assert_eq!(ask(Some("/other/bin"), Duration::ZERO), Some("/late/bin"));
        assert_eq!((asked.get(), later.known()), (2, Some("/late/bin")));
    }

    #[test]
    fn a_child_never_inherits_the_markers_of_a_claude_code_session() {
        let home = tempfile::tempdir().unwrap();
        let local = home.path().join(".local/bin");
        std::fs::create_dir_all(&local).unwrap();
        let env = child_env(home.path());
        // This test may itself run inside Claude Code, which sets both.
        assert!(!env.contains_key("CLAUDECODE") && !env.contains_key("CLAUDE_CODE_ENTRYPOINT"));
        // The agent CLIs never report usage or errors to their makers from inside Scarlet.
        for (name, value) in CLI_TELEMETRY_OFF {
            assert_eq!(env.get(name).map(String::as_str), Some(value), "{name}");
        }
        // Scarlet's own runs and probes don't kick off Gemini's silent background updater.
        for (name, value) in CLI_AUTO_UPDATE_OFF {
            assert_eq!(env.get(name).map(String::as_str), Some(value), "{name}");
        }
        // One PATH, under the name the system used, holding what was inherited and the install folders.
        let names: Vec<&String> = env.keys().filter(|k| k.eq_ignore_ascii_case("PATH")).collect();
        assert_eq!(names.len(), 1);
        let sep = if cfg!(windows) { ';' } else { ':' };
        let path: Vec<&str> = env[names[0]].split(sep).collect();
        assert!(path.contains(&local.to_string_lossy().as_ref()));
        for inherited in std::env::var("PATH").unwrap_or_default().split(sep).filter(|p| !p.is_empty()) {
            assert!(path.contains(&inherited), "dropped {inherited}");
        }
    }

    #[test]
    fn formats_long_durations_and_keeps_the_end_of_a_long_stderr() {
        use std::time::Duration;
        assert_eq!(human_duration(Duration::ZERO), "0ms");
        assert_eq!(human_duration(Duration::from_millis(999)), "999ms");
        assert_eq!(human_duration(Duration::from_secs(60)), "1m");
        assert_eq!(human_duration(Duration::from_secs(3600)), "1h");
        // Past an hour the seconds are dropped.
        assert_eq!(human_duration(Duration::from_secs(2 * 3600 + 59)), "2h");
        assert_eq!(human_duration(Duration::from_secs(26 * 3600 + 5 * 60 + 9)), "26h 5m");
        // Five lines at most, and 800 characters at most, from the end.
        let long = format!("first line\n{}\nfatal: the real reason", "x".repeat(2000));
        let tail = stderr_tail_line(&long).unwrap();
        assert!(tail.starts_with('…') && tail.ends_with(" | fatal: the real reason"), "{tail}");
        assert_eq!(js_len(&tail), 801);
        assert_eq!(stderr_tail_line("  only line \r\n").as_deref(), Some("only line"));
        assert_eq!(stderr_tail_line(""), None);
    }

    #[tokio::test]
    async fn reads_every_line_of_a_child_however_it_is_encoded() {
        // A line in a Windows code page, then UTF-8, then a last line with no ending.
        let bytes: &[u8] = b"first\r\nAcc\xe8s refus\xe9\r\n\xff\n\ncaf\xc3\xa9\nlast";
        let mut lines = lossy_lines(bytes);
        let mut read = Vec::new();
        while let Ok(Some(line)) = lines.next_line().await {
            read.push(line);
        }
        assert_eq!(read, ["first", "Acc\u{fffd}s refus\u{fffd}", "\u{fffd}", "", "café", "last"]);
        // At the end it keeps saying so.
        assert_eq!(lines.next_line().await.unwrap(), None);
    }

    #[test]
    fn reads_dates_before_1970_and_leap_days() {
        assert_eq!(civil_from_unix(-1), (1969, 12, 31, 23, 59, 59));
        assert_eq!(civil_from_unix(951_782_400), (2000, 2, 29, 0, 0, 0));
        assert_eq!(civil_from_unix(1_709_251_199), (2024, 2, 29, 23, 59, 59));
        assert_eq!(civil_from_unix(4_102_444_800), (2100, 1, 1, 0, 0, 0));
        assert_eq!(unix_secs_from_iso("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(unix_secs_from_iso("2000-02-29T00:00:00.000Z"), Some(951_782_400));
        assert_eq!(unix_secs_from_iso("2024-02-29T23:59:59Z"), Some(1_709_251_199));
        assert_eq!(unix_secs_from_iso("2024-02-29T15:59:59-08:00"), Some(1_709_251_199));
        assert_eq!(unix_secs_from_iso("not-a-date"), None);
    }
}
