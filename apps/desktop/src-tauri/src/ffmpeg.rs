//! Checksum-verified in-app installation of FFmpeg and FFprobe so editors never need to open a terminal.
//! Public installers do not bundle FFmpeg; instead Scarlet downloads the same pinned upstream archives
//! used by `scripts/Install-Scarlet-FFmpeg-macOS.sh` and `scripts/fetch-ffmpeg.mjs` into `~/.local/bin`.

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use sha2::{Digest, Sha256};
use tokio::sync::Mutex;

use crate::host::spawn::find_on_path;
use crate::util::{child_env, env_get, env_remove_ci};

#[derive(Debug, Clone, Copy)]
struct PinnedArchive {
    url: &'static str,
    mirror: Option<&'static str>,
    sha256: &'static str,
}

const MACOS_ARM64_ARCHIVES: &[PinnedArchive] = &[
    PinnedArchive {
        url: "https://ffmpeg.martin-riedl.de/download/macos/arm64/1789931890_9.0.2/ffmpeg.zip",
        mirror: None,
        sha256: "c8ed4c4e6978a03c485edbfe4e0a5dc2380f8a30bba5150531b31b094492d924",
    },
    PinnedArchive {
        url: "https://ffmpeg.martin-riedl.de/download/macos/arm64/1789931890_9.0.2/ffprobe.zip",
        mirror: None,
        sha256: "fcbe839537485eaee7a7a8bc5cbc0f90d53617e80943e8a5b2e31cb851197ea6",
    },
];

const MACOS_X86_64_ARCHIVES: &[PinnedArchive] = &[
    PinnedArchive {
        url: "https://ffmpeg.martin-riedl.de/download/macos/amd64/1789931006_9.0.2/ffmpeg.zip",
        mirror: None,
        sha256: "7c6b4125b191cbf773832dc51f424cf2b6bb7da43007d1e066f95909e47cacd4",
    },
    PinnedArchive {
        url: "https://ffmpeg.martin-riedl.de/download/macos/amd64/1789931006_9.0.2/ffprobe.zip",
        mirror: None,
        sha256: "2322438ed2f6319a691291b247d09c69dcaa3a982460d1f269a7e1af335cfdfd",
    },
];

const WINDOWS_X86_64_ARCHIVES: &[PinnedArchive] = &[PinnedArchive {
    url: "https://www.gyan.dev/ffmpeg/builds/packages/ffmpeg-9.0.2-essentials_build.zip",
    mirror: Some("https://github.com/GyanD/codexffmpeg/releases/download/9.0.2/ffmpeg-9.0.2-essentials_build.zip"),
    sha256: "60f467265b1e312373dbcd92200c2618a74850f98d3d078e94296bb3fa2047ba",
}];

static INSTALL_LOCK: Mutex<()> = Mutex::const_new(());

fn platform_archives() -> Option<&'static [PinnedArchive]> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => Some(MACOS_ARM64_ARCHIVES),
        ("macos", "x86_64") => Some(MACOS_X86_64_ARCHIVES),
        ("windows", "x86_64") => Some(WINDOWS_X86_64_ARCHIVES),
        _ => None,
    }
}

pub fn install_dir(home: &Path) -> PathBuf {
    home.join(".local").join("bin")
}

fn exe_name(tool: &str) -> String {
    if cfg!(windows) {
        format!("{tool}.exe")
    } else {
        tool.to_string()
    }
}

fn is_usable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() || meta.len() == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 == 0 {
            return false;
        }
    }
    true
}

/// The variables that name a copy of `tool`, in the order the engine reads them.
fn named_by(tool: &str) -> &'static [&'static str] {
    match tool {
        "ffmpeg" => &["SCARLET_FFMPEG", "FFMPEG_PATH"],
        "ffprobe" => &["SCARLET_FFPROBE", "FFPROBE_PATH"],
        _ => &[],
    }
}

/// Whether a copy named in the environment, often for another program, is too old and passed over for the one Install
/// FFmpeg supplies. On Linux the editor installs FFmpeg, and the copy they name is the one that counts.
fn gives_way(tool: &str, named: &Path) -> bool {
    platform_archives().is_some() && !new_enough(tool, named)
}

pub fn find_tool(tool: &str, home: &Path, resources: Option<&Path>) -> Option<PathBuf> {
    if let Some(chosen) = find_ahead_of_path(tool, home, resources) {
        return Some(chosen);
    }
    // 4. Anything already installed on the user's augmented PATH
    let env = child_env(home);
    if cfg!(windows) {
        return best_on_path(tool, env_get(&env, "PATH")?);
    }
    find_on_path(tool, &env)
        .map(PathBuf::from)
        .filter(|p| is_usable_file(p))
}

/// A copy that comes before any on the editor's PATH. Install FFmpeg supplies the last of these.
fn find_ahead_of_path(tool: &str, home: &Path, resources: Option<&Path>) -> Option<PathBuf> {
    let file = exe_name(tool);
    // 1. Explicit environment override
    for key in named_by(tool) {
        if let Ok(val) = std::env::var(key) {
            let p = PathBuf::from(val);
            if is_usable_file(&p) && !gives_way(tool, &p) {
                return Some(p);
            }
        }
    }
    // 2. Bundled dev/local tools in resource_dir/bin
    if let Some(res) = resources {
        let candidate = res.join("bin").join(&file);
        if is_usable_file(&candidate) {
            return Some(candidate);
        }
    }
    // 3. Only platforms with an in-app installer prefer ~/.local/bin. On Linux the engine
    // uses PATH order, which can put a different system FFmpeg ahead of that directory.
    if !cfg!(target_os = "linux") {
        let local = install_dir(home).join(&file);
        if is_usable_file(&local) {
            return Some(local);
        }
    }
    None
}

/// The copy the engine picks from a Windows PATH: the first that is new enough, or the first of all when none is.
/// Another program can have left an old one there, ahead of the editor's own.
fn best_on_path(tool: &str, path: &str) -> Option<PathBuf> {
    let copies: Vec<_> = std::env::split_paths(path)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(exe_name(tool)))
        .filter(|copy| is_usable_file(copy))
        .collect();
    // With only one there is nothing to choose, and no need to run it.
    let newer = if copies.len() > 1 { copies.iter().find(|copy| new_enough(tool, copy)) } else { None };
    newer.or(copies.first()).cloned()
}

/// Have the engine look last for a named copy that gives way. It keeps to one it is told of, and would never take the copy
/// `find_tool` does, or one installed while it runs. At the end of its PATH the old one still runs where there is no
/// other, and is found again once the editor updates it.
pub async fn look_last_for_old_copies(env: &mut HashMap<String, String>) {
    let named: Vec<_> = ["ffmpeg", "ffprobe"].into_iter()
        .flat_map(|tool| named_by(tool).iter().map(move |key| (tool, *key)))
        .filter_map(|(tool, key)| Some((tool, key, PathBuf::from(env_get(env, key)?))))
        .collect();
    if named.is_empty() {
        return;
    }
    let check = tokio::task::spawn_blocking(move || {
        named.into_iter().filter(|(tool, _, path)| is_usable_file(path) && gives_way(tool, path)).collect::<Vec<_>>()
    });
    // A copy that never answers must not keep Scarlet from starting.
    let Ok(Ok(old)) = tokio::time::timeout(Duration::from_secs(15), check).await else { return };
    for (tool, key, path) in old {
        log::warn!("{tool} at {}, named by {key}, is too old; the engine looks for another first", path.display());
        env_remove_ci(env, &[key]);
        let Some(dir) = path.parent().filter(|dir| dir.is_absolute()) else { continue };
        if let Some((_, on_path)) = env.iter_mut().find(|(name, _)| name.eq_ignore_ascii_case("PATH")) {
            on_path.push(if cfg!(windows) { ';' } else { ':' });
            on_path.push_str(&dir.to_string_lossy());
        }
    }
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FfmpegStatus {
    pub installed: bool,
    pub can_install: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub incompatible: bool,
    /// What the copy in use can't do and the one Install FFmpeg supplies can. The editor can add that one beside it.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub lacks: Vec<Lack>,
}

#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Lack {
    /// Drawing text: Homebrew's FFmpeg is built without it.
    Text,
    /// Reading a phone's photo whole, which is kept in tiles. FFmpeg before 8.1 reads one tile of it.
    Photos,
}

/// What this copy of FFmpeg leaves out. One that doesn't answer lacks nothing that is known of.
fn lacks(ffmpeg: &Path) -> Vec<Lack> {
    let mut cmd = std::process::Command::new(ffmpeg);
    // The filters are listed on stdout, after the version on stderr.
    cmd.arg("-filters").stdin(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(crate::util::CREATE_NO_WINDOW);
    }
    let Ok(said) = cmd.output() else { return Vec::new() };
    let filters = String::from_utf8_lossy(&said.stdout);
    let mut lacks = Vec::new();
    if said.status.success() && filters.contains("->") && !filters.split_whitespace().any(|word| word == "drawtext") {
        lacks.push(Lack::Text);
    }
    if release_of(&String::from_utf8_lossy(&said.stderr)).is_some_and(|release| release < (8, 1)) {
        lacks.push(Lack::Photos);
    }
    lacks
}

/// The release in "ffmpeg version 8.0.1-essentials_build". None for a build of the source between releases, which is named after a commit or a day.
fn release_of(banner: &str) -> Option<(u32, u32)> {
    let name = banner.split("ffmpeg version ").nth(1)?.trim_start_matches('n');
    let mut numbers = name.split(|c: char| c != '.' && !c.is_ascii_digit()).next()?.split('.').map(|part| part.parse().ok());
    Some((numbers.next()??, numbers.next()??))
}

/// Whether an FFprobe accepts the options the engine opens every file with. Copies from before FFmpeg 3.0 (2016)
/// don't, and fail every import with "Failed to set value 'file' for option 'protocol_whitelist': Option not found"
/// (an editor's Windows PC on 2026-12-01: FFmpeg 8.1, and an old FFprobe earlier on PATH). Such a copy counts as
/// missing, so Install FFmpeg shows and puts a working pair in `~/.local/bin`, which the engine looks in first.
fn opens_local_media(path: &Path) -> bool {
    accepts_options(path, &["-protocol_whitelist", "file", "-format_whitelist", "mov,mp4"])
}

/// Whether a copy accepts the options the engine gives it. FFmpeg from before 5.1 (2022) rejects those of previews and exports.
fn new_enough(tool: &str, path: &Path) -> bool {
    if tool == "ffprobe" {
        return opens_local_media(path);
    }
    accepts_options(path, &["-movie_timescale", "48000", "-fps_mode:v", "passthrough"])
}

// Options before -version are parsed without opening a file or starting an encode.
fn accepts_options(path: &Path, options: &[&str]) -> bool {
    let mut cmd = std::process::Command::new(path);
    cmd.args(["-hide_banner", "-loglevel", "error"]).args(options).arg("-version")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(crate::util::CREATE_NO_WINDOW);
    }
    cmd.status().is_ok_and(|status| status.success())
}

/// Whether FFmpeg includes the H.264 and AAC encoders Scarlet relies on for previews and exports.
/// Stock Fedora's `ffmpeg-free` package omits `libx264` and fails mid-export unless full `ffmpeg`
/// (for example from RPM Fusion) is installed.
fn has_required_encoders(path: &Path) -> bool {
    let mut cmd = std::process::Command::new(path);
    cmd.args(["-hide_banner", "-loglevel", "error", "-encoders"])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(crate::util::CREATE_NO_WINDOW);
    }
    let Ok(output) = cmd.output() else { return false; };
    if !output.status.success() {
        return false;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let has = |name: &str| {
        text.lines().any(|line| line.split_whitespace().nth(1) == Some(name))
    };
    has("libx264") && has("aac")
}

/// Runs the local media tools, so call it off the async runtime.
pub fn status(home: &Path, resources: Option<&Path>) -> FfmpegStatus {
    let ffmpeg = find_tool("ffmpeg", home, resources);
    let ffprobe = find_tool("ffprobe", home, resources);
    let status = check_tools(ffmpeg.as_deref(), ffprobe.as_deref(), cfg!(target_os = "linux"));
    // Install FFmpeg puts its copy ahead of any on PATH, and would replace one in the same place.
    let on_path = ffmpeg.filter(|_| find_ahead_of_path("ffmpeg", home, resources).is_none());
    with_lacks(status, on_path.as_deref())
}

fn with_lacks(mut status: FfmpegStatus, on_path: Option<&Path>) -> FfmpegStatus {
    if let Some(ffmpeg) = on_path.filter(|_| status.installed && status.can_install) {
        status.lacks = lacks(ffmpeg);
    }
    status
}

fn check_tools(ffmpeg: Option<&Path>, found: Option<&Path>, linux: bool) -> FfmpegStatus {
    // Ubuntu 22.04's FFprobe opens files, but its FFmpeg rejects options needed by
    // previews and exports, as any from before 5.1 (2022) does. Fedora's `ffmpeg-free`
    // accepts those options but omits libx264. Check the actual executable, including user overrides.
    let old_ffmpeg = ffmpeg.filter(|path| !new_enough("ffmpeg", path));
    if let Some(old) = old_ffmpeg {
        log::warn!("FFmpeg at {} is too old for previews and exports", old.display());
    }
    let missing_encoders = linux && old_ffmpeg.is_none() && ffmpeg.is_some_and(|path| !has_required_encoders(path));
    if missing_encoders {
        if let Some(path) = ffmpeg {
            log::warn!("FFmpeg at {} is missing required encoders (libx264/aac)", path.display());
        }
    }
    // The engine looks beside the FFmpeg it uses first, and passes over an FFprobe that is too old.
    let ffprobe_works = found.is_some_and(opens_local_media)
        || ffmpeg.and_then(Path::parent)
            .map(|dir| dir.join(exe_name("ffprobe")))
            .is_some_and(|p| is_usable_file(&p) && opens_local_media(&p));
    if !ffprobe_works {
        if let Some(old) = found {
            log::warn!("FFprobe at {} is too old to open videos; offering to install FFmpeg", old.display());
        }
    }
    FfmpegStatus {
        installed: ffmpeg.is_some() && old_ffmpeg.is_none() && !missing_encoders && ffprobe_works,
        can_install: platform_archives().is_some(),
        // Its words are about Ubuntu/Fedora. Elsewhere such a copy counts as missing, so Install FFmpeg shows.
        incompatible: linux && (old_ffmpeg.is_some() || missing_encoders),
        lacks: Vec::new(),
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn verify_sha256(bytes: &[u8], expected: &str) -> Result<(), String> {
    let actual = sha256_hex(bytes);
    if actual != expected {
        return Err(format!("FFmpeg download checksum did not match (got {actual})."));
    }
    Ok(())
}

fn find_file_recursive(dir: &Path, target_name: &str) -> Option<PathBuf> {
    let entries = std::fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if let Some(hit) = find_file_recursive(&path, target_name) {
                return Some(hit);
            }
        } else if path.file_name().and_then(|n| n.to_str()) == Some(target_name) {
            return Some(path);
        }
    }
    None
}

/// Prefer Windows' built-in bsdtar over any GNU `tar.exe` (such as Git Bash or MSYS2) earlier on PATH, which cannot unpack `.zip` archives.
fn windows_tar_in(system_root: Option<&str>, windir: Option<&str>) -> PathBuf {
    for base in [system_root, windir, Some(r"C:\Windows")].into_iter().flatten() {
        if base.is_empty() { continue; }
        let candidate = Path::new(base).join("System32").join("tar.exe");
        if candidate.is_file() { return candidate; }
    }
    PathBuf::from("tar.exe")
}

async fn rename_with_retries(staging: &Path, target: &Path, delays: &[Duration], retryable: impl Fn(&std::io::Error) -> bool) -> std::io::Result<()> {
    for &delay in delays {
        match tokio::fs::rename(staging, target).await {
            Ok(()) => return Ok(()),
            Err(err) if retryable(&err) => tokio::time::sleep(delay).await,
            Err(err) => return Err(err),
        }
    }
    tokio::fs::rename(staging, target).await
}

async fn extract_zip(archive: &Path, dest: &Path) -> Result<(), String> {
    tokio::fs::create_dir_all(dest)
        .await
        .map_err(|e| format!("Could not prepare temporary FFmpeg folder: {e}"))?;
    let mut cmd = if cfg!(windows) {
        let root = std::env::var("SystemRoot").ok();
        let windir = std::env::var("WINDIR").ok();
        let mut c = tokio::process::Command::new(windows_tar_in(root.as_deref(), windir.as_deref()));
        c.args(["-xf"]).arg(archive).arg("-C").arg(dest);
        c
    } else {
        let mut c = tokio::process::Command::new("/usr/bin/unzip");
        c.args(["-q", "-o"]).arg(archive).arg("-d").arg(dest);
        c
    };
    crate::util::hide_console(&mut cmd);
    let output = cmd
        .output()
        .await
        .map_err(|e| {
            let code = crate::logs::safe_error_code(&e.to_string()).unwrap_or_else(|| "spawn_failed".into());
            log::warn!("[desktop] ffmpeg-install stage=extract code={code}");
            format!("Could not unpack FFmpeg archive: {e}")
        })?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let code = crate::logs::safe_error_code(&stderr)
            .or_else(|| output.status.code().map(|c| format!("exit_{c}")))
            .unwrap_or_else(|| "extract_failed".into());
        log::warn!("[desktop] ffmpeg-install stage=extract code={code}");
        log::warn!("ffmpeg archive extraction failed: {}", stderr.trim());
        return Err("Could not unpack the downloaded FFmpeg archive.".into());
    }
    Ok(())
}

async fn verify_executable(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))
            .map_err(|e| format!("Could not mark {} executable: {e}", path.display()))?;
    }
    #[cfg(target_os = "macos")]
    {
        // Clearing the quarantine flag is best effort: the startup check below says whether the tool runs.
        let _ = tokio::process::Command::new("/usr/bin/xattr")
            .args(["-c"])
            .arg(path)
            .output()
            .await;
    }
    let mut cmd = tokio::process::Command::new(path);
    cmd.arg("-version");
    crate::util::hide_console(&mut cmd);
    let output = cmd
        .output()
        .await
        .map_err(|e| {
            let code = crate::logs::safe_error_code(&e.to_string()).unwrap_or_else(|| "spawn_failed".into());
            log::warn!("[desktop] ffmpeg-install stage=verify code={code}");
            format!("Downloaded tool did not start: {e}")
        })?;
    if !output.status.success() {
        let said = crate::util::stderr_tail_line(&String::from_utf8_lossy(&output.stderr)).unwrap_or_default();
        let code = crate::logs::safe_error_code(&said)
            .or_else(|| output.status.code().map(|c| format!("exit_{c}")))
            .unwrap_or_else(|| "verify_failed".into());
        log::warn!("[desktop] ffmpeg-install stage=verify code={code}");
        log::warn!("downloaded {} failed its startup check ({}): {said}", path.file_name().map(|n| n.to_string_lossy()).unwrap_or_default(), output.status);
        return Err("Downloaded FFmpeg failed its startup check.".into());
    }
    Ok(())
}

/// Copy an unpacked tool next to its final place. A copy that fails part-way, on a full disk, leaves no half-written file.
async fn copy_to_staging(extracted: &Path, staging: &Path, name: &str) -> Result<(), String> {
    tokio::fs::copy(extracted, staging).await.map(|_| ()).map_err(|e| {
        let _ = std::fs::remove_file(staging);
        let code = crate::logs::safe_error_code(&e.to_string()).unwrap_or_else(|| "copy_failed".into());
        log::warn!("[desktop] ffmpeg-install stage=copy code={code}");
        log::warn!("failed copying {name} to {}: {e}", staging.display());
        "Could not write FFmpeg to disk. Check your free space and permissions.".to_string()
    })
}

/// `status` on a blocking thread, since it runs FFprobe.
async fn status_off_runtime(home: &Path, resources: Option<&Path>) -> FfmpegStatus {
    let (home, resources) = (home.to_path_buf(), resources.map(Path::to_path_buf));
    tokio::task::spawn_blocking(move || status(&home, resources.as_deref()))
        .await
        .unwrap_or_else(|_| FfmpegStatus {
            installed: false,
            can_install: platform_archives().is_some(),
            incompatible: false,
            lacks: Vec::new(),
        })
}

fn download_client(idle: Duration) -> reqwest::ClientBuilder {
    // The Windows archive can take more than five minutes on a healthy connection.
    // Only time out a stalled transfer. Each successful read starts a fresh interval.
    reqwest::Client::builder().connect_timeout(Duration::from_secs(30)).read_timeout(idle)
}

/// Only append a response to the exact prefix we have. A mirror that ignores Range
/// sends a fresh 200 instead. The pinned hash still authenticates the entire archive.
fn resumes_at(response: &reqwest::Response, offset: usize) -> bool {
    response.headers().get(reqwest::header::CONTENT_RANGE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("bytes "))
        .and_then(|range| range.split_once('-'))
        .and_then(|(start, _)| start.parse::<usize>().ok()) == Some(offset)
}

async fn download_archive(
    client: &reqwest::Client,
    url: &str,
    mirror: Option<&str>,
    expected: &str,
) -> Result<Vec<u8>, String> {
    use reqwest::StatusCode;
    const MAX_BYTES: usize = 256 * 1024 * 1024;
    let mut bytes = Vec::new();
    let mut retry_mirror = false;
    // Keep the same retry budget. If one host is unreachable, the publisher's
    // second host serves identical bytes covered by the same SHA-256 pin.
    for (index, delay) in [0, 1, 3].into_iter().enumerate() {
        if delay > 0 {
            tokio::time::sleep(Duration::from_secs(delay)).await;
        }
        let attempt = index + 1;
        // The final attempt stays on the mirror only if it served a usable
        // response. Otherwise the primary can resume its original transfer.
        let fallback = mirror.filter(|_| index == 1 || retry_mirror);
        let via = if fallback.is_some() {
            "mirror"
        } else {
            "primary"
        };
        let mut request = client.get(fallback.unwrap_or(url));
        if !bytes.is_empty() {
            request = request.header(reqwest::header::RANGE, format!("bytes={}-", bytes.len()));
        }
        let mut response = match request.send().await {
            Ok(response) => response,
            Err(e) => {
                let failure = if e.is_timeout() {
                    "timeout"
                } else if e.is_connect() {
                    "connect"
                } else {
                    "request"
                };
                log::warn!(
                    "[desktop] ffmpeg-download via={via} attempt={attempt} failure={failure}"
                );
                continue;
            }
        };
        match response.status() {
            StatusCode::OK => bytes.clear(),
            StatusCode::PARTIAL_CONTENT
                if !bytes.is_empty() && resumes_at(&response, bytes.len()) => {}
            StatusCode::PARTIAL_CONTENT | StatusCode::RANGE_NOT_SATISFIABLE => {
                log::warn!("[desktop] ffmpeg-download via={via} attempt={attempt} failure=range");
                if fallback.is_none() {
                    bytes.clear();
                }
                continue;
            }
            status => {
                log::warn!(
                    "[desktop] ffmpeg-download via={via} attempt={attempt} failure=http code={}",
                    status.as_u16()
                );
                if (index < 2 && mirror.is_some())
                    || status.is_server_error()
                    || status == StatusCode::REQUEST_TIMEOUT
                    || status == StatusCode::TOO_MANY_REQUESTS
                {
                    continue;
                }
                return Err(
                    "Could not download FFmpeg. Check your internet connection and try again."
                        .into(),
                );
            }
        }
        retry_mirror = fallback.is_some();
        let resumed = !bytes.is_empty();
        if let Some(size) = response.content_length() {
            if size > (MAX_BYTES - bytes.len()) as u64 {
                return Err("FFmpeg download was larger than expected.".into());
            }
            bytes
                .try_reserve_exact(size as usize)
                .map_err(|_| "Not enough memory to download FFmpeg.")?;
        }
        loop {
            match response.chunk().await {
                Ok(Some(chunk)) => {
                    if chunk.len() > MAX_BYTES - bytes.len() {
                        return Err("FFmpeg download was larger than expected.".into());
                    }
                    bytes.extend_from_slice(&chunk);
                }
                Err(e) => {
                    let failure = if e.is_timeout() { "timeout" } else { "read" };
                    log::warn!("[desktop] ffmpeg-download via={via} attempt={attempt} failure={failure} bytes={}", bytes.len());
                    break;
                }
                Ok(None) => match verify_sha256(&bytes, expected) {
                    Ok(()) => {
                        log::info!("[desktop] ffmpeg-download via={via} attempt={attempt} outcome=verified");
                        return Ok(bytes);
                    }
                    Err(_) if resumed => {
                        log::warn!("[desktop] ffmpeg-download via={via} attempt={attempt} failure=checksum");
                        // A damaged prefix or mismatched mirror must not poison the next attempt.
                        bytes.clear();
                        break;
                    }
                    Err(error) => {
                        log::warn!("[desktop] ffmpeg-download via={via} attempt={attempt} failure=checksum");
                        return Err(error);
                    }
                },
            }
        }
    }
    Err("FFmpeg download was interrupted. Check your connection and try again.".into())
}

/// Download, verify, unpack, and install FFmpeg and FFprobe into `~/.local/bin`.
pub async fn install(home: &Path, resources: Option<&Path>) -> Result<FfmpegStatus, String> {
    let _guard = INSTALL_LOCK.lock().await;
    let current = status_off_runtime(home, resources).await;
    if current.installed && current.lacks.is_empty() {
        return Ok(current);
    }
    let archives = platform_archives().ok_or_else(|| {
        log::warn!("cannot install ffmpeg: no download for this platform");
        "Install FFmpeg with your system’s package manager, then restart Scarlet.".to_string()
    })?;
    let started = std::time::Instant::now();

    let client = download_client(Duration::from_secs(60))
        .https_only(true)
        .build()
        .map_err(|e| {
            log::warn!("cannot install ffmpeg: HTTP client error: {e}");
            "Could not start the FFmpeg download. Check your connection and try again.".to_string()
        })?;

    let work = tempfile::Builder::new()
        .prefix("scarlet-ffmpeg-")
        .tempdir()
        .map_err(|e| format!("Could not create temporary download folder: {e}"))?;

    for (idx, archive) in archives.iter().enumerate() {
        let bytes = download_archive(&client, archive.url, archive.mirror, archive.sha256).await?;

        let zip_path = work.path().join(format!("archive-{idx}.zip"));
        let mut f = std::fs::File::create(&zip_path)
            .map_err(|e| format!("Could not save temporary FFmpeg archive: {e}"))?;
        f.write_all(&bytes)
            .map_err(|e| format!("Could not write temporary FFmpeg archive: {e}"))?;
        drop(f);

        extract_zip(&zip_path, &work.path().join(format!("extract-{idx}"))).await?;
    }

    let dest = install_dir(home);
    tokio::fs::create_dir_all(&dest).await.map_err(|e| {
        log::warn!("cannot create {}: {e}", dest.display());
        "Could not create the folder for FFmpeg. Check your folder permissions and try again.".to_string()
    })?;

    for tool in ["ffmpeg", "ffprobe"] {
        let name = exe_name(tool);
        let extracted = find_file_recursive(work.path(), &name)
            .ok_or_else(|| format!("Downloaded archive did not contain {name}."))?;
        verify_executable(&extracted).await?;
        let target = dest.join(&name);
        let staging = dest.join(format!(".{name}.scarlet-tmp"));
        copy_to_staging(&extracted, &staging, &name).await?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if let Err(e) = std::fs::set_permissions(&staging, std::fs::Permissions::from_mode(0o755)) {
                log::warn!("could not mark {name} executable: {e}");
            }
        }
        rename_with_retries(&staging, &target, crate::util::WINDOWS_REPLACE_RETRY_DELAYS, crate::util::is_transient_windows_lock).await.map_err(|e| {
            let _ = std::fs::remove_file(&staging);
            let code = crate::logs::safe_error_code(&e.to_string()).unwrap_or_else(|| "rename_failed".into());
            log::warn!("[desktop] ffmpeg-install stage=rename code={code}");
            log::warn!("failed moving {name} into {}: {e}", target.display());
            "Could not finish installing FFmpeg. Check your folder permissions and try again.".to_string()
        })?;
        log::info!("installed {tool} to {}", target.display());
    }

    let final_status = status_off_runtime(home, resources).await;
    if !final_status.installed {
        log::warn!("FFmpeg was installed in {} but is not found afterwards", crate::util::human_duration(started.elapsed()));
        return Err("FFmpeg was installed, but Scarlet could not verify it. Restart Scarlet and try again.".into());
    }
    log::info!("FFmpeg install done in {}", crate::util::human_duration(started.elapsed()));
    Ok(final_status)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Real HTTP responses exercise both slow, continuous progress and a connection cut mid-archive.
    fn server(replies: Vec<(&'static str, &'static [u8])>, drip: Duration) -> (String, std::thread::JoinHandle<Vec<String>>) {
        use std::io::{BufRead, BufReader};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            let mut requests = Vec::new();
            for (header, data) in replies {
                let (mut socket, _) = listener.accept().unwrap();
                let lines = BufReader::new(&socket).lines().map(Result::unwrap).take_while(|line| !line.is_empty());
                requests.push(lines.collect::<Vec<_>>().join("\n").to_ascii_lowercase());
                write!(socket, "HTTP/1.1 {header}\r\nConnection: close\r\n\r\n").unwrap();
                for byte in data {
                    if socket.write_all(&[*byte]).is_err() { break; }
                    std::thread::sleep(drip);
                }
            }
            requests
        });
        (format!("http://{addr}/test.zip"), handle)
    }

    #[tokio::test]
    async fn a_download_making_progress_can_outlast_its_read_timeout() {
        let data = b"abcdefghij";
        let (url, server) = server(vec![("200 OK\r\nContent-Length: 10", data)], Duration::from_millis(80));
        let client = download_client(Duration::from_millis(500)).no_proxy().build().unwrap();
        let bytes = download_archive(&client, &url, None, &sha256_hex(data))
            .await
            .unwrap();
        assert_eq!(bytes, data);
        assert_eq!(server.join().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn interrupted_download_resumes_or_restarts_when_ranges_are_ignored() {
        for reply in [
            ("206 Partial Content\r\nContent-Length: 3\r\nContent-Range: bytes 3-5/6", &b"def"[..]),
            ("200 OK\r\nContent-Length: 6", &b"abcdef"[..]),
        ] {
            let (url, server) = server(vec![("200 OK\r\nContent-Length: 6", b"abc"), reply], Duration::ZERO);
            let client = download_client(Duration::from_secs(2)).no_proxy().build().unwrap();
            let bytes = download_archive(&client, &url, None, &sha256_hex(b"abcdef"))
                .await
                .unwrap();
            assert_eq!(bytes, b"abcdef");
            assert!(server.join().unwrap()[1].contains("range: bytes=3-"));
        }
    }

    #[tokio::test]
    async fn unreachable_source_uses_the_verified_mirror() {
        // No service is listening on this port. Retrying the same source can never succeed.
        let primary = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/test.zip", primary.local_addr().unwrap());
        let (mirror, server) = server(
            vec![("200 OK\r\nContent-Length: 4", b"good")],
            Duration::ZERO,
        );
        drop(primary);
        let client = download_client(Duration::from_secs(2))
            .no_proxy()
            .build()
            .unwrap();
        let bytes = download_archive(&client, &url, Some(&mirror), &sha256_hex(b"good"))
            .await
            .unwrap();
        assert_eq!(bytes, b"good");
        assert_eq!(server.join().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn mirror_resumes_the_same_pinned_archive() {
        let (url, primary) = server(
            vec![("200 OK\r\nContent-Length: 6", b"abc")],
            Duration::ZERO,
        );
        let (mirror, other) = server(
            vec![(
                "206 Partial Content\r\nContent-Length: 3\r\nContent-Range: bytes 3-5/6",
                b"def",
            )],
            Duration::ZERO,
        );
        let client = download_client(Duration::from_secs(2))
            .no_proxy()
            .build()
            .unwrap();
        let bytes = download_archive(&client, &url, Some(&mirror), &sha256_hex(b"abcdef"))
            .await
            .unwrap();
        assert_eq!(bytes, b"abcdef");
        assert_eq!(primary.join().unwrap().len(), 1);
        assert!(other.join().unwrap()[0].contains("range: bytes=3-"));
    }

    #[tokio::test]
    async fn blocked_mirror_returns_to_the_primary_with_the_existing_prefix() {
        let (url, primary) = server(
            vec![
                ("200 OK\r\nContent-Length: 6", b"abc"),
                (
                    "206 Partial Content\r\nContent-Length: 3\r\nContent-Range: bytes 3-5/6",
                    b"def",
                ),
            ],
            Duration::ZERO,
        );
        let (mirror, other) = server(
            vec![("403 Forbidden\r\nContent-Length: 0", b"")],
            Duration::ZERO,
        );
        let client = download_client(Duration::from_secs(2))
            .no_proxy()
            .build()
            .unwrap();
        let bytes = download_archive(&client, &url, Some(&mirror), &sha256_hex(b"abcdef"))
            .await
            .unwrap();
        assert_eq!(bytes, b"abcdef");
        assert!(primary.join().unwrap()[1].contains("range: bytes=3-"));
        assert!(other.join().unwrap()[0].contains("range: bytes=3-"));
    }

    #[tokio::test]
    async fn blocked_source_does_not_relax_the_checksum_on_the_mirror() {
        let (url, primary) = server(
            vec![("403 Forbidden\r\nContent-Length: 0", b"")],
            Duration::ZERO,
        );
        let (mirror, other) = server(
            vec![("200 OK\r\nContent-Length: 3", b"bad")],
            Duration::ZERO,
        );
        let client = download_client(Duration::from_secs(2))
            .no_proxy()
            .build()
            .unwrap();
        let error = download_archive(&client, &url, Some(&mirror), &sha256_hex(b"good"))
            .await
            .unwrap_err();
        assert!(error.contains("checksum"), "{error}");
        assert_eq!(primary.join().unwrap().len(), 1);
        assert_eq!(other.join().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn rejects_bad_downloads_before_extraction() {
        let client = download_client(Duration::from_secs(2)).no_proxy().build().unwrap();
        for (header, message) in [
            ("200 OK\r\nContent-Length: 3", "checksum"),
            ("200 OK\r\nContent-Length: 999999999", "larger"),
            ("404 Not Found\r\nContent-Length: 3", "Could not download"),
        ] {
            let (url, server) = server(vec![(header, b"bad")], Duration::ZERO);
            let error = download_archive(&client, &url, None, &sha256_hex(b"good"))
                .await
                .unwrap_err();
            assert!(error.contains(message), "{error}");
            assert_eq!(server.join().unwrap().len(), 1);
        }
    }

    #[test]
    fn pinned_archives_use_https_and_valid_sha256_digests() {
        let windows = WINDOWS_X86_64_ARCHIVES[0];
        let mirror = reqwest::Url::parse(windows.mirror.unwrap()).unwrap();
        assert_eq!(mirror.scheme(), "https");
        assert_ne!(
            mirror.host_str(),
            reqwest::Url::parse(windows.url).unwrap().host_str()
        );
        for list in [MACOS_ARM64_ARCHIVES, MACOS_X86_64_ARCHIVES, WINDOWS_X86_64_ARCHIVES] {
            assert!(!list.is_empty());
            for item in list {
                assert!(item.url.starts_with("https://"), "archive URL must be HTTPS: {}", item.url);
                assert_eq!(item.sha256.len(), 64, "digest must be 64 hex chars");
                assert!(item.sha256.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f')));
            }
        }
    }

    #[test]
    fn verifies_sha256_and_rejects_mismatches() {
        let payload = b"scarlet-ffmpeg-test";
        let expected = sha256_hex(payload);
        assert!(verify_sha256(payload, &expected).is_ok());
        assert!(verify_sha256(b"tampered", &expected).is_err());
    }

    #[test]
    fn finds_nested_extracted_binaries() {
        let dir = tempfile::tempdir().unwrap();
        let nested = dir.path().join("ffmpeg-9.0.2-essentials_build").join("bin");
        std::fs::create_dir_all(&nested).unwrap();
        let ff = nested.join("ffmpeg.exe");
        std::fs::write(&ff, b"binary").unwrap();
        assert_eq!(find_file_recursive(dir.path(), "ffmpeg.exe"), Some(ff));
        assert_eq!(find_file_recursive(dir.path(), "missing.exe"), None);
    }

    #[test]
    fn ignores_zero_byte_placeholders_and_detects_installed_tools() {
        let home = tempfile::tempdir().unwrap();
        let bin = install_dir(home.path());
        std::fs::create_dir_all(&bin).unwrap();
        let placeholder = bin.join(exe_name("ffmpeg"));
        std::fs::write(&placeholder, b"").unwrap();
        assert!(!is_usable_file(&placeholder));

        std::fs::write(&placeholder, b"#!/bin/sh\necho ok\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&placeholder, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        assert!(is_usable_file(&placeholder));
        let resources = cfg!(target_os = "linux").then(|| home.path().join(".local"));
        assert_eq!(find_tool("ffmpeg", home.path(), resources.as_deref()), Some(placeholder));
    }

    #[cfg(unix)]
    #[test]
    fn an_ffprobe_too_old_for_the_engine_counts_as_missing_unless_one_beside_ffmpeg_works() {
        use std::os::unix::fs::PermissionsExt;
        let home = tempfile::tempdir().unwrap();
        let bin = install_dir(home.path());
        std::fs::create_dir_all(&bin).unwrap();
        let write = |path: &Path, script: &str| {
            std::fs::write(path, script).unwrap();
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        // What an FFprobe from before 2016 says, and the exit it fails with.
        let old = "#!/bin/sh\ncase \"$*\" in *protocol_whitelist*) echo \"Failed to set value 'file' for option 'protocol_whitelist': Option not found\" >&2; exit 1;; esac\nexit 0\n";
        write(&bin.join("ffmpeg"), "#!/bin/sh\ncase \"$*\" in *-encoders*) printf ' V..... libx264\\n A..... aac\\n';; esac\nexit 0\n");
        write(&bin.join("ffprobe"), old);
        let resources = cfg!(target_os = "linux").then(|| home.path().join(".local"));
        let found = status(home.path(), resources.as_deref());
        assert!(!found.installed, "an FFprobe that can't open files leaves Install FFmpeg on offer");
        assert_eq!(find_tool("ffprobe", home.path(), resources.as_deref()), Some(bin.join("ffprobe")));

        // The old one found first elsewhere, and a working one beside FFmpeg: that's the one the engine uses.
        let resources = tempfile::tempdir().unwrap();
        let bundled = resources.path().join("bin");
        std::fs::create_dir_all(&bundled).unwrap();
        write(&bundled.join("ffprobe"), old);
        write(&bin.join("ffprobe"), "#!/bin/sh\nexit 0\n");
        let found = check_tools(Some(&bin.join("ffmpeg")), Some(&bundled.join("ffprobe")), cfg!(target_os = "linux"));
        assert!(found.installed);
        assert_eq!(serde_json::to_value(found).unwrap(), serde_json::json!({ "installed": true, "canInstall": platform_archives().is_some() }));
    }

    #[cfg(unix)]
    #[test]
    fn checks_both_preview_and_export_options_even_when_ffprobe_works() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let ffmpeg = dir.path().join("ffmpeg");
        let ffprobe = dir.path().join("ffprobe");
        let write = |path: &Path, script: &str| {
            std::fs::write(path, script).unwrap();
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        write(&ffprobe, "#!/bin/sh\nexit 0\n");
        let check = |linux| check_tools(Some(&ffmpeg), Some(&ffprobe), linux);
        for option in ["movie_timescale", "fps_mode:v"] {
            write(&ffmpeg, &format!("#!/bin/sh\ncase \"$*\" in *-{option}*) exit 1;; *-encoders*) printf ' V..... libx264\\n A..... aac\\n';; esac\nexit 0\n"));
            let result = check(true);
            assert!(!result.installed && result.incompatible, "unsupported -{option}");
            // The words about Ubuntu are Linux's. Elsewhere such a copy is missing, and Install FFmpeg shows.
            let result = check(false);
            assert!(!result.installed && !result.incompatible, "unsupported -{option}");
        }
        // Fedora's stock ffmpeg-free accepts the options above but omits libx264.
        write(&ffmpeg, "#!/bin/sh\ncase \"$*\" in *-encoders*) printf ' A..... aac\\n';; esac\nexit 0\n");
        let free = check(true);
        assert!(!free.installed && free.incompatible, "ffmpeg-free without libx264 must be flagged incompatible");
        assert!(check(false).installed);

        write(&ffmpeg, "#!/bin/sh\ncase \"$*\" in *-encoders*) printf ' V..... libx264\\n A..... aac\\n';; esac\nexit 0\n");
        assert!(check(true).installed && check(false).installed, "recheck after updating FFmpeg");
        let missing = check_tools(None, Some(&ffprobe), true);
        assert!(!missing.installed && !missing.incompatible);
    }

    #[cfg(unix)]
    fn write_tool(path: &Path, script: &str) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, format!("#!/bin/sh\n{script}\nexit 0\n")).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    /// Refuses what the engine asks of FFmpeg and of FFprobe.
    #[cfg(unix)]
    const TOO_OLD: &str = "case \"$*\" in *-movie_timescale*|*-protocol_whitelist*) exit 1;; esac";

    /// Set for another program, a variable can name a copy older than Scarlet needs.
    #[cfg(unix)]
    #[test]
    fn a_named_copy_that_is_too_old_gives_way_to_the_one_install_ffmpeg_supplies() {
        const HOME: &str = "SCARLET_TEST_NAMED_FFMPEG";
        let Some(home) = std::env::var_os(HOME).map(PathBuf::from) else {
            // Run again in a process of its own, with the variables set.
            let name = concat!(module_path!(), "::a_named_copy_that_is_too_old_gives_way_to_the_one_install_ffmpeg_supplies");
            let home = tempfile::tempdir().unwrap();
            let named = |tool: &str| home.path().join("another program").join(tool);
            let out = std::process::Command::new(std::env::current_exe().unwrap())
                .args([name.split_once("::").unwrap().1, "--exact", "--nocapture"])
                .env(HOME, home.path()).env("FFMPEG_PATH", named("ffmpeg")).env("FFPROBE_PATH", named("ffprobe"))
                .env_remove("SCARLET_FFMPEG").env_remove("SCARLET_FFPROBE")
                .output().unwrap();
            let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
            assert!(out.status.success() && text.contains("1 passed"), "{text}");
            return;
        };
        for tool in ["ffmpeg", "ffprobe"] {
            write_tool(&home.join("another program").join(tool), TOO_OLD);
            // All that is left once Install FFmpeg is done.
            write_tool(&install_dir(&home).join(tool), "");
        }
        let found = status(&home, None);
        if cfg!(target_os = "linux") {
            // There the editor installs FFmpeg, and the one they name is used and judged.
            assert!(!found.installed && found.incompatible);
            return;
        }
        assert!(found.installed, "Install FFmpeg can never put this right");
        for tool in ["ffmpeg", "ffprobe"] {
            assert_eq!(find_tool(tool, &home, None), Some(install_dir(&home).join(tool)));
            // One that is new enough comes first, as ever.
            let named = home.join("another program").join(tool);
            write_tool(&named, "");
            assert_eq!(find_tool(tool, &home, None), Some(named));
        }
    }

    #[test]
    fn reads_the_release_an_ffmpeg_names() {
        for (named, release) in [("8.0 Copyright", Some((8, 0))), ("n7.1.2-1ubuntu", Some((7, 1))), ("9.1", Some((9, 1))), ("10.0.1-essentials_build-www.gyan.dev", Some((10, 0))),
            ("N-119999-gabcdef", None), ("2026-01-05-git-abc", None)] {
            assert_eq!(release_of(&format!("ffmpeg version {named} (c) 2000-2026")), release, "{named}");
        }
        assert_eq!(release_of("zsh: killed"), None);
    }

    /// Homebrew's FFmpeg opens and exports videos, and draws no text. The editor couldn't do what Scarlet asks for then:
    /// "Click Install FFmpeg", which showed only where there was none.
    #[cfg(unix)]
    #[test]
    fn a_working_copy_that_leaves_something_out_says_what() {
        let home = tempfile::tempdir().unwrap();
        let ffmpeg = home.path().join("brew/ffmpeg");
        let says = |release: &str, filter: &str| format!("case \"$*\" in *-filters*) echo 'ffmpeg version {release} Copyright' >&2; echo ' T.. {filter} V->V';; esac");
        let ready = |can_install| FfmpegStatus { installed: true, can_install, incompatible: false, lacks: Vec::new() };
        for (release, filter, leaves_out) in [("9.1", "scale", vec![Lack::Text]), ("8.0", "drawtext", vec![Lack::Photos]), ("8.0", "scale", vec![Lack::Text, Lack::Photos]), ("8.1", "drawtext", vec![])] {
            write_tool(&ffmpeg, &says(release, filter));
            let found = with_lacks(ready(true), Some(&ffmpeg));
            // It works, so nothing waits for another.
            assert!(found.installed);
            assert_eq!(found.lacks, leaves_out, "{release} with {filter}");
        }
        write_tool(&ffmpeg, &says("8.0", "scale"));
        assert_eq!(serde_json::to_value(with_lacks(ready(true), Some(&ffmpeg))).unwrap()["lacks"], serde_json::json!(["text", "photos"]));
        // Where Scarlet has none to install, or it wouldn't be the one used.
        assert_eq!(with_lacks(ready(false), Some(&ffmpeg)).lacks, vec![]);
        assert_eq!(with_lacks(ready(true), None).lacks, vec![]);
        // One that doesn't answer isn't held against it.
        write_tool(&ffmpeg, "exit 1");
        assert_eq!(lacks(&ffmpeg), vec![]);
        let resources = cfg!(target_os = "linux").then(|| home.path().join(".local"));
        for tool in ["ffmpeg", "ffprobe"] { write_tool(&install_dir(home.path()).join(tool), &says("8.0", "scale")); }
        assert_eq!(status(home.path(), resources.as_deref()).lacks, vec![], "the editor's own copy in Scarlet's place is left alone");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn the_engine_looks_last_for_a_named_copy_that_gives_way() {
        let dir = tempfile::tempdir().unwrap();
        let named = |path: &str| dir.path().join(path).to_string_lossy().into_owned();
        write_tool(&dir.path().join("old/ffmpeg"), TOO_OLD);
        write_tool(&dir.path().join("older/ffprobe"), TOO_OLD);
        write_tool(&dir.path().join("new/ffmpeg"), "");
        let given = HashMap::from([
            ("SCARLET_FFMPEG".to_string(), named("old/ffmpeg")), ("FFMPEG_PATH".into(), named("new/ffmpeg")),
            ("SCARLET_FFPROBE".into(), named("gone/ffprobe")), ("FFPROBE_PATH".into(), named("older/ffprobe")),
            ("PATH".into(), "/usr/bin".into()),
        ]);
        let mut env = given.clone();
        look_last_for_old_copies(&mut env).await;
        let mut expected = given;
        if !cfg!(target_os = "linux") {
            expected.retain(|key, _| key != "SCARLET_FFMPEG" && key != "FFPROBE_PATH");
            expected.insert("PATH".into(), format!("/usr/bin:{}:{}", named("old"), named("older")));
        }
        assert_eq!(env, expected);
    }

    #[cfg(unix)]
    #[test]
    fn an_old_copy_first_on_a_windows_path_gives_way_to_a_newer_one_after_it() {
        let dir = tempfile::tempdir().unwrap();
        let folder = |name: &str| dir.path().join(name);
        std::fs::create_dir(folder("empty")).unwrap();
        for tool in ["ffmpeg", "ffprobe"] {
            // A development build has one like this beside it.
            std::fs::write(folder("empty").join(tool), b"").unwrap();
            for old in ["old", "older"] {
                write_tool(&folder(old).join(tool), TOO_OLD);
            }
            write_tool(&folder("new").join(tool), "");
        }
        for tool in ["ffmpeg", "ffprobe"] {
            let on = |folders: &[&str]| best_on_path(tool, std::env::join_paths(folders.iter().map(|name| folder(name))).unwrap().to_str().unwrap());
            assert_eq!(on(&["empty", "old", "older", "new"]), Some(folder("new").join(tool)));
            // With nothing newer it is the first, and `check_tools` says that it is too old.
            assert_eq!(on(&["empty", "old", "older"]), Some(folder("old").join(tool)));
            assert_eq!(on(&["old"]), Some(folder("old").join(tool)));
            assert_eq!(on(&["empty", "nothing"]), None);
        }
    }

    #[tokio::test]
    async fn failed_copy_leaves_no_staging_file_behind() {
        let home = tempfile::tempdir().unwrap();
        let bin = install_dir(home.path());
        std::fs::create_dir_all(&bin).unwrap();
        let name = exe_name("ffmpeg");
        let staging = bin.join(format!(".{name}.scarlet-tmp"));
        // What a copy cut short leaves: part of the file at the staging path.
        std::fs::write(&staging, b"partial").unwrap();
        let missing = home.path().join("gone").join(&name);
        assert!(copy_to_staging(&missing, &staging, &name).await.is_err());
        assert!(!staging.exists(), "the half-written staging file should be removed");
    }

    #[tokio::test]
    async fn prefers_system32_tar_and_retries_transient_rename_errors() {
        let dir = tempfile::tempdir().unwrap();
        let sys32 = dir.path().join("System32");
        std::fs::create_dir_all(&sys32).unwrap();
        let tar = sys32.join("tar.exe");
        std::fs::write(&tar, b"bsdtar").unwrap();
        assert_eq!(windows_tar_in(Some(dir.path().to_str().unwrap()), None), tar);
        assert_eq!(windows_tar_in(None, None), PathBuf::from(if Path::new(r"C:\Windows\System32\tar.exe").is_file() { r"C:\Windows\System32\tar.exe" } else { "tar.exe" }));

        let staging = dir.path().join(".ffmpeg.tmp");
        let target_dir = dir.path().join("bin");
        let target = target_dir.join("ffmpeg");
        std::fs::write(&staging, b"bin").unwrap();
        let attempts = std::sync::atomic::AtomicUsize::new(0);
        rename_with_retries(&staging, &target, &[Duration::from_millis(1); 3], |_| {
            if attempts.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 1 {
                std::fs::create_dir(&target_dir).unwrap();
            }
            true
        }).await.unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"bin");
    }
}
