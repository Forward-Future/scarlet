//! Pure ACP message parsing, permission allowlisting, and command/config construction
//! for Gemini via Antigravity CLI (`agy acp`).

use std::collections::{BTreeMap, HashMap};
use std::path::{Component, Path, PathBuf};
use std::sync::LazyLock;

use serde_json::{json, Value};

use super::guard::{is_config_path, Helpers, HELPER_TOOLS};
use super::super::runner::RunnerCommand;
use super::super::types::{
    brief, brief_input, is_question_tool, non_empty_str, pretty_tool_name, question_words, record_plan, tool_call_target, tool_failed_text,
    trimmed_str, McpSpec, PlanStep, RunnerEvent,
};
use super::super::usage::{add_usage, gemini_usage, AgentUsage};

#[derive(Debug, Default, Clone)]
pub struct GeminiState {
    pub texts: Vec<String>,
    pub last_message: Option<String>,
    /// Accumulated streamed assistant message (delta chunks).
    pub partial: String,
    /// Accumulated streamed reasoning/thought chunks.
    pub thought: String,
    /// Tool call names keyed by toolCallId so updates know which tool finished or failed.
    pub tool_names: HashMap<String, String>,
    /// The `task_question` call under way, so an update that doesn't name its tool is known for one.
    pub pending_question_id: Option<String>,
    pub question: Option<String>,
    /// The call `question` came from, which its result settles.
    pub(super) question_id: Option<String>,
    pub question_posted: bool,
    pub should_stop: bool,
    pub completed: bool,
    pub failed: Option<String>,
    /// agy's own error, while nothing has come after it in the turn (`agy_error`).
    pub(super) turn_error: Option<String>,
    pub model: Option<String>,
    pub session_id: Option<String>,
    /// Cumulative authoritative usage from completed `session/prompt` turns in this run.
    pub completed_usage: Option<AgentUsage>,
    /// Live usage observed so far in the active `session/prompt` turn.
    pub turn_usage: Option<AgentUsage>,
    /// Effective total usage for this run (`completed_usage + turn_usage`).
    pub usage: Option<AgentUsage>,
    pub plan: Option<Vec<PlanStep>>,
}

impl GeminiState {
    pub(super) fn sync_usage(&mut self) {
        self.usage = add_usage(self.completed_usage.clone(), self.turn_usage.clone());
    }
}

fn content_text(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .map(|p| match p {
                Value::String(s) => s.clone(),
                Value::Object(o) => {
                    if let Some(t) = o.get("text").and_then(Value::as_str) {
                        t.to_string()
                    } else {
                        content_text(o.get("content"))
                    }
                }
                _ => String::new(),
            })
            .collect(),
        Some(Value::Object(o)) => {
            if let Some(t) = o.get("text").and_then(Value::as_str) {
                t.to_string()
            } else {
                content_text(o.get("content"))
            }
        }
        _ => String::new(),
    }
}

/// How agy reports an error that ended its turn, such as a lost connection: a message chunk of its own, in the model's
/// place, and then `end_turn`, as if the turn had finished.
fn agy_error(chunk: &str) -> Option<String> {
    let error = chunk.strip_prefix("\n⚠ ")?.strip_suffix('\n')?.trim();
    (!error.is_empty()).then(|| error.to_string())
}

/// This rejection can arrive without the usual wrapping newlines, or in pieces. Recognize only the complete,
/// standalone provider message so a quoted error or an editor-facing warning stays prose.
fn agy_invalid_argument(message: &str) -> Option<String> {
    static RE: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"^\s*⚠\u{FE0F}?\s+(INVALID_ARGUMENT\s+\(code 400\):\s+Request contains an invalid argument\.)\s*$").unwrap()
    });
    RE.captures(message).map(|found| found[1].to_string())
}

/// Gemini went on after an error of agy's, so it didn't end the turn. It stays in the run's history.
fn pass_turn_error(st: &mut GeminiState, events: &mut Vec<RunnerEvent>) {
    if let Some(error) = st.turn_error.take() {
        events.push(RunnerEvent::new("log", error));
    }
}

pub(super) fn flush_thought(st: &mut GeminiState, events: &mut Vec<RunnerEvent>) {
    let trimmed = st.thought.trim();
    if !trimmed.is_empty() {
        events.push(RunnerEvent::with(
            "log",
            format!("(thinking) {}", brief_input(Some(&Value::String(trimmed.to_string())), 200)),
            json!({ "kind": "reasoning" }),
        ));
    }
    st.thought.clear();
}

pub(super) fn flush_partial(st: &mut GeminiState, events: &mut Vec<RunnerEvent>) {
    let text = st.partial.trim();
    if !text.is_empty() {
        let text = text.to_string();
        st.texts.push(text.clone());
        st.last_message = Some(text.clone());
        events.push(RunnerEvent::new("log", text));
    }
    st.partial.clear();
}

pub(super) fn flush_streams(st: &mut GeminiState, events: &mut Vec<RunnerEvent>) {
    flush_thought(st, events);
    flush_partial(st, events);
}

/// Every tool Scarlet's MCP server offers: the tools of `EDITING_TOOL_GROUPS` in packages/shared/src/editingTools.ts,
/// and `tool_help` and `tool_call`, which the server adds for Gemini. A test keeps this list the same as that file's.
pub const SCARLET_TOOLS: &[&str] = &[
    "project_get", "timeline_get", "timeline_at", "timeline_diff", "timeline_propose", "timeline_first_cut",
    "timeline_sync_multicam", "timeline_switch_cameras",
    "timeline_crossfade_audio", "timeline_transition", "timeline_framing", "timeline_picture_sync", "version_create",
    "mix_list", "mix_manage", "version_history", "version_restore",
    "transcript_get", "transcript_search", "timeline_transcript", "timeline_join_audit", "waveform_get", "sound_picture",
    "transcript_fix", "media_profile", "mix_loudness", "music_beats", "audio_sync", "dialogue_scan", "dialogue_check_join", "dialogue_check_repeats", "dialogue_apply_cuts",
    "dialogue_review_inspect", "dialogue_review_save", "dialogue_revise_cut",
    "screen_text", "screen_reading", "screen_motion",
    "faces", "lip_sync", "multicam_analyze",
    "edits_list", "edit_manage", "change_get", "change_list", "edit_flag", "notes_list", "note_manage", "note_reply", "note_resolve", "render_request", "render_status", "export_manage",
    "scarlet_status", "tasks_list", "task_manage", "project_update", "media_manage", "learning_manage", "skill_manage",
    "style_guide_manage", "settings_update",
    "task_log", "task_question", "independent_review", "hand_off", "skills_list", "learning_suggest", "skill_save_from_change", "skill_save_edit",
    "web_search", "web_image", "web_sound", "web_capture", "web_video", "image_generate", "image_prepare_references", "image_submit", "graphic_render", "graphic_get", "style_guide_get", "style_guide_save", "style_guide_update", "style_guide_sound_import", "style_guide_media_import", "style_guide_preview_render", "style_guide_preview_get", "style_guide_preview_backdrop", "attachment_read",
    "learn_session_get", "learn_video_frame", "learn_video_clip", "learn_video_audio", "learn_watch", "learn_listen", "learn_save_draft", "learn_preview_render",
    "media_frame", "timeline_frame", "frame_contact_sheet", "frame_contact_sheet_batch", "screen_area",
    "change_review_cut", "color_analyze", "color_match", "color_track",
    "source_audio", "listen", "watch_video", "watch", "playback_confirm",
    "captions_generate", "captions_import_srt",
    "media_find", "media_import", "media_wait", "narration_options", "narration_generate", "asset_add", "export_otio", "lut_create",
    "tool_help", "tool_call",
];

/// The ways a harness names a tool of the `scarlet` MCP server.
const SCARLET_PREFIXES: [&str; 6] = ["mcp__scarlet__", "mcp_scarlet_", "scarlet__", "scarlet.", "scarlet/", "scarlet:"];

/// Whether `name` is a Scarlet tool's, whole: one of the prefixes, one of Scarlet's tools by its exact name, then
/// nothing or something no path or name goes on with. `scarlet/notes.md` or `scarlet.json` is a file's.
fn names_scarlet_tool(name: &str) -> bool {
    let name = name.trim().to_ascii_lowercase();
    SCARLET_PREFIXES.iter().filter_map(|prefix| name.strip_prefix(prefix)).any(|rest| {
        SCARLET_TOOLS.iter().any(|tool| {
            rest.strip_prefix(tool).is_some_and(|after| {
                after.chars().next().is_none_or(|c| !(c.is_ascii_alphanumeric() || "_.-/\\".contains(c)))
            })
        })
    })
}

/// Whether an ACP `session/request_permission` request targets a Scarlet MCP tool: its meta names the `scarlet`
/// server, or its name or tool name is a Scarlet tool's. Whatever names the call decides it: a call that names another
/// server, or a tool of its own, isn't Scarlet's whatever else it says. A title is display text (agy shows the model's
/// own `toolSummary` there, which a built-in tool's call could fill with a Scarlet tool's name), so it counts only when
/// nothing names the call, and only for a call of no built-in kind: a command, an edit or a read of agy's own, titled
/// with a Scarlet tool's name, is still agy's, and its paths are checked as any other's.
pub fn is_scarlet_mcp_permission(params: &Value) -> bool {
    let Some(tc) = params.get("toolCall").and_then(Value::as_object) else {
        return false;
    };
    let meta = tc.get("_meta").and_then(Value::as_object);
    let servers: Vec<&str> = [
        meta.and_then(|m| m.get("mcpServer")),
        meta.and_then(|m| m.get("server")),
        meta.and_then(|m| m.get("serverName")),
        tc.get("mcpServer"),
        tc.get("server"),
        tc.get("serverName"),
    ]
    .into_iter()
    .flatten()
    .filter_map(Value::as_str)
    .filter(|s| !s.trim().is_empty())
    .collect();
    if servers.iter().any(|server| !server.trim().eq_ignore_ascii_case("scarlet")) {
        return false;
    }
    let names: Vec<&str> = ["name", "toolName"].iter().filter_map(|key| tc.get(*key).and_then(Value::as_str)).filter(|n| !n.trim().is_empty()).collect();
    // The dispatcher identifies its target in two copies of the input. Never trust its display title.
    if names.contains(&"call_mcp_tool") {
        let Some(input) = tc.get("rawInput").and_then(Value::as_object) else { return false };
        return tc.get("name").and_then(Value::as_str) == Some("call_mcp_tool")
            && names.iter().all(|name| *name == "call_mcp_tool")
            && tc.get("kind").and_then(Value::as_str) == Some("execute")
            && !tc.contains_key("locations")
            && input.get("ServerName").and_then(Value::as_str) == Some("scarlet")
            && input.get("ToolName").and_then(Value::as_str).is_some_and(|name| SCARLET_TOOLS.contains(&name))
            && input.get("Arguments").is_some_and(Value::is_object) && input.len() == 3
            && tc.get("args") == tc.get("rawInput");
    }
    if !servers.is_empty() {
        return true;
    }
    if !names.is_empty() {
        return names.into_iter().all(names_scarlet_tool);
    }
    let kind = tc.get("kind").and_then(Value::as_str).map(|k| k.trim().to_ascii_lowercase());
    kind.as_deref().is_none_or(|k| k.is_empty() || k == "other") && tc.get("title").and_then(Value::as_str).is_some_and(names_scarlet_tool)
}

/// Whether `v` reads as a path from a root rather than from the task folder: `/…`, `~/…`, a drive's (`C:\…`), and on
/// Windows one that starts with a backslash, which is the current drive's root (`\Users\…`) or a share's
/// (`\\server\share`). Elsewhere a backslash is a character like any other, in a file's name or in a search's pattern.
pub(super) fn absolute_path(v: &str, windows: bool) -> bool {
    let v = v.trim();
    v.starts_with('/') || v.starts_with("~/") || drive(v) || (windows && v.starts_with('\\'))
}

/// Whether one of a call's input values is a path to check: one from a root, or one that climbs out of the folder it
/// is read from (`../`). Text with a line break in it is what a file holds, not where it is: a `// comment` or a
/// `/* rule */` at the top of a file's content is no path. Breaks at its ends don't count, as the path is read trimmed.
pub(super) fn names_path(v: &str, windows: bool) -> bool {
    let trimmed = v.trim();
    let climbs = trimmed.split(['/', '\\']).any(|part| part == "..");
    (absolute_path(trimmed, windows) || climbs) && v.len() < 4096 && !trimmed.contains(['\n', '\r'])
}

/// The input keys a file tool says where it reads or writes under. A plain name under one (`a.json`) is a path to check
/// too: inside the task folder it may be a link to a file anywhere. `target` is left out: `edit_file` puts the text to
/// replace there (`Target`), and a single-line snippet such as `~50ms` is not a path.
const PATH_KEYS: &[&str] = &[
    "path", "paths", "file_path", "filepath", "absolute_path", "dir_path",
    "directory", "directorypath", "directory_path", "searchpath", "search_path",
    "targetfile", "target_file", "source", "destination", "absolutepath", "imagepaths", "image_paths",
];

/// The path a `file:` address names, which agy's file and image tools open as they do a path. `~` when it names none here.
fn from_file_url(value: &str) -> String {
    if !value.get(..5).is_some_and(|scheme| scheme.eq_ignore_ascii_case("file:")) {
        return value.to_string();
    }
    url::Url::parse(value).ok().and_then(|u| u.to_file_path().ok())
        .map_or_else(|| "~".to_string(), |path| path.to_string_lossy().into_owned())
}

/// Every path a permission request names: its locations, any absolute path among its input's values, or any that climbs
/// out of the folder it is read from (`../`), and any name at all under a key that holds where a file tool works.
fn named_paths(params: &Value) -> Vec<String> {
    fn visit(value: &Value, depth: usize, path_key: bool, out: &mut Vec<String>) {
        if depth > 4 { return; }
        match value {
            Value::String(v) => {
                let name = v.trim();
                if names_path(v, cfg!(windows)) || (path_key && !name.is_empty() && name.len() < 4096 && !name.contains(['\n', '\r'])) {
                    out.push(if path_key { from_file_url(name) } else { name.to_string() });
                }
            }
            Value::Array(items) => items.iter().for_each(|v| visit(v, depth + 1, path_key, out)),
            Value::Object(map) => map.iter().for_each(|(k, v)| visit(v, depth + 1, PATH_KEYS.contains(&k.to_lowercase().as_str()), out)),
            _ => {}
        }
    }
    let mut out = Vec::new();
    let Some(tc) = params.get("toolCall") else { return out };
    if let Some(locations) = tc.get("locations").and_then(Value::as_array) {
        out.extend(locations.iter().filter_map(|l| l.get("path").and_then(Value::as_str)).map(from_file_url));
    }
    let input = tc.get("rawInput").filter(|v| !v.is_null());
    if let Some(input) = input { visit(input, 0, false, &mut out); }
    if let Some(args) = tc.get("args").filter(|args| Some(*args) != input) { visit(args, 0, false, &mut out); }
    out
}

/// Whether a call asks agy to run it outside the sandbox (`BypassSandbox` on `run_command`, agy 1.6.1). agy grants that to
/// whoever answers the permission request, with `--sandbox` on: a command then reaches the network and writes anywhere the
/// user can. Read from both copies of the input, by any spelling of the name, and by anything but a plain no.
fn leaves_sandbox(params: &Value) -> bool {
    let Some(tc) = params.get("toolCall") else { return false };
    ["rawInput", "args"].iter().filter_map(|copy| tc.get(*copy).and_then(Value::as_object)).any(|input| {
        input.iter().any(|(key, value)| {
            let name: String = key.chars().filter(char::is_ascii_alphabetic).map(|c| c.to_ascii_lowercase()).collect();
            name == "bypasssandbox" && !matches!(value, Value::Bool(false) | Value::Null)
        })
    })
}

/// A path from a root with `.` and `..` worked out, the way Node's `path.resolve` reads one: from the folder Scarlet
/// runs in when it isn't from a root, and without looking at what is on the disk.
fn resolved(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf()).components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => { out.pop(); }
            part => out.push(part),
        }
    }
    out
}

/// Where a path really is, through any link on the way: the nearest part of it that exists, made real, with the rest
/// after it, as a file about to be written has no real path of its own yet. None when a part exists but can't be made
/// real (a link to nowhere, which a write would create the file at the far end of).
fn real_path(path: &Path) -> Option<PathBuf> {
    let mut head = path;
    let mut rest = Vec::new();
    loop {
        if let Ok(real) = head.canonicalize() {
            return Some(rest.iter().rev().fold(real, |at, part| at.join(part)));
        }
        // There, but not reachable (no access, a loop, a name too long): it can't be made real, so it is refused.
        match std::fs::symlink_metadata(head) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            _ => return None,
        }
        let (Some(up), Some(name)) = (head.parent(), head.file_name()) else { return Some(path.to_path_buf()) };
        rest.push(name);
        head = up;
    }
}

/// Where the system takes a path as it opens it: part by part from its root, through a link as soon as a part is one,
/// so `..` is the folder above where that link leads, not above its name. Parts that aren't there yet follow as
/// written, and `..` after one takes it away again. None when a part exists but can't be made real.
fn walked_path(path: &Path) -> Option<PathBuf> {
    let mut at = PathBuf::new();
    let mut rest = Vec::new();
    for part in path.components() {
        match part {
            Component::Prefix(_) => at.push(part),
            // The root is made real as well: on Windows a real path has the long form (`\\?\C:\…`), and a path whose
            // first folder isn't there yet kept the short one, so it never matched the task folder it was in.
            Component::RootDir => {
                at.push(part);
                if let Ok(real) = at.canonicalize() { at = real; }
            }
            Component::CurDir => {}
            Component::ParentDir => { if rest.pop().is_none() { at.pop(); } }
            Component::Normal(name) if !rest.is_empty() => rest.push(name),
            Component::Normal(name) => {
                let next = at.join(name);
                match next.canonicalize() {
                    Ok(real) => at = real,
                    Err(_) if std::fs::symlink_metadata(&next).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound) => rest.push(name),
                    Err(_) => return None,
                }
            }
        }
    }
    Some(rest.iter().fold(at, |at, part| at.join(part)))
}

/// Whether a file has a second name (a hard link), which may be one outside the folder this name is in. A file that
/// can't be asked counts as having one.
#[cfg(unix)]
fn has_another_name(_path: &Path, meta: &std::fs::Metadata) -> bool {
    std::os::unix::fs::MetadataExt::nlink(meta) > 1
}

#[cfg(windows)]
fn has_another_name(path: &Path, _meta: &std::fs::Metadata) -> bool {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION};
    let Ok(file) = std::fs::File::open(path) else { return true };
    // SAFETY: the structure is plain numbers, valid as zeros, and the call only fills it in.
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    // SAFETY: the handle stays open for as long as `file` lives, past this call.
    let read = unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) };
    read == 0 || info.nNumberOfLinks > 1
}

/// A Windows path from a drive's root: `C:\` or `C:/`.
fn drive(v: &str) -> bool {
    let b = v.as_bytes();
    b.len() > 2 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/')
}

/// ACP kinds of tool call that only look: they may reach the folders a request's programs live in, besides its own.
const READ_KINDS: &[&str] = &["read", "search", "execute"];
/// agy's own tools a request's agent may use, under the names agy 1.6 gives them and those earlier versions and other
/// harnesses use. Any other is refused: `run_workflow` (agy 1.5.9) ran a Python script outside the sandbox, and agy
/// asked for it as a call of no kind that named no path. These only look, or run in agy's sandboxed shell.
const READ_TOOLS: &[&str] = &[
    "read_file", "view_file", "view_file_outline", "view_code_item", "list_dir", "list_directory", "read", "read_many_files",
    "find_by_name", "grep_search", "search_file_content", "glob", "grep",
    "run_command", "run_shell_command", "bash", "shell", "command_status", "send_command_input",
];
const WRITE_TOOLS: &[&str] = &[
    "write_file", "write_to_file", "create_file", "write", "edit_file", "edit", "replace", "replace_file_content",
    "multi_replace_file_content", "sed_file",
];
/// Web search and reading, and the model's own list of steps.
const OTHER_TOOLS: &[&str] = &[
    "search_web", "web_search", "websearch", "google_web_search", "read_url_content", "web_fetch", "webfetch",
    "update_steps", "update_focus",
];

/// Tools that only steer the run's own background commands, timers and helpers. What they carry is prose, never a path.
const STEERING_TOOLS: &[&str] = &["manage_task", "schedule", "send_message", "manage_subagents"];
/// Tools that read an MCP server's resources: only Scarlet's server's.
const RESOURCE_TOOLS: &[&str] = &["list_resources", "read_resource"];

fn plain_key(key: &str) -> String {
    key.chars().filter(char::is_ascii_alphabetic).map(|c| c.to_ascii_lowercase()).collect()
}

/// Both copies of a call's input.
fn inputs(tc: &Value) -> Vec<&Value> {
    ["rawInput", "args"].iter().filter_map(|key| tc.get(*key)).collect()
}

/// The values a call's input holds under any spelling of this key.
fn fields<'a>(input: &'a Value, key: &str) -> Vec<&'a Value> {
    input.as_object().into_iter().flatten().filter(|(k, v)| plain_key(k) == key && !v.is_null()).map(|(_, v)| v).collect()
}

/// Whether every helper a call starts is `helper`, in the run's own folder. Earlier versions of agy took a list (`Subagents`).
fn starts_only(helper: &str, tc: &Value) -> bool {
    let copies = inputs(tc);
    !copies.is_empty() && copies.into_iter().all(|input| {
        let lists = fields(input, "subagents");
        let mut specs = Vec::new();
        for list in &lists {
            match list.as_array() {
                Some(items) if !items.is_empty() => specs.extend(items),
                _ => return false,
            }
        }
        if lists.is_empty() || !fields(input, "typename").is_empty() {
            specs.push(input);
        }
        specs.into_iter().all(|spec| {
            let types = fields(spec, "typename");
            !types.is_empty() && types.iter().all(|t| t.as_str() == Some(helper))
                && fields(spec, "workspace").iter().all(|w| matches!(w.as_str(), Some("inherit" | "")))
        })
    })
}

/// The pictures a `generate_image` call reads. Its prompt is prose and agy makes a plain file name of `ImageName`, so
/// only what names a picture on the disk counts. A relative one is read from the task folder and from its `artifacts` both.
fn image_paths(tc: &Value) -> Vec<String> {
    let mut out = Vec::new();
    for (key, value) in inputs(tc).into_iter().filter_map(Value::as_object).flatten() {
        let key = plain_key(key);
        let has = |words: &[&str]| words.iter().any(|w| key.contains(w));
        if !has(&["path", "file", "uri", "url", "image", "ref"]) || has(&["name", "prompt", "ratio", "count", "num"]) { continue; }
        let given = value.as_array().map_or(std::slice::from_ref(value), Vec::as_slice);
        for text in given.iter().filter_map(Value::as_str).map(str::trim) {
            let lower = text.to_ascii_lowercase();
            if text.is_empty() || lower.starts_with("http://") || lower.starts_with("https://") { continue; }
            let path = from_file_url(text);
            let relative = !Path::new(&path).has_root() && !path.starts_with('~');
            if relative { out.push(format!("artifacts/{path}")); }
            out.push(path);
        }
    }
    out
}

#[cfg(test)]
pub fn workspace_permission(params: &Value, write_roots: &[String], read_roots: &[String]) -> bool {
    run_permission(params, write_roots, read_roots, Helpers::Reader)
}

/// Whether a request's agent may use one of agy's own tools: yes for a known shell, file or web tool (`READ_TOOLS`,
/// `WRITE_TOOLS`, `OTHER_TOOLS`) that names no path outside the folders it works in and writes nothing agy would load as
/// configuration. A call that names no tool is judged by its kind. `helpers` says which one helper the run may start.
/// It writes only in its task folder (`write_roots`); a call that only reads may also reach the folders its programs and
/// certificates live in (`read_roots`), never writable, as Claude's and Codex's sandboxes have them. agy's sandbox
/// restricts its terminal, so a shell command counts as a look here; its file tools reach as far as the user's files do,
/// the library that holds Scarlet's token among them. A relative path is read from the task folder, the first of the
/// write roots, as agy reads it. Paths are compared where they really are, through links, so a link the shell made in
/// the task folder doesn't lead a file tool out of it, and a file there with a second hard link (which could be one to
/// Scarlet's token) is refused. A path with `..` in it is read both ways a tool may read it, tidied first and as the
/// system walks it (`walked_path`): `d/../data/x` tidies to `data/x`, and opens above wherever a link `d` leads.
/// A link swapped in between this check and the tool running still gets past it.
pub(super) fn run_permission(params: &Value, write_roots: &[String], read_roots: &[String], helpers: Helpers) -> bool {
    if is_scarlet_mcp_permission(params) {
        return true;
    }
    let real = |roots: &[String]| -> Vec<PathBuf> {
        roots.iter().filter(|r| !r.trim().is_empty()).map(|r| resolved(Path::new(r))).map(|r| real_path(&r).unwrap_or(r)).collect()
    };
    let writable = real(write_roots);
    let tc = params.get("toolCall");
    if ["name", "toolName"].iter().any(|key| tc.and_then(|call| call.get(*key)).and_then(Value::as_str) == Some("call_mcp_tool")) {
        return false;
    }
    if leaves_sandbox(params) {
        return false;
    }
    let kind = tc.and_then(|tc| non_empty_str(tc.get("kind")));
    let names: Vec<String> = ["name", "toolName"].iter().filter_map(|key| trimmed_str(tc.and_then(|tc| tc.get(*key)))).map(|n| n.to_lowercase()).collect();
    if names.windows(2).any(|pair| pair[0] != pair[1]) { return false; }
    let (reads_only, writes, paths) = match (names.first().map(String::as_str), tc) {
        (Some(tool), _) if STEERING_TOOLS.contains(&tool) => return true,
        (Some(tool), Some(tc)) if RESOURCE_TOOLS.contains(&tool) => {
            let copies = inputs(tc);
            return !copies.is_empty() && copies.iter().all(|input| input.get("ServerName").and_then(Value::as_str) == Some("scarlet"));
        }
        (Some(tool), Some(tc)) if HELPER_TOOLS.contains(&tool) => {
            let Some(helper) = helpers.helper() else { return false };
            if tool == "invoke_subagent" { return starts_only(helper, tc); }
            if helpers != Helpers::Images { return false; }
            (true, false, image_paths(tc))
        }
        (Some(tool), _) => {
            let (reads, writes) = (READ_TOOLS.contains(&tool), WRITE_TOOLS.contains(&tool));
            if !reads && !writes && !OTHER_TOOLS.contains(&tool) { return false; }
            (!writes && kind.map_or(reads, |kind| READ_KINDS.contains(&kind)), writes, named_paths(params))
        }
        (None, _) => match kind {
            Some(kind) if READ_KINDS.contains(&kind) => (true, false, named_paths(params)),
            Some("edit") => (false, true, named_paths(params)),
            _ => return false,
        },
    };
    let within: Vec<PathBuf> = writable.iter().cloned().chain(if reads_only { real(read_roots) } else { Vec::new() }).collect();
    let inside = |p: &Path, roots: &[PathBuf]| roots.iter().any(|root| p.starts_with(root));
    let task_folder = write_roots.iter().find(|r| !r.trim().is_empty());
    let given: Vec<PathBuf> = write_roots.iter().filter(|r| !r.trim().is_empty()).map(|r| resolved(Path::new(r))).collect();
    let configures = |p: &Path, roots: &[PathBuf]| writes && roots.iter().any(|root| p.strip_prefix(root).is_ok_and(is_config_path));
    paths.iter().all(|path| {
        if path.starts_with('~') { return false; }
        let relative = !Path::new(path).has_root() && !drive(path);
        // The path tidied, and the same path as written, from a root: the task folder for a relative one, the folder
        // Scarlet runs in for one that names none.
        let (p, written) = match (relative, task_folder) {
            (false, _) => (resolved(Path::new(path)), std::env::current_dir().unwrap_or_default().join(path)),
            (true, Some(folder)) => (resolved(&Path::new(folder).join(path)), resolved(Path::new(folder)).join(path)),
            (true, None) => return false,
        };
        if configures(&p, &given) || configures(&p, &writable) { return false; }
        // Both readings have to stay inside: tidied first, as a tool that cleans a path reads it, and as the system walks it.
        [real_path(&p), walked_path(&written)].into_iter().all(|found| {
            let Some(found) = found else { return false };
            if !inside(&found, &within) { return false; }
            if !inside(&found, &writable) { return true; }
            if configures(&found, &writable) { return false; }
            match std::fs::symlink_metadata(&found) {
                Ok(meta) => !(meta.is_file() && has_another_name(&found, &meta)),
                Err(e) => e.kind() == std::io::ErrorKind::NotFound,
            }
        })
    })
}

/// Pick the best ACP permission outcome for allow vs reject.
pub fn permission_outcome(params: &Value, allow: bool) -> Value {
    let options = params.get("options").and_then(Value::as_array);
    let preferred = if allow {
        ["allow_once", "allow_always"]
    } else {
        ["reject_once", "reject_always"]
    };
    if let Some(options) = options {
        for kind in preferred {
            if let Some(id) = options.iter().find_map(|o| {
                (o.get("kind").and_then(Value::as_str) == Some(kind))
                    .then(|| o.get("optionId").and_then(Value::as_str))
                    .flatten()
            }) {
                return json!({ "outcome": "selected", "optionId": id });
            }
        }
    }
    json!({ "outcome": "cancelled" })
}

fn first<'a>(obj: &'a Value, keys: &[&str]) -> Option<&'a Value> {
    keys.iter().find_map(|k| obj.get(*k)).filter(|v| !v.is_null())
}

/// A call through agy's own dispatcher (`call_mcp_tool`), or through `tool_call`, which the MCP server offers a Gemini
/// run for the tools it doesn't list on their own, as the call it makes: the tool it names, with that tool's arguments,
/// so the run's history says what Scarlet did and a question is known for one. A question asked through `tool_call`
/// stays as it is: the server refuses it, so it was never asked.
pub(super) fn through_tool_call(raw_name: String, input: Option<&Value>) -> (String, Option<Value>) {
    let dispatched = input.filter(|sent| sent["ServerName"] == "scarlet").and_then(|sent| {
        Some((format!("scarlet.{}", sent.get("ToolName")?.as_str()?), sent.get("Arguments").filter(|a| a.is_object())?))
    });
    let (raw_name, input) = match dispatched {
        Some((name, arguments)) => (name, Some(arguments)),
        None => (raw_name, input),
    };
    match tool_call_target(&raw_name, input) {
        Some((tool, arguments)) => (format!("scarlet.{tool}"), Some(arguments)),
        None => (raw_name, input.cloned()),
    }
}

pub(super) fn extract_tool_name(update: &Value) -> String {
    non_empty_str(update.get("name"))
        .or_else(|| non_empty_str(update.get("toolName")))
        .or_else(|| non_empty_str(update.get("title")))
        .unwrap_or("tool")
        .to_string()
}

fn is_failed_output(raw_output: Option<&Value>, content: Option<&Value>) -> bool {
    if let Some(out) = raw_output.and_then(Value::as_object) {
        if out.get("isError").and_then(Value::as_bool) == Some(true)
            || out.get("is_error").and_then(Value::as_bool) == Some(true)
            || out.get("error").is_some_and(|v| !v.is_null() && v != &Value::Bool(false) && v != &Value::String(String::new()))
        {
            return true;
        }
    }
    if let Some(c) = content.and_then(Value::as_object) {
        if c.get("isError").and_then(Value::as_bool) == Some(true)
            || c.get("is_error").and_then(Value::as_bool) == Some(true)
        {
            return true;
        }
    }
    false
}

/// A `task_question` call, or an update to one: its words are the question once it has some. Only a call whose `text`
/// has something in it is a question; the words can come with the call or with an update to it.
fn note_question(st: &mut GeminiState, id: &Option<String>, input: Option<&Value>) {
    if let (None, Some(text)) = (&st.question, question_words(input)) {
        st.question = Some(text);
        st.question_id = id.clone();
    }
}

/// A `task_question` call has finished. Posted, the question is the editor's and the turn stops on it. Refused, or
/// with no words, it isn't asked: the model hears why and carries on, and so does the run.
fn settle_question(st: &mut GeminiState, id: &Option<String>, name: &str, update: &Value, events: &mut Vec<RunnerEvent>) {
    let status = update.get("status").and_then(Value::as_str);
    let refused = status != Some("completed") || is_failed_output(update.get("rawOutput"), update.get("content"));
    let asked = st.question.is_some() && st.question_id == *id;
    if st.pending_question_id == *id {
        st.pending_question_id = None;
    }
    let mut data = serde_json::Map::new();
    if let Some(call_id) = id {
        data.insert("toolId".into(), Value::String(call_id.clone()));
    }
    if asked && !refused {
        st.question_posted = true;
        st.should_stop = true;
        data.insert("tool".into(), Value::String(name.to_string()));
        events.push(RunnerEvent::with("question", st.question.clone().unwrap_or_default(), Value::Object(data)));
        return;
    }
    if asked {
        st.question = None;
        st.question_id = None;
    }
    if refused {
        let detail = first(update, &["rawOutput", "content", "error"]);
        events.push(RunnerEvent::with("error", tool_failed_text(name, detail), Value::Object(data)));
    }
}

/// Parse one ACP `session/update` payload (`params.update`).
pub fn parse_gemini_acp_update(update: &Value, st: &mut GeminiState) -> Vec<RunnerEvent> {
    if !update.is_object() {
        return Vec::new();
    }
    let mut events = Vec::new();
    let kind = update.get("sessionUpdate").and_then(Value::as_str).unwrap_or("");

    match kind {
        "agent_message_chunk" => {
            flush_thought(st, &mut events);
            let text = content_text(update.get("content").or_else(|| update.get("text")));
            if text.is_empty() || (st.turn_error.is_some() && text.trim().is_empty()) {
                return events;
            }
            pass_turn_error(st, &mut events);
            if let Some(error) = agy_error(&text) {
                flush_partial(st, &mut events);
                st.turn_error = Some(error);
            } else {
                st.partial.push_str(&text);
                if let Some(rejection) = agy_invalid_argument(&st.partial) {
                    st.partial.clear();
                    st.turn_error = Some(rejection);
                }
            }
        }
        "agent_thought_chunk" => {
            let text = content_text(update.get("content").or_else(|| update.get("text")));
            if text.is_empty() || (st.turn_error.is_some() && text.trim().is_empty()) {
                return events;
            }
            pass_turn_error(st, &mut events);
            st.thought.push_str(&text);
        }
        "tool_call" => {
            pass_turn_error(st, &mut events);
            flush_streams(st, &mut events);
            let (raw_name, input) = through_tool_call(extract_tool_name(update), first(update, &["rawInput", "parameters", "input", "arguments"]));
            let input = input.as_ref();
            let name = pretty_tool_name(&raw_name);
            let id = non_empty_str(update.get("toolCallId"))
                .or_else(|| non_empty_str(update.get("id")))
                .map(String::from);
            if let Some(ref call_id) = id {
                st.tool_names.insert(call_id.clone(), raw_name.clone());
            }
            let status = update.get("status").and_then(Value::as_str);
            if is_question_tool(Some(&raw_name)) {
                st.pending_question_id = id.clone();
                note_question(st, &id, input);
                if matches!(status, Some("completed" | "failed" | "error")) {
                    settle_question(st, &id, &name, update, &mut events);
                }
            } else {
                let text = format!("{name} {}", brief(input)).trim().to_string();
                let mut data = serde_json::Map::new();
                data.insert("tool".into(), Value::String(name));
                if let Some(i) = input {
                    data.insert("input".into(), i.clone());
                }
                if let Some(ref call_id) = id {
                    data.insert("toolId".into(), Value::String(call_id.clone()));
                }
                events.push(RunnerEvent::with("tool", text, Value::Object(data)));
            }
        }
        "tool_call_update" => {
            let id = non_empty_str(update.get("toolCallId"))
                .or_else(|| non_empty_str(update.get("id")))
                .map(String::from);
            let known = id.as_ref().and_then(|cid| st.tool_names.get(cid).cloned());
            let (raw_name, input) = through_tool_call(known.unwrap_or_else(|| extract_tool_name(update)), first(update, &["rawInput", "parameters", "input", "arguments"]));
            let input = input.as_ref();
            // A call sent without its input says which tool it is for only now.
            if let Some(known) = id.as_ref().and_then(|cid| st.tool_names.get_mut(cid)) {
                known.clone_from(&raw_name);
            }
            let name = pretty_tool_name(&raw_name);
            let status = update.get("status").and_then(Value::as_str);
            let is_question = (id.is_some() && st.pending_question_id == id) || is_question_tool(Some(&raw_name));
            if is_question {
                note_question(st, &id, input);
                if matches!(status, Some("completed" | "failed" | "error")) {
                    settle_question(st, &id, &name, update, &mut events);
                }
            } else if matches!(status, Some("failed" | "error")) {
                let detail = first(update, &["rawOutput", "content", "error"]);
                let text = tool_failed_text(&name, detail);
                if let Some(call_id) = id {
                    events.push(RunnerEvent::with("error", text, json!({ "toolId": call_id })));
                } else {
                    events.push(RunnerEvent::new("error", text));
                }
            }
        }
        "plan" => {
            if let Some(entries) = update.get("entries").and_then(Value::as_array) {
                let steps = entries
                    .iter()
                    .filter_map(|entry| {
                        let text = trimmed_str(entry.get("content"))?;
                        let state = match entry.get("status").and_then(Value::as_str) {
                            Some("completed") => "done",
                            Some("in_progress") => "in_progress",
                            _ => "pending",
                        };
                        Some(PlanStep { text, state })
                    })
                    .collect();
                events.extend(record_plan(&mut st.plan, steps, false));
            }
        }
        "usage_update" => {
            let source = update.get("usage").unwrap_or(update);
            if let Some(usage) = gemini_usage(Some(source), st.model.as_deref()) {
                st.turn_usage = Some(usage);
                st.sync_usage();
            }
        }
        _ => {}
    }

    events
}

/// Convert Scarlet's `McpSpec` to an ACP stdio MCP server entry.
pub fn acp_mcp_server(mcp: &McpSpec) -> Value {
    let env: Vec<Value> = mcp
        .env
        .iter()
        .map(|(name, value)| json!({ "name": name, "value": value }))
        .collect();
    json!({
        "name": "scarlet",
        "command": mcp.command,
        "args": mcp.args,
        "env": env,
    })
}

/// agy reads Scarlet's prompt from the session's own system prompt, not a `GEMINI.md`: it cuts a rule file off at
/// 24,000 bytes, and a pass's prompt with the editor's skill runs past that (28.5 KB on 2026-11-19, losing the last
/// three sections of the skill).
///
/// `--gemini-dir` gives agy the run's own folder for its settings, rules, plugins and sessions (`gemini_dir`), so the
/// editor's personal `~/.gemini/GEMINI.md` and plugin rules, written for their own chats with Gemini, don't reach
/// Scarlet's runs, as they don't for Claude Code (`--restricted`) or Codex (its own `CODEX_HOME`). The sign-in stays:
/// agy keeps it in the system keychain, or in a file each run gets a copy of (`copy_sign_in`).
pub fn build_gemini_command(bin: &str, gemini_dir: Option<&Path>) -> RunnerCommand {
    let mut args: Vec<String> = vec!["acp".into(), "--sandbox".into(), "--disable-telemetry".into()];
    if let Some(dir) = gemini_dir {
        args.extend(["--gemini-dir".into(), dir.to_string_lossy().into_owned()]);
    }
    RunnerCommand {
        file: bin.to_string(),
        args,
        stdin: None,
        files: BTreeMap::new(),
    }
}

/// `session/new` and `session/resume` meta that appends Scarlet's prompt to agy's system prompt, which agy's
/// `initialize` offers as `_meta.antigravity.systemPrompt.append`.
pub fn system_prompt_meta(system_prompt: &str) -> Value {
    json!({ "antigravity": { "systemPrompt": { "append": system_prompt } } })
}
