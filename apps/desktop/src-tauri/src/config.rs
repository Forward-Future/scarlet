//! Persistent desktop configuration (JSON file in the app config dir) and the
//! directory layout under the app data dir.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

use crate::host::providers::ProviderSettings;
use crate::util::unless_held;

/// Task control files may contain the workspace bearer token.
pub fn private_directory(path: &Path) -> Result<()> {
    std::fs::create_dir_all(path)?;
    anyhow::ensure!(std::fs::symlink_metadata(path)?.is_dir(), "expected a private directory");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))?;
    }
    #[cfg(windows)]
    owner_only(path)?;
    Ok(())
}

/// Apply a Windows security descriptor: try setting owner + protected DACL first, and fall back to
/// setting the protected DACL alone when `ERROR_ACCESS_DENIED` (5) blocks changing the directory owner
/// (for example on folders created under an administrator or redirected profile where the current user
/// has `WRITE_DAC` but not `WRITE_OWNER`). Returns `Ok(true)` if owner+DACL succeeded, `Ok(false)` if
/// DACL-only fallback succeeded, or `Err(code)` on failure.
#[cfg_attr(not(windows), allow(dead_code))]
fn apply_owner_then_dacl_only<F>(mut set_acl: F) -> std::result::Result<bool, u32>
where
    F: FnMut(bool) -> u32,
{
    const SUCCESS: u32 = 0;
    const ACCESS_DENIED: u32 = 5;
    let first = set_acl(true);
    if first == SUCCESS {
        return Ok(true);
    }
    if first == ACCESS_DENIED {
        let fallback = set_acl(false);
        return if fallback == SUCCESS { Ok(false) } else { Err(fallback) };
    }
    Err(first)
}

/// Give the folder to the current user alone: they own it, and its access list holds only them, with full control
/// that its files and folders inherit. Nothing is inherited from the folder above.
#[cfg(windows)]
fn owner_only(path: &Path) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, ERROR_SUCCESS, HANDLE};
    use windows_sys::Win32::Security::Authorization::{
        SetEntriesInAclW, SetNamedSecurityInfoW, EXPLICIT_ACCESS_W, NO_MULTIPLE_TRUSTEE, SET_ACCESS, SE_FILE_OBJECT, TRUSTEE_IS_SID,
        TRUSTEE_IS_USER, TRUSTEE_W,
    };
    use windows_sys::Win32::Security::{
        GetTokenInformation, TokenUser, ACL, DACL_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION,
        SUB_CONTAINERS_AND_OBJECTS_INHERIT, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::Storage::FileSystem::FILE_ALL_ACCESS;
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    // The user this process runs as.
    let mut token: HANDLE = std::ptr::null_mut();
    // SAFETY: the pseudo-handle of this process needs no closing; the token handle is closed below.
    anyhow::ensure!(unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } != 0, "could not read the current user: {}", std::io::Error::last_os_error());
    let mut len = 0u32;
    // SAFETY: the first call only asks for the size; the buffer is u64s, aligned for TOKEN_USER.
    let user = unsafe {
        GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut len);
        let mut user = vec![0u64; (len as usize).div_ceil(8)];
        let read = GetTokenInformation(token, TokenUser, user.as_mut_ptr().cast(), len, &mut len);
        let failed = std::io::Error::last_os_error();
        CloseHandle(token);
        anyhow::ensure!(read != 0, "could not read the current user: {failed}");
        user
    };
    // SAFETY: GetTokenInformation filled the buffer with a TOKEN_USER whose SID points inside the same buffer.
    let sid = unsafe { (*user.as_ptr().cast::<TOKEN_USER>()).User.Sid };

    let access = EXPLICIT_ACCESS_W {
        grfAccessPermissions: FILE_ALL_ACCESS,
        grfAccessMode: SET_ACCESS,
        grfInheritance: SUB_CONTAINERS_AND_OBJECTS_INHERIT,
        Trustee: TRUSTEE_W {
            pMultipleTrustee: std::ptr::null_mut(),
            MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_USER,
            ptstrName: sid.cast(),
        },
    };
    let mut acl: *mut ACL = std::ptr::null_mut();
    // SAFETY: one entry whose SID outlives the call; the new list is freed with LocalFree below.
    let made = unsafe { SetEntriesInAclW(1, &access, std::ptr::null(), &mut acl) };
    anyhow::ensure!(made == ERROR_SUCCESS, "could not restrict workspace permissions: {}", std::io::Error::from_raw_os_error(made as i32));
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    // SAFETY: the path is NUL-terminated, and the SID and list live until LocalFree after both attempts.
    let result = apply_owner_then_dacl_only(|with_owner| unsafe {
        let info = if with_owner {
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION
        } else {
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION
        };
        let owner = if with_owner { sid } else { std::ptr::null_mut() };
        SetNamedSecurityInfoW(wide.as_ptr(), SE_FILE_OBJECT, info, owner, std::ptr::null_mut(), acl, std::ptr::null())
    });
    // SAFETY: `acl` was allocated by `SetEntriesInAclW` above and is no longer referenced.
    unsafe { LocalFree(acl.cast()); }
    match result {
        Ok(true) => Ok(()),
        Ok(false) => {
            log::warn!("[desktop] workspace-owner-denied code=5 fallback=dacl_only");
            Ok(())
        }
        Err(set) => Err(anyhow::anyhow!("could not restrict workspace permissions: {}", std::io::Error::from_raw_os_error(set as i32))),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
/// Fields from older versions (`mode`, `serverUrl`, `teamToken` for the removed
/// team mode) are ignored when loading and dropped on the next save.
pub struct AppConfig {
    /// Default model per agent runtime.
    pub models: HashMap<String, String>,
    /// Optional cap on one agent run, in minutes. Unset (the default) or 0, a run continues while its agent works.
    pub timeout_minutes: Option<u64>,
    /// Stop a run whose agent has written nothing for this many minutes (default 10), or a fifth longer once it has
    /// answered. 0 never stops one for silence.
    pub stall_minutes: Option<u64>,
    /// Requests each agent runtime may run at once (default 4, max 12). Settings → Advanced → Requests at once sets it.
    #[serde(default)]
    pub max_parallel: Option<usize>,
    /// Custom library folder chosen by the editor (SQLite, media, renders). Unset uses the default app data folder.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_dir: Option<String>,
    /// Why the file couldn't be read, when it may name a library folder. Never saved.
    #[serde(skip)]
    pub unread: Option<String>,
}

impl AppConfig {
    /// The defaults where there is no file, or none that can be read (`unread` says when that matters).
    pub fn load(path: &Path) -> AppConfig {
        match AppConfig::read(path) {
            Ok(saved) => saved.unwrap_or_default(),
            Err(why) => AppConfig { unread: Some(why), ..Default::default() },
        }
    }

    /// What the file holds: None when it isn't there, or holds nothing Scarlet can read and names no library folder.
    /// The error says why a file that may name one couldn't be read.
    fn read(path: &Path) -> std::result::Result<Option<AppConfig>, String> {
        let saved = match unless_held(|| std::fs::read(path)) {
            Ok(saved) => saved,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => {
                log::warn!("config {} could not be read ({e})", path.display());
                // Without its code. On Windows the start screen gives its own advice for that, about the library folder.
                return Err(e.to_string().split(" (os error").next().unwrap_or_default().trim_end_matches('.').to_owned());
            }
        };
        // Files edited by PowerShell/Notepad may carry a UTF-8 BOM.
        let parsed = std::str::from_utf8(&saved).map_err(|e| e.to_string())
            .and_then(|txt| serde_json::from_str(txt.trim_start_matches('\u{feff}')).map_err(|e| e.to_string()));
        let why = match parsed {
            Ok(config) => return Ok(Some(config)),
            Err(why) => why,
        };
        // A later save may write over this file. What was typed is kept beside it.
        let mut kept = path.as_os_str().to_owned();
        kept.push(".invalid");
        let kept = PathBuf::from(kept);
        match std::fs::write(&kept, &saved) {
            Ok(()) => log::warn!("config {} unreadable ({why}). Its text is kept as {}", path.display(), kept.display()),
            Err(copy) => log::warn!("config {} unreadable ({why}). Its text could not be kept: {copy}", path.display()),
        }
        // Text saved as UTF-16 has an empty byte beside each of these letters.
        let names_library = String::from_utf8_lossy(&saved).replace('\0', "").contains("\"dataDir\"");
        if names_library { Err(why) } else { Ok(None) }
    }

    /// Change a setting in the file as it is now: another open Scarlet may have saved there since this one read it. A
    /// file that can't be read is left alone, unless the change is worth more than what it may hold (`over_unread`).
    pub fn change(&mut self, path: &Path, over_unread: bool, set: impl FnOnce(&mut AppConfig)) -> Result<()> {
        let mut next = match AppConfig::read(path) {
            Ok(saved) => saved.unwrap_or_else(|| self.clone()),
            Err(_) if over_unread => self.clone(),
            Err(why) => anyhow::bail!("{} couldn’t be read: {why}", path.display()),
        };
        next.unread = None;
        set(&mut next);
        next.save(path)?;
        *self = next;
        Ok(())
    }

    pub fn save(&self, path: &Path) -> Result<()> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).with_context(|| format!("create {}", parent.display()))?;
        }
        let bytes = serde_json::to_string_pretty(self)? + "\n";
        // On the drive before it takes the old file's place, so a power cut can't leave it empty.
        crate::util::write_file_atomic(path, bytes.as_bytes(), true)?;
        Ok(())
    }
}

#[derive(Debug, Clone)]
pub struct Paths {
    pub config_file: PathBuf,
    /// Default engine data directory (`<app_data_dir>/data`), used unless the editor picks another drive/folder.
    pub default_data_dir: PathBuf,
    /// Active engine data directory (SQLite, media, renders), or why the settings that name it couldn't be read. Shared so
    /// changing location updates every consumer live.
    library: Arc<RwLock<std::result::Result<PathBuf, String>>>,
    /// Per-task workspaces for the agent CLIs.
    pub work_dir: PathBuf,
    pub log_dir: PathBuf,
    /// Bundled resources (ffmpeg etc. under `bin/` when shipped).
    pub resource_dir: Option<PathBuf>,
    pub home: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorModelSelection {
    agent: EditorAgent,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    service_tier: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum EditorAgent {
    Claude,
    Codex,
    Gemini,
    Opencode,
    Api,
    Ollama,
    Lmstudio,
    Openrouter,
    Custom,
}

/// A keyboard shortcut preset the editor saved.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedShortcutPreset {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub bindings: BTreeMap<String, Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_back_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wheel_zoom: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wheel_pan: Option<String>,
}

/// Keyboard shortcuts, timeline scrolling and saved presets, as the window last sent them (`shortcuts.json`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ShortcutSettings {
    pub preset: String,
    pub overrides: BTreeMap<String, Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub step_back_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wheel_zoom: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wheel_pan: Option<String>,
    pub custom_presets: Vec<SavedShortcutPreset>,
}

const MAX_SHORTCUTS_BYTES: usize = 512 * 1024;
const MAX_WORKSPACE_BYTES: usize = 16 * 1024 * 1024;

fn check_workspace_keys(preferences: &BTreeMap<String, String>) -> Result<()> {
    anyhow::ensure!(preferences.keys().all(|key| key.starts_with("scarlet.")), "invalid workspace preference key");
    Ok(())
}

/// An allowlisted folder role for startup reports. Never send the folder name.
#[derive(Debug)]
pub(crate) struct WorkspaceStage(pub &'static str);
impl std::fmt::Display for WorkspaceStage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "preparing the {} folder", self.0)
    }
}

impl Paths {
    pub fn new(
        config_file: PathBuf,
        default_data_dir: PathBuf,
        active_data_dir: PathBuf,
        work_dir: PathBuf,
        log_dir: PathBuf,
        resource_dir: Option<PathBuf>,
        home: PathBuf,
    ) -> Self {
        Self {
            config_file,
            default_data_dir,
            library: Arc::new(RwLock::new(Ok(active_data_dir))),
            work_dir,
            log_dir,
            resource_dir,
            home,
        }
    }

    /// Current library directory (SQLite, media, renders). While it isn't known, `ensure` keeps the engine from starting
    /// on this one.
    pub fn data_dir(&self) -> PathBuf {
        self.library().unwrap_or_else(|_| self.default_data_dir.clone())
    }

    /// Update the active library directory in place across all clones of `Paths`.
    pub fn set_data_dir(&self, path: PathBuf) {
        self.set_library(Ok(path));
    }

    pub(crate) fn library(&self) -> std::result::Result<PathBuf, String> {
        self.library.read().unwrap().clone()
    }

    pub(crate) fn set_library(&self, library: std::result::Result<PathBuf, String>) {
        *self.library.write().unwrap() = library;
    }

    /// True when the editor is using a library location other than Scarlet's default folder.
    pub fn is_custom_data_dir(&self) -> bool {
        self.data_dir() != self.default_data_dir
    }

    fn editor_model_file(&self) -> PathBuf {
        self.config_file.with_file_name("editor-model.json")
    }

    /// Share the editor's selection across renderer origins. Older releases may still write desktop.json.
    pub fn editor_model(&self) -> Option<EditorModelSelection> {
        let path = self.editor_model_file();
        let saved = match std::fs::read(&path) {
            Ok(saved) => saved,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
            Err(e) => {
                log::warn!("could not read editor model preference: {e}");
                return None;
            }
        };
        serde_json::from_slice(&saved).unwrap_or_else(|e| {
            log::warn!("invalid editor model preference: {e}");
            None
        })
    }

    pub fn save_editor_model(&self, selection: &EditorModelSelection) -> Result<()> {
        let path = self.editor_model_file();
        let dir = path.parent().context("missing desktop config directory")?;
        std::fs::create_dir_all(dir)?;
        let bytes = serde_json::to_vec(selection)?;
        crate::util::write_file_atomic(&path, &bytes, false)?;
        Ok(())
    }

    fn shortcuts_file(&self) -> PathBuf {
        self.config_file.with_file_name("shortcuts.json")
    }

    /// Keyboard shortcuts, timeline scrolling, and saved presets. Stored beside `desktop.json` so
    /// app updates, WebView resets, and renderer origin changes never reset the editor's keys.
    pub fn shortcuts(&self) -> Option<ShortcutSettings> {
        let path = self.shortcuts_file();
        let txt = match std::fs::read_to_string(&path) {
            Ok(txt) => txt,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
            Err(e) => {
                log::warn!("could not read shortcut settings {}: {e}", path.display());
                return None;
            }
        };
        serde_json::from_str(txt.trim_start_matches('\u{feff}')).unwrap_or_else(|e| {
            let mut kept = path.as_os_str().to_owned();
            kept.push(".invalid");
            let kept = PathBuf::from(kept);
            match std::fs::write(&kept, &txt) {
                Ok(()) => log::warn!("shortcut settings {} unreadable ({e}); using defaults. Its text is kept as {}", path.display(), kept.display()),
                Err(copy) => log::warn!("shortcut settings {} unreadable ({e}); using defaults. Its text could not be kept: {copy}", path.display()),
            }
            None
        })
    }

    pub fn save_shortcuts(&self, settings: &ShortcutSettings) -> Result<()> {
        let path = self.shortcuts_file();
        let dir = path.parent().context("missing desktop config directory")?;
        std::fs::create_dir_all(dir)?;
        let text = serde_json::to_string_pretty(settings)? + "\n";
        anyhow::ensure!(text.len() <= MAX_SHORTCUTS_BYTES, "shortcut settings exceed maximum size");
        crate::util::write_file_atomic(&path, text.as_bytes(), true)?;
        Ok(())
    }

    fn workspace_preferences_file(&self) -> PathBuf {
        self.config_file.with_file_name("workspace-preferences.json")
    }

    /// An upgrade can give the window empty storage. Keep its recovery copy outside the project library.
    pub fn workspace_preferences(&self) -> Option<BTreeMap<String, String>> {
        use std::io::Read;
        let path = self.workspace_preferences_file();
        let meta = match std::fs::symlink_metadata(&path) {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
            Err(_) => {
                log::warn!("could not read workspace preferences");
                return None;
            }
        };
        let read = || -> Result<BTreeMap<String, String>> {
            anyhow::ensure!(meta.is_file() && meta.len() <= MAX_WORKSPACE_BYTES as u64, "invalid workspace preferences file");
            let mut bytes = Vec::new();
            std::fs::File::open(&path)?.take(MAX_WORKSPACE_BYTES as u64 + 1).read_to_end(&mut bytes)?;
            anyhow::ensure!(bytes.len() <= MAX_WORKSPACE_BYTES, "workspace preferences exceed maximum size");
            let preferences = serde_json::from_slice(&bytes)?;
            check_workspace_keys(&preferences)?;
            Ok(preferences)
        };
        // Parse errors can quote a draft. Never include them, or any keys or values, in a log.
        read().map_err(|_| log::warn!("could not load workspace preferences")).ok()
    }

    pub fn save_workspace_preferences(&self, preferences: &BTreeMap<String, String>) -> Result<()> {
        check_workspace_keys(preferences)?;
        let bytes = serde_json::to_vec(preferences)?;
        anyhow::ensure!(bytes.len() <= MAX_WORKSPACE_BYTES, "workspace preferences exceed maximum size");
        let path = self.workspace_preferences_file();
        let dir = path.parent().context("missing desktop config directory")?;
        std::fs::create_dir_all(dir)?;
        crate::util::write_file_atomic(&path, &bytes, true)?;
        Ok(())
    }

    fn provider_settings_file(&self) -> PathBuf {
        self.config_file.with_file_name("providers.json")
    }

    /// Ollama, LM Studio, OpenRouter and a custom endpoint as the editor set them in Settings › Providers. It holds their keys, so
    /// only its owner can read it, and nothing about it is logged but that it couldn't be read.
    pub fn provider_settings(&self) -> ProviderSettings {
        self.read_provider_settings().map(|(settings, _)| settings).unwrap_or_else(|e| {
            log::warn!("could not read the provider settings: {e}");
            ProviderSettings::default()
        })
    }

    /// What is saved, and the text of a damaged file, which counts as none. The error is for a file that is there and
    /// can't be read.
    fn read_provider_settings(&self) -> std::io::Result<(ProviderSettings, Option<Vec<u8>>)> {
        let saved = match unless_held(|| std::fs::read(self.provider_settings_file())) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Default::default()),
            saved => saved?,
        };
        match serde_json::from_str(String::from_utf8_lossy(&saved).trim_start_matches('\u{feff}')) {
            Ok(settings) => Ok((settings, None)),
            Err(e) => {
                log::warn!("invalid provider settings (line {}, column {}); using none", e.line(), e.column());
                Ok((ProviderSettings::default(), Some(saved)))
            }
        }
    }

    /// Change one of them. Where the others can't be read, saving would lose their keys.
    pub fn change_provider_settings(&self, change: impl FnOnce(&mut ProviderSettings)) -> Result<()> {
        let (mut settings, damaged) = self.read_provider_settings()?;
        if let Some(text) = damaged {
            // Its keys are kept beside it before they are saved over, also for the owner alone.
            let kept = self.provider_settings_file().with_file_name("providers.json.invalid");
            crate::util::write_file_atomic(&kept, &text, true)?;
            log::warn!("the invalid provider settings are kept as {}", kept.display());
        }
        change(&mut settings);
        self.save_provider_settings(&settings)
    }

    pub fn save_provider_settings(&self, settings: &ProviderSettings) -> Result<()> {
        let path = self.provider_settings_file();
        let dir = path.parent().context("missing desktop config directory")?;
        std::fs::create_dir_all(dir)?;
        let bytes = serde_json::to_vec_pretty(settings)?;
        // A new file each time, readable by its owner alone (0600 where files have modes).
        crate::util::write_file_atomic(&path, &bytes, true)?;
        Ok(())
    }

    /// Kept outside desktop.json so older releases can save their settings without dropping this list.
    pub fn custom_openai_models(&self) -> Vec<String> {
        self.custom_models("custom-openai-models.json")
    }

    /// Claude model IDs the CLI accepts but leaves out of its picker catalog (early-access models).
    pub fn custom_claude_models(&self) -> Vec<String> {
        self.custom_models("custom-claude-models.json")
    }

    /// Gemini model IDs the CLI accepts but leaves out of its picker catalog (early-access models).
    pub fn custom_gemini_models(&self) -> Vec<String> {
        self.custom_models("custom-gemini-models.json")
    }

    fn custom_models(&self, file: &str) -> Vec<String> {
        let path = self.config_file.with_file_name(file);
        let Ok(text) = std::fs::read_to_string(&path) else { return Vec::new() };
        serde_json::from_str(text.trim_start_matches('\u{feff}')).unwrap_or_else(|e| {
            log::warn!("invalid custom model list {}: {e}", path.display());
            Vec::new()
        })
    }

    pub fn ensure(&self) -> Result<()> {
        // This also protects runner configs left by older versions.
        private_directory(&self.work_dir).context(WorkspaceStage("workspace"))?;
        // Opening the default library here would hide one that is only out of sight, as below.
        let data_dir = self.library().map_err(|why| anyhow::anyhow!(
            "Custom library folder unavailable: Scarlet couldn’t read {}, where its location is saved ({why}). Reopen Scarlet to try again, or switch back to the default library.",
            self.config_file.display()
        ))?;
        if data_dir != self.default_data_dir {
            // Settings creates the folder before saving its location. Opening a new one here would hide a missing library.
            let meta = std::fs::symlink_metadata(&data_dir).with_context(|| format!(
                "Custom library folder unavailable: {}. Reconnect the drive or switch back to the default library.", data_dir.display()
            ))?;
            anyhow::ensure!(meta.is_dir() && !meta.file_type().is_symlink(),
                "Custom library folder unavailable: {} is not a folder.", data_dir.display());
        } else {
            std::fs::create_dir_all(&data_dir).with_context(|| format!("create {}", data_dir.display()))?;
        }
        std::fs::create_dir_all(&self.log_dir).with_context(|| format!("create {}", self.log_dir.display())).context(WorkspaceStage("logs"))?;
        if let Some(p) = self.config_file.parent() {
            std::fs::create_dir_all(p).context(WorkspaceStage("settings"))?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_ignore_old_port_specific_host_ids() {
        let file = r#"{"hostIds":{"http://127.0.0.1:5123":"host_1"},"maxParallel":3}"#;
        let cfg: AppConfig = serde_json::from_str(file).unwrap();
        assert_eq!(cfg.max_parallel, Some(3));
        assert!(serde_json::to_value(cfg).unwrap().get("hostIds").is_none());
    }

    #[test]
    fn config_round_trips() {
        let dir = std::env::temp_dir().join(format!("scarlet-desktop-cfg-{}", std::process::id()));
        let file = dir.join("desktop.json");
        let mut c = AppConfig::default();
        c.models.insert("claude".into(), "opus".into());
        c.save(&file).unwrap();
        let back = AppConfig::load(&file);
        assert_eq!(back.models.get("claude").map(String::as_str), Some("opus"));
        let _ = std::fs::remove_dir_all(dir);
        assert!(AppConfig::load(Path::new("/definitely/missing.json")).max_parallel.is_none());
        // A BOM and team-mode settings from older versions still load.
        let bom = std::env::temp_dir().join(format!("scarlet-desktop-bom-{}.json", std::process::id()));
        std::fs::write(&bom, "\u{feff}{\"mode\":\"team\",\"serverUrl\":\"http://x\",\"teamToken\":\"sca_x\",\"timeoutMinutes\":30}").unwrap();
        assert_eq!(AppConfig::load(&bom).timeout_minutes, Some(30));
        let _ = std::fs::remove_file(bom);
    }

    #[test]
    fn keeps_a_settings_file_it_cannot_read_before_defaults_replace_it() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("desktop.json");
        // A hand edit with a trailing comma.
        let typed = "{\"models\":{\"claude\":\"opus\"},\"timeoutMinutes\":45,}";
        std::fs::write(&file, typed).unwrap();
        let loaded = AppConfig::load(&file);
        assert!(loaded.models.is_empty() && loaded.timeout_minutes.is_none());
        // The host saves its id soon after, which writes the defaults over the file.
        loaded.save(&file).unwrap();
        assert_eq!(std::fs::read_to_string(dir.path().join("desktop.json.invalid")).unwrap(), typed);
        // A file that reads fine leaves no copy behind.
        let fine = dir.path().join("fine.json");
        std::fs::write(&fine, "{\"stallMinutes\":5}").unwrap();
        assert_eq!(AppConfig::load(&fine).stall_minutes, Some(5));
        assert!(!dir.path().join("fine.json.invalid").exists());
    }

    #[cfg(unix)]
    #[test]
    fn says_so_when_the_settings_file_is_there_but_cannot_be_read() {
        use std::os::unix::fs::PermissionsExt;
        crate::util::test_log::capture();
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("locked-desktop.json");
        std::fs::write(&file, "{\"timeoutMinutes\":45}").unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o000)).unwrap();
        // Root reads any file, so there is nothing to see there.
        if std::fs::read_to_string(&file).is_ok() {
            return;
        }
        assert!(AppConfig::load(&file).timeout_minutes.is_none());
        let (level, _) = crate::util::test_log::find(&["locked-desktop.json could not be read"]).expect("the unreadable file was not logged");
        assert_eq!(level, log::Level::Warn);
        // A file that isn't there is the ordinary first launch, and says nothing.
        AppConfig::load(&dir.path().join("first-launch-desktop.json"));
        assert!(crate::util::test_log::find(&["first-launch-desktop.json"]).is_none());
    }

    #[test]
    fn saves_into_a_folder_that_does_not_exist_yet_and_leaves_no_temporary_file() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("config").join("nested").join("desktop.json");
        let config = AppConfig { stall_minutes: Some(0), max_parallel: Some(2), ..Default::default() };
        config.save(&file).unwrap();
        config.save(&file).unwrap();
        let names: Vec<_> = std::fs::read_dir(file.parent().unwrap()).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(names, ["desktop.json"]);
        let text = std::fs::read_to_string(&file).unwrap();
        // camelCase on disk, as the README names the settings.
        assert!(text.contains("\"stallMinutes\": 0") && text.contains("\"maxParallel\": 2") && text.ends_with("}\n"), "{text}");
        let back = AppConfig::load(&file);
        assert_eq!((back.stall_minutes, back.max_parallel, back.timeout_minutes), (Some(0), Some(2), None));
    }

    fn paths(root: &Path) -> Paths {
        Paths::new(
            root.join("config").join("desktop.json"),
            root.join("data"),
            root.join("data"),
            root.join("work"),
            root.join("logs"),
            None,
            root.join("home"),
        )
    }

    #[test]
    fn remembers_the_latest_editor_model_across_launches() {
        let dir = tempfile::tempdir().unwrap();
        let first = paths(dir.path());
        assert!(first.editor_model().is_none());
        let selection = serde_json::json!({"agent": "codex", "model": "example-model", "effort": "high", "serviceTier": "priority"});
        first.save_editor_model(&serde_json::from_value(selection.clone()).unwrap()).unwrap();
        AppConfig::default().save(&first.config_file).unwrap();

        let next = paths(dir.path());
        assert_eq!(serde_json::to_value(next.editor_model()).unwrap(), selection);
        let replacement = serde_json::json!({"agent": "claude", "model": "opus"});
        next.save_editor_model(&serde_json::from_value(replacement.clone()).unwrap()).unwrap();
        assert_eq!(serde_json::to_value(first.editor_model()).unwrap(), replacement);
        for (agent, model) in [("opencode", "example/model"), ("ollama", "qwen3:30b"), ("lmstudio", "qwen/qwen3-8b"), ("openrouter", "anthropic/claude-sonnet-4.5"), ("custom", "claude-sonnet-4-5")] {
            let pick = serde_json::json!({"agent": agent, "model": model});
            next.save_editor_model(&serde_json::from_value(pick.clone()).unwrap()).unwrap();
            assert_eq!(serde_json::to_value(first.editor_model()).unwrap(), pick);
        }
    }

    #[test]
    fn keeps_provider_settings_for_their_owner_alone() {
        use crate::host::providers::{CustomSettings, KeySettings, LocalSettings, SwitchSettings};
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(dir.path());
        // None saved yet.
        assert_eq!(paths.provider_settings(), ProviderSettings::default());
        let saved = ProviderSettings {
            opencode: SwitchSettings { disabled: true },
            ollama: LocalSettings { url: Some("http://gpu:11434".into()), disabled: false },
            lmstudio: LocalSettings { url: None, disabled: true },
            openrouter: KeySettings { api_key: Some("sk-or-v1-abc".into()), disabled: false },
            custom: CustomSettings { url: Some("http://127.0.0.1:10100".into()), api_key: Some("sk-gw-abc".into()), disabled: false },
        };
        paths.save_provider_settings(&saved).unwrap();
        assert_eq!(super::tests::paths(dir.path()).provider_settings(), saved);
        let file = dir.path().join("config").join("providers.json");
        let on_disk: serde_json::Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        // camelCase, and what is unset is left out.
        assert_eq!(on_disk, serde_json::json!({
            "opencode": { "disabled": true },
            "ollama": { "url": "http://gpu:11434" }, "lmstudio": { "disabled": true }, "openrouter": { "apiKey": "sk-or-v1-abc" },
            "custom": { "url": "http://127.0.0.1:10100", "apiKey": "sk-gw-abc" },
        }));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            // Also over a file an older copy left open to everyone.
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).unwrap();
            paths.save_provider_settings(&saved).unwrap();
            assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
        }
        // A file that can't be read is no settings, and its key isn't logged.
        crate::util::test_log::capture();
        std::fs::write(&file, "{\"openrouter\":{\"apiKey\":\"sk-or-v1-leak\"},}").unwrap();
        assert_eq!(paths.provider_settings(), ProviderSettings::default());
        assert!(crate::util::test_log::find(&["invalid provider settings"]).is_some());
        assert!(crate::util::test_log::find(&["sk-or-v1-leak"]).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn a_change_to_one_provider_never_loses_the_keys_of_the_others() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(dir.path());
        paths.change_provider_settings(|saved| saved.openrouter.api_key = Some("sk-or-v1-abc".into())).unwrap();
        let file = paths.provider_settings_file();
        let mode = |mode| std::fs::set_permissions(&file, std::fs::Permissions::from_mode(mode)).unwrap();
        mode(0o000);
        // Root reads any file, so there is nothing to see there.
        if std::fs::read_to_string(&file).is_ok() {
            return;
        }
        let changed = paths.change_provider_settings(|saved| saved.ollama.disabled = true);
        mode(0o600);
        assert_eq!(paths.provider_settings().openrouter.api_key.as_deref(), Some("sk-or-v1-abc"));
        assert!(changed.is_err());
        paths.change_provider_settings(|saved| saved.ollama.disabled = true).unwrap();
        let saved = paths.provider_settings();
        assert!(saved.ollama.disabled && saved.openrouter.api_key.is_some());
    }

    #[test]
    fn a_damaged_provider_file_is_kept_before_a_change_replaces_it() {
        crate::util::test_log::capture();
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(dir.path());
        let file = paths.provider_settings_file();
        let kept = file.with_file_name("providers.json.invalid");
        std::fs::create_dir_all(&kept).unwrap();
        // A hand edit with a trailing comma.
        let typed = "{\"openrouter\":{\"apiKey\":\"sk-or-v1-typed\"},}";
        std::fs::write(&file, typed).unwrap();
        // Where it can't be kept, nothing is saved over it.
        let changed = paths.change_provider_settings(|saved| saved.ollama.disabled = true);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), typed);
        assert!(changed.is_err());
        std::fs::remove_dir(&kept).unwrap();
        // Looking at the settings makes no second copy of the keys.
        assert_eq!(paths.provider_settings(), ProviderSettings::default());
        assert!(!kept.exists());
        for disabled in [true, false] {
            paths.change_provider_settings(|saved| saved.ollama.disabled = disabled).unwrap();
            assert_eq!(paths.provider_settings().ollama.disabled, disabled);
            assert_eq!(std::fs::read_to_string(&kept).unwrap(), typed);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&kept).unwrap().permissions().mode() & 0o777, 0o600);
        }
        assert!(crate::util::test_log::find(&["sk-or-v1-typed"]).is_none());
    }

    #[test]
    fn ignores_an_unreadable_editor_model_preference() {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(dir.path());
        let file = paths.editor_model_file();
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, r#"{"agent":"unknown","model":"example-model"}"#).unwrap();
        assert!(paths.editor_model().is_none());
    }

    #[test]
    fn reads_custom_model_lists_kept_beside_the_settings() {
        crate::util::test_log::capture();
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(dir.path());
        // Neither file exists on a new install.
        assert!(paths.custom_openai_models().is_empty() && paths.custom_claude_models().is_empty());
        std::fs::create_dir_all(dir.path().join("config")).unwrap();
        std::fs::write(dir.path().join("config").join("custom-openai-models.json"), "\u{feff}[\"gpt-5.5-preview\", \"o9\"]").unwrap();
        std::fs::write(dir.path().join("config").join("custom-claude-models.json"), "{\"models\":[\"claude-next\"]}").unwrap();
        // A list saved by Notepad, with its byte order mark, reads. Each list has its own file.
        assert_eq!(paths.custom_openai_models(), ["gpt-5.5-preview", "o9"]);
        // A file that isn't a list of names is ignored, and says so.
        assert!(paths.custom_claude_models().is_empty());
        let (level, _) = crate::util::test_log::find(&["invalid custom model list", "custom-claude-models.json"]).expect("the bad list was not logged");
        assert_eq!(level, log::Level::Warn);
    }

    /// Whether the user owns the path, whether its access list is protected, then how many rules it holds and the
    /// first one: whether it is the user's, its rights and inheritance, and whether it was inherited.
    #[cfg(windows)]
    fn access(path: &Path) -> String {
        use std::os::windows::process::CommandExt;
        let script = concat!(
            "$ErrorActionPreference='Stop';$sid=[System.Security.Principal.SecurityIdentifier];",
            "$u=[System.Security.Principal.WindowsIdentity]::GetCurrent().User;$p=$env:SCARLET_TEST_PATH;",
            "$a=if([System.IO.Directory]::Exists($p)){[System.IO.Directory]::GetAccessControl($p)}else{[System.IO.File]::GetAccessControl($p)};",
            "$r=@($a.GetAccessRules($true,$true,$sid));",
            "'{0}|{1}|{2}|{3}|{4}|{5}|{6}' -f ($a.GetOwner($sid) -eq $u),$a.AreAccessRulesProtected,$r.Count,($r[0].IdentityReference -eq $u),",
            "$r[0].FileSystemRights,$r[0].InheritanceFlags,$r[0].IsInherited"
        );
        let out = std::process::Command::new("powershell.exe").args(["-NoProfile", "-NonInteractive", "-Command", script])
            .env("SCARLET_TEST_PATH", path).creation_flags(crate::util::CREATE_NO_WINDOW).output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    #[test]
    fn makes_the_work_folder_private_and_refuses_a_file_in_its_place() {
        let dir = tempfile::tempdir().unwrap();
        let paths = paths(dir.path());
        paths.ensure().unwrap();
        let data_dir = paths.data_dir();
        for made in [&paths.work_dir, &data_dir, &paths.log_dir, &dir.path().join("config")] {
            assert!(made.is_dir(), "{}", made.display());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(&paths.work_dir), 0o700);
            // A folder an older version made for everyone to read is closed, with what is in it left alone.
            let open = dir.path().join("open");
            std::fs::create_dir(&open).unwrap();
            std::fs::write(open.join("mcp.json"), "sct").unwrap();
            std::fs::set_permissions(&open, std::fs::Permissions::from_mode(0o755)).unwrap();
            private_directory(&open).unwrap();
            assert_eq!(mode(&open), 0o700);
            assert_eq!(std::fs::read_to_string(open.join("mcp.json")).unwrap(), "sct");
            // A link to a folder elsewhere is not a private folder of ours.
            let link = dir.path().join("link");
            std::os::unix::fs::symlink(&open, &link).unwrap();
            assert!(private_directory(&link).is_err());
        }
        #[cfg(windows)]
        {
            // A folder made under the temp folder inherits access for others. Made private, it is the user's alone,
            // and what is made in it later is theirs alone too.
            let open = dir.path().join("open");
            std::fs::create_dir(&open).unwrap();
            std::fs::write(open.join("mcp.json"), "sct").unwrap();
            private_directory(&open).unwrap();
            std::fs::write(open.join("later.json"), "").unwrap();
            assert_eq!(access(&open), "True|True|1|True|FullControl|ContainerInherit, ObjectInherit|False");
            // Its owner is whoever the system makes the owner of new files, which for an administrator may be their group.
            assert!(access(&open.join("later.json")).ends_with("|False|1|True|FullControl|None|True"));
            assert_eq!(std::fs::read_to_string(open.join("mcp.json")).unwrap(), "sct");
        }
        // A file where the folder should be is an error, not something to write through.
        let file = dir.path().join("a-file");
        std::fs::write(&file, "").unwrap();
        assert!(private_directory(&file).is_err());
        assert!(private_directory(&file.join("under-a-file")).is_err());
        let error = Paths { work_dir: file, ..paths }.ensure().unwrap_err();
        assert_eq!(error.downcast_ref::<WorkspaceStage>().unwrap().0, "workspace");
    }

    #[test]
    fn falls_back_to_dacl_only_when_owner_change_is_denied() {
        let mut calls = Vec::new();
        assert_eq!(apply_owner_then_dacl_only(|with_owner| { calls.push(with_owner); 0 }), Ok(true));
        assert_eq!(calls, [true]);

        // Access denied (5) on owner change retries with the protected DACL alone.
        calls.clear();
        assert_eq!(apply_owner_then_dacl_only(|with_owner| { calls.push(with_owner); if with_owner { 5 } else { 0 } }), Ok(false));
        assert_eq!(calls, [true, false]);

        // When setting the DACL itself is also denied, the error is still surfaced.
        calls.clear();
        assert_eq!(apply_owner_then_dacl_only(|with_owner| { calls.push(with_owner); 5 }), Err(5));
        assert_eq!(calls, [true, false]);

        // Non-permission errors stop without retrying.
        calls.clear();
        assert_eq!(apply_owner_then_dacl_only(|with_owner| { calls.push(with_owner); 32 }), Err(32));
        assert_eq!(calls, [true]);
    }

    #[test]
    fn custom_data_dir_persists_and_fails_cleanly_when_volume_is_unplugged() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("desktop.json");
        let cfg = AppConfig { data_dir: Some("/Volumes/MissingDrive/Scarlet Library".into()), ..Default::default() };
        cfg.save(&file).unwrap();
        assert_eq!(AppConfig::load(&file).data_dir.as_deref(), Some("/Volumes/MissingDrive/Scarlet Library"));

        let missing_volume = dir.path().join("unplugged-drive").join("Scarlet Library");
        let p = Paths::new(
            file,
            dir.path().join("data"),
            missing_volume,
            dir.path().join("work"),
            dir.path().join("logs"),
            None,
            dir.path().join("home"),
        );
        assert!(p.is_custom_data_dir());
        let err = p.ensure().unwrap_err().to_string();
        assert!(err.contains("Custom library folder unavailable"), "{err}");
        // The drive is there, but the library was renamed or moved.
        std::fs::create_dir(p.data_dir().parent().unwrap()).unwrap();
        assert!(p.ensure().is_err());
        assert!(!p.data_dir().exists());
        std::fs::create_dir(p.data_dir()).unwrap();
        p.ensure().unwrap();
    }

    /// The library a start opens with the settings file as it is, or what it says instead.
    fn opens(paths: &Paths) -> std::result::Result<PathBuf, String> {
        crate::storage::read_settings(paths);
        paths.ensure().map(|_| paths.data_dir()).map_err(|e| format!("{e:#}"))
    }

    #[test]
    fn a_damaged_settings_file_that_names_a_library_stops_the_start_and_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        let library = dir.path().join("Scarlet Library");
        std::fs::create_dir(&library).unwrap();
        let named = serde_json::to_string(&library).unwrap();
        let paths = paths(dir.path());
        std::fs::create_dir_all(paths.config_file.parent().unwrap()).unwrap();
        let typed = format!("{{\"timeoutMinutes\":45,\"dataDir\":{named},}}");
        for damaged in [
            typed.as_bytes(),
            // A setting of the wrong kind, a file cut short inside the folder's name, and one saved as UTF-16.
            format!("{{\"timeoutMinutes\":\"45\",\"dataDir\":{named}}}").as_bytes(),
            format!("{{\"maxParallel\":6,\"dataDir\":{}", &named[..named.len() - 4]).as_bytes(),
            &typed.encode_utf16().flat_map(u16::to_le_bytes).collect::<Vec<_>>(),
        ] {
            std::fs::write(&paths.config_file, damaged).unwrap();
            let shown = String::from_utf8_lossy(damaged);
            let why = opens(&paths).expect_err(&format!("another library opened with {shown}"));
            assert!(why.contains("Custom library folder unavailable") && why.contains("desktop.json"), "{why}");
            assert!(!paths.default_data_dir.exists(), "an empty library was made with {shown}");
            // Nor is it saved over, which would lose the folder for good.
            assert!(AppConfig::load(&paths.config_file).change(&paths.config_file, false, |next| next.max_parallel = Some(6)).is_err());
            assert_eq!(std::fs::read(&paths.config_file).unwrap(), damaged);
            assert_eq!(std::fs::read(dir.path().join("config").join("desktop.json.invalid")).unwrap(), damaged);
        }
        // Put right, the library opens again.
        std::fs::write(&paths.config_file, typed.replace(",}", "}")).unwrap();
        assert_eq!(opens(&paths), Ok(library));
    }

    #[test]
    fn a_damaged_settings_file_that_names_no_library_opens_the_default_one() {
        for damaged in ["", "{\"timeoutMinutes\":45,}", "{\"models\":{},\"maxPar"] {
            let dir = tempfile::tempdir().unwrap();
            let paths = paths(dir.path());
            std::fs::create_dir_all(paths.config_file.parent().unwrap()).unwrap();
            std::fs::write(&paths.config_file, damaged).unwrap();
            assert_eq!(opens(&paths), Ok(paths.default_data_dir.clone()), "{damaged:?}");
            AppConfig::load(&paths.config_file).change(&paths.config_file, false, |next| next.max_parallel = Some(6)).unwrap();
            assert_eq!(AppConfig::load(&paths.config_file).max_parallel, Some(6));
            assert_eq!(std::fs::read_to_string(dir.path().join("config").join("desktop.json.invalid")).unwrap(), damaged);
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_settings_file_kept_from_scarlet_is_asked_for_again_and_never_saved_over() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let library = dir.path().join("Scarlet Library");
        std::fs::create_dir(&library).unwrap();
        let paths = paths(dir.path());
        AppConfig { data_dir: Some(library.to_string_lossy().into_owned()), ..Default::default() }.save(&paths.config_file).unwrap();
        let saved = std::fs::read_to_string(&paths.config_file).unwrap();
        let mode = |mode| std::fs::set_permissions(&paths.config_file, std::fs::Permissions::from_mode(mode)).unwrap();
        mode(0o000);
        // Root reads any file, so there is nothing to see there.
        if std::fs::read_to_string(&paths.config_file).is_ok() {
            return;
        }
        // For a moment, as a virus scanner on Windows does.
        let opened = std::thread::scope(|scope| {
            scope.spawn(|| {
                std::thread::sleep(std::time::Duration::from_millis(20));
                mode(0o600);
            });
            opens(&paths)
        });
        assert_eq!(opened, Ok(library.clone()));

        // For good.
        mode(0o000);
        let why = opens(&paths).expect_err("another library opened");
        assert!(why.contains("Custom library folder unavailable") && why.contains("desktop.json"), "{why}");
        // Its code would have the start screen show what Windows says about a folder instead.
        assert!(!why.contains("os error"), "{why}");
        assert!(!paths.default_data_dir.exists(), "an empty library was made");
        // Read before it was kept away, or not: either way it stays as it is.
        for mut config in [AppConfig { max_parallel: Some(2), ..Default::default() }, AppConfig::load(&paths.config_file)] {
            assert!(config.change(&paths.config_file, false, |next| next.max_parallel = Some(6)).is_err());
            assert_ne!(config.max_parallel, Some(6));
        }
        mode(0o600);
        assert_eq!(std::fs::read_to_string(&paths.config_file).unwrap(), saved);
        assert_eq!(opens(&paths), Ok(library));
    }

    #[test]
    fn two_open_scarlets_each_change_only_their_own_setting() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("desktop.json");
        for library_first in [true, false] {
            AppConfig { stall_minutes: Some(5), ..Default::default() }.save(&file).unwrap();
            // Both opened before either changed anything.
            let (mut one, mut two) = (AppConfig::load(&file), AppConfig::load(&file));
            let mut library = || one.change(&file, false, |next| next.data_dir = Some("/drive/Scarlet Library".into())).unwrap();
            if library_first { library(); }
            two.change(&file, false, |next| next.max_parallel = Some(6)).unwrap();
            if !library_first { library(); }
            let kept = AppConfig::load(&file);
            assert_eq!((kept.data_dir.as_deref(), kept.max_parallel, kept.stall_minutes), (Some("/drive/Scarlet Library"), Some(6), Some(5)));
        }
        // With no file there anymore, what this one knows is saved.
        let mut open = AppConfig::load(&file);
        std::fs::remove_file(&file).unwrap();
        open.change(&file, false, |next| next.max_parallel = Some(2)).unwrap();
        let saved = AppConfig::load(&file);
        assert_eq!((saved.data_dir.as_deref(), saved.max_parallel), (Some("/drive/Scarlet Library"), Some(2)));
    }

    #[test]
    fn workspace_preferences_follow_this_app_across_restarts_and_replacement() {
        let dir = tempfile::tempdir().unwrap();
        let first = paths(dir.path());
        assert_eq!(first.workspace_preferences(), None);
        let saved = BTreeMap::from([
            ("scarlet.drafts.v1".into(), "{\"draft\":\"Résumé 🎞️\"}".into()),
            ("scarlet.lastPlace".into(), "/p/project?t=2.3".into()),
            ("scarlet.empty".into(), String::new()),
        ]);
        first.save_workspace_preferences(&saved).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(first.workspace_preferences_file()).unwrap().permissions().mode() & 0o077, 0);
        }
        AppConfig::default().save(&first.config_file).unwrap();
        let next = paths(dir.path());
        next.set_data_dir(dir.path().join("another-library"));
        assert_eq!(next.workspace_preferences(), Some(saved));
        assert_eq!(paths(&dir.path().join("another-app")).workspace_preferences(), None);
        // A clear is a complete replacement, so deleted drafts cannot reappear on a later upgrade.
        next.save_workspace_preferences(&BTreeMap::new()).unwrap();
        assert_eq!(first.workspace_preferences(), Some(BTreeMap::new()));
    }

    #[test]
    fn invalid_workspace_preferences_do_not_replace_a_good_copy_or_escape_to_logs() {
        crate::util::test_log::capture();
        let dir = tempfile::tempdir().unwrap();
        let p = paths(dir.path());
        let initial = BTreeMap::from([("scarlet.lastProject".into(), "project".into())]);
        p.save_workspace_preferences(&initial).unwrap();
        let mut mixed = initial.clone();
        mixed.insert("scarletOther".into(), "private-draft-3184".into());
        assert!(p.save_workspace_preferences(&mixed).is_err());
        let too_big = BTreeMap::from([("scarlet.drafts.v1".into(), "a".repeat(MAX_WORKSPACE_BYTES))]);
        assert!(p.save_workspace_preferences(&too_big).is_err());
        assert_eq!(p.workspace_preferences(), Some(initial));

        let file = p.workspace_preferences_file();
        for broken in [r#"{"scarlet.field":"private-draft-3184","#, r#"{"scarlet.field":false}"#, r#"{"unrelated":"private-draft-3184"}"#] {
            std::fs::write(&file, broken).unwrap();
            assert_eq!(p.workspace_preferences(), None);
            assert_eq!(std::fs::read_to_string(&file).unwrap(), broken);
        }
        std::fs::write(&file, serde_json::to_vec(&too_big).unwrap()).unwrap();
        assert_eq!(p.workspace_preferences(), None);
        assert!(crate::util::test_log::find(&["private-draft-3184"]).is_none());
    }

    #[test]
    fn remembers_shortcut_settings_and_custom_presets_across_launches() {
        let dir = tempfile::tempdir().unwrap();
        let first = paths(dir.path());
        assert!(first.shortcuts().is_none());

        let saved = serde_json::json!({
            "preset": "preset_premiere",
            "overrides": {
                "keep": "G",
                "reject": null
            },
            "wheelZoom": "alt",
            "wheelPan": "scroll",
            "stepBackMs": 5000,
            "customPresets": [
                {
                    "id": "preset_premiere",
                    "name": "Premiere Pro",
                    "bindings": {
                        "playPause": "Space",
                        "shuttleBack": "J",
                        "shuttleStop": "K",
                        "shuttleForward": "L"
                    },
                    "wheelZoom": "alt",
                    "stepBackMs": 2500,
                    "wheelPan": "scroll"
                }
            ]
        });
        let parsed: ShortcutSettings = serde_json::from_value(saved.clone()).unwrap();
        first.save_shortcuts(&parsed).unwrap();

        // Saving desktop.json (for example from an older release) leaves shortcuts.json intact.
        AppConfig::default().save(&first.config_file).unwrap();

        let next = paths(dir.path());
        let loaded = next.shortcuts().expect("shortcuts should load after restart");
        assert_eq!(serde_json::to_value(&loaded).unwrap(), saved);

        // Pretty-printed JSON with trailing newline and no leftover temp files.
        let text = std::fs::read_to_string(first.shortcuts_file()).unwrap();
        assert!(text.ends_with("}\n"), "{text}");

        // A UTF-8 BOM (for example from Notepad) still loads cleanly.
        std::fs::write(first.shortcuts_file(), format!("\u{feff}{text}")).unwrap();
        assert_eq!(next.shortcuts(), Some(loaded));
    }

    #[test]
    fn keeps_unreadable_shortcut_settings_aside_before_defaults_take_over() {
        crate::util::test_log::capture();
        let dir = tempfile::tempdir().unwrap();
        let p = paths(dir.path());
        // Missing file on first launch returns None silently.
        assert!(p.shortcuts().is_none());
        assert!(crate::util::test_log::find(&["shortcuts.json"]).is_none());

        let file = p.shortcuts_file();
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        let broken = "{\"preset\":\"jkl\",}";
        std::fs::write(&file, broken).unwrap();
        assert!(p.shortcuts().is_none());
        assert_eq!(std::fs::read_to_string(file.with_file_name("shortcuts.json.invalid")).unwrap(), broken);
        let (level, _) = crate::util::test_log::find(&["shortcuts.json", "unreadable"]).expect("broken shortcuts.json was not logged");
        assert_eq!(level, log::Level::Warn);
    }

    #[test]
    fn rejects_oversized_shortcut_settings_without_clobbering_saved_file() {
        let dir = tempfile::tempdir().unwrap();
        let p = paths(dir.path());
        let initial = ShortcutSettings { preset: "jkl".into(), ..Default::default() };
        p.save_shortcuts(&initial).unwrap();

        let huge = ShortcutSettings {
            preset: "x".repeat(MAX_SHORTCUTS_BYTES + 1024),
            ..Default::default()
        };
        assert!(p.save_shortcuts(&huge).is_err());
        assert_eq!(p.shortcuts(), Some(initial));
    }
}
