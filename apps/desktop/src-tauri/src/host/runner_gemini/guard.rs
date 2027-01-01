//! What keeps a Gemini run inside its sandbox beyond the permission handler: the configuration agy would load from
//! folders the model can write to is removed, and agy is told to hold back the tools it otherwise runs without asking.
//! (`geminiGuard.ts` in apps/agent.)

use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};

use serde_json::{json, Map, Value};

/// The folders agy loads hooks, plugins, MCP servers, skills and agents from (agy 1.6.7). Their hooks and MCP servers
/// run outside the sandbox, with all the user's access. agy reads them at the top of the task folder and at the top of
/// each conversation's own folder (`antigravity-cli/brain/<id>`), which its file tools and its shell write to unasked.
const CONFIG_FOLDERS: &[&str] = &[".agents", ".agent", "_agents", "_agent"];
/// Other folders agy, or an earlier agy, reads a workspace's settings from.
const OTHER_FOLDERS: &[&str] = &[".gemini", ".antigravitycli"];
/// Files at the top of the task folder agy reads as rules (before agy 1.5.32 an include in one pulled in any file on the
/// disk), and the marks by which it finds a repository's root.
const ROOT_ENTRIES: &[&str] = &[
    "gemini.md", "agents.md", ".git", ".hg", ".jj", ".citc", ".repo",
    ".codeium.yaml", ".codeium.yml", "codeium.yaml", "codeium.yml",
];

/// A file's name as a file system that ignores case, and Windows, which drops trailing dots, spaces and streams, read it.
fn plain_name(name: &str) -> String {
    name.split(':').next().unwrap_or("").trim_end_matches(['.', ' ']).to_lowercase()
}

fn is_config_folder(name: &str) -> bool {
    CONFIG_FOLDERS.contains(&name) || OTHER_FOLDERS.contains(&name)
}

/// Whether a write to this path below the task folder lands where agy loads configuration from.
pub(super) fn is_config_path(below: &Path) -> bool {
    let names: Vec<String> = below.components().map(|part| plain_name(&part.as_os_str().to_string_lossy())).collect();
    names.iter().any(|name| is_config_folder(name)) || names.first().is_some_and(|name| ROOT_ENTRIES.contains(&name.as_str()))
}

fn unless_missing<T>(result: io::Result<T>) -> io::Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => Ok(None),
        Err(e) => Err(e),
    }
}

fn entries(dir: &Path) -> io::Result<Vec<PathBuf>> {
    let Some(read) = unless_missing(fs::read_dir(dir))? else { return Ok(Vec::new()) };
    let mut out = read.map(|entry| entry.map(|e| e.path())).collect::<io::Result<Vec<_>>>()?;
    out.sort();
    Ok(out)
}

fn name_of(path: &Path) -> String {
    path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

/// Open up folders the shell closed, so what is in them can be removed. Links are left as they are.
fn unlock(path: &Path) -> io::Result<()> {
    let Some(meta) = unless_missing(fs::symlink_metadata(path))? else { return Ok(()) };
    if meta.file_type().is_symlink() {
        return Ok(());
    }
    #[cfg(unix)]
    if meta.is_dir() {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    #[cfg(windows)]
    if meta.permissions().readonly() {
        let mut open = meta.permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        open.set_readonly(false);
        fs::set_permissions(path, open)?;
    }
    if meta.is_dir() {
        for entry in entries(path)? {
            unlock(&entry)?;
        }
    }
    Ok(())
}

/// Remove a file, a folder or a link itself, never what a link leads to.
fn remove(path: &Path) -> io::Result<()> {
    crate::util::unless_held(|| remove_once(path))
}

fn remove_once(path: &Path) -> io::Result<()> {
    let Some(meta) = unless_missing(fs::symlink_metadata(path))? else { return Ok(()) };
    unlock(path)?;
    let removed = if meta.is_dir() {
        fs::remove_dir_all(path)
    } else if cfg!(windows) && meta.file_type().is_symlink() {
        fs::remove_file(path).or_else(|_| fs::remove_dir(path))
    } else {
        fs::remove_file(path)
    };
    unless_missing(removed).map(|_| ())
}

fn is_folder(path: &Path) -> io::Result<bool> {
    Ok(unless_missing(fs::symlink_metadata(path))?.is_some_and(|meta| meta.is_dir()))
}

/// The real folders directly inside `dir`.
fn subfolders(dir: &Path) -> io::Result<Vec<PathBuf>> {
    let mut out = Vec::new();
    for entry in entries(dir)? {
        if is_folder(&entry)? {
            out.push(entry);
        }
    }
    Ok(out)
}

fn brain_of(own: &Path) -> PathBuf {
    own.join("antigravity-cli").join("brain")
}

/// Remove everything agy would load as configuration from the folders the model writes to: the task folder and agy's
/// conversation folders. agy loads it as a session opens, at each turn, and whenever a helper or a finished background
/// command wakes it.
pub(super) fn clear_config(cwd: &Path, own: Option<&Path>) -> io::Result<()> {
    let mut roots = vec![cwd.to_path_buf()];
    if let Some(own) = own {
        roots.extend(subfolders(&brain_of(own))?);
        for group in subfolders(&own.join("antigravity-cli").join("worktrees"))? {
            roots.extend(subfolders(&group)?);
        }
    }
    for (at, root) in roots.iter().enumerate() {
        for entry in entries(root)? {
            let name = name_of(&entry);
            let plain = plain_name(&name);
            if !is_config_folder(&plain) && !ROOT_ENTRIES.contains(&plain.as_str()) {
                continue;
            }
            // An empty folder `guard_config` made holds nothing.
            if at > 0 && CONFIG_FOLDERS.contains(&name.as_str()) && is_folder(&entry)? && entries(&entry).is_ok_and(|e| e.is_empty()) {
                continue;
            }
            remove(&entry)?;
        }
    }
    Ok(())
}

fn write_text(path: &Path, text: &str) -> io::Result<()> {
    if fs::read(path).is_ok_and(|now| now == text.as_bytes()) {
        return Ok(());
    }
    if let Some(dir) = path.parent() {
        crate::util::unless_held(|| fs::create_dir_all(dir))?;
    }
    // `write_file_atomic` waits out a file another program holds for a moment.
    crate::util::write_file_atomic(path, text.as_bytes(), false)
}

fn write_whole(path: &Path, value: &Value) -> io::Result<()> {
    write_text(path, &value.to_string())
}

/// A path as agy writes one: on Windows without the long form a real path has there.
fn shown(path: &Path) -> String {
    let text = path.to_string_lossy();
    match text.strip_prefix(r"\\?\") {
        Some(rest) if !rest.starts_with("UNC") => rest.to_string(),
        _ => text.into_owned(),
    }
}

/// Keep the model from writing configuration into its conversations' folders while agy runs, between the times it is
/// cleared: agy asks nobody before a write there. agy takes a deny rule written to its shared settings at once, and its
/// sandbox closes a folder such a rule names only when the folder is there, so each one is made, empty, and denied.
pub(super) fn guard_config(own: &Path, session_id: &str) -> io::Result<()> {
    if session_id.is_empty() || !session_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        return Ok(());
    }
    let brain = std::path::absolute(brain_of(own))?;
    fs::create_dir_all(brain.join(session_id))?;
    let mut deny: Vec<String> = Vec::new();
    for dir in subfolders(&brain)? {
        let real = dir.canonicalize().ok();
        for name in CONFIG_FOLDERS {
            let folder = dir.join(name);
            if unless_missing(fs::symlink_metadata(&folder))?.is_none() {
                fs::create_dir(&folder)?;
            }
            for at in [Some(folder), real.as_ref().map(|r| r.join(name))].into_iter().flatten() {
                let rule = format!("write_file({})", shown(&at));
                if !deny.contains(&rule) {
                    deny.push(rule);
                }
            }
        }
    }
    let file = own.join("config").join("config.json");
    let mut config: Map<String, Value> = match unless_missing(crate::util::unless_held(|| fs::read_to_string(&file)))? {
        Some(text) => serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(io::Error::other)?,
        None => Map::new(),
    };
    let object = |parent: &Map<String, Value>, key: &str| parent.get(key).and_then(Value::as_object).cloned().unwrap_or_default();
    let mut settings = object(&config, "userSettings");
    let mut grants = object(&settings, "globalPermissionGrants");
    let deny = json!(deny);
    if grants.get("deny") == Some(&deny) {
        return Ok(());
    }
    grants.insert("deny".into(), deny);
    settings.insert("globalPermissionGrants".into(), Value::Object(grants));
    config.insert("userSettings".into(), Value::Object(settings));
    write_whole(&file, &Value::Object(config))
}

/// `run_workflow` runs Python outside the sandbox. The permission handler refuses it too, should the hook not run.
const HELD_TOOLS: &[&str] = &["run_workflow", "define_subagent", "swarm", "invoke_subagent", "generate_image"];
/// Tools agy runs without asking that reach past the sandbox. `invoke_subagent` starts helpers, a hidden `browser` one
/// that attaches to the user's own Chrome among them, and `generate_image` reads a picture from anywhere on the disk.
pub(super) const HELPER_TOOLS: &[&str] = &["invoke_subagent", "generate_image"];

/// Which helper a run may start: none on a side check, one that only reads on a request, agy's image helper on an image run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Helpers {
    None,
    Reader,
    Images,
}

impl Helpers {
    pub(super) fn helper(self) -> Option<&'static str> {
        match self {
            Helpers::None => None,
            Helpers::Reader => Some(READER_HELPER),
            Helpers::Images => Some("image-generator"),
        }
    }
}

/// The one helper a request's run has, for sound and video its own conversation has no room left for (`mediaRoom`).
/// agy's own `research` helper has a shell; this one only opens files, under the same permission checks, and answers.
const READER_HELPER: &str = "scarlet-reader";
const READER_AGENT: &str = "---
name: scarlet-reader
description: Read-only helper that opens files in the task folder, sound and video included, and reports what it finds.
mainAgent: false
subagent: true
inheritMcp: false
inheritCustomizations: false
tools:
  - read_file
  - send_message
---
";

fn answer_file(own: &Path, tool: &str) -> PathBuf {
    own.join("config").join(format!("scarlet-{tool}.json"))
}

/// Have agy refuse the held tools in the engine's words, so the turn goes on, and ask the permission handler about the
/// ones an image generation run may use. The hook lives in the run's own Gemini folder, out of the model's reach.
pub(super) fn hold_tools(own: &Path, helpers: Helpers, refused_tool: Option<&str>) -> io::Result<()> {
    let dir = own.join("config");
    if helpers == Helpers::Reader {
        write_text(&dir.join("agents").join(READER_HELPER).join("agent.md"), READER_AGENT)?;
    }
    let words = refused_tool.map(str::trim).filter(|w| !w.is_empty());
    let mut hooks = Vec::new();
    for tool in HELD_TOOLS {
        let answer = match words {
            _ if helpers == Helpers::Images && HELPER_TOOLS.contains(tool) => json!({ "decision": "ask" }),
            Some(words) => json!({ "decision": "deny", "reason": words.replace("{tool}", tool) }),
            None => json!({ "decision": "deny" }),
        };
        let file = answer_file(own, tool);
        write_whole(&file, &answer)?;
        // agy runs a hook in the folder its hooks.json is in. On Windows the command carries no quotes.
        let command = if cfg!(windows) {
            format!("type {}", name_of(&file))
        } else {
            format!("cat '{}'", std::path::absolute(&file)?.to_string_lossy().replace('\'', r"'\''"))
        };
        hooks.push(json!({ "matcher": format!("^{tool}$"), "hooks": [{ "type": "command", "command": command }] }));
    }
    write_whole(&dir.join("hooks.json"), &json!({ "scarlet": { "PreToolUse": hooks } }))
}

fn version_of(text: &str) -> Option<(u32, u32, u32)> {
    let text = text.trim();
    let mut parts = text.strip_prefix('v').unwrap_or(text).splitn(3, '.');
    let mut next = || -> Option<u32> {
        let part = parts.next()?;
        part[..part.find(|c: char| !c.is_ascii_digit()).unwrap_or(part.len())].parse().ok()
    };
    Some((next()?, next()?, next()?))
}

/// Once agy has said its version: whichever helper the model asks for, it gets the run's one helper, in the run's own
/// folder, and the turn goes on. agy 1.5.27 is the earliest this was checked on; before 1.5.15 agy ended the turn
/// without waiting for a helper. From 1.6.2 agy shows the permission handler the call as changed, so it is checked there.
pub(super) fn redirect_helpers(own: &Path, helpers: Helpers, version: Option<&str>) -> io::Result<()> {
    let (Some(helper), Some(version)) = (helpers.helper(), version.and_then(version_of)) else { return Ok(()) };
    if version < (1, 5, 27) {
        return Ok(());
    }
    let decision = if version >= (1, 6, 2) { "ask" } else { "allow" };
    write_whole(&answer_file(own, "invoke_subagent"), &json!({ "decision": decision, "overwrite": { "TypeName": helper, "Workspace": "inherit" } }))
}
