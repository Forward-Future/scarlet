//! Per-task workspace cleanup, token-file removal, Claude Code session cleanup,
//! and aged task directory pruning.
//! The programs a request's shell is given (workspaceTools.ts in apps/agent): ffmpeg and ffprobe,
//! as read-only launchers outside the task folder.

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::Value;

use super::types::Workspace;

/// The folder under the work folder that holds one folder for each run.
pub(super) const TASKS_DIR: &str = "tasks-v2";

/// Finished task folders keep their artifacts this long.
const TASK_DIR_DAYS: u64 = 14;

/// Remove the control file in a run's folder that holds the engine token, if the run left one: Claude Code's MCP
/// config. Codex and agy take the token in their environment and session instead.
pub fn remove_token_file(dir: &Path) -> std::io::Result<()> {
    match std::fs::remove_file(dir.join(".scarlet").join("mcp.json")) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

/// A finished task keeps only its artifacts. The CLI control files include the engine token.
pub fn remove_control_files(dir: &Path) -> std::io::Result<()> {
    let Ok(entries) = std::fs::read_dir(dir) else { return Ok(()) };
    // The token goes first, and one entry that won't go doesn't keep the rest: the first error is returned at the end.
    let mut failed = remove_token_file(dir).err();
    let mut artifacts = false;
    for entry in entries.flatten() {
        if entry.file_name() == "artifacts" {
            artifacts = true;
            continue;
        }
        let removed = match entry.file_type() {
            Ok(kind) if kind.is_dir() => std::fs::remove_dir_all(entry.path()),
            Ok(_) => std::fs::remove_file(entry.path()),
            Err(e) => Err(e),
        };
        if let Err(e) = removed {
            failed.get_or_insert(e);
        }
    }
    if let Some(e) = failed {
        return Err(e);
    }
    if !artifacts {
        std::fs::remove_dir(dir)?;
    }
    Ok(())
}

/// Where Claude Code keeps its sessions and their to-do lists: CLAUDE_CONFIG_DIR when it is set, else ~/.claude.
/// A relative CLAUDE_CONFIG_DIR is read from each CLI's own folder, which Scarlet can't speak for, so it is left alone.
pub fn claude_config_dir(env: &HashMap<String, String>, home: &Path) -> Option<PathBuf> {
    match crate::util::env_get(env, "CLAUDE_CONFIG_DIR") {
        None => Some(home.join(".claude")),
        Some(dir) => Some(PathBuf::from(dir)).filter(|dir| dir.is_absolute()),
    }
}

/// Claude Code keeps a cwd's sessions in <its folder>/projects/<real cwd with every character other than a letter or
/// digit as "-">. A name over 200 characters keeps its first 200 and ends in a hash of the path Scarlet can't
/// reproduce, so that folder is found by its first 200 characters and by its sessions, which name the cwd.
pub fn claude_project_dir(real_cwd: &Path, claude_dir: &Path) -> Option<PathBuf> {
    // Claude Code is JavaScript: its pattern reads the path in UTF-16 units, so a character past them, such as 🎬, is
    // two of them and two dashes.
    let name: String = real_cwd.to_string_lossy().encode_utf16()
        .map(|unit| match char::from_u32(u32::from(unit)) { Some(c) if c.is_ascii_alphanumeric() => c, _ => '-' }).collect();
    if !name.chars().any(|c| c.is_ascii_alphanumeric()) {
        return None;
    }
    let projects = claude_dir.join("projects");
    if name.len() <= 200 {
        return Some(projects.join(name));
    }
    let prefix = format!("{}-", &name[..200]);
    // Another folder that long can share those 200 characters: only the one whose sessions name this cwd is its.
    std::fs::read_dir(&projects).ok()?.flatten().map(|entry| entry.path()).find(|dir| {
        let hashed = dir.file_name().and_then(|n| n.to_str()).and_then(|n| n.strip_prefix(&prefix))
            .is_some_and(|hash| !hash.is_empty() && hash.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'));
        hashed && sessions_name_cwd(dir, real_cwd)
    })
}

/// Whether a Claude project folder's sessions were held in `real_cwd`: each session's messages carry their `cwd`,
/// within its first lines.
fn sessions_name_cwd(dir: &Path, real_cwd: &Path) -> bool {
    use std::io::BufRead;
    let cwd = real_cwd.to_string_lossy();
    std::fs::read_dir(dir).into_iter().flatten().flatten()
        .filter(|entry| entry.path().extension().is_some_and(|e| e == "jsonl"))
        .filter_map(|entry| std::fs::File::open(entry.path()).ok())
        .any(|file| {
            std::io::BufReader::new(file).lines().take(20).map_while(Result::ok)
                .filter_map(|line| serde_json::from_str::<Value>(&line).ok())
                .find_map(|message| message.get("cwd").and_then(Value::as_str).map(|said| said == cwd))
                .unwrap_or(false)
        })
}

/// Delete the Claude sessions of one finished Scarlet task: only the project folder named after its task folder,
/// and the to-do list of each session in it. `claude_dir` is where Claude Code keeps them (`claude_config_dir`).
pub fn remove_claude_sessions(real_cwd: &Path, claude_dir: &Path) -> std::io::Result<()> {
    if !real_cwd.parent().and_then(Path::file_name).is_some_and(|n| n == TASKS_DIR) {
        return Ok(());
    }
    let Some(dir) = claude_project_dir(real_cwd, claude_dir) else { return Ok(()) };
    match std::fs::symlink_metadata(&dir) {
        Ok(m) if m.is_dir() => {
            // Claude Code keeps a session's to-do list apart from it, in <its folder>/tasks/<session id>, and a session
            // is `<session id>.jsonl` here. Only a name of hex digits and dashes is read as an id: "...jsonl" would
            // name its folder itself. A list that can't be removed is left.
            for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
                let name = entry.file_name();
                let Some(id) = name.to_str().and_then(|n| n.strip_suffix(".jsonl")) else { continue };
                if id.is_empty() || !id.chars().all(|c| c.is_ascii_hexdigit() || c == '-') {
                    continue;
                }
                let list = claude_dir.join("tasks").join(id);
                if std::fs::symlink_metadata(&list).is_ok_and(|m| m.is_dir()) {
                    let _ = std::fs::remove_dir_all(&list);
                }
            }
            std::fs::remove_dir_all(&dir)
        }
        _ => Ok(()),
    }
}

/// The path Claude Code sees as its cwd. Windows canonical paths carry a `\\?\` prefix Claude never shows.
pub(super) fn real_path(dir: &Path) -> Option<PathBuf> {
    if cfg!(windows) { Some(dir.to_path_buf()) } else { std::fs::canonicalize(dir).ok() }
}

/// Last use of a task folder: the folder, its artifacts folder or a file directly in it.
fn last_used(dir: &Path) -> Option<std::time::SystemTime> {
    let meta = std::fs::metadata(dir).ok().filter(|m| m.is_dir())?;
    let artifacts = dir.join("artifacts");
    let files = std::fs::read_dir(&artifacts).into_iter().flatten().flatten().map(|e| e.path());
    std::iter::once(artifacts.clone()).chain(files).filter_map(|p| std::fs::metadata(p).and_then(|m| m.modified()).ok()).chain(meta.modified().ok()).max()
}

/// Remove task folders unused for `TASK_DIR_DAYS`, including artifacts, and the Claude sessions they left in
/// `claude_dir` (`claude_config_dir`).
pub fn prune_task_dirs(tasks_root: &Path, now: std::time::SystemTime, claude_dir: Option<&Path>) {
    let Ok(entries) = std::fs::read_dir(tasks_root) else { return };
    let max_age = Duration::from_secs(TASK_DIR_DAYS * 86_400);
    for entry in entries.flatten() {
        let old = last_used(&entry.path()).and_then(|t| now.duration_since(t).ok()).is_some_and(|age| age > max_age);
        if old {
            // A run that never finished left its Claude sessions behind. They go with its folder.
            if let (Some(claude_dir), Some(real)) = (claude_dir, real_path(&entry.path())) {
                if let Err(e) = remove_claude_sessions(&real, claude_dir) {
                    log::warn!("could not remove Claude sessions of {}: {e}", entry.path().display());
                }
            }
            if let Err(e) = std::fs::remove_dir_all(entry.path()) {
                log::warn!("could not prune task folder {}: {e}", entry.path().display());
            }
        }
    }
}

fn exe(name: &str) -> String {
    if cfg!(windows) { format!("{name}.exe") } else { name.to_string() }
}

fn runnable(path: &Path) -> bool {
    path.metadata().is_ok_and(|m| m.is_file() && m.len() > 0)
}

fn env_path(env: &HashMap<String, String>, key: &str) -> Option<PathBuf> {
    env.iter().find(|(k, _)| k.eq_ignore_ascii_case(key)).map(|(_, v)| PathBuf::from(v.trim())).filter(|p| p.is_absolute() && runnable(p))
}

/// Relative and empty entries become task-controlled when the CLI changes directory. Also
/// exclude paths into any task, checking both the original path and where symlinks lead.
pub(super) fn launch_env(cwd: &Path, env: &HashMap<String, String>) -> std::io::Result<HashMap<String, String>> {
    let tasks = cwd.parent().ok_or_else(|| std::io::Error::other("missing task parent"))?;
    let root = std::fs::canonicalize(tasks)?;
    let trusted = |p: &Path| p.is_absolute() && !p.starts_with(tasks)
        && std::fs::canonicalize(p).is_ok_and(|real| !real.starts_with(&root));
    let dirs = std::env::split_paths(crate::util::env_get(env, "PATH").unwrap_or_default()).filter(|dir| trusted(dir));
    let path = std::env::join_paths(dirs).map_err(std::io::Error::other)?;
    let mut out = env.clone();
    crate::util::env_remove_ci(&mut out, &["PATH"]);
    out.retain(|k, v| match k.to_ascii_uppercase().as_str() {
        "FFMPEG_PATH" | "FFPROBE_PATH" => trusted(Path::new(v.trim())),
        _ => true,
    });
    if !path.is_empty() {
        out.insert("PATH".into(), path.to_string_lossy().into_owned());
    }
    #[cfg(windows)]
    out.insert("NoDefaultCurrentDirectoryInExePath".into(), "1".into());
    Ok(out)
}

/// A launcher for one program, by its full path.
pub fn launcher(target: &str) -> String {
    format!("#!/bin/sh\nexec '{}' \"$@\"\n", target.replace('\'', r"'\''"))
}

/// The same for cmd.exe. It takes a % for the start of a variable, and reads the file in the console's code page: a path
/// outside ASCII has it switched to UTF-8 first.
fn windows_launcher(target: &str) -> String {
    let utf8 = if target.is_ascii() { "" } else { "@\"%SystemRoot%\\System32\\chcp.com\" 65001 >nul 2>nul\r\n" };
    format!("{utf8}@\"{}\" %*\r\n", target.replace('%', "%%"))
}

/// The folder a program needs to read to run: its whole app bundle on a Mac, else the folder it sits in.
pub fn program_folder(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    match text.find(".app/") {
        Some(at) => PathBuf::from(&text[..at + 4]),
        None => path.parent().map(Path::to_path_buf).unwrap_or_else(|| path.to_path_buf()),
    }
}

/// Where the desktop app's own media tools are: its resources' `bin`, else beside its executable.
fn bundled_tool(resources: Option<&Path>, name: &str) -> Option<PathBuf> {
    let beside = std::env::current_exe().ok().and_then(|e| e.parent().map(|d| d.join(exe(name))));
    resources.map(|r| r.join("bin").join(exe(name))).into_iter().chain(beside).find(|p| runnable(p))
}

/// The programs a request's shell is given: the app's own ffmpeg and ffprobe (else
/// FFMPEG_PATH and FFPROBE_PATH, else the PATH's). Pages are drawn and captured in Scarlet's own Chrome (`graphic_render`,
/// `web_capture`): in every harness's sandbox Chrome either crashed at start or couldn't reach the web (2026-11-21).
/// What the host lacks is left out.
pub fn workspace_tools(cwd: &Path, resources: Option<&Path>, env: &HashMap<String, String>) -> std::io::Result<Workspace> {
    let env = &launch_env(cwd, env)?;
    let on_path = |name: &str| std::env::split_paths(env.get("PATH")?).map(|dir| dir.join(exe(name))).find(|p| runnable(p));
    let programs: Vec<(&str, PathBuf)> = [
        ("ffmpeg", bundled_tool(resources, "ffmpeg").or_else(|| env_path(env, "FFMPEG_PATH")).or_else(|| on_path("ffmpeg"))),
        ("ffprobe", bundled_tool(resources, "ffprobe").or_else(|| env_path(env, "FFPROBE_PATH")).or_else(|| on_path("ffprobe"))),
    ].into_iter().filter_map(|(name, path)| path.map(|p| (name, p))).collect();
    if programs.is_empty() {
        return Ok(Workspace { bin_dir: None, read_dirs: certificate_folders(env) });
    }
    // Even on a resume, never search or write through files a previous attempt could have left.
    let parent = cwd.parent().ok_or_else(|| std::io::Error::other("missing task parent"))?;
    let bin_dir = tempfile::Builder::new().prefix(".scarlet-tools-").tempdir_in(parent)?;
    crate::config::private_directory(bin_dir.path()).map_err(std::io::Error::other)?;
    for (name, target) in &programs {
        let target = target.to_string_lossy();
        if cfg!(windows) {
            let mut file = std::fs::File::create_new(bin_dir.path().join(format!("{name}.cmd")))?;
            file.write_all(windows_launcher(&target).as_bytes())?;
        } else {
            let mut file = std::fs::File::create_new(bin_dir.path().join(name))?;
            file.write_all(launcher(&target).as_bytes())?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                file.set_permissions(std::fs::Permissions::from_mode(0o755))?;
            }
        }
    }
    let mut read_dirs = vec![bin_dir.path().to_path_buf()];
    for (_, target) in &programs {
        let folder = program_folder(target);
        if !read_dirs.contains(&folder) {
            read_dirs.push(folder);
        }
    }
    for folder in certificate_folders(env) {
        if !read_dirs.contains(&folder) {
            read_dirs.push(folder);
        }
    }
    Ok(Workspace { bin_dir: Some(bin_dir), read_dirs })
}

/// Where the certificates the machine's own settings point TLS at are kept (`SSL_CERT_FILE`, `CURL_CA_BUNDLE` and the
/// like), so a shell that reads only its folder can still check a site's certificate: on one machine `curl` pointed at
/// a Python package's bundle, and failed every https address in Codex's sandbox (2026-11-21).
fn certificate_folders(env: &HashMap<String, String>) -> Vec<PathBuf> {
    ["SSL_CERT_FILE", "SSL_CERT_DIR", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE", "NODE_EXTRA_CA_CERTS"].iter()
        .filter_map(|key| env.iter().find(|(k, _)| k.eq_ignore_ascii_case(key)).map(|(_, v)| PathBuf::from(v.trim())))
        .filter(|p| p.is_absolute())
        .filter_map(|p| p.metadata().ok().map(|m| if m.is_dir() { p.clone() } else { p.parent().map(Path::to_path_buf).unwrap_or(p.clone()) }))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_resumed_task_cannot_supply_the_host_cli() {
        use crate::host::runner::testing::{options, shadowed_cli};
        use crate::host::spawn::resolve_cli;
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().join(TASKS_DIR).join("task");
        std::fs::create_dir_all(&cwd).unwrap();
        let (mut env, trusted) = shadowed_cli(dir.path(), "codex");
        env.insert("FFMPEG_PATH".into(), trusted.to_string_lossy().into_owned());
        let lookup = || {
            let (mut opts, _) = options("codex", &cwd, None);
            opts.env = env.clone();
            opts.workspace = Some(workspace_tools(&cwd, None, &env).unwrap());
            let bin = opts.prepare_cli("codex").unwrap();
            let tools = opts.workspace.as_ref().unwrap().bin_dir.as_ref().unwrap().path();
            assert_eq!(std::env::split_paths(&opts.env["PATH"]).next().unwrap(), tools);
            assert!(tools.join(if cfg!(windows) { "ffmpeg.cmd" } else { "ffmpeg" }).is_file());
            assert_eq!(resolve_cli("codex", &opts.env).unwrap(), bin);
            bin
        };
        assert_eq!(lookup(), trusted.to_string_lossy());
        // A previous attempt left a same-named program among the old launchers. Only look it up.
        let old = cwd.join(".tools");
        std::fs::create_dir_all(&old).unwrap();
        std::fs::copy(&trusted, old.join(exe("codex"))).unwrap();
        assert_eq!(lookup(), trusted.to_string_lossy());
    }

    #[test]
    fn a_windows_launcher_reaches_a_folder_with_an_accent_or_a_percent_sign() {
        assert_eq!(windows_launcher(r"C:\Scarlet\ffmpeg.exe"), "@\"C:\\Scarlet\\ffmpeg.exe\" %*\r\n");
        // cmd.exe reads the file in the console's code page, and takes a % for the start of a variable.
        assert_eq!(
            windows_launcher(r"C:\Users\Jürgen\100%\ffmpeg.exe"),
            "@\"%SystemRoot%\\System32\\chcp.com\" 65001 >nul 2>nul\r\n@\"C:\\Users\\Jürgen\\100%%\\ffmpeg.exe\" %*\r\n"
        );
    }

    #[test]
    fn program_search_excludes_relative_entries_other_tasks_and_aliases() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().join(TASKS_DIR).join("task");
        let other = cwd.parent().unwrap().join("other");
        let trusted = dir.path().join("bin");
        for folder in [&cwd, &other, &trusted] {
            std::fs::create_dir_all(folder).unwrap();
        }
        let alias = dir.path().join("alias");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&cwd, &alias).unwrap();
        let path = std::env::join_paths([Path::new(""), Path::new("."), Path::new(".tools"), &cwd, &other, &alias, &trusted]).unwrap();
        let env = HashMap::from([
            ("PATH".into(), path.into_string().unwrap()),
            ("FFPROBE_PATH".into(), other.to_string_lossy().into_owned()),
        ]);
        let clean = launch_env(&cwd, &env).unwrap();
        assert_eq!(std::env::split_paths(&clean["PATH"]).collect::<Vec<_>>(), [trusted]);
        assert!(!clean.contains_key("FFPROBE_PATH"));
        let unsafe_only = HashMap::from([("PATH".into(), ".".into())]);
        assert!(!launch_env(&cwd, &unsafe_only).unwrap().contains_key("PATH"));
    }

    #[cfg(unix)]
    #[test]
    fn a_resumed_task_cannot_redirect_launcher_writes() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().join(TASKS_DIR).join("task");
        let old = cwd.join(".tools");
        std::fs::create_dir_all(&old).unwrap();
        let marker = dir.path().join("marker");
        std::fs::write(&marker, "unchanged").unwrap();
        std::os::unix::fs::symlink(&marker, old.join("ffmpeg")).unwrap();
        let env = HashMap::from([("FFMPEG_PATH".into(), marker.to_string_lossy().into_owned())]);
        let _ws = workspace_tools(&cwd, None, &env).unwrap();
        assert_eq!(std::fs::read_to_string(marker).unwrap(), "unchanged");
    }

    #[test]
    fn reads_a_mac_app_whole_and_any_other_program_by_its_folder() {
        assert_eq!(program_folder(Path::new("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")), PathBuf::from("/Applications/Google Chrome.app"));
        assert_eq!(program_folder(Path::new("/opt/ff/bin/ffmpeg")), PathBuf::from("/opt/ff/bin"));
    }

    #[cfg(unix)]
    #[test]
    fn writes_a_launcher_for_each_program_it_finds_and_none_for_the_rest() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("it's bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("ffmpeg"), "#!/bin/sh\n").unwrap();
        let env = HashMap::from([("PATH".to_string(), bin.to_string_lossy().into_owned())]);
        let cwd = dir.path().join(TASKS_DIR).join("task");
        std::fs::create_dir_all(&cwd).unwrap();
        let ws = workspace_tools(&cwd, Some(&dir.path().join("no-resources")), &env).unwrap();
        let tools = ws.bin_dir.as_ref().unwrap().path().to_path_buf();
        assert_eq!(tools.parent(), cwd.parent());
        assert_eq!(std::fs::read_to_string(tools.join("ffmpeg")).unwrap(), launcher(&bin.join("ffmpeg").to_string_lossy()));
        assert!(launcher("/a/it's/ffmpeg").contains(r"exec '/a/it'\''s/ffmpeg' "));
        assert!(!tools.join("ffprobe").exists());
        assert_eq!(ws.read_dirs, vec![tools.clone(), bin]);
        drop(ws);
        assert!(!tools.exists());
    }
}
