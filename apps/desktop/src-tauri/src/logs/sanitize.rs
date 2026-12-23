//! Privacy-preserving redaction and allowlist filtering for exported support logs.

use std::fmt::Write as _;
use std::sync::LazyLock;

use regex::Regex;

/// Replace the engine token and anything shaped like one, in case a log line ever carried it: a provider's key
/// (`sk-…`, `ghp_…`, Google's `AIza…`), a Google access token (`ya29.…`), a signed token (`eyJ….eyJ….…`) and the value
/// after `Bearer`. A home folder, which is named after its user, reads as `~`.
pub(super) fn redact(text: &str, token: Option<&str>) -> String {
    let mut out = text.to_string();
    if let Some(t) = token.filter(|t| t.len() >= 8) {
        out = out.replace(t, "[redacted]");
    }
    static PATTERN: LazyLock<Regex> = LazyLock::new(|| Regex::new(concat!(
        r"\b(?:(?:sct|sk|sk-ant|ghp|gho)[_-][A-Za-z0-9_\-]{8,}",
        r"|AIza[A-Za-z0-9_\-]{30,}",
        r"|ya29\.[A-Za-z0-9_\-]{8,}(?:\.[A-Za-z0-9_\-]+)*",
        r"|eyJ[A-Za-z0-9_\-]{4,}\.eyJ[A-Za-z0-9_\-]{4,}\.[A-Za-z0-9_\-]*",
        r"|(?i:bearer)\s+[A-Za-z0-9._~+/\-]{16,}=*)",
    )).expect("valid regex"));
    without_home(&PATTERN.replace_all(&out, "[redacted]"), dirs::home_dir().as_deref())
}

/// `text` with `~` for a home folder: this user's, wherever it is, and anyone's where a system keeps them
/// (`/Users/ana`, `/home/ana`, `C:\Users\ana`, also as JSON writes its backslashes).
fn without_home(text: &str, home: Option<&std::path::Path>) -> String {
    let mut out = text.to_string();
    // Whole, so `/Users/ana` leaves `/Users/anabel` to the rule after it. A name with a space in it is only known here.
    let own = home.filter(|h| h.parent().is_some()).and_then(|h| h.to_str()).and_then(|h| {
        let mut forms = vec![regex::escape(h)];
        if h.contains('\\') {
            // As JSON writes it, each backslash doubled, and with forward slashes.
            forms.push(regex::escape(&h.replace('\\', r"\\")));
            forms.push(regex::escape(&h.replace('\\', "/")));
        }
        Regex::new(&format!(r"(?:{})\b", forms.join("|"))).ok()
    });
    if let Some(own) = own {
        out = own.replace_all(&out, "~").into_owned();
    }
    static HOMES: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?:\b(?i:[a-z]:[\\/]+users[\\/]+)|/(?:Users|home)/)[^\\/\s"'`<>|:,;()\[\]{}]+"#).expect("valid regex")
    });
    HOMES.replace_all(&out, "~").into_owned()
}

/// Private values are quoted by the renderer. Tokenize whole fields so a field-looking word inside
/// a label or error message can never be exported as operational metadata.
fn write_fields(out: &mut String, fields: &str) {
    write_selected(out, fields, support_field);
}

fn write_selected(out: &mut String, fields: &str, select: impl Fn(&str, &str) -> Option<String>) {
    let mut start = 0;
    let (mut quoted, mut escaped, mut depth) = (false, false, 0usize);
    for (i, byte) in fields.bytes().chain(*b" ").enumerate() {
        if quoted {
            if escaped { escaped = false; }
            else if byte == b'\\' { escaped = true; }
            else if byte == b'"' { quoted = false; }
        } else {
            match byte {
                b'"' => quoted = true,
                b'[' | b'{' => depth += 1,
                b']' | b'}' => depth = depth.saturating_sub(1),
                b' ' if depth == 0 => {
                    if let Some((key, value)) = fields[start..i].split_once('=') {
                        if let Some(value) = select(key, value) {
                            let _ = write!(out, " {key}={value}");
                        }
                    }
                    start = i + 1;
                }
                _ => {}
            }
        }
    }
}

/// Apply the same rule before writing a diagnostic and when exporting an older log. Select fields
/// by event, including when an older engine or window supplied a quoted, user-defined choice.
pub(crate) fn job_diagnostic(line: &str) -> std::borrow::Cow<'_, str> {
    use std::borrow::Cow::{Borrowed, Owned};
    let body = line.strip_prefix("[engine] ").or_else(|| line.strip_prefix("[ui] ")).unwrap_or(line);
    let Some((tag, detail)) = body.split_once(' ') else { return Borrowed(line) };
    if !matches!(tag, "[action]" | "[request]" | "[task]" | "[host]" | "[hand-off]" | "[listen]" | "[watch]" | "[image]" | "[batch-summary]") {
        return Borrowed(line);
    }
    let prefix = &line[..line.len() - detail.len()];
    let window = matches!(tag, "[action]" | "[request]");
    let mut words = detail.splitn(if window { 4 } else { 2 }, ' ');
    let Some(event) = words.nth(if window { 2 } else { 0 }) else { return Borrowed(line) };
    let fields = words.next().unwrap_or("");
    match (tag, event) {
        ("[action]", "model" | "selection-changed") => {
            let header = line[..line.len() - fields.len()].trim_end();
            Owned(format!("{}selection-changed", header.trim_end_matches(event)))
        }
        ("[request]", "created" | "created-failed" | "retried" | "retried-failed" | "answered" | "answered-failed") |
        ("[task]", "usage" | "compacted" | "created" | "state") |
        ("[host]", "task-failed" | "task-started" | "task-ended" | "auth-invalidated") => {
            let mut out = line[..line.len() - fields.len()].trim_end().to_string();
            write_selected(&mut out, fields, |key, value| match key {
                "task" | "id" | "project" | "thread" | "change" | "host" | "kind" | "state" | "from" | "to" | "retryOf" |
                "chars" | "files" | "at" | "voice" | "status" | "name" | "code" | "exitCode" | "media" | "trigger" |
                "input" | "output" | "cacheRead" | "cacheWrite" | "reasoning" | "tokensBefore" | "tokensAfter" => support_field(key, value),
                _ => None,
            });
            Owned(out)
        }
        ("[task]", id) if id.starts_with("tsk_") => {
            if let Some((head, _)) = fields.split_once(" for ") {
                if head.split_once(": ").is_some_and(|(state, _)| log_state(state)) {
                    return Owned(format!("{prefix}{id} {head}"));
                }
            }
            if fields.starts_with("switched ") && fields.contains(" → ") {
                return Owned(format!("{prefix}{id} switched"));
            }
            Borrowed(line)
        }
        ("[hand-off]" | "[listen]" | "[watch]" | "[image]", id) if id.starts_with("tsk_") && id.ends_with(':') => {
            let task = id.trim_end_matches(':');
            match fields.rsplit_once(" as ") {
                Some((_, child)) if entity_id(child) => Owned(format!("{prefix}{task} started {child}")),
                _ => Owned(format!("{prefix}{task} started")),
            }
        }
        ("[batch-summary]", "direct") => {
            let summary = known_sentence(detail).unwrap_or_else(|| " summary-failed".to_string());
            Owned(format!("{prefix}{}", summary.trim()))
        }
        _ => Borrowed(line),
    }
}

fn numeric(value: &str) -> bool {
    value.len() <= 24 && value.parse::<f64>().is_ok_and(f64::is_finite)
}

fn entity_id(value: &str) -> bool {
    let id = value.split(':').next().unwrap_or("");
    let Some((kind, suffix)) = id.split_once('_') else { return false };
    let generated = matches!(kind, "tsk" | "med" | "prj" | "rnd" | "chg" | "host" | "evt" | "nt" | "att" | "imp" | "thr")
        && suffix.len() == 12 && suffix.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit());
    let dialogue = kind == "chg" && suffix.split_once('_').is_some_and(|(hash, role)| {
        hash.len() == 64 && hash.bytes().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
            && matches!(role, "applied" | "review")
    });
    (generated || dialogue) && (id == value || log_state(value.strip_prefix(id).unwrap_or("").trim_start_matches(':')))
}

fn log_state(value: &str) -> bool {
    matches!(value, "queued" | "claimed" | "running" | "waiting_for_user" | "done" | "failed" | "cancelled" |
        "approved" | "rejected" | "ready" | "ingesting" | "started" | "interrupted" | "revising" | "unknown")
}

fn request_id(value: &str) -> bool {
    value.len() == 36 && value.bytes().enumerate().all(|(i, c)| {
        if matches!(i, 8 | 13 | 18 | 23) { c == b'-' } else { c.is_ascii_hexdigit() }
    })
}

/// Only route vocabulary and narrowly shaped generated IDs cross the support boundary. The query
/// and fragment can hold filenames or credentials. A dynamic or unknown path segment becomes a slot.
fn support_path(value: &str) -> Option<String> {
    let value = value.split(['?', '#']).next()?;
    if !value.starts_with('/') || value.starts_with("//") || value.len() > 512 { return None; }
    let parts = value.split('/').skip(1).filter(|part| !part.is_empty()).map(|part| {
        if entity_id(part) || matches!(part,
            "api" | "p" | "project" | "projects" | "settings" | "storage" | "usage" | "auth" | "me" | "hosts" |
            "register" | "heartbeat" | "claim" | "task" | "tasks" | "prompt" | "events" | "answer" | "question" |
            "complete" | "cancel" | "retry" | "reword" | "hold" | "start-now" | "continue-when-ready" | "repeat-audit" |
            "usage-snapshot" | "media" | "prepare" | "proxy" | "playback-cache" | "playback-caches" | "prepare-playback" |
            "cut-playback-file" | "preview" | "transcribe" | "transcript" | "realign" | "voice-roles" | "waveform" |
            "loudness" | "other-input" | "retakes" | "faces" | "screen-text" | "frame" | "filmstrip" | "renders" | "owners" |
            "file" | "import" | "import-frame" | "otio" | "export.otio" | "handoff" | "exports" | "learn" | "learnings" |
            "versions" | "branches" | "checkout" | "timeline" | "diff" | "changes" | "approve" | "unapprove" | "reject" |
            "reopen" | "revise" | "cut-choices" | "cut-review" | "cut-assessments" | "staged-cuts" | "notes" | "reply" | "voice" |
            "review-cut" | "review-decisions" | "threads" | "disposition" | "edits" | "edit-reviews" | "edit-flags" | "activity" |
            "contact-sheet" | "source-audio" | "sound-picture" | "picture-activity" | "dialogue-scan" | "dialogue-detections" |
            "dialogue-acoustic-words" | "dialogue-cuts" | "dialogue-checkpoints" | "restore" | "trash" | "cleanup" | "under-way" |
            "attachments" | "graphics" | "templates" | "documents" | "read" | "style-guide" | "style-guides" | "sounds" | "builtin" | "assets" | "source" | "active" |
            "batch-summaries" | "kept-edits" | "rejected-edits" | "adjusted-cut" | "adjusted-edit" | "youtube" | "publish" | "uploads" | "import-file" |
            "default" | "preview-clip" | "stop-editing" | "resume-editing" | "status" | "channel" | "speech" | "warm" |
            "decline" | "skills" | "skill" | "skill-edit" | "from-change" | "local-model" | "tool-diagnostic" | "health" | "ws" |
            ":id" | ":projectId" | ":taskId" | ":changeId" | ":mediaId" | ":attachmentId" | ":noteId" | ":version" | ":v" |
            ":renderId" | ":owner" | ":hostId" | ":index" | ":threadId" | ":skillId" | ":templateId" | ":learningId" | ":a" | ":b") {
            part
        } else { ":value" }
    }).collect::<Vec<_>>();
    Some(format!("/{}", parts.join("/")))
}

fn support_field(key: &str, value: &str) -> Option<String> {
    static WORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-zA-Z][a-zA-Z0-9_-]{0,47}$").unwrap());
    static TIME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$").unwrap());
    static VERSION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9._+-]{1,48}$").unwrap());
    static HARDWARE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"^"[A-Za-z0-9 ()@.,+/_#:-]{1,96}"$"#).unwrap());
    static PROFILE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"^"[A-Za-z0-9 :._+-]{1,48}"$"#).unwrap());
    static LIST: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-z0-9_]{1,24}(?:,[a-z0-9_]{1,24}){0,15}$").unwrap());
    let safe = match key {
        "path" | "route" | "to" | "from" => {
            if value.starts_with('/') { return support_path(value); }
            numeric(value) || (key == "route" && value == "unmatched") || (key == "to" && matches!(value, "edit" | "call"))
                // A task's state change (`[task] state from=queued to=claimed`).
                || (matches!(key, "to" | "from") && log_state(value))
        }
        "request" | "import" => request_id(value),
        "trigger" => matches!(value, "auto" | "manual"),
        "media" if numeric(value) => true,
        "input" | "output" | "cacheRead" | "cacheWrite" | "reasoning" | "tokensBefore" | "tokensAfter" => numeric(value),
        "task" | "project" | "media" | "render" | "change" | "host" | "blocker" | "thread" | "question" | "note" | "retryOf" =>
            entity_id(value) || matches!(value, "unknown" | "none"),
        "id" | "el" => entity_id(value) || (value.len() <= 9 && matches!(value.as_bytes().first(), Some(b'v' | b's')) && value[1..].bytes().all(|c| c.is_ascii_digit())),
        "attempt" => numeric(value) || TIME.is_match(value) || value == "unknown",
        "version" | "revision" | "expected" | "actual" => value == "unknown"
            || value.len() >= 7 && value.len() <= 64 && value.bytes().all(|c| c.is_ascii_hexdigit())
            || value.len() <= 20 && value.split('.').count() == 3 && value.split('.').all(|p| !p.is_empty() && p.bytes().all(|c| c.is_ascii_digit())),
        "method" => matches!(value, "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS"),
        "state" => log_state(value) || matches!(value, "idle" | "loading" | "offline"),
        "requested" => log_state(value),
        "name" => matches!(value, "Error" | "AbortError" | "DataError" | "EncodingError" | "EvalError" | "IndexSizeError" |
            "InvalidAccessError" | "InvalidStateError" | "NetworkError" | "NotAllowedError" | "NotFoundError" | "NotReadableError" |
            "NotSupportedError" | "OperationError" | "QuotaExceededError" | "RangeError" | "ReferenceError" | "SecurityError" |
            "SyntaxError" | "TimeoutError" | "TypeError" | "UnknownError" | "ValidationError" | "ScarletApiError" | "unknown" |
            "InvalidShape" | "InvalidEntry" | "invalid-json" | "invalid-entries" | "invalid-record" |
            "scarlet-engine.exe" | "whisper-cli.exe" | "chrome-headless-shell.exe"),
        "reason" => matches!(value,
            "active_run" | "api_key" | "app_server_unavailable" | "auth_unavailable" | "branch_changed" | "cached_preview" |
            "capability" | "connect" | "cut_changed" | "decode_retry" | "earlier_request" | "editor" | "engine_stopped" |
            "higher_priority" | "home_unavailable" | "initialize_failed" | "invalid_reply" | "invalid_status" | "isolation_unavailable" |
            "media-error" | "media_paused" | "media_stopped" | "missing-entry" | "new_call" | "no-picture" | "out-of-range" |
            "project_config" | "project_unavailable" | "question" | "read" | "retry-limit" | "review" | "revision" | "rewording" |
            "shutdown" | "stale" | "thread_policy_mismatch" | "thread_start_failed" | "timeout" | "transcripts" | "unsettled" |
            "viewer_gone" | "worker_gone" | "worker_lost" | "write" | "cli_unavailable" | "request_failed" | "invalid_response" |
            "repeated_cursor" | "timed_out" | "process_failed" | "incomplete_response" |
            // Safe startup crash codes recorded on `[desktop] engine-exit`
            "ERR_DLOPEN_FAILED" | "SQLITE_CORRUPT" | "SQLITE_CANTOPEN" | "SQLITE_IOERR" | "SQLITE_READONLY" | "SQLITE_BUSY" | "SQLITE_FULL" |
            "EADDRINUSE" | "EACCES" | "EPERM" | "ENOSPC" | "ENOMEM" | "ENOENT" | "MODULE_NOT_FOUND" | "ERR_MODULE_NOT_FOUND" |
            "SyntaxError" | "ReferenceError" | "TypeError" |
            // Why a press of send, a recording or an undo did nothing (`[ui] [request]`, `[voice]`, `[action]`).
            "empty" | "slash-only" | "time-only" | "still-sending" | "listening" | "no-model" | "no-question" | "busy" |
            "unsupported" | "send" | "discard" | "cap" | "too-short" | "before-start" | "unmount" | "failed"),
        // A key by its name and modifiers ("Escape", "mod+z", "alt+x"), never a typed character run.
        "key" => value.len() <= 24 && value.split('+').all(|part| WORD.is_match(part)),
        "provider" => matches!(value, "claude" | "codex" | "gemini" | "opencode" | "ollama" | "lmstudio" | "openrouter" | "custom" | "api" | "whispercpp" | "openai"),
        "control" => matches!(value,
            "transcript-word" | "send-request" | "save-queued-request" | "approve-call" | "skip-call" | "revise-call" |
            "toggle-transcript" | "toggle-before" | "undo-edit" | "revise-edit" | "keep-edit" | "mark-done" | "apply-edit" |
            "export" | "reveal-export" | "open-pass-item" | "open-edit" | "button" | "a" | "tab" | "option" | "menuitem" |
            "menuitemradio" | "switch" | "checkbox" | "radio" | "summary" | "input" | "select" | "textarea" | "label" | "video"),
        "cmd" | "operation" | "code" | "stage" | "phase" | "origin" | "event" | "outcome" | "failure" | "fallback" |
        "tool" | "lane" | "work" | "blocker_work" | "kind" | "choice" | "encoder" | "format" | "how" | "dest" | "aim" | "via" | "did" |
        // The computer (`[lifecycle] machine os=win32 arch=x64`), which Whisper build read a dictation (`whisper_build=GPU`) and
        // what background work yielded to (`[media] background_yields why=dictation`).
        "os" | "arch" | "whisper_build" | "why" =>
            WORD.is_match(value) || numeric(value),
        // A system's or a driver's version: digits, letters and the marks between them ("10.0.26100", "6.8.0-45-generic").
        "os_release" | "driver" => VERSION.is_match(value),
        // A processor or graphics chip as its maker names it, quoted ("AMD Ryzen 9 7950X 16-Core Processor"): the
        // engine writes only the characters such names are made of (services/machine.ts), so it holds no path or word of the editor's.
        "cpu_model" | "chip" => HARDWARE.is_match(value),
        // A file's format as FFmpeg names it (`[media] format codec=h264 profile="High 4:2:2" pix_fmt=yuv422p10le`), what a
        // long FFmpeg run made and how (`makes=image2 decode=cuda encode=mjpeg`), whose slow picture it was, and the
        // settings that change drawing, decoding and transcription (`[lifecycle] settings render_engine=ffmpeg hwaccel=auto`).
        "codec" | "pix_fmt" | "audio_codec" | "decoder" | "makes" | "decode" | "encode" | "who" | "render_engine" | "hwaccel" | "transcription" |
        "local_model" | "media_storage" | "check_in" => WORD.is_match(value),
        "profile" => WORD.is_match(value) || PROFILE.is_match(value),
        // FFmpeg's lists: a container's names ("mov,mp4,m4a,3gp,3g2,mj2"), its build's hardware decoders and encoders.
        "container" | "hwaccels" | "hw_encoders" => LIST.is_match(value),
        "ffmpeg_version" => VERSION.is_match(value),
        "range" | "buf" | "between" | "loop" | "ready" | "staged" | "loading" | "approvedCuts" | "skippedCuts" | "clearedCuts" if value.starts_with('[') =>
            value.len() <= 120 && value.bytes().all(|c| c.is_ascii_digit() || b"[].,-".contains(&c)),
        "frames" => numeric(value) || value.split_once('/').is_some_and(|(a, b)| numeric(a) && numeric(b)),
        "clean" | "paused" | "seeking" | "muted" | "playing" | "flagged" | "repeat" | "hidden" | "first" | "have" | "legacy" | "resumed" |
        "voice" | "queuedOnly" | "still" | "warm" | "heard" =>
            matches!(value, "true" | "false") || numeric(value),
        "elapsedMs" | "wait_ms" | "elapsed_ms" | "evidenceMisses" | "ms" | "unlogged" | "count" | "status" | "exitCode" | "signal" | "pid" |
        "changes" | "left" | "cut" | "call" | "edit" | "of" | "at" | "across" | "ahead" | "blocked" | "remaining" | "attempts" |
        "approved" | "skipped" | "cleared" | "startByte" | "endByte" | "readBytes" | "expectedBytes" | "bytes" |
        "width" | "height" | "scale" | "ready" | "net" | "t" | "for" | "after" | "offset" | "duration" | "start" |
        "section" | "sections" | "appending" | "frame" | "files" | "links" | "uploads" | "interruptions" | "replay" | "matched" |
        "raw_os_error" | "waited" | "vol" | "rate" | "adec" | "vdec" | "reset" | "chars" | "marks" | "otherDrafts" | "seconds" |
        "recordings" | "end" |
        // The computer and how busy it was beside something slow, and a dictation's steps (services/machine.ts, transcribe/dictation.ts).
        "cores" | "memory_gb" | "free_gb" | "cpu_busy" | "background" | "yielding" | "decode_ms" | "whisper_ms" | "read_ms" | "check_ms" |
        "gpu" | "busy" | "used_gb" | "total_gb" | "gpu_busy" | "scarlet_busy" |
        // A file's rate and bitrate, the library disk's space, render settings, and a slow picture's wait and decode.
        "fps" | "mbps" | "disk_free_gb" | "disk_total_gb" | "preview_height" | "render_concurrency" | "waited_ms" | "ran_ms" |
        "waiting" | "running" | "port" | "delayMs" | "failedStarts" => numeric(value),
        _ => false,
    };
    safe.then(|| value.to_owned())
}

/// A stack frame such as startupFileAccess and PowerShell's AreAccessRulesProtected
/// both contain the letters EACCES. Only an actual code belongs in the diagnosis.
pub(crate) fn contains_diagnostic(upper: &str, needle: &str) -> bool {
    if needle.contains(' ') { return upper.contains(needle); }
    upper.match_indices(needle).any(|(i, _)| {
        let before = &upper[..i];
        let after = &upper[i + needle.len()..];
        let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
        !before.ends_with(word) && (!after.starts_with(word) || (needle.starts_with("SQLITE_") && after.starts_with('_')))
    })
}

/// Extract a strictly allowlisted error code or failure category from a diagnostic line, never returning
/// paths, filenames, project names, or free-form user text.
pub(crate) fn safe_error_code(detail: &str) -> Option<String> {
    static OS_ERROR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\(os error (\d{1,6})\)").unwrap());
    static EXIT_CODE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"exited with code (-?\d{1,10})\b").unwrap());
    const CODES: &[(&str, &str)] = &[
        ("ERR_DLOPEN_FAILED", "ERR_DLOPEN_FAILED"),
        ("SQLITE_CORRUPT", "SQLITE_CORRUPT"),
        ("SQLITE_CANTOPEN", "SQLITE_CANTOPEN"),
        ("SQLITE_IOERR", "SQLITE_IOERR"),
        ("SQLITE_READONLY", "SQLITE_READONLY"),
        ("SQLITE_BUSY", "SQLITE_BUSY"),
        ("SQLITE_FULL", "SQLITE_FULL"),
        ("EADDRINUSE", "EADDRINUSE"),
        ("ENOSPC", "ENOSPC"),
        ("NO SPACE LEFT", "out-of-disk"),
        ("DISK FULL", "out-of-disk"),
        ("DISK IS FULL", "out-of-disk"),
        ("OUT OF DISK SPACE", "out-of-disk"),
        ("ENOUGH FREE DISK SPACE", "out-of-disk"),
        ("ENOENT", "ENOENT"),
        ("NO SUCH FILE", "ENOENT"),
        ("EACCES", "EACCES"),
        ("EPERM", "EPERM"),
        ("EBUSY", "EBUSY"),
        ("ENOMEM", "ENOMEM"),
        ("OUT OF MEMORY", "ENOMEM"),
        ("ECONNREFUSED", "ECONNREFUSED"),
        ("ECONNRESET", "ECONNRESET"),
        ("ETIMEDOUT", "ETIMEDOUT"),
        ("ENOTFOUND", "ENOTFOUND"),
        ("MODULE_NOT_FOUND", "MODULE_NOT_FOUND"),
        ("ERR_MODULE_NOT_FOUND", "ERR_MODULE_NOT_FOUND"),
        ("JSON_TOO_LARGE", "json_too_large"),
        ("NATIVE MXC IS UNAVAILABLE", "mxc-unavailable"),
        ("FAILED TO PREPARE MXC SANDBOX", "mxc-unavailable"),
        ("FAILED TO PREPARE FS SANDBOX", "fs-sandbox-failed"),
        ("ACCESS IS DENIED", "access-denied"),
        ("SHARING VIOLATION", "sharing-violation"),
        ("OPERATION NOT SUPPORTED", "unsupported"),
        ("ENOTSUP", "unsupported"),
        ("FAILED TO READ AUDIO", "media-unreadable"),
        ("MOOV ATOM NOT FOUND", "media-unreadable"),
        ("INVALID DATA FOUND", "media-unreadable"),
        ("ERROR OPENING INPUT", "media-unreadable"),
        ("NO SUCH FILTER", "missing-filter"),
        ("DEVICE LOST", "device-lost"),
        ("ERROR REINITIALIZING FILTERS", "filter-failed"),
        ("UPDATE ALREADY IN PROGRESS", "update-in-progress"),
        ("UPDATE IS ALREADY IN PROGRESS", "update-in-progress"),
        ("SYNTAXERROR", "SyntaxError"),
        ("REFERENCEERROR", "ReferenceError"),
        ("TYPEERROR", "TypeError"),
        ("RANGEERROR", "RangeError"),
    ];
    let upper = detail.to_ascii_uppercase();
    for (needle, code) in CODES {
        if contains_diagnostic(&upper, needle) {
            return Some((*code).to_string());
        }
    }
    if let Some(cap) = OS_ERROR.captures(detail) {
        return Some(format!("os_error_{}", &cap[1]));
    }
    if let Some(cap) = EXIT_CODE.captures(detail) {
        return Some(format!("exit_{}", &cap[1]));
    }
    None
}

/// A sentence the engine writes in one fixed shape, as the fields a report can carry. Each rule keeps only what its
/// pattern names: a number, a duration, an identifier Scarlet generated, or a name Scarlet itself gives (a model's
/// file, an encoder, a decoder). The sentence's own words, and anything after what the pattern matched, stay behind.
///
/// On 2026-11-29 a report about slow dictation was read from a raw log. Its export would have said nothing of what
/// explained it: every one of these lines came out as its tag alone (the engine's thread blocked, a graphics chip that
/// couldn't decode a frame, which chip each model ran on, how long each render and proxy took).
fn known_sentence(detail: &str) -> Option<String> {
    const TOOK: &str = r"(\d+(?:ms|s|m|h)(?: \d+[sm])?)";
    const MODEL: &str = r"([A-Za-z0-9][A-Za-z0-9._-]{0,79}\.(?:onnx|bin|txt))";
    const MEDIA: &str = r"(med_[a-z0-9]{12})";
    const PROJECT: &str = r"(prj_[a-z0-9]{12})";
    // What a long FFmpeg run made, where it decoded and what it encoded with (`runFields` in packages/render/src/exec.ts).
    const RUN: &str = r"(?:: makes=([A-Za-z0-9_]{1,24}))?(?: decode=([A-Za-z0-9_]{1,24}))?(?: encode=([A-Za-z0-9_]{1,24}))?";
    static RULES: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| [
        (r"^blocked (\d+) ms\b(?:; requests=(\d+) background=(\d+)(?: renders=(\d+))?(?: cpu_busy=(\d+))?(?: free_gb=([\d.]+))?\b)?".to_string(), " blocked ms=$1 requests=$2 background=$3 renders=$4 cpu_busy=$5 free_gb=$6"),
        (format!(r"^{MEDIA}: ([a-z0-9_]{{2,16}}) could not decode this (frame|window)\b"), " decode-fallback media=$1 decoder=$2 of=$3"),
        (r"^[a-z-]{1,24}: ([a-z0-9_]{2,16}) could not decode this (frame|window)\b".to_string(), " decode-fallback decoder=$1 of=$2"),
        (r"^proxy: The accelerated input failed\b".to_string(), " proxy accelerated-input-failed"),
        (format!(r"^proxy encoded with ([a-z0-9_]{{2,24}}) in {TOOK}: ([\d.]+) s, (\d+)p\b"), " proxy-encoded encoder=$1 took=$2 seconds=$3 height=$4"),
        (format!(r"^ffmpeg (finished|cancelled) after {TOOK}{RUN}"), " ffmpeg $1 took=$2 makes=$3 decode=$4 encode=$5"),
        (format!(r"^ffmpeg exited with code (-?\d{{1,10}}|[A-Z]{{3,12}}) after {TOOK}{RUN}"), " ffmpeg exited code=$1 took=$2 makes=$3 decode=$4 encode=$5"),
        (r"^hardware encoder ([a-z0-9_]{2,24}) works for (\d+x\d+)\b".to_string(), " hardware-encoder encoder=$1 size=$2"),
        (format!(r"^preview render of (\d+) sections? assembled in {TOOK}: (\d+) encoded with ([a-z0-9_]{{2,24}}) in (\d+) runs?"), " preview-assembled sections=$1 took=$2 encoded=$3 encoder=$4 runs=$5"),
        (format!(r"^preview render of (\d+) sections? assembled in {TOOK}"), " preview-assembled sections=$1 took=$2"),
        (format!(r"^{MODEL}: (?:the saved copy is damaged, )?downloading (\d+) MB$"), " downloading model=$1 mb=$2"),
        (format!(r"^{MODEL}: downloaded in {TOOK}$"), " downloaded model=$1 took=$2"),
        (format!(r"^{MODEL}: attempt (\d+)/(\d+) failed\b"), " download-retry model=$1 attempt=$2 of=$3"),
        (format!(r"^{MODEL}: download (stopped|failed) after {TOOK}"), " download-$2 model=$1 took=$3"),
        (format!(r"^{MODEL} runs on the (GPU|CPU)(?: \(([a-z0-9]{{1,16}})\))?$"), " model-runs model=$1 on=$2 via=$3"),
        (r"^started the audio helper\b".to_string(), " helper-started"),
        (format!(r"^the audio helper(?: \(pid \d+\))? exited with (?:signal ([A-Z0-9]{{3,12}})|code (\d+)) after {TOOK}"), " helper-exited signal=$1 code=$2 took=$3"),
        (r"^An analysis failed on the GPU runtime and runs again on the CPU\b".to_string(), " cpu-fallback"),
        (format!(r"^([a-z]{{1,24}}\.[a-z_]{{1,24}}) in {PROJECT}$"), " $1 project=$2"),
        (format!(r"^a client follows {PROJECT}$"), " follows project=$1"),
        (format!(r"^file import media={MEDIA} project={PROJECT}: ([\d.]+) MB (copied|cloned|linked)\b.* in {TOOK}$"), " file-import media=$1 project=$2 mb=$3 how=$4 took=$5"),
        (r"^read the recording again for words the transcript tidied away \((\d+) s\)".to_string(), " verbatim-reread seconds=$1"),
        (r"^read (\d+) stretch(?:es)? without words again \((\d+) s\)".to_string(), " quiet-reread stretches=$1 seconds=$2"),
        (r"^put back (\d+) words? the transcript tidied away \((\d+) s\)".to_string(), " words-put-back count=$1 seconds=$2"),
        (r"^took out (\d+) lines? Whisper wrote where nobody spoke\b".to_string(), " silence-lines count=$1"),
        (format!(r"^drew (\d+x\d+) at ([\d.]+) fps: (\d+) frames? in {TOOK}, (\d+) drawn on (\d+) pages?"), " drew size=$1 fps=$2 frames=$3 took=$4 drawn=$5 pages=$6"),
        (format!(r"^chrome-headless-shell was slow to start: {TOOK}"), " browser-slow-start took=$1"),
        (r"^direct [a-z]{2,16} failed: [a-z]{2,16} (\d{3})\b".to_string(), " summary-failed status=$1"),
        (format!(r"^Library schema (\d+) created: (\d+) migrations? in {TOOK}"), " schema-created version=$1 migrations=$2 took=$3"),
    ].map(|(pattern, fields)| (Regex::new(&pattern).expect("valid sentence pattern"), fields)).into());
    let (rule, fields) = RULES.iter().find(|(rule, _)| rule.is_match(detail))?;
    let found = rule.captures(detail)?;
    let mut out = String::new();
    found.expand(fields, &mut out);
    // A part the sentence left out (`via=` for a model on the CPU) leaves its field out too.
    Some(out.split(' ').filter(|field| !field.ends_with('=')).collect::<Vec<_>>().join(" "))
}

/// Sanitize the fixed summary written by `host::catalog::describe_agents`, keeping only known provider IDs,
/// version numbers, sign-in state, auth mode, and model counts. Any segment that does not match that exact
/// shape is dropped so free text or private values can never cross the support boundary.
fn sanitize_assistants_summary(summary: &str) -> Option<String> {
    static ENTRY: LazyLock<Regex> = LazyLock::new(|| Regex::new(concat!(
        r"^(?:claude|codex|gemini|opencode|ollama|lmstudio|openrouter|custom)",
        r"(?: not installed",
        r"|(?: [0-9][A-Za-z0-9._+-]{0,47})? \((?:signed in|signed out|status unknown)(?:, (?:subscription|api_key))?, (?:\d{1,5} models|no model list)\)",
        r")$",
    )).expect("valid assistant summary pattern"));
    let kept: Vec<&str> = summary.split("; ").filter(|part| ENTRY.is_match(part)).collect();
    (!kept.is_empty()).then(|| kept.join("; "))
}

fn write_ui_event(out: &mut String, ui: &regex::Captures<'_>) {
    let (event, mut fields) = (&ui[3], &ui[4]);
    let _ = write!(out, "[ui] [{}] {} {event}", &ui[1], &ui[2]);
    if matches!(event, "stream" | "transport" | "timeline" | "monitor" | "source") {
        let candidate = fields.trim_start();
        let word = candidate.split(' ').next().unwrap_or("");
        if !word.is_empty() && word.len() <= 40 && word.bytes().all(|c| c.is_ascii_lowercase() || c == b'-') {
            let _ = write!(out, " {word}");
            fields = &candidate[word.len()..];
        }
    }
    write_fields(out, fields);
    if matches!(event, "console.warn" | "console.error") {
        if let Some(code) = safe_error_code(fields) { let _ = write!(out, " code={code}"); }
    }
}

/// Export operational fields only. Legacy messages use fixed prefixes, and quoted messages, user
/// text, paths and stack traces stay in the local log.
pub(super) fn support_log(text: &str) -> String {
    static PATTERNS: LazyLock<[Regex; 9]> = LazyLock::new(|| [
        r"^(\[\d{4}-\d\d-\d\d\]\[\d\d:\d\d:\d\d\])\[[\w:.-]+\]\[(TRACE|DEBUG|INFO|WARN|ERROR)\] (.*)$",
        r"^(\d{4}-\d\d-\d\d)T(\d\d:\d\d:\d\d)\.\d{3}Z id=(com\.forwardfuture\.scarlet(?:\.[a-z0-9-]{1,40}){0,3}) pid=(\d{1,10}) (start(?: .*)?|exit|\[request\] .*)$",
        concat!(r"^\[engine\] \[(activity|align|audio|batch-summary|captions|cleanup|db|dialogue|dialogue-scan|edit|engine|error|export|hand-off|http|ingest|inspection|",
            r"learning|lifecycle|listen|graphics|log|mcp|media|model|models|picture-cuts|progress|project|render|renders|review|scarlet-mcp|screen-motion|screen-text|show-area|show-edges|",
            r"skills|speakers|stall|storage|style-guides|task|telemetry|tools|transcribe|transcript|transfer|transitions|trash|voice-note|web-video|whisper|ws|youtube)\] (.*)$"),
        r"^((?:tsk|med|prj|rnd|chg)_[a-z0-9]{12}|chg_[a-f0-9]{64}_(?:applied|review))\b(?: (queued|claimed|running|waiting_for_user|done|failed|cancelled|approved|rejected|ready|ingesting|started|interrupted|revising)\b)?(?: → (running|waiting_for_user|queued|ready|approved|rejected|failed|revising)\b)?(?: after (\d+(?:ms|s|m|h)(?: \d+[sm])?))?",
        r"^(slow request: )?(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) (\S+) → (\d{3}) (?:in|after) (\d+(?:ms|s|m|h)(?: \d+[sm])?)\b(.*)$",
        r"^\[(app|nav|action|api|realtime|playback|window|error|import|review|request|voice|marks|timeline|export)\] (\d\d:\d\d:\d\d\.\d{3} \+\d+ms) ([a-zA-Z0-9_.-]{1,40})\b(.*)$",
        r"^([a-z][a-z0-9_-]{0,47})(?: +|$)(.*)$",
        r"^a client disconnected with code (\d{1,4}) \((\d+) open\)$",
        r"^\[(desktop|host|update|export)\] (.*)$",
    ].map(|pattern| Regex::new(pattern).expect("valid support log pattern")));
    let [record_pattern, copy_pattern, engine_pattern, entity_pattern, http_pattern, ui_pattern, event_pattern, ws_closed, native_pattern] = &*PATTERNS;
    let mut out = String::new();
    for line in text.lines() {
        let Some(record) = record_pattern.captures(line) else {
            if let Some(copy) = copy_pattern.captures(line) {
                let cleaned = job_diagnostic(&copy[5]);
                let body = cleaned.as_ref();
                let ui = ui_pattern.captures(body);
                if ui.is_none() && body.starts_with('[') { continue; }
                let _ = write!(out, "[{}][{}][INFO] [copy] id={} pid={} ", &copy[1], &copy[2], &copy[3], &copy[4]);
                if let Some(ui) = ui {
                    write_ui_event(&mut out, &ui);
                } else if let Some(fields) = body.strip_prefix("start") {
                    out.push_str("start");
                    for field in fields.split(' ').skip(1).take(2) {
                        match field.split_once('=') {
                            Some((key @ "version", value)) => if let Some(value) = support_field(key, value) { let _ = write!(out, " {key}={value}"); },
                            Some(("build", value @ ("release" | "debug" | "demo"))) => { let _ = write!(out, " build={value}"); }
                            _ => {}
                        }
                    }
                } else {
                    out.push_str("exit");
                }
                out.push('\n');
            }
            continue;
        };
        let cleaned = job_diagnostic(&record[3]);
        let message = cleaned.as_ref();
        let _ = write!(out, "{}[{}] ", &record[1], &record[2]);
        if let Some(ui) = message.strip_prefix("[ui] ").and_then(|rest| ui_pattern.captures(rest)) {
            write_ui_event(&mut out, &ui);
        } else if let Some(engine) = engine_pattern.captures(message) {
            let (component, detail) = (&engine[1], &engine[2]);
            let _ = write!(out, "[{component}]");
            if let Some(http) = (component == "http").then(|| http_pattern.captures(detail)).flatten() {
                let _ = write!(out, " {} {} in {}", &http[2], &http[4], &http[5]);
                if http.get(1).is_some() { out.push_str(" slow=true"); }
                let fields = http[6].split(": ").next().unwrap_or("");
                write_fields(&mut out, fields);
                let raw_path = &http[3];
                let has_entity = raw_path.split(['?', '#']).next().is_some_and(|path| path.split('/').any(entity_id));
                if has_entity || !fields.contains(" route=") || fields.contains(" route=unmatched") {
                    if let Some(path) = support_path(raw_path) { let _ = write!(out, " path={path}"); }
                }
            } else if let Some(known) = known_sentence(detail) {
                out.push_str(&known);
            } else if let Some(entity) = entity_pattern.find(detail) {
                let _ = write!(out, " {}", entity.as_str());
                if matches!(component, "render" | "transcribe") && entity.as_str().contains(" failed") {
                    if let Some(code) = safe_error_code(detail) {
                        let _ = write!(out, " code={code}");
                    }
                }
            } else if let Some(event) = event_pattern.captures(detail).filter(|e| e[2].split_whitespace().next().is_some_and(|f| f.contains('='))) {
                let _ = write!(out, " {}", &event[1]);
                write_fields(&mut out, &event[2]);
            } else if component == "ws" {
                if let Some(code) = ws_closed.captures(detail) {
                    let _ = write!(out, " disconnected code={} count={}", &code[1], &code[2]);
                } else if detail.starts_with("refused a connection:") { out.push_str(" refused"); }
                else if detail.starts_with("a client stopped answering") { out.push_str(" heartbeat-timeout"); }
                else if detail.starts_with("a client connected (") { out.push_str(" connected"); }
                else if detail.starts_with("a client’s connection failed:") { out.push_str(" connection-failed"); }
                else if detail.starts_with("dropped a connection:") { out.push_str(" dropped"); }
            } else if component == "transcribe" {
                if let Some((provider, rest)) = detail.split_once(" failed:") {
                    if let Some(provider) = support_field("provider", provider.trim()) {
                        let _ = write!(out, " failed provider={provider}");
                    } else {
                        out.push_str(" failed");
                    }
                    if let Some(code) = safe_error_code(rest) {
                        let _ = write!(out, " code={code}");
                    }
                } else if detail.contains(" failed") {
                    out.push_str(" failed");
                    if let Some(code) = safe_error_code(detail) {
                        let _ = write!(out, " code={code}");
                    }
                }
            } else if component == "whisper" {
                if detail.starts_with("A run failed on the GPU build") { out.push_str(" cpu-fallback"); }
                else if detail.starts_with("That run finished on the CPU build") { out.push_str(" cpu-fallback-finished"); }
                else if detail.starts_with("The Windows CPU worker stopped.") { out.push_str(" cpu-single-thread-retry"); }
            } else if component == "error" {
                if detail.starts_with("engine stopped on an uncaught error:") {
                    out.push_str(" uncaught");
                    if let Some(code) = safe_error_code(detail) { let _ = write!(out, " code={code}"); }
                } else if detail.starts_with("engine stopped on an unhandled rejection:") {
                    out.push_str(" unhandled-rejection");
                    if let Some(code) = safe_error_code(detail) { let _ = write!(out, " code={code}"); }
                } else {
                    let mut parts = detail.split_whitespace();
                    if let (Some(method @ ("GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS")), Some(raw_path)) = (parts.next(), parts.next()) {
                        let _ = write!(out, " {method}");
                        if let Some(path) = support_path(raw_path.trim_end_matches(':')) {
                            let _ = write!(out, " path={path}");
                        }
                    }
                    if let Some(code) = safe_error_code(detail) {
                        let _ = write!(out, " code={code}");
                    }
                }
            }
        } else if let Some(native) = native_pattern.captures(message) {
            let _ = write!(out, "[{}]", &native[1]);
            if let Some(event) = event_pattern.captures(&native[2]) {
                let _ = write!(out, " {}", &event[1]);
                let before = out.len();
                write_fields(&mut out, &event[2]);
                if &native[1] == "export" && &event[1] == "save-failed" && !out[before..].contains(" code=") {
                    if let Some(code) = safe_error_code(&event[2]) {
                        let _ = write!(out, " code={code}");
                    }
                }
            }
        } else if let Some(task) = message.strip_prefix("task ") {
            out.push_str("[host]");
            if let Some(entity) = entity_pattern.find(task) {
                let _ = write!(out, " {}", entity.as_str());
                if let Some(code) = safe_error_code(&task[entity.end()..]) { let _ = write!(out, " code={code}"); }
            }
        } else {
            if let Some(rest) = message.strip_prefix("[engine]") {
                out.push_str("[engine]");
                if let Some(code) = safe_error_code(rest) {
                    let _ = write!(out, " code={code}");
                }
            } else if message.starts_with("panic:") {
                out.push_str("[desktop] panic");
            } else if message.starts_with("[ui] startup failed:") {
                out.push_str("[ui] [app] startup-failed");
            } else if message.starts_with("[ui] uncaught error:") {
                out.push_str("[ui] [error] uncaught");
            } else if message.starts_with("[ui] unhandled rejection:") {
                out.push_str("[ui] [error] unhandled-rejection");
            } else if message.starts_with("preparing the Scarlet workspace:") {
                out.push_str("[desktop] workspace-prepare-failed");
                if let Some(code) = safe_error_code(message) { let _ = write!(out, " code={code}"); }
            } else if message.starts_with("engine exited; restarting") {
                out.push_str("[desktop] engine-restart");
            } else if message.starts_with("release update: installing ") && message.contains(" failed:") {
                out.push_str("[desktop] release-update-install-failed");
                if let Some(code) = safe_error_code(message) { let _ = write!(out, " code={code}"); }
            } else if message.starts_with("release update: installed ") {
                out.push_str("[desktop] release-update-installed");
            } else if let Some(rest) = message.strip_prefix("assistants: ") {
                out.push_str("[host] assistants");
                if let Some(clean) = sanitize_assistants_summary(rest) {
                    let _ = write!(out, " {clean}");
                }
            } else if let Some(rest) = message
                .strip_prefix("model list read on a later try; assistants: ")
                .or_else(|| message.strip_prefix("assistant status read on a later try; assistants: "))
            {
                out.push_str("[host] assistants-retry");
                if let Some(clean) = sanitize_assistants_summary(rest) {
                    let _ = write!(out, " {clean}");
                }
            } else {
                out.push_str("[desktop]");
            }
        }
        out.push('\n');
    }
    out
}

pub(super) fn support_settings(text: &str) -> Option<serde_json::Value> {
    let config: crate::config::AppConfig = serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()?;
    Some(serde_json::json!({
        "timeoutMinutes": config.timeout_minutes, "stallMinutes": config.stall_minutes, "maxParallel": config.max_parallel
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    const RECORD: &str = "[2026-11-05][02:03:04][scarlet_desktop_lib::engine][INFO]";

    #[test]
    fn job_diagnostics_keep_operational_fields_at_both_log_boundaries() {
        let request = r#"[request] 00:00:00.000 +1ms created kind=edit provider=custom choice="hidden chars=77" chars=6 task=none"#;
        let clean = "[request] 00:00:00.000 +1ms created kind=edit chars=6 task=none";
        assert_eq!(job_diagnostic(request), clean);
        let copy = format!("2026-01-01T00:00:00.000Z id={} pid=1 {request}", crate::copies::REGULAR_IDENTIFIER);
        let live = format!("{RECORD} [ui] {request}");
        let bundle = support_log(&format!("{copy}\n{live}\n{RECORD} [host] task-failed task=none provider=custom code=ENOENT exitCode=1"));
        assert_eq!(bundle.matches(clean).count(), 2);
        assert!(bundle.contains("[host] task-failed task=none code=ENOENT exitCode=1"));
        assert!(!bundle.contains("custom") && !bundle.contains("hidden"));
        assert_eq!(job_diagnostic("[task] usage task=none selection=hidden input=12 output=4"), "[task] usage task=none input=12 output=4");
        assert_eq!(job_diagnostic("[task] compacted task=none agent=hidden tokensAfter=56"), "[task] compacted task=none tokensAfter=56");
        assert_eq!(job_diagnostic("[render] progress frames=5"), "[render] progress frames=5");
        for event in ["retried", "retried-failed", "answered", "answered-failed"] {
            let line = format!("[request] 00:00:00.000 +1ms {event} retryOf=none agent=hidden choice=hidden media=2");
            let safe = format!("[request] 00:00:00.000 +1ms {event} retryOf=none media=2");
            assert_eq!(job_diagnostic(&line), safe);
            assert!(support_log(&format!("{RECORD} [ui] {line}")).contains(&safe));
        }
        let action = "[action] 00:00:00.000 +1ms model agent=hidden choice=hidden tier=hidden";
        let safe = "[action] 00:00:00.000 +1ms selection-changed";
        assert_eq!(job_diagnostic(action), safe);
        assert!(support_log(&format!("{RECORD} [ui] {action}")).trim_end().ends_with(safe));
        let compacted = "[task] compacted task=none trigger=auto tokensBefore=30 tokensAfter=9";
        assert_eq!(job_diagnostic(compacted), compacted);
        assert!(support_log(&format!("{RECORD} [engine] {compacted}")).contains(compacted));
    }

    #[test]
    fn legacy_job_sentences_do_not_reveal_selections() {
        let id = format!("tsk_{}", "x".repeat(12));
        for current in ["[listen] ", "[watch] ", "[image] ", "[hand-off] "] {
            let line = format!("{current}{id} started {id}");
            assert_eq!(job_diagnostic(&line), line);
        }
        for (tag, rest, safe) in [
            ("task", " queued: edit for hidden in project", " queued: edit"),
            ("task", " switched hidden → hidden on answer", " switched"),
            ("hand-off", ": hidden to hidden", " started"),
            ("watch", ": hidden watches a clip", " started"),
            ("listen", ": hidden hears a clip", " started"),
            ("image", ": hidden generates a picture", " started"),
        ] {
            let line = format!("[{tag}] {id}{rest}");
            assert_eq!(job_diagnostic(&line), format!("[{tag}] {id}{safe}"));
            assert!(!support_log(&format!("{RECORD} [engine] {line}")).contains("hidden"));
        }
    }

    #[test]
    fn redacts_the_engine_token_and_token_shaped_strings() {
        let text = "ready token=abcdef123456 url ok; other sct_zzzzzzzzzzzz end";
        let out = redact(text, Some("abcdef123456"));
        assert!(!out.contains("abcdef123456"));
        assert!(!out.contains("sct_zzzzzzzzzzzz"));
        assert!(out.contains("url ok"));
        assert_eq!(redact("task tsk_01abcdefghijk failed", None), "task tsk_01abcdefghijk failed");
    }

    /// A report carried a Google key, a sign-in token or a `Bearer` value whole: only keys that start `sk-` and the like were looked for.
    #[test]
    fn redacts_google_keys_sign_in_tokens_and_bearer_values() {
        assert_eq!(redact(concat!("400 from ?key=AIza", "SyD-1234567890abcdefghijklmnopqrstu: rejected"), None), "400 from ?key=[redacted]: rejected");
        assert_eq!(redact("token ya29.a0AfB_byC-1234567890abcdef.ghij expired.", None), "token [redacted] expired.");
        assert_eq!(redact("id_token eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpM_x-y expired", None), "id_token [redacted] expired");
        assert_eq!(redact("Authorization: Bearer abcdefghijklmnop1234 was refused", None), "Authorization: [redacted] was refused");
        assert_eq!(redact("authorization: bearer 0123456789abcdef0123456789abcdef==", None), "authorization: [redacted]");
        // Words that only read like one stay.
        for plain in ["the bearer of bad news", "Bearer authentication failed", "AIza is how a Google key starts", "ya29 and eyJ are prefixes", "an eyJhbGciOiJ header alone"] {
            assert_eq!(redact(plain, None), plain);
        }
    }

    /// A CLI's last words name files in the editor's home folder, which is named after them.
    #[test]
    fn a_home_folder_reads_as_a_tilde() {
        assert_eq!(redact("ENOENT: no such file or directory, open '/Users/ana/.claude/settings.json'", None), "ENOENT: no such file or directory, open '~/.claude/settings.json'");
        assert_eq!(redact("/home/ana/.config/scarlet/agent.json: denied (see /home/ben)", None), "~/.config/scarlet/agent.json: denied (see ~)");
        assert_eq!(redact(r"C:\Users\Ana\AppData\Local\scarlet\agy.exe exited", None), r"~\AppData\Local\scarlet\agy.exe exited");
        assert_eq!(redact("c:/users/ana/Videos and file:///Users/ana/Movies/cut.mp4", None), "~/Videos and file://~/Movies/cut.mp4");
        // As a report's JSON has it, with each backslash doubled.
        assert_eq!(redact(r#"{"exe":"C:\\Users\\Ana\\scarlet.exe"}"#, None), r#"{"exe":"~\\scarlet.exe"}"#);
        // A path outside anyone's home folder stays whole.
        for plain in ["/usr/local/bin/ffmpeg -version", "/api/projects/prj_01abcdefghijk/renders", r"C:\Program Files\Scarlet\scarlet.exe", "/p/prj_demo?thread"] {
            assert_eq!(redact(plain, None), plain);
        }
        // This user's own, wherever it is and with a space in its name; a folder that only starts like it is another's.
        let own = |home: &str, text: &str| without_home(text, Some(std::path::Path::new(home)));
        assert_eq!(own("/Volumes/Work/ana maria", "open '/Volumes/Work/ana maria/Movies/cut.mp4'"), "open '~/Movies/cut.mp4'");
        assert_eq!(own("/Users/ana maria", "open /Users/ana maria/Movies/cut.mp4"), "open ~/Movies/cut.mp4");
        assert_eq!(own(r"C:\Users\Ana Maria", r"C:\Users\Ana Maria\Videos\cut.mp4 is open"), r"~\Videos\cut.mp4 is open");
        assert_eq!(own(r"C:\Users\Ana Maria", r#"{"exe":"C:\\Users\\Ana Maria\\scarlet.exe"}"#), r#"{"exe":"~\\scarlet.exe"}"#);
        assert_eq!(own(r"C:\Users\Ana Maria", "c:/users/x and C:/Users/Ana Maria/Videos"), "~ and ~/Videos");
        assert_eq!(own("/home/ana", "/home/anabel/notes and /home/ana"), "~/notes and ~");
        // A home that is the whole disk, or none, changes nothing else.
        assert_eq!(own("/", "/usr/local/bin/ffmpeg"), "/usr/local/bin/ffmpeg");
        assert_eq!(without_home("/usr/local/bin/ffmpeg", None), "/usr/local/bin/ffmpeg");
    }

    #[test]
    fn exports_the_computer_and_how_busy_it_was_beside_something_slow() {
        let request = "992e35e1-058b-4c25-9996-172afb4916e9";
        let raw = [
            r#"[engine] [lifecycle] machine os=win32 os_release=10.0.26100 arch=x64 cpu_model="AMD Ryzen 9 7950X 16-Core Processor" cores=32 memory_gb=63.9"#.to_string(),
            r#"[engine] [lifecycle] graphics_chip chip="NVIDIA GeForce RTX 4070 (UHD)" driver=32.0.15.6094"#.to_string(),
            "[engine] [transcribe] dictation outcome=read provider=whispercpp seconds=7.4 chars=23 ms=47900 decode_ms=310 whisper_ms=47100 whisper_build=GPU check_ms=420 cpu_busy=97 free_gb=1.2 background=9".to_string(),
            "[engine] [transcribe] dictation_graphics gpu=0 busy=98 used_gb=7.6 total_gb=8.0".to_string(),
            "[engine] [media] background_yields why=dictation count=9 of=9".to_string(),
            "[engine] [media] background_resumes why=dictation ms=48211".to_string(),
            "[engine] [lifecycle] computer_load phase=high cpu_busy=99 gpu_busy=12 scarlet_busy=62 background=3".to_string(),
            format!("[engine] [http] slow request: POST /api/speech → 200 after 47s request={request} route=/api/speech cpu_busy=97 free_gb=1.2 background=9 yielding=9"),
            format!("[engine] [http] slow_graphics request={request} gpu=0 busy=98 used_gb=7.6 total_gb=8.0"),
            r#"[engine] [lifecycle] machine os=win32 cores=32 memory_gb=63.9 disk_free_gb=112.4 disk_total_gb=931.5"#.to_string(),
            "[engine] [lifecycle] media_tools ffmpeg_version=9.0.2 hwaccels=cuda,dxva2,qsv,d3d11va,d3d12va hw_encoders=h264_nvenc,hevc_nvenc".to_string(),
            "[engine] [lifecycle] settings render_engine=ffmpeg hwaccel=auto preview_height=540 render_concurrency=2 transcription=whispercpp local_model=whispercpp media_storage=auto check_in=balanced".to_string(),
            r#"[engine] [media] format media=med_oqrho8fwno8m project=prj_xse83hm0pl2a codec=h264 profile="High 4:2:2" pix_fmt=yuv422p10le width=3840 height=2160 fps=23.976 mbps=100.1 seconds=1063.2 audio_codec=pcm_s24le container=mov,mp4,m4a,3gp,3g2,mj2"#.to_string(),
            r#"[engine] [media] gpu_decode_off decoder=cuda why=failed codec=h264 profile="High 4:2:2" pix_fmt=yuv422p10le width=3840 height=2160 error="Impossible to convert C:\Users\ana\clip.mp4""#.to_string(),
            "[engine] [media] picture_slow who=editor waited_ms=98000 ran_ms=12500 waiting=8 running=4 (1m 38s in line, 12s decoding) (and 3 more like it)".to_string(),
            // A name that isn't a part's stays behind, with whatever it was trying to carry.
            r#"[engine] [lifecycle] machine os=win32 cpu_model="C:\Users\ana\model" cores=8"#.to_string(),
            r#"[engine] [media] format media=med_oqrho8fwno8m profile="ana's "clip"" codec=../ana container=C:\ana"#.to_string(),
            r#"[engine] [lifecycle] graphics_chip driver=../../secret chip="it said hello; rm -rf""#.to_string(),
        ].map(|line| format!("{RECORD} {line}\n")).concat();
        let safe = support_log(&raw);
        for expected in [
            r#"[lifecycle] machine os=win32 os_release=10.0.26100 arch=x64 cpu_model="AMD Ryzen 9 7950X 16-Core Processor" cores=32 memory_gb=63.9"#,
            r#"[lifecycle] graphics_chip chip="NVIDIA GeForce RTX 4070 (UHD)" driver=32.0.15.6094"#,
            "[transcribe] dictation outcome=read provider=whispercpp seconds=7.4 chars=23 ms=47900 decode_ms=310 whisper_ms=47100 whisper_build=GPU check_ms=420 cpu_busy=97 free_gb=1.2 background=9",
            "[transcribe] dictation_graphics gpu=0 busy=98 used_gb=7.6 total_gb=8.0",
            "[media] background_yields why=dictation count=9 of=9",
            "[media] background_resumes why=dictation ms=48211",
            "[lifecycle] computer_load phase=high cpu_busy=99 gpu_busy=12 scarlet_busy=62 background=3",
            "route=/api/speech cpu_busy=97 free_gb=1.2 background=9 yielding=9",
            "[http] slow_graphics request=992e35e1-058b-4c25-9996-172afb4916e9 gpu=0 busy=98 used_gb=7.6 total_gb=8.0",
            "[lifecycle] machine os=win32 cores=8\n",
            "[lifecycle] machine os=win32 cores=32 memory_gb=63.9 disk_free_gb=112.4 disk_total_gb=931.5",
            "[lifecycle] media_tools ffmpeg_version=9.0.2 hwaccels=cuda,dxva2,qsv,d3d11va,d3d12va hw_encoders=h264_nvenc,hevc_nvenc",
            "[lifecycle] settings render_engine=ffmpeg hwaccel=auto preview_height=540 render_concurrency=2 transcription=whispercpp local_model=whispercpp media_storage=auto check_in=balanced",
            r#"[media] format media=med_oqrho8fwno8m project=prj_xse83hm0pl2a codec=h264 profile="High 4:2:2" pix_fmt=yuv422p10le width=3840 height=2160 fps=23.976 mbps=100.1 seconds=1063.2 audio_codec=pcm_s24le container=mov,mp4,m4a,3gp,3g2,mj2"#,
            r#"[media] gpu_decode_off decoder=cuda why=failed codec=h264 profile="High 4:2:2" pix_fmt=yuv422p10le width=3840 height=2160"#,
            "[media] picture_slow who=editor waited_ms=98000 ran_ms=12500 waiting=8 running=4\n",
            "[media] format media=med_oqrho8fwno8m\n",
        ] {
            assert!(safe.contains(expected), "missing {expected}\n{safe}");
        }
        for private in ["ana", "hello", "secret", "Impossible", "error=", "in line"] {
            assert!(!safe.contains(private), "{private} was exported\n{safe}");
        }
    }

    #[test]
    fn exports_the_engines_fixed_sentences_as_fields_and_leaves_their_free_text() {
        let raw = [
            "[engine] [stall] blocked 251 ms; in flight: POST /api/projects/:id/contact-sheet, GET /api/x",
            "[engine] [stall] blocked 411 ms; requests=2 background=1; in flight: GET /api/private-file?token=secret",
            "[engine] [stall] blocked 620 ms; requests=3 background=2 renders=4 cpu_busy=97 free_gb=1.8; in flight: GET /api/private-file?token=secret",
            "[engine] [media] frame: cuda could not decode this frame (Impossible to convert between the formats supported by the filter 'graph -1 input from stream 0:0')",
            "[engine] [picture-cuts] med_123456789abc: cuda could not decode this window (Impossible to convert C:\\Users\\ana\\clip.mp4)",
            "[engine] [media] proxy: The accelerated input failed (private reason); it is decoded in software",
            "[engine] [media] proxy encoded with h264_nvenc in 6m 57s: 578.1 s, 540p, 1 fallbacks",
            "[engine] [render] ffmpeg finished after 1m 15s",
            "[engine] [render] ffmpeg finished after 1m 20s: makes=image2 decode=cuda encode=mjpeg",
            "[engine] [render] ffmpeg exited with code 234 after 1m 2s: makes=mp4 decode=cpu encode=h264_nvenc",
            "[engine] [render] hardware encoder h264_nvenc works for 1280x720 preview",
            "[engine] [render] preview render of 26 sections assembled in 17s: 19 encoded with h264_nvenc in 6 runs, 7 reused from the cache, sound mixed separately",
            "[engine] [model] ggml-large-v3-turbo-q5_0.bin: downloading 574 MB",
            "[engine] [model] ggml-large-v3-turbo-q5_0.bin: downloaded in 6s",
            "[engine] [model] uhm-1b7dc1ef.onnx: download failed after 2s: getaddrinfo ENOTFOUND private.example",
            "[engine] [audio] wav2vec2-base-960h-e4661427.onnx runs on the GPU (dml)",
            "[engine] [audio] uhm-1b7dc1ef.onnx runs on the CPU",
            "[engine] [audio] the audio helper (pid 33276) exited with signal SIGTERM after 1m 4s, stopped after half a minute idle",
            "[engine] [speakers] An analysis failed on the GPU runtime and runs again on the CPU: C:\\Users\\ana\\engine.exe exited with code 4294967295",
            "[engine] [activity] media.added in prj_123456789abc",
            "[engine] [ws] a client follows prj_123456789abc",
            "[engine] [ingest] file import media=med_123456789abc project=prj_123456789abc: 1216.7 MB copied in steps (the disk can't clone it) in 7s",
            "[engine] [transcribe] read the recording again for words the transcript tidied away (1015 s): none (med_123456789abc)",
            "[engine] [transcribe] took out 2 lines Whisper wrote where nobody spoke: “I gotta move this back” at 296.5 s (med_123456789abc)",
            "[engine] [transcribe] put back 2 words the transcript tidied away (828 s): “Um,” at 4.9 s",
            // A sentence no rule names keeps only its tag.
            "[engine] [graphics] drew 1920x1186 at 23.976 fps: 43 frames in 4s, 43 drawn on 4 pages",
            "[engine] [batch-summary] direct gemini failed: gemini 404: { \"error\": { \"message\": \"private\" } }",
            // An id that leads a sentence no rule names is still kept, as before.
            "[engine] [transcribe] med_123456789abc done in 44s: 38 segments",
            "[engine] [youtube] couldn't read the page at private.example",
        ].map(|line| format!("{RECORD} {line}\n")).concat();
        let safe = support_log(&raw);
        let kept: Vec<&str> = safe.lines().map(|line| line.split_once("[INFO] ").unwrap().1).collect();
        assert_eq!(kept, [
            "[stall] blocked ms=251",
            "[stall] blocked ms=411 requests=2 background=1",
            "[stall] blocked ms=620 requests=3 background=2 renders=4 cpu_busy=97 free_gb=1.8",
            "[media] decode-fallback decoder=cuda of=frame",
            "[picture-cuts] decode-fallback media=med_123456789abc decoder=cuda of=window",
            "[media] proxy accelerated-input-failed",
            "[media] proxy-encoded encoder=h264_nvenc took=6m 57s seconds=578.1 height=540",
            "[render] ffmpeg finished took=1m 15s",
            "[render] ffmpeg finished took=1m 20s makes=image2 decode=cuda encode=mjpeg",
            "[render] ffmpeg exited code=234 took=1m 2s makes=mp4 decode=cpu encode=h264_nvenc",
            "[render] hardware-encoder encoder=h264_nvenc size=1280x720",
            "[render] preview-assembled sections=26 took=17s encoded=19 encoder=h264_nvenc runs=6",
            "[model] downloading model=ggml-large-v3-turbo-q5_0.bin mb=574",
            "[model] downloaded model=ggml-large-v3-turbo-q5_0.bin took=6s",
            "[model] download-failed model=uhm-1b7dc1ef.onnx took=2s",
            "[audio] model-runs model=wav2vec2-base-960h-e4661427.onnx on=GPU via=dml",
            "[audio] model-runs model=uhm-1b7dc1ef.onnx on=CPU",
            "[audio] helper-exited signal=SIGTERM took=1m 4s",
            "[speakers] cpu-fallback",
            "[activity] media.added project=prj_123456789abc",
            "[ws] follows project=prj_123456789abc",
            "[ingest] file-import media=med_123456789abc project=prj_123456789abc mb=1216.7 how=copied took=7s",
            "[transcribe] verbatim-reread seconds=1015",
            "[transcribe] silence-lines count=2",
            "[transcribe] words-put-back count=2 seconds=828",
            "[graphics] drew size=1920x1186 fps=23.976 frames=43 took=4s drawn=43 pages=4",
            "[batch-summary] summary-failed status=404",
            "[transcribe] med_123456789abc done",
            "[youtube]",
        ]);
        for private in ["ana", "Impossible", "private", "gotta", "Um", "contact-sheet"] {
            assert!(!safe.contains(private), "{private} was exported\n{safe}");
        }
    }

    /// Not a check: prints what the export keeps of a real log, to find lines it empties. `SCARLET_AUDIT_LOG=<file>`.
    #[test]
    #[ignore]
    fn audit_what_the_export_keeps_of_a_log() {
        let Ok(path) = std::env::var("SCARLET_AUDIT_LOG") else { return };
        let raw = std::fs::read_to_string(path).unwrap();
        let mut seen: std::collections::BTreeMap<String, (usize, usize, Vec<String>)> = Default::default();
        for line in raw.lines() {
            let safe = support_log(&format!("{line}\n"));
            // `[date][time][LEVEL] [component] rest`
            let Some((_, body)) = safe.trim_end().split_once("] ") else { continue };
            let rest = body.trim();
            let end = if rest.starts_with("[ui] [") { rest[5..].find(']').map(|i| i + 6) } else { rest.find(']').map(|i| i + 1) };
            let Some(end) = end else { continue };
            let (tag, kept) = rest.split_at(end);
            let entry = seen.entry(tag.to_string()).or_default();
            entry.0 += 1;
            if kept.trim().is_empty() {
                entry.1 += 1;
                entry.2.push(line.split_once("] ").map_or(line, |(_, rest)| rest).chars().take(190).collect());
            }
        }
        for (tag, (total, empty, examples)) in &seen {
            if *empty == 0 { continue; }
            println!("== {tag}: {empty} of {total} lines exported with nothing");
            let mut shapes: std::collections::BTreeMap<String, (usize, String)> = Default::default();
            for example in examples {
                let words: Vec<&str> = example.split_whitespace().skip(2).take(3).collect();
                shapes.entry(words.join(" ")).or_insert((0, example.clone())).0 += 1;
            }
            let mut ranked: Vec<_> = shapes.into_values().collect();
            ranked.sort_by_key(|(count, _)| std::cmp::Reverse(*count));
            for (count, example) in ranked.into_iter().take(14) { println!("   {count:>4}x {example}"); }
        }
    }

    #[test]
    fn exports_the_correlated_outcome_without_labels_credentials_or_file_paths() {
        let request = "992e35e1-058b-4c25-9996-172afb4916e9";
        let task = "tsk_123456789abc";
        let raw = [
            "[ui] [playback] 02:03:04.321 +8ms stream load id=s1 section=2 range=[30,45]".to_string(),
            "[ui] [playback] 02:03:04.421 +100ms stream append id=s1 section=2 bytes=1920".to_string(),
            r#"[ui] [playback] 02:03:04.521 +100ms stream failed id=s1 error="rain on the set \" phase=private cue" paused=true"#.to_string(),
            r#"[ui] [action] 02:03:04.532 +3ms click on="Someone's words control=hidden" control=approve-call"#.to_string(),
            format!("[engine] [http] slow request: POST /api/projects/secret-folder/renders?token=secret → 504 after 31s request={request} route=/api/projects/:id/renders code=bad_range: bad_range: the user's private text"),
            format!("[engine] [transfer] file-read request={request} route=/api/renders/:renderId/file outcome=failed expectedBytes=400 readBytes=240 code=EIO"),
            format!("[engine] [mcp] tool-finished task={task} attempt=2026-11-05T02:03:04.532Z tool=transcript_search outcome=degraded elapsedMs=450 evidenceMisses=1"),
            "[engine] [audio] waiting work=transcript media=med_123456789abc lane=audio wait_ms=1000".to_string(),
            "[engine] [ws] a client disconnected with code 1006 (0 open)".into(),
            r#"[ui] [request] 02:03:04.600 +5ms send-failed how=typed dest=new-edit chars=36 aim=whole project=prj_123456789abc name=TypeError error="Couldn't reach the private engine""#.to_string(),
            "[ui] [request] 02:03:04.700 +5ms send-ignored reason=time-only how=typed chars=4".into(),
            "panic: user content".into(),
            "[ui] startup failed: private text".into(),
        ].map(|line| format!("{RECORD} {line}\n")).concat();
        let safe = support_log(&raw);
        for expected in [
            "stream load id=s1 section=2 range=[30,45]", "stream append id=s1 section=2 bytes=1920", "stream failed id=s1 paused=true",
            "click control=approve-call", "POST 504 in 31s slow=true request=", "route=/api/projects/:id/renders code=bad_range",
            "route=/api/renders/:renderId/file outcome=failed expectedBytes=400 readBytes=240 code=EIO",
            "tool=transcript_search outcome=degraded elapsedMs=450 evidenceMisses=1", "[audio] waiting work=transcript", "[ws] disconnected code=1006 count=0",
            "[desktop] panic", "[ui] [app] startup-failed",
            "[ui] [request] 02:03:04.600 +5ms send-failed how=typed dest=new-edit chars=36 aim=whole project=prj_123456789abc name=TypeError",
            "send-ignored reason=time-only how=typed chars=4",
        ] {
            assert!(safe.contains(expected), "missing {expected:?} in {safe}");
        }
        assert_eq!(safe.matches(request).count(), 2);
        for private in ["rain", "hidden", "private", "secret", "user content", "Someone's words"] {
            assert!(!safe.contains(private), "unexpected {private:?} in {safe}");
        }
        assert_eq!(
            support_log(&format!("{RECORD} [ui] [request] 02:03:04.700 +5ms send how=typed build=release\n")),
            "[2026-11-05][02:03:04][INFO] [ui] [request] 02:03:04.700 +5ms send how=typed\n"
        );
    }

    #[test]
    fn exports_only_recognized_diagnostic_settings_from_older_desktop_configs() {
        let old = r#"{"teamToken":"opaque fixture credential","serverUrl":"private address","hostIds":{"private address":"private host"},"maxParallel":3,"stallMinutes":10,"nested":{"key":"secret"}}"#;
        let settings = support_settings(old).unwrap();
        assert_eq!(settings, serde_json::json!({"timeoutMinutes": null, "stallMinutes": 10, "maxParallel": 3}));
        assert!(support_settings("invalid configuration").is_none());
    }

    #[test]
    fn preserves_diagnostic_codes_and_newer_routes_without_leaking_user_paths() {
        let raw = [
            "[engine] [http] GET /api/style-guides → 404 in 2ms route=unmatched",
            "[engine] [lifecycle] startup-access stage=library operation=open code=EACCES delayMs=50",
            "[engine] [lifecycle] startup-access stage=session operation=privacy code=80",
            "[desktop] workspace-prepare-failed stage=workspace code=5",
            "[engine] [render] rnd_123456789abc failed: ffmpeg exited with code 1: No space left on device at C:\\Users\\ana\\export.mp4",
            "[engine] [render] rnd_123456789abc failed: ffmpeg exited with code 234: C:\\Users\\ana\\clip.mp4: Invalid data found when processing input",
            "[engine] [error] POST /api/projects/prj_123456789abc/rejected-edits: SqliteError: SQLITE_BUSY: database is locked",
            "[engine] [error] out of disk space for an unhandled rejection: Error: database or disk is full",
            "[engine] Error: ERR_DLOPEN_FAILED C:\\Users\\ana\\better_sqlite3.node",
            "[engine]     at Object.<anonymous> (C:\\Users\\ana\\secret\\cli.js:12:3)",
            "preparing the Scarlet workspace: could not restrict workspace permissions: 拒绝访问。 (os error 5)",
            "[desktop] engine-version-mismatch pid=42 expected=0.1.700 actual=0.1.576",
            "[desktop] workspace-owner-denied code=5 fallback=dacl_only",
            "[desktop] engine-exit pid=42 stage=startup outcome=early_exit exitCode=1 reason=ERR_DLOPEN_FAILED",
            "task tsk_123456789abc: post event failed: private details (json_too_large 413)",
            "task tsk_abcdefghijkl: codex exited with code 27: private prompt",
            "[host] task-failed task=none provider=custom code=fs-sandbox-failed exitCode=1",
            r#"[ui] [error] 02:03:04.532 +3ms console.warn detail="TypeError: private filename""#,
            "[host] codex-mxc-unavailable task=tsk_123456789abc fallback=no_shell_unelevated",
        ].map(|line| format!("{RECORD} {line}\n")).concat();
        let safe = support_log(&raw);
        for expected in [
            "[http] GET 404 in 2ms route=unmatched path=/api/style-guides",
            "[lifecycle] startup-access stage=library operation=open code=EACCES delayMs=50",
            "[lifecycle] startup-access stage=session operation=privacy code=80",
            "[desktop] workspace-prepare-failed stage=workspace code=5",
            "[render] rnd_123456789abc failed code=out-of-disk",
            "[render] rnd_123456789abc failed code=media-unreadable",
            "[error] POST path=/api/projects/prj_123456789abc/rejected-edits code=SQLITE_BUSY",
            "[error] code=out-of-disk",
            "[engine] code=ERR_DLOPEN_FAILED",
            "[INFO] [engine]\n",
            "[desktop] workspace-prepare-failed code=os_error_5",
            "[desktop] engine-version-mismatch pid=42 expected=0.1.700 actual=0.1.576",
            "[desktop] workspace-owner-denied code=5 fallback=dacl_only",
            "[desktop] engine-exit pid=42 stage=startup outcome=early_exit exitCode=1 reason=ERR_DLOPEN_FAILED",
            "[host] tsk_123456789abc code=json_too_large",
            "[host] tsk_abcdefghijkl code=exit_27",
            "[host] task-failed task=none code=fs-sandbox-failed exitCode=1",
            "console.warn code=TypeError",
            "[host] codex-mxc-unavailable task=tsk_123456789abc fallback=no_shell_unelevated",
        ] {
            assert!(safe.contains(expected), "missing {expected:?} in:\n{safe}");
        }
        for private in ["private", "ana", "export.mp4", "clip.mp4", "secret", "拒绝访问", "better_sqlite3"] {
            assert!(!safe.contains(private), "leaked {private:?} in:\n{safe}");
        }
    }

    #[test]
    fn says_a_disk_was_full_in_the_engines_words_as_in_the_systems() {
        for line in [
            "out of disk space for an uncaught error: Error: The picture could not be written",
            "HttpError: There isn’t enough free disk space to finish this.",
            "SqliteError: database or disk is full",
            "write failed: No space left on device",
        ] {
            assert_eq!(safe_error_code(line).as_deref(), Some("out-of-disk"), "{line}");
        }
    }

    #[test]
    fn preserves_assistant_summaries_and_cli_updates_without_leaking_paths_or_tokens() {
        let raw = [
            "assistants: claude 2.1.330 (signed in, subscription, 4 models); codex 0.160.0-alpha.1 (signed in, subscription, 10 models); gemini (signed out, no model list); ollama not installed; custom (signed in, 2 models)",
            "assistants: gemini 1.5.26 (status unknown, no model list)",
            "model list read on a later try; assistants: codex 0.172.0 (signed in, api_key, 13 models); bogus /Users/ana/secret (signed in, 1 models); codex sk-secret1234567890 (signed in, 2 models)",
            "assistant status read on a later try; assistants: gemini 1.5.26 (signed out, no model list)",
            "[update] cli-start provider=codex via=standalone",
            "[update] cli-finished provider=codex via=standalone",
            "[update] cli-failed provider=codex via=standalone exitCode=1 binary=/Users/ana/.codex/codex",
            "[update] cli-failed provider=gemini via=self exitCode=1 code=update-in-progress",
            "gemini update stderr: Error: update already in progress at /Users/ana/secret",
            "updating codex at /Users/ana/.local/bin/codex (Standalone { codex_home: \"/Users/ana/.codex\" })",
        ].map(|line| format!("{RECORD} {line}\n")).concat();
        let safe = support_log(&raw);
        let kept: Vec<&str> = safe.lines().map(|line| line.split_once("[INFO] ").unwrap().1).collect();
        assert_eq!(kept, [
            "[host] assistants claude 2.1.330 (signed in, subscription, 4 models); codex 0.160.0-alpha.1 (signed in, subscription, 10 models); gemini (signed out, no model list); ollama not installed; custom (signed in, 2 models)",
            "[host] assistants gemini 1.5.26 (status unknown, no model list)",
            "[host] assistants-retry codex 0.172.0 (signed in, api_key, 13 models)",
            "[host] assistants-retry gemini 1.5.26 (signed out, no model list)",
            "[update] cli-start provider=codex via=standalone",
            "[update] cli-finished provider=codex via=standalone",
            "[update] cli-failed provider=codex via=standalone exitCode=1",
            "[update] cli-failed provider=gemini via=self exitCode=1 code=update-in-progress",
            "[desktop]",
            "[desktop]",
        ]);
        for private in ["ana", "bogus", "sk-secret", "binary=", "/Users"] {
            assert!(!safe.contains(private), "leaked {private:?} in:\n{safe}");
        }
    }

    #[test]
    fn preserves_safe_codes_for_export_save_transcription_ffmpeg_and_opencode() {
        let raw = [
            r#"[export] save-failed request=11111111-1111-4111-8111-111111111111 reason="Operation not supported (os error 45) on /Users/ana/secret.mp4""#,
            r#"[export] save-failed request=22222222-2222-4222-8222-222222222222 code=os_error_5 reason="Access is denied. (os error 5)""#,
            "[engine] [transcribe] whispercpp failed: /Users/ana/whisper-cli exited with code 3: error: failed to read audio data as wav",
            "[engine] [transcribe] med_123456789abc failed after 1s: /Users/ana/clip.mov exited with code 3",
            "[engine] [whisper] The Windows CPU worker stopped. Trying this audio with one thread.",
            "[desktop] ffmpeg-install stage=extract code=exit_1",
            "assistants: opencode 2.5.1 (signed in, 4 models); claude 2.1.330 (signed in, subscription, 4 models)",
        ].map(|line| format!("{RECORD} {line}\n")).concat();
        let safe = support_log(&raw);
        for expected in [
            "[export] save-failed request=11111111-1111-4111-8111-111111111111 code=unsupported",
            "[export] save-failed request=22222222-2222-4222-8222-222222222222 code=os_error_5",
            "[transcribe] failed provider=whispercpp code=media-unreadable",
            "[transcribe] med_123456789abc failed after 1s code=exit_3",
            "[whisper] cpu-single-thread-retry",
            "[desktop] ffmpeg-install stage=extract code=exit_1",
            "[host] assistants opencode 2.5.1 (signed in, 4 models); claude 2.1.330 (signed in, subscription, 4 models)",
        ] {
            assert!(safe.contains(expected), "missing {expected:?} in:\n{safe}");
        }
        assert!(!safe.contains("code=os_error_5 code="));
        for private in ["ana", "secret.mp4", "clip.mov", "whisper-cli"] {
            assert!(!safe.contains(private), "leaked {private:?} in:\n{safe}");
        }
    }
}
