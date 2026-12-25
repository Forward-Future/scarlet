//! Disk accounting and custom library location management. All project paths are derived from the local library.
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{self, Read},
    path::{Component, Path, PathBuf},
    sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex},
    time::Duration,
};
use tauri::{AppHandle, State};
use crate::{config::{AppConfig, Paths}, AppState};

const SQLITE_HEADER: &[u8; 16] = b"SQLite format 3\0";
const MOVE_HEADROOM_BYTES: u64 = 256 * 1024 * 1024;
const LIBRARY_SUBDIR_NAME: &str = "Scarlet Library";
static CHANGING_LIBRARY: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Whether a library move, switch, reset, or startup move cleanup is currently running here. One another Scarlet is
/// making goes on when this one quits.
pub fn is_changing_library(library: &LibraryHold) -> bool {
    CHANGING_LIBRARY.try_lock().is_err() && !library.waits()
}

const MOVE_JOURNAL_NAME: &str = ".scarlet-library-move.json";
const MOVE_INCOMPLETE_MARKER: &str = ".scarlet-move-incomplete";
const COPY_TEMP_PREFIX: &str = ".scarlet-move-partial-";
const LIBRARY_HOLD_NAME: &str = ".scarlet-library.lock";

/// Every open Scarlet shares a hold on one file beside the settings, and one that moves the library holds it alone:
/// the others would go on working in files it is about to delete. The system lets go of it when a Scarlet ends, however
/// it ends. Nothing reads or writes the file, since Windows keeps others out of a held one.
pub struct LibraryHold {
    /// None where the file can't be made. Scarlet then opens, and moves the library, as if no other were open.
    file: Option<fs::File>,
    /// Another Scarlet was moving the library when this one opened, and may be still.
    waiting: AtomicBool,
}

impl LibraryHold {
    pub(crate) fn take(config_file: &Path) -> Arc<Self> {
        let file = config_file.parent().map_or(Ok(()), fs::create_dir_all).and_then(|_| {
            fs::OpenOptions::new().read(true).write(true).create(true).truncate(false).open(config_file.with_file_name(LIBRARY_HOLD_NAME))
        }).inspect_err(|e| log::warn!("storage: can't tell when Scarlet is open elsewhere: {e}")).ok();
        let waiting = file.as_ref().is_some_and(|file| match retry_try_lock(|| file.try_lock_shared()) {
            Ok(()) => false,
            Err(fs::TryLockError::WouldBlock) => true,
            Err(fs::TryLockError::Error(e)) => {
                log::warn!("storage: couldn't take shared library hold: {e}");
                false
            }
        });
        Arc::new(Self { file, waiting: waiting.into() })
    }

    fn waits(&self) -> bool { self.waiting.load(Ordering::SeqCst) }

    /// Waits while another Scarlet moves the library.
    fn share(&self) {
        let Some(file) = &self.file else { return; };
        while file.lock_shared().is_err_and(|e| e.kind() == io::ErrorKind::Interrupted) {}
    }

    /// None while Scarlet is also open elsewhere or the lock cannot be acquired safely.
    fn alone(self: &Arc<Self>) -> Option<SoleHold> {
        if let Some(file) = &self.file {
            // One file can't be held both ways on every system, so the shared hold goes first.
            let _ = file.unlock();
            match retry_try_lock(|| file.try_lock()) {
                Ok(()) => {}
                Err(fs::TryLockError::WouldBlock) => {
                    self.share();
                    return None;
                }
                Err(fs::TryLockError::Error(e)) => {
                    log::warn!("storage: couldn't take exclusive library hold: {e}");
                    self.share();
                    return None;
                }
            }
        }
        Some(SoleHold(self.clone()))
    }
}

fn retry_try_lock(mut lock: impl FnMut() -> Result<(), fs::TryLockError>) -> Result<(), fs::TryLockError> {
    loop {
        match lock() {
            Err(fs::TryLockError::Error(e)) if e.kind() == io::ErrorKind::Interrupted => continue,
            other => return other,
        }
    }
}

/// What a move needs. Dropping it shares the hold again.
struct SoleHold(Arc<LibraryHold>);

impl Drop for SoleHold {
    fn drop(&mut self) {
        if let Some(file) = &self.0.file { let _ = file.unlock(); }
        self.0.share();
    }
}

/// Only a move deletes the folder it leaves, so only a move needs every other Scarlet closed.
fn hold_for_change(library: &Arc<LibraryHold>, mode: &str) -> Result<Option<SoleHold>, String> {
    if mode != "move" { return Ok(None); }
    library.alone().map(Some).ok_or_else(|| "Scarlet is also open in another window. Close it, then move the library.".into())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingLibraryMove {
    source: PathBuf,
    destination: PathBuf,
    is_default: bool,
    /// "copying" while copying files & switching config, "cleaning_source" once config points at destination.
    phase: String,
}

fn move_journal_path(config_file: &Path) -> PathBuf {
    config_file.parent().unwrap_or_else(|| Path::new(".")).join(MOVE_JOURNAL_NAME)
}

fn write_move_journal(config_file: &Path, entry: &PendingLibraryMove) -> io::Result<()> {
    let bytes = serde_json::to_vec(entry).map_err(io::Error::other)?;
    crate::util::write_file_atomic(&move_journal_path(config_file), &bytes, true)
}

fn read_move_journal(config_file: &Path) -> Option<PendingLibraryMove> {
    let raw = fs::read(move_journal_path(config_file)).ok()?;
    serde_json::from_slice(&raw).ok()
}

fn clear_move_journal(config_file: &Path) {
    let _ = fs::remove_file(move_journal_path(config_file));
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnusedGraphicFiles {
    media_file: String,
    #[serde(default)]
    graphic_dir: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFiles {
    id: String,
    deleted_at: Option<String>,
    #[serde(default)]
    segments: Vec<String>,
    #[serde(default)]
    renders: Vec<String>,
    #[serde(default)]
    proxies: Vec<String>,
    #[serde(default)]
    unused_graphics: Vec<UnusedGraphicFiles>,
}

fn is_zero(v: &u64) -> bool {
    *v == 0
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Size {
    bytes: u64,
    files: u64,
    estimated: bool,
    #[serde(skip_serializing_if = "is_zero")]
    shared_bytes: u64,
    #[serde(skip_serializing_if = "is_zero")]
    segment_bytes: u64,
    #[serde(skip_serializing_if = "is_zero")]
    render_bytes: u64,
    #[serde(skip_serializing_if = "is_zero")]
    proxy_bytes: u64,
    #[serde(skip_serializing_if = "is_zero")]
    graphic_bytes: u64,
    #[cfg(unix)]
    #[serde(skip)]
    links: HashMap<(u64, u64), (u64, u64, u64)>,
}

#[cfg(target_os = "macos")]
fn private_size(path: &Path) -> Option<u64> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    let path = CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut attr = libc::attrlist {
        bitmapcount: 5, reserved: 0, commonattr: libc::ATTR_CMN_RETURNED_ATTRS,
        volattr: 0, dirattr: 0, fileattr: 0, forkattr: libc::ATTR_CMNEXT_PRIVATESIZE,
    };
    // getattrlist packs the returned bitmap and 64-bit private size on 4-byte boundaries.
    let mut data = [0u32; 8];
    let rc = unsafe { libc::getattrlist(path.as_ptr(), (&mut attr as *mut libc::attrlist).cast(),
        data.as_mut_ptr().cast(), std::mem::size_of_val(&data),
        libc::FSOPT_ATTR_CMN_EXTENDED | libc::FSOPT_NOFOLLOW) };
    (rc == 0 && data[0] == 32 && data[5] & libc::ATTR_CMNEXT_PRIVATESIZE != 0)
        .then(|| u64::from(data[6]) | (u64::from(data[7]) << 32))
}

#[cfg(not(target_os = "macos"))]
fn private_size(_: &Path) -> Option<u64> { None }

fn linked(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    { use std::os::windows::fs::MetadataExt; meta.file_attributes() & 0x400 != 0 }
    #[cfg(not(windows))]
    { meta.file_type().is_symlink() }
}

#[cfg(target_os = "macos")]
fn link_shared_size(meta: &fs::Metadata) -> u64 {
    use std::os::unix::fs::MetadataExt;
    meta.blocks().saturating_mul(512)
}

#[cfg(all(unix, not(target_os = "macos")))]
fn link_shared_size(meta: &fs::Metadata) -> u64 { meta.len() }

impl Size {
    fn measure(&mut self, path: &Path) -> io::Result<()> {
        let meta = match fs::symlink_metadata(path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            other => other?,
        };
        if linked(&meta) { return Ok(()); }
        if meta.is_dir() {
            // The engine may delete files while this runs. A vanished entry is simply not counted.
            let entries = match fs::read_dir(path) {
                Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
                other => other?,
            };
            for entry in entries {
                match entry {
                    Ok(entry) => self.measure(&entry.path())?,
                    Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                    Err(e) => return Err(e),
                }
            }
        } else if meta.is_file() {
            self.files += 1;
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if meta.nlink() > 1 {
                    let entry = self.links.entry((meta.dev(), meta.ino())).or_insert_with(|| (0, meta.nlink(), link_shared_size(&meta)));
                    entry.0 += 1;
                    if entry.0 < entry.1 { return Ok(()); }
                }
            }
            match private_size(path) {
                Some(n) => {
                    self.bytes += n;
                    #[cfg(target_os = "macos")]
                    {
                        self.shared_bytes += link_shared_size(&meta).saturating_sub(n);
                    }
                }
                None => { self.estimated = true; self.bytes += meta.len(); }
            }
        }
        Ok(())
    }

    #[cfg(unix)]
    fn count_external_links(&mut self) {
        for &(seen, nlink, bytes) in self.links.values() {
            if seen < nlink { self.shared_bytes += bytes; }
        }
    }

    #[cfg(not(unix))]
    fn count_external_links(&mut self) {}
}

fn plain_dir(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(m) => Ok(m.is_dir() && !linked(&m)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

fn single_name(s: &str) -> bool {
    let mut parts = Path::new(s).components();
    matches!(parts.next(), Some(Component::Normal(n)) if n == s) && parts.next().is_none()
}

fn measure_named_files(size: &mut Size, folder: &Path, names: &[String], label: &str, allow_dirs: bool) -> io::Result<u64> {
    let before = size.bytes;
    if !names.is_empty() && plain_dir(folder)? {
        for name in names {
            if !single_name(name) {
                return Err(io::Error::new(io::ErrorKind::InvalidInput, format!("Invalid {label} name")));
            }
            let entry = folder.join(name);
            // A replaced file/link must never expand the scope of this scan.
            if let Ok(meta) = entry.symlink_metadata() {
                if !linked(&meta) && (meta.is_file() || (allow_dirs && meta.is_dir())) {
                    size.measure(&entry)?;
                }
            }
        }
    }
    Ok(size.bytes.saturating_sub(before))
}

fn measure_projects(data: &Path, projects: Vec<ProjectFiles>) -> io::Result<HashMap<String, Size>> {
    let base = data.join("projects");
    let library_exists = plain_dir(&base)?;
    let mut out = HashMap::new();
    for p in projects {
        if !single_name(&p.id) { return Err(io::Error::new(io::ErrorKind::InvalidInput, "Invalid project ID")); }
        // Validate every supplied name even if the folder isn't present yet.
        for name in &p.segments {
            if !single_name(name) { return Err(io::Error::new(io::ErrorKind::InvalidInput, "Invalid segment name")); }
        }
        for name in &p.renders {
            if !single_name(name) { return Err(io::Error::new(io::ErrorKind::InvalidInput, "Invalid render name")); }
        }
        for name in &p.proxies {
            if !single_name(name) { return Err(io::Error::new(io::ErrorKind::InvalidInput, "Invalid proxy name")); }
        }
        for g in &p.unused_graphics {
            if !single_name(&g.media_file) { return Err(io::Error::new(io::ErrorKind::InvalidInput, "Invalid graphic file name")); }
            if let Some(ref gd) = g.graphic_dir {
                if !single_name(gd) { return Err(io::Error::new(io::ErrorKind::InvalidInput, "Invalid graphic directory name")); }
            }
        }
        let dir = base.join(&p.id);
        let mut size = Size::default();
        if library_exists && plain_dir(&dir)? {
            if p.deleted_at.is_some() {
                size.measure(&dir)?;
                size.count_external_links();
            } else {
                size.segment_bytes = measure_named_files(&mut size, &dir.join("segments"), &p.segments, "segment", false)?;
                size.render_bytes = measure_named_files(&mut size, &dir.join("renders"), &p.renders, "render", false)?;
                size.proxy_bytes = measure_named_files(&mut size, &dir.join("proxies"), &p.proxies, "proxy", true)?;
                if !p.unused_graphics.is_empty() {
                    let before = size.bytes;
                    let media_dir = dir.join("media");
                    let graphics_dir = dir.join("graphics");
                    let has_media = plain_dir(&media_dir)?;
                    let has_graphics = plain_dir(&graphics_dir)?;
                    for g in &p.unused_graphics {
                        if has_media {
                            let f = media_dir.join(&g.media_file);
                            if f.symlink_metadata().is_ok_and(|m| m.is_file() && !linked(&m)) {
                                size.measure(&f)?;
                            }
                        }
                        if has_graphics {
                            if let Some(ref gd) = g.graphic_dir {
                                let d = graphics_dir.join(gd);
                                if d.symlink_metadata().is_ok_and(|m| m.is_dir() && !linked(&m)) {
                                    size.measure(&d)?;
                                }
                            }
                        }
                    }
                    size.graphic_bytes = size.bytes.saturating_sub(before);
                }
            }
        }
        out.insert(p.id, size);
    }
    Ok(out)
}

#[tauri::command]
pub async fn measure_project_storage(state: State<'_, AppState>, projects: Vec<ProjectFiles>) -> Result<HashMap<String, Size>, String> {
    let data = state.paths.data_dir();
    let started = std::time::Instant::now();
    let measured = tauri::async_runtime::spawn_blocking(move || measure_projects(&data, projects))
        .await.map_err(|e| e.to_string())?.map_err(|e| e.to_string());
    let took = crate::util::human_duration(started.elapsed());
    match &measured {
        Ok(sizes) => log::info!("storage: measured {} project(s), {} files, {} bytes in {took}",
            sizes.len(), sizes.values().map(|s| s.files).sum::<u64>(), sizes.values().map(|s| s.bytes).sum::<u64>()),
        Err(e) => log::warn!("storage: measuring projects failed after {took}: {e}"),
    }
    measured
}

// ---------------------------------------------------------------------------
// Custom library location (move / switch / reset)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LibraryTargetInfo {
    /// "empty" | "existing_library" | "same"
    pub kind: String,
    pub target_path: String,
    pub library_bytes: u64,
    pub target_free_bytes: u64,
    pub enough_space: bool,
}

fn nearest_existing_dir(path: &Path) -> Option<PathBuf> {
    let mut cur = Some(path);
    while let Some(p) = cur {
        if fs::symlink_metadata(p).is_ok_and(|m| m.is_dir() && !linked(&m)) {
            return Some(p.to_path_buf());
        }
        cur = p.parent();
    }
    None
}

#[cfg(unix)]
pub(crate) fn free_disk_bytes(path: &Path) -> io::Result<u64> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    let anchor = nearest_existing_dir(path).ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "Destination drive not found"))?;
    let cpath = CString::new(anchor.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "Invalid path"))?;
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::statvfs(cpath.as_ptr(), &mut stat) };
    if rc != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((stat.f_bavail as u64).saturating_mul(stat.f_frsize as u64))
}

#[cfg(windows)]
pub(crate) fn free_disk_bytes(path: &Path) -> io::Result<u64> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let anchor = nearest_existing_dir(path).ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "Destination drive not found"))?;
    let wide: Vec<u16> = anchor.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut free_avail: u64 = 0;
    let mut total: u64 = 0;
    let mut total_free: u64 = 0;
    let ok = unsafe { GetDiskFreeSpaceExW(wide.as_ptr(), &mut free_avail, &mut total, &mut total_free) };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(free_avail)
}

/// A Mac's network drives take the files of a library, and then Scarlet can't open it there.
fn on_network_drive(path: &Path) -> bool {
    #[cfg(target_os = "macos")]
    {
        use std::{ffi::CString, os::unix::ffi::OsStrExt};
        let Some(anchor) = nearest_existing_dir(path).and_then(|dir| CString::new(dir.as_os_str().as_bytes()).ok()) else { return false; };
        let mut drive: libc::statfs = unsafe { std::mem::zeroed() };
        let rc = unsafe { libc::statfs(anchor.as_ptr(), &mut drive) };
        rc == 0 && drive.f_flags & libc::MNT_LOCAL as u32 == 0
    }
    #[cfg(not(target_os = "macos"))]
    { let _ = path; false }
}

fn has_sqlite_header(path: &Path) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else { return false; };
    if !meta.is_file() || linked(&meta) {
        return false;
    }
    let Ok(mut f) = fs::File::open(path) else { return false; };
    let mut header = [0u8; 16];
    f.read_exact(&mut header).is_ok() && &header == SQLITE_HEADER
}

/// Mirrors `canTightenLibraryPermissions` in `apps/server/src/paths.ts`.
fn is_scarlet_library(dir: &Path) -> bool {
    if !plain_dir(dir).unwrap_or(false) {
        return false;
    }
    if dir.join(MOVE_INCOMPLETE_MARKER).symlink_metadata().is_ok() {
        return false;
    }
    let db = dir.join("scarlet.db");
    if !has_sqlite_header(&db) {
        return false;
    }
    let Ok(entries) = fs::read_dir(dir) else { return false; };
    let names: Vec<String> = entries
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    let only_db_files = names.iter().all(|n| matches!(n.as_str(), "scarlet.db" | "scarlet.db-wal" | "scarlet.db-shm"));
    if only_db_files {
        return true;
    }
    plain_dir(&dir.join("tmp")).unwrap_or(false) && plain_dir(&dir.join("skills")).unwrap_or(false)
}

// macOS writes these by itself: how Finder last showed a folder, and that a folder's name is shown translated.
const FINDER_VIEW: &str = ".DS_Store";
const SYSTEM_FILES: [&str; 2] = [FINDER_VIEW, ".localized"];

/// Whether this is a file with exactly one of these names, or the file macOS keeps the attributes of one in.
fn made_by_system(path: &Path, names: &[&str]) -> bool {
    let named = |file: &Path| names.iter().any(|name| file.file_name() == Some(std::ffi::OsStr::new(name)));
    // Finder deletes the old one before it writes the new one, so a listed one can be gone for a moment.
    if named(path) { return fs::symlink_metadata(path).map_or(true, |meta| meta.is_file()); }
    attributes_of(path).is_some_and(|file| named(&file))
}

/// Whether a folder lists this as one of the system's files. Finder may be replacing it just now, so the file itself isn't
/// asked: Windows refuses to answer about one on its way out.
fn listed_system_file(entry: &fs::DirEntry) -> bool {
    SYSTEM_FILES.iter().any(|name| entry.file_name() == *name) && entry.file_type().is_ok_and(|kind| kind.is_file())
}

/// A folder Finder has shown still looks empty there. One with a translated name is the system's own, such as Movies,
/// and a library would lie loose in it.
fn is_empty_dir(dir: &Path) -> io::Result<bool> {
    for entry in fs::read_dir(dir)? {
        if !made_by_system(&entry?.path(), &[FINDER_VIEW]) { return Ok(false); }
    }
    Ok(true)
}

fn canonical_best_effort(path: &Path) -> PathBuf {
    if let Ok(c) = fs::canonicalize(path) {
        return c;
    }
    if let (Some(parent), Some(name)) = (path.parent(), path.file_name()) {
        return canonical_best_effort(parent).join(name);
    }
    path.to_path_buf()
}

fn is_shared_root(dir: &Path, home: &Path) -> bool {
    if dir.parent().is_none() {
        return true;
    }
    #[cfg(target_os = "macos")]
    if dir == Path::new("/Volumes") {
        return true;
    }
    let cand = canonical_best_effort(dir);
    let shared = [home.to_path_buf(), std::env::temp_dir()];
    shared.iter().any(|s| canonical_best_effort(s) == cand)
}

fn probe_writable(dir: &Path) -> Result<(), String> {
    let anchor = nearest_existing_dir(dir).ok_or_else(|| "That drive or folder isn’t available.".to_string())?;
    let probe = anchor.join(format!(".scarlet-probe-{}", uuid::Uuid::new_v4()));
    let result = crate::config::private_directory(&probe);
    let _ = fs::remove_dir_all(&probe);
    result.map_err(|e| {
        #[cfg(windows)]
        {
            let msg = format!("{e:#}");
            if msg.contains("restrict workspace permissions") {
                return "This drive doesn’t support private folder permissions. Choose an NTFS drive or folder on Windows.".into();
            }
        }
        format!("Scarlet can’t write to that folder: {e}")
    })
}

/// Why what the editor picked can't hold the library, or None when it is an ordinary folder. Windows marks OneDrive's
/// own folders as it marks a link (`linked`), and the engine opens no library with one in it.
fn not_for_a_library(link: bool, marked: bool, folder: bool) -> Option<&'static str> {
    if marked && !link && folder {
        return Some("Your library can’t be in OneDrive or another cloud folder. Choose a folder on this computer or an external drive.");
    }
    (link || marked || !folder).then_some("Choose a real folder, not a file or shortcut.")
}

fn resolve_library_target(current: &Path, picked: &Path, home: &Path) -> Result<LibraryTargetInfo, String> {
    if !picked.is_absolute() {
        return Err("Choose a folder on a local or external drive.".into());
    }
    let meta = fs::symlink_metadata(picked).map_err(|_| "That folder doesn’t exist.".to_string())?;
    if let Some(reason) = not_for_a_library(meta.file_type().is_symlink(), linked(&meta), meta.is_dir()) {
        return Err(reason.into());
    }

    let same = |target: &Path| LibraryTargetInfo {
        kind: "same".into(),
        target_path: target.to_string_lossy().into_owned(),
        library_bytes: library_copy_bytes(current).unwrap_or(0),
        target_free_bytes: free_disk_bytes(target).unwrap_or(0),
        enough_space: true,
    };
    let cur_canon = canonical_best_effort(current);
    let picked_canon = canonical_best_effort(picked);

    if picked_canon == cur_canon {
        return Ok(same(picked));
    }

    let (target, kind) = if !is_shared_root(picked, home) && is_scarlet_library(picked) {
        (picked.to_path_buf(), "existing_library")
    } else if !is_shared_root(picked, home) && is_empty_dir(picked).map_err(|e| format!("Couldn’t read that folder: {e}"))? {
        (picked.to_path_buf(), "empty")
    } else {
        let sub = picked.join(LIBRARY_SUBDIR_NAME);
        match fs::symlink_metadata(&sub) {
            Ok(m) => {
                if linked(&m) || !m.is_dir() {
                    return Err(format!("“{LIBRARY_SUBDIR_NAME}” inside that folder isn’t a regular folder. Pick a different folder."));
                }
                let sub_canon = canonical_best_effort(&sub);
                if sub_canon == cur_canon {
                    return Ok(same(&sub));
                }
                if is_scarlet_library(&sub) {
                    (sub, "existing_library")
                } else if is_empty_dir(&sub).map_err(|e| format!("Couldn’t read “{LIBRARY_SUBDIR_NAME}”: {e}"))? {
                    (sub, "empty")
                } else {
                    return Err(format!("The folder “{LIBRARY_SUBDIR_NAME}” there already contains other files. Choose an empty folder or another drive."));
                }
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => (sub, "empty"),
            Err(e) => return Err(format!("Couldn’t inspect that folder: {e}")),
        }
    };

    let target_canon = canonical_best_effort(&target);
    if target_canon.starts_with(&cur_canon) || cur_canon.starts_with(&target_canon) {
        return Err("Choose a folder outside your current Scarlet library.".into());
    }
    if kind == "empty" && on_network_drive(&target) {
        return Err("Choose a folder on a local or external drive.".into());
    }

    probe_writable(&target)?;

    let library_bytes = match library_copy_bytes(current) {
        Ok(bytes) => bytes,
        Err(_) if kind == "existing_library" => 0,
        Err(e) => return Err(format!("Couldn’t measure the library to copy: {e}")),
    };
    let free = free_disk_bytes(&target).map_err(|e| format!("Couldn’t check free space on that drive: {e}"))?;
    let needed = library_bytes.saturating_add(MOVE_HEADROOM_BYTES);
    let enough_space = kind == "existing_library" || free >= needed;

    Ok(LibraryTargetInfo {
        kind: kind.into(),
        target_path: target.to_string_lossy().into_owned(),
        library_bytes,
        target_free_bytes: free,
        enough_space,
    })
}

// The desktop engine publishes a fresh session and rebuilds the linked-file list from SQLite before
// reporting ready. Like SQLite's shared memory, these root files belong only to the running engine.
// Never transfer old credentials or compare a regenerated file to the previous session's copy.
const REBUILT_ON_OPEN: [&str; 3] = ["scarlet.db-shm", "desktop-session.json", "linked-media.json"];
// Pieces of an edit drawn for a model to watch. The engine clears them each time it opens a library.
const CLEARED_ON_OPEN: &str = "tmp/watch-edit";

/// Visit each entry a library move will copy. Both the space check and the copy use this list.
fn visit_library(root: &Path, relative: &Path, visit: &mut impl FnMut(&Path, &fs::Metadata) -> io::Result<()>) -> io::Result<()> {
    // The engine may delete files while a library is measured. A vanished entry is simply not counted.
    let entries = match fs::read_dir(root.join(relative)) {
        Err(e) if e.kind() == io::ErrorKind::NotFound && !relative.as_os_str().is_empty() => return Ok(()),
        entries => entries?,
    };
    for entry in entries {
        if entry.as_ref().is_ok_and(listed_system_file) { continue; }
        let found = entry.and_then(|entry| fs::symlink_metadata(entry.path()).map(|meta| (entry, meta)));
        let (entry, meta) = match found {
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            found => found?,
        };
        let name = entry.file_name();
        if passed_over(&entry.path(), &meta) { continue; }
        if meta.is_file() && relative.as_os_str().is_empty() && REBUILT_ON_OPEN.iter().any(|n| name == *n) { continue; }
        let path = relative.join(name);
        visit(&path, &meta)?;
        if meta.is_dir() { visit_library(root, &path, visit)?; }
    }
    Ok(())
}

/// What a library move leaves out, wherever it is. A link belongs to the library and moves as a link, never followed.
/// Making one asks for special rights on Windows, so there it stays behind.
fn passed_over(path: &Path, meta: &fs::Metadata) -> bool {
    let link = linked(meta);
    (link && cfg!(windows)) || !(link || meta.is_file() || meta.is_dir()) || made_by_system(path, &SYSTEM_FILES)
        || attributes_of(path).is_some_and(|file| file.symlink_metadata().is_ok())
}

/// The file whose attributes this one holds. macOS keeps them in a "._" file beside it on a drive with no other room for
/// them, such as exFAT, where the two come and go together. A copy of the file brings its attributes along.
fn attributes_of(path: &Path) -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        use std::{ffi::OsStr, os::unix::ffi::OsStrExt};
        let name = path.file_name()?.as_bytes().strip_prefix(b"._")?;
        if !fs::symlink_metadata(path).ok()?.is_file() { return None; }
        let mut kind = [0; 4];
        fs::File::open(path).ok()?.read_exact(&mut kind).ok()?;
        (kind == [0, 5, 0x16, 7]).then(|| path.with_file_name(OsStr::from_bytes(name)))
    }
    #[cfg(not(target_os = "macos"))]
    { let _ = path; None }
}

fn library_copy_bytes(src: &Path) -> io::Result<u64> {
    let mut bytes = 0u64;
    visit_library(src, Path::new(""), &mut |_, meta| {
        if meta.is_file() { bytes = bytes.saturating_add(meta.len()); }
        Ok(())
    })?;
    Ok(bytes)
}

struct LibraryCopy {
    destination: PathBuf,
    // Parents precede their children, including the source root.
    originals: Vec<(PathBuf, fs::Metadata)>,
    // The engine can change its database on open. Other files must still match before cleanup.
    destinations: Vec<(PathBuf, fs::Metadata)>,
}

fn check_unchanged(path: &Path, before: &fs::Metadata) -> io::Result<()> {
    let current = fs::symlink_metadata(path)?;
    #[cfg(unix)]
    let same_file = {
        use std::os::unix::fs::MetadataExt;
        // exFAT gives an empty file a new number each time it is renamed or looked up, and it has nothing in it to lose.
        before.dev() == current.dev() && (before.ino() == current.ino() || before.len() == 0)
    };
    #[cfg(windows)]
    let same_file = {
        use std::os::windows::fs::MetadataExt;
        before.creation_time() == current.creation_time()
    };
    if same_file && linked(before) == linked(&current) && before.file_type() == current.file_type()
        && before.len() == current.len() && before.modified()? == current.modified()? {
        return Ok(());
    }
    Err(io::Error::other(format!("{} changed during the library move.", path.display())))
}

/// Whether nothing came to a folder since it was copied, but for what a move leaves out.
fn nothing_new_in(dir: &Path, listed: &HashSet<&PathBuf>) -> io::Result<bool> {
    if !plain_dir(dir)? { return Ok(false); }
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        if listed.contains(&path) || listed_system_file(&entry) { continue; }
        match fs::symlink_metadata(&path) {
            Ok(meta) if passed_over(&path, &meta) => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            _ => return Ok(false),
        }
    }
    Ok(true)
}

impl LibraryCopy {
    fn verify_source(&self) -> io::Result<()> {
        let listed: HashSet<_> = self.originals.iter().map(|(path, _)| path).collect();
        for (path, meta) in &self.originals {
            let Err(changed) = check_unchanged(path, meta) else { continue; };
            // A file Finder writes into a folder changes the folder as well. What was copied from it is checked by itself.
            if !meta.is_dir() || !nothing_new_in(path, &listed)? { return Err(changed); }
        }
        Ok(())
    }

    /// A drive pulled out takes every copy with it.
    fn check_in_place(&self) -> io::Result<()> {
        if has_sqlite_header(&self.destination.join("scarlet.db")) { return Ok(()); }
        Err(io::Error::other("The new library is no longer there."))
    }

    /// Each original goes only while its own copy is there and whole. One the new library's engine cleared or changed
    /// keeps its original, and only that one.
    fn remove_source(self) -> io::Result<()> {
        let Some((source, _)) = self.originals.first() else { return Ok(()); };
        self.check_in_place()?;
        let copies: HashMap<_, _> = self.destinations.iter().filter_map(|(copy, written)| {
            Some((source.join(copy.strip_prefix(&self.destination).ok()?), (copy, written)))
        }).collect();
        // The database goes first, then its log, and nothing goes without them. What a clean-up leaves then never looks
        // like a whole library, and the next launch can finish one that is cut off: an old database still there would
        // differ from the one Scarlet has opened since.
        let (mut database, files): (Vec<_>, Vec<_>) = self.originals.iter().rev().partition(|(path, _)| database_file(source, path));
        database.sort_by_key(|(path, _)| path);
        for (path, meta) in &database { check_unchanged(path, meta)?; }
        for (path, _) in database {
            self.check_in_place()?;
            fs::remove_file(path).map_err(|e| io::Error::new(e.kind(), format!("{}: {e}", path.display())))?;
        }
        let listed: HashSet<_> = self.originals.iter().map(|(path, _)| path).collect();
        let (mut kept, mut first) = (0, None);
        for (path, meta) in files {
            let removed = if meta.is_dir() { remove_emptied_dir(path, &listed) } else {
                let copied = match copies.get(path) {
                    _ if changes_on_open(source, path) => self.check_in_place(),
                    Some((copy, written)) => check_unchanged(copy, written),
                    None => Err(io::ErrorKind::NotFound.into()),
                };
                // A changed original can mean another engine opened the old library. Leave the rest of it alone.
                if copied.is_ok() { check_unchanged(path, meta)?; }
                copied.and_then(|_| fs::remove_file(path))
            };
            if let Err(e) = removed {
                if !meta.is_dir() { kept += 1; }
                first.get_or_insert_with(|| format!("{}: {e}", path.display()));
            }
        }
        first.map_or(Ok(()), |first| Err(io::Error::other(format!("{kept} of them copied, first {first}"))))
    }
}

/// Files whose copy says nothing about the move, because opening the new library rebuilds or clears it.
fn changes_on_open(root: &Path, file: &Path) -> bool {
    file.starts_with(root.join(CLEARED_ON_OPEN)) || REBUILT_ON_OPEN.iter().any(|name| file == root.join(name))
}

/// A file can arrive even after verification. Never remove an unrecorded entry, unless the system made it and nothing else
/// is left. macOS would: it takes a folder with only "._" files left for an empty one, and deletes them with it. That is
/// fine for those of the files that just went.
fn remove_emptied_dir(dir: &Path, listed: &HashSet<&PathBuf>) -> io::Result<()> {
    let mut systems = Vec::new();
    for left in fs::read_dir(dir)? {
        let left = left?.path();
        if made_by_system(&left, &SYSTEM_FILES) { systems.push(left); continue; }
        let went = attributes_of(&left).is_some_and(|file| listed.contains(&file));
        if !went { return Err(io::ErrorKind::DirectoryNotEmpty.into()); }
    }
    // One that can't go keeps its folder.
    for file in systems { let _ = fs::remove_file(file); }
    fs::remove_dir(dir)
}

// Check even the old session files before removing them. A change can mean another engine opened the source.
fn original_root(src: &Path) -> io::Result<Vec<(PathBuf, fs::Metadata)>> {
    let root = fs::symlink_metadata(src)?;
    if !root.is_dir() || linked(&root) {
        return Err(io::Error::other("The original library folder is unavailable."));
    }
    let mut originals = vec![(src.to_owned(), root)];
    for name in REBUILT_ON_OPEN {
        let file = src.join(name);
        match fs::symlink_metadata(&file) {
            Ok(meta) if meta.is_file() && !linked(&meta) => originals.push((file, meta)),
            Ok(_) => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
    }
    Ok(originals)
}

/// A drive that can't hold links gets the library without this one, and the original link stays where it is.
fn copy_link(from: &Path, to: &Path) -> bool {
    #[cfg(unix)]
    { fs::read_link(from).and_then(|target| std::os::unix::fs::symlink(target, to)).is_ok() }
    #[cfg(not(unix))]
    { let _ = (from, to); false }
}

/// Give a finished copy its name, never replacing a file that is there. Some drives can't do both at once, such as exFAT
/// on a Mac: there the name is taken first, and the copy renamed over it.
fn publish(temp: tempfile::NamedTempFile, to: &Path) -> io::Result<()> {
    let Err(refused) = temp.persist_noclobber(to) else { return Ok(()); };
    if !matches!(refused.error.kind(), io::ErrorKind::Unsupported | io::ErrorKind::PermissionDenied) { return Err(refused.error); }
    fs::OpenOptions::new().write(true).create_new(true).open(to)?;
    refused.file.persist(to).map_err(|e| { let _ = fs::remove_file(to); e.error })?;
    Ok(())
}

/// Create each entry exclusively. On failure, undo only this copy's work, including empty directories it created.
fn copy_library_dir(src: &Path, dst: &Path) -> io::Result<LibraryCopy> {
    let originals = original_root(src)?;
    let mut copied = LibraryCopy { destination: dst.to_owned(), originals, destinations: Vec::new() };
    let mut files = Vec::new();
    let mut dirs = Vec::new();
    let mut builder = fs::DirBuilder::new();
    builder.recursive(false);
    #[cfg(unix)]
    { use std::os::unix::fs::DirBuilderExt; builder.mode(0o700); }
    match builder.create(dst) {
        Ok(()) => dirs.push(dst.to_path_buf()),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists && plain_dir(dst)? && is_empty_dir(dst)? => {}
        Err(e) => return Err(e),
    }
    let copy = (|| {
        crate::config::private_directory(dst).map_err(io::Error::other)?;
        let marker = dst.join(MOVE_INCOMPLETE_MARKER);
        let _ = fs::write(&marker, b"in-progress");
        visit_library(src, Path::new(""), &mut |path, meta| {
            let from = src.join(path);
            let to = dst.join(path);
            if meta.is_dir() {
                builder.create(&to)?;
                dirs.push(to);
            } else if linked(meta) {
                if !copy_link(&from, &to) { return Ok(()); }
                let written = fs::symlink_metadata(&to)?;
                files.push((to, written));
            } else {
                let temp = tempfile::Builder::new().prefix(COPY_TEMP_PREFIX).tempfile_in(to.parent().unwrap())?;
                if fs::copy(&from, temp.path())? != meta.len() {
                    return Err(io::Error::other(format!("{} changed while it was being copied.", from.display())));
                }
                let written = temp.as_file().metadata()?;
                publish(temp, &to)?;
                files.push((to, written));
            }
            copied.originals.push((from, meta.clone()));
            Ok(())
        })?;
        verify_copied_library(src, dst)?;
        copied.verify_source()?;
        let _ = fs::remove_file(&marker);
        Ok(())
    })();
    if let Err(error) = copy {
        let _ = fs::remove_file(dst.join(MOVE_INCOMPLETE_MARKER));
        for (file, written) in &files {
            if check_unchanged(file, written).is_ok() { let _ = fs::remove_file(file); }
        }
        // Finder may have shown them meanwhile. Left there, they would keep the next try out of the same place.
        let went = files.iter().map(|(file, _)| file).collect();
        for dir in dirs.iter().rev() { let _ = remove_emptied_dir(dir, &went); }
        return Err(error);
    }
    copied.destinations = files.into_iter().filter(|(file, _)| !database_file(dst, file)).collect();
    Ok(copied)
}

fn database_file(root: &Path, file: &Path) -> bool {
    file.parent() == Some(root) && matches!(file.file_name().and_then(|n| n.to_str()), Some("scarlet.db" | "scarlet.db-wal"))
}

/// Only remove temporary files made specifically for a library move.
fn clean_partial_temps(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else { continue };
        if linked(&meta) { continue; }
        if meta.is_dir() {
            clean_partial_temps(&path);
        } else if meta.is_file() && entry.file_name().to_string_lossy().starts_with(COPY_TEMP_PREFIX) {
            let _ = fs::remove_file(&path);
        }
    }
}

/// Length alone cannot distinguish an interrupted copy from a later edit.
fn same_contents(from: &Path, before: &fs::Metadata, to: &Path) -> io::Result<bool> {
    if linked(before) { return Ok(to.is_symlink() && fs::read_link(from)? == fs::read_link(to)?); }
    let dest = match fs::symlink_metadata(to) {
        Ok(m) if m.is_file() && !linked(&m) && m.len() == before.len() => m,
        Ok(_) => return Ok(false),
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e),
    };
    let (mut a, mut b) = (fs::File::open(from)?, fs::File::open(to)?);
    let (mut left, mut right) = (vec![0; 128 * 1024], vec![0; 128 * 1024]);
    let mut remaining = before.len();
    while remaining > 0 {
        let n = remaining.min(left.len() as u64) as usize;
        a.read_exact(&mut left[..n])?;
        b.read_exact(&mut right[..n])?;
        if left[..n] != right[..n] { return Ok(false); }
        remaining -= n as u64;
    }
    check_unchanged(from, before)?;
    check_unchanged(to, &dest)?;
    Ok(true)
}

/// Work was done in one of the two folders since the copy.
fn differs(message: String) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

/// Finding this out as the drive fills up would take reading everything that was copied before.
fn check_room(src: &Path, dst: &Path) -> io::Result<()> {
    let mut missing = 0u64;
    visit_library(src, Path::new(""), &mut |path, meta| {
        let copied = fs::symlink_metadata(dst.join(path)).is_ok_and(|copy| copy.len() == meta.len());
        if meta.is_file() && !copied { missing = missing.saturating_add(meta.len()); }
        Ok(())
    })?;
    if missing <= free_disk_bytes(dst)? { return Ok(()); }
    Err(io::Error::new(io::ErrorKind::StorageFull, "The new drive has no room for the rest of the library."))
}

/// What a move that is cut off inside `publish` leaves.
fn only_a_name(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| meta.is_file() && meta.len() == 0)
}

/// Opening a library changes its database, so this finds most differences before the recordings are read, which can take
/// as long as copying them did.
fn check_same_database(src: &Path, dst: &Path) -> io::Result<()> {
    let (from, to) = (src.join("scarlet.db"), dst.join("scarlet.db"));
    if !from.try_exists()? || !to.try_exists()? || only_a_name(&to) { return Ok(()); }
    if same_contents(&from, &fs::symlink_metadata(&from)?, &to)? { return Ok(()); }
    Err(differs("One of the libraries was opened since the copy. Both were kept.".into()))
}

/// A different complete file may have changed on either drive. Keep both and stay on the original library.
fn copy_library_dir_resuming(src: &Path, dst: &Path) -> io::Result<LibraryCopy> {
    if on_network_drive(dst) {
        return Err(io::Error::new(io::ErrorKind::Unsupported, "Scarlet can't open a library on a network drive."));
    }
    let originals = original_root(src)?;
    let mut copied = LibraryCopy { destination: dst.to_owned(), originals, destinations: Vec::new() };
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    { use std::os::unix::fs::DirBuilderExt; builder.mode(0o700); }
    builder.create(dst)?;
    crate::config::private_directory(dst).map_err(io::Error::other)?;
    if dst.join("scarlet.db-wal").try_exists()? && !src.join("scarlet.db-wal").try_exists()? {
        return Err(differs("The destination has a different database log. Keeping both libraries.".into()));
    }
    check_same_database(src, dst)?;
    let marker = dst.join(MOVE_INCOMPLETE_MARKER);
    fs::write(&marker, b"in-progress")?;
    clean_partial_temps(dst);
    check_room(src, dst)?;
    visit_library(src, Path::new(""), &mut |path, meta| {
        let from = src.join(path);
        let to = dst.join(path);
        if meta.is_dir() {
            if !plain_dir(&to)? {
                builder.create(&to)?;
            }
        } else {
            if meta.len() > 0 && only_a_name(&to) { fs::remove_file(&to)?; }
            if to.is_symlink() || to.try_exists()? {
                if !same_contents(&from, meta, &to)? {
                    return Err(differs(format!("{} differs between libraries. Both copies were kept.", path.display())));
                }
            } else if linked(meta) {
                if !copy_link(&from, &to) { return Ok(()); }
            } else {
                if let Some(parent) = to.parent() {
                    builder.create(parent)?;
                }
                let temp = tempfile::Builder::new().prefix(COPY_TEMP_PREFIX).tempfile_in(to.parent().unwrap())?;
                if fs::copy(&from, temp.path())? != meta.len() {
                    return Err(io::Error::other(format!("{} changed while it was being copied.", from.display())));
                }
                publish(temp, &to)?;
            }
            if !database_file(dst, &to) {
                copied.destinations.push((to.clone(), fs::symlink_metadata(&to)?));
            }
        }
        copied.originals.push((from, meta.clone()));
        Ok(())
    })?;
    verify_copied_library(src, dst)?;
    copied.verify_source()?;
    // An older Scarlet takes no hold. One making this same move deletes its copies when it finds this one in its way.
    for (path, meta) in &copied.destinations { check_unchanged(path, meta)?; }
    let _ = fs::remove_file(&marker);
    Ok(copied)
}

/// Rebuild the cleanup list before the destination engine opens and changes its database.
/// A changed file may be the only copy of a newer edit. Keep the original library intact in that case.
fn verified_originals(src: &Path, dst: &Path) -> io::Result<LibraryCopy> {
    if !plain_dir(src)? { return Ok(LibraryCopy { destination: dst.to_owned(), originals: Vec::new(), destinations: Vec::new() }); }
    check_same_database(src, dst)?;
    let mut destinations = Vec::new();
    let mut originals = original_root(src)?;
    visit_library(src, Path::new(""), &mut |path, meta| {
        let from = src.join(path);
        let to = dst.join(path);
        if !meta.is_dir() && !changes_on_open(src, &from) {
            if !same_contents(&from, meta, &to)? {
                // Unrelated new files stay put. Never separate the database from its log.
                if to.try_exists()? || path == Path::new("scarlet.db") || path == Path::new("scarlet.db-wal") {
                    return Err(differs("The libraries differ. Keeping the original library.".into()));
                }
                return Ok(());
            }
            if !database_file(dst, &to) { destinations.push((to.clone(), fs::symlink_metadata(&to)?)); }
        }
        originals.push((from, meta.clone()));
        Ok(())
    })?;
    Ok(LibraryCopy { destination: dst.to_owned(), originals, destinations })
}

struct RecoveredMove {
    destination: PathBuf,
    copy: LibraryCopy,
    /// Until the originals are removed.
    _alone: SoleHold,
}

impl RecoveredMove {
    fn finish(self, paths: &Paths, status: &crate::engine::EngineStatus) {
        if status.state != "ready" || paths.data_dir() != self.destination
            || status.data_dir != self.destination.to_string_lossy() { return; }
        if let Err(e) = self.copy.verify_source().and_then(|_| self.copy.remove_source()) {
            log::warn!("storage: kept original files after library recovery: {e}");
        }
        clear_move_journal(&paths.config_file);
    }

    async fn when_open(self, paths: Paths, engine: Arc<crate::engine::EngineManager>) {
        let status = engine.wait_ready(Duration::from_secs(65)).await;
        let _ = tauri::async_runtime::spawn_blocking(move || self.finish(&paths, &status)).await;
    }
}

/// Read the settings, and open the library folder they name from here on.
pub(crate) fn read_settings(paths: &Paths) -> AppConfig {
    let config = AppConfig::load(&paths.config_file);
    paths.set_library(library_folder(&config, &paths.default_data_dir));
    config
}

/// The library folder these settings name, or why they couldn't be read.
fn library_folder(config: &AppConfig, default: &Path) -> Result<PathBuf, String> {
    if let Some(why) = &config.unread { return Err(why.clone()); }
    Ok(config.data_dir.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(PathBuf::from)
        .filter(|p| p.is_absolute()).unwrap_or_else(|| default.to_owned()))
}

/// Start the engine on the library. A move that was cut off is finished first, and one another Scarlet is making is
/// waited for. Either can take as long as copying the library did, so the window is up meanwhile.
pub(crate) fn open_library(state: &AppState) {
    let (paths, config, engine, library) = (state.paths.clone(), state.config.clone(), state.engine.clone(), state.library.clone());
    if !library.waits() && !move_journal_path(&paths.config_file).exists() { return engine.start_solo(); }
    let changing = CHANGING_LIBRARY.try_lock();
    tauri::async_runtime::spawn(async move {
        let _changing = changing;
        let settling = paths.clone();
        let recovered = tauri::async_runtime::spawn_blocking(move || settle_library(&library, &settling, &config)).await;
        engine.restart_with_data_dir().await;
        if let Ok(Some(recovered)) = recovered { recovered.when_open(paths, engine).await; }
    });
}

/// Leaves the library at rest, where the settings say, with no Scarlet moving it.
fn settle_library(library: &Arc<LibraryHold>, paths: &Paths, config: &Mutex<AppConfig>) -> Option<RecoveredMove> {
    if library.waits() {
        log::info!("storage: another Scarlet is moving the library; opening it after that");
        library.share();
        library.waiting.store(false, Ordering::SeqCst);
    }
    let unfinished = move_journal_path(&paths.config_file).exists();
    let alone = if unfinished { library.alone() } else { None };
    if unfinished && alone.is_none() { log::info!("storage: an unfinished library move waits until no other Scarlet is open"); }
    // Another Scarlet's move changes the settings, so they are read again after any wait.
    let mut settings = read_settings(paths);
    // Only they say how far the move got. It waits for a launch that can read them.
    let recovered = alone.filter(|_| settings.unread.is_none())
        .and_then(|alone| resume_pending_library_move(paths, &mut settings, alone));
    // With settings that can't be read, none is opened.
    if let Ok(library) = paths.library() { log::info!("storage: opening the library in {}", library.display()); }
    *config.lock().unwrap() = settings;
    recovered
}

fn paths_overlap(a: &Path, b: &Path) -> bool {
    let (a, b) = (canonical_best_effort(a), canonical_best_effort(b));
    a.starts_with(&b) || b.starts_with(&a)
}

/// Prepare the copy before startup. The engine must open that exact copy before we remove any original.
fn resume_pending_library_move(paths: &Paths, config: &mut AppConfig, alone: SoleHold) -> Option<RecoveredMove> {
    let mut journal = read_move_journal(&paths.config_file)?;
    if paths_overlap(&journal.source, &journal.destination) {
        log::warn!("storage: clearing invalid library move journal with overlapping source and destination");
        clear_move_journal(&paths.config_file);
        return None;
    }
    let location = (!journal.is_default).then(|| journal.destination.to_string_lossy().into_owned());
    // A crash can land between saving the new location and recording the cleanup phase.
    let switched = paths.data_dir() == journal.destination;
    if !switched && (paths.data_dir() != journal.source || journal.phase == "cleaning_source") {
        // A later explicit switch or reset supersedes an unfinished move.
        clear_move_journal(&paths.config_file);
        return None;
    }
    let copy = if switched {
        if !is_scarlet_library(&journal.destination) { return None; }
        verified_originals(&journal.source, &journal.destination)
    } else {
        if !plain_dir(&journal.source).unwrap_or(false) {
            if is_scarlet_library(&journal.destination) {
                if config.change(&paths.config_file, false, |next| next.data_dir = location).is_ok() {
                    paths.set_data_dir(journal.destination);
                    clear_move_journal(&paths.config_file);
                }
            }
            return None;
        }
        if !plain_dir(journal.destination.parent()?).unwrap_or(false) { return None; }
        copy_library_dir_resuming(&journal.source, &journal.destination)
    };
    let copy = match copy {
        Ok(copy) => copy,
        Err(e) => {
            log::warn!("storage: could not finish an interrupted library move, both folders stay: {e}");
            // Another try would end the same way. After any other failure the next launch tries again.
            if matches!(e.kind(), io::ErrorKind::InvalidData | io::ErrorKind::StorageFull | io::ErrorKind::Unsupported) {
                clear_move_journal(&paths.config_file);
            }
            return None;
        }
    };
    if config.data_dir != location {
        if let Err(e) = config.change(&paths.config_file, false, |next| next.data_dir = location) {
            log::warn!("storage: saving the recovered library location failed: {e}");
            return None;
        }
    }
    paths.set_data_dir(journal.destination.clone());
    journal.phase = "cleaning_source".into();
    if let Err(e) = write_move_journal(&paths.config_file, &journal) {
        log::warn!("storage: could not record library cleanup, keeping originals: {e}");
        return None;
    }
    Some(RecoveredMove { destination: journal.destination, copy, _alone: alone })
}

fn verify_copied_library(src: &Path, dst: &Path) -> io::Result<()> {
    let src_db = src.join("scarlet.db");
    if src_db.is_file() {
        let dst_db = dst.join("scarlet.db");
        let src_len = fs::metadata(&src_db)?.len();
        let dst_len = fs::metadata(&dst_db)?.len();
        if src_len != dst_len || !has_sqlite_header(&dst_db) {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "Database verification failed after copying library."));
        }
    }
    Ok(())
}

fn validate_library_move(copy_src: &Path, copy_dst: &Path, home: &Path) -> Result<(), String> {
    let check_root = if copy_dst.try_exists().map_err(|e| e.to_string())? { copy_dst } else {
        copy_dst.parent().ok_or_else(|| "Invalid destination folder.".to_string())?
    };
    let info = resolve_library_target(copy_src, check_root, home)?;
    if canonical_best_effort(Path::new(&info.target_path)) != canonical_best_effort(copy_dst) {
        return Err("That folder changed while the move was waiting. Choose the destination again.".into());
    }
    if info.kind == "same" {
        return Err("Scarlet is already using that folder.".into());
    }
    if info.kind != "empty" {
        return Err("That folder already contains a Scarlet library. Switch to it instead of overwriting it.".into());
    }
    if paths_overlap(copy_src, copy_dst) {
        return Err("Choose a folder outside your current Scarlet library.".into());
    }
    if !info.enough_space {
        return Err("That drive doesn’t have enough free space to copy your library.".into());
    }
    Ok(())
}

fn prepare_library_move_with_journal(
    copy_src: &Path,
    copy_dst: &Path,
    home: &Path,
    journal: Option<(&Path, bool)>,
) -> Result<LibraryCopy, String> {
    validate_library_move(copy_src, copy_dst, home)?;
    if let Some((config_file, is_default)) = journal {
        let _ = write_move_journal(config_file, &PendingLibraryMove {
            source: copy_src.to_path_buf(),
            destination: copy_dst.to_path_buf(),
            is_default,
            phase: "copying".into(),
        });
    }
    match copy_library_dir(copy_src, copy_dst).map_err(|e| format!("Couldn’t finish copying your library: {e}")) {
        Ok(copy) => Ok(copy),
        Err(err) => {
            if let Some((config_file, _)) = journal { clear_move_journal(config_file); }
            Err(err)
        }
    }
}

#[cfg(test)]
fn prepare_library_move(copy_src: &Path, copy_dst: &Path, home: &Path) -> Result<LibraryCopy, String> {
    prepare_library_move_with_journal(copy_src, copy_dst, home, None)
}

fn prepare_library_switch(target: &Path) -> Result<(), String> {
    if !is_scarlet_library(target) {
        return Err("The selected library is no longer in that folder. Choose its location again.".into());
    }
    probe_writable(target)
}

fn save_open_library(status: crate::engine::EngineStatus, config: &mut AppConfig,
    config_file: &Path, location: Option<String>) -> Result<(), String> {
    if status.state != "ready" {
        return Err(status.error.unwrap_or_else(|| "Scarlet couldn’t open the new library folder.".into()));
    }
    // Going back to the default library is the way on from settings that can't be read, so it saves over them. Where it
    // can't do that either, the library stays open until Scarlet closes.
    let to_default = location.is_none();
    match config.change(config_file, to_default, |next| next.data_dir = location) {
        Err(e) if to_default && config.unread.is_some() => {
            log::warn!("storage: the default library is open, and could not be saved as the one to open: {e:#}");
            Ok(())
        }
        saved => saved.map_err(|e| format!("Couldn’t save the new library setting: {e}")),
    }
}

#[tauri::command]
pub async fn inspect_library_target(state: State<'_, AppState>, folder: String) -> Result<LibraryTargetInfo, String> {
    let current = state.paths.data_dir();
    let home = state.paths.home.clone();
    let picked = PathBuf::from(folder);
    tauri::async_runtime::spawn_blocking(move || resolve_library_target(&current, &picked, &home))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn change_library_location(
    app: AppHandle,
    state: State<'_, AppState>,
    target: String,
    mode: String,
) -> Result<String, String> {
    if !matches!(mode.as_str(), "move" | "switch" | "reset") {
        return Err("Invalid library change mode.".into());
    }
    if crate::is_demo(&app) {
        return Err("Library location can’t be changed in demo mode.".into());
    }
    let _change = CHANGING_LIBRARY.try_lock().map_err(|_| "A library change is already in progress.".to_string())?;
    let _alone = hold_for_change(&state.library, &mode)?;
    if state.host.has_running().await {
        return Err("Scarlet is working on an edit right now. Wait for it to finish before changing the library folder.".into());
    }
    let engine = state.engine.status();
    if let (Some(url), Some(token)) = (engine.url.as_deref(), engine.token.as_deref()) {
        if let Some(work) = crate::quit::under_way(url, token).await {
            if work.edits > 0 || work.queued > 0 || work.exports > 0 {
                return Err("Wait for active edits and exports to finish before changing the library folder.".into());
            }
        }
    }

    let (current, before) = (state.paths.data_dir(), state.paths.library());
    let default_dir = state.paths.default_data_dir.clone();
    let target_path = if mode == "reset" { default_dir.clone() } else { PathBuf::from(&target) };
    if !target_path.is_absolute() {
        return Err("Choose a valid folder path.".into());
    }

    log::info!("storage: changing library location mode={mode} from={} to={}", current.display(), target_path.display());

    state.host.stop().await;
    state.engine.stop().await;

    let copy_src = current.clone();
    let copy_dst = target_path.clone();
    let home = state.paths.home.clone();
    let is_default = canonical_best_effort(&target_path) == canonical_best_effort(&default_dir);
    let journal_config = state.paths.config_file.clone();
    let is_move = mode == "move";

    let prepared = tauri::async_runtime::spawn_blocking(move || {
        if mode == "reset" {
            fs::create_dir_all(&copy_dst).map_err(|e| format!("Couldn’t open the default library folder: {e}"))?;
            return Ok(None);
        }
        if mode == "move" {
            prepare_library_move_with_journal(&copy_src, &copy_dst, &home, Some((&journal_config, is_default))).map(Some)
        } else {
            prepare_library_switch(&copy_dst).map(|_| None)
        }
    })
    .await
    .unwrap_or_else(|e| Err(e.to_string()));

    let copied = match prepared {
        Ok(copied) => copied,
        Err(err) => {
            log::warn!("storage: changing library location failed: {err}");
            state.engine.restart_with_data_dir().await;
            return Err(err);
        }
    };

    // Keep the original library and the last working setting until the engine has actually opened the copy.
    state.paths.set_data_dir(target_path.clone());
    state.engine.restart_with_data_dir().await;
    let status = state.engine.wait_ready(Duration::from_secs(65)).await;
    let location = (!is_default).then(|| target_path.to_string_lossy().into_owned());
    let config = state.config.clone();
    let config_file = state.paths.config_file.clone();
    let move_src_for_journal = current.clone();
    let move_dst_for_journal = target_path.clone();
    let saved = tauri::async_runtime::spawn_blocking(move || {
        if let Some(copy) = &copied {
            copy.verify_source().map_err(|e| format!("Couldn’t finish the move. Your original library was kept: {e}"))?;
        }
        save_open_library(status, &mut config.lock().unwrap(), &config_file, location)?;
        if is_move {
            let _ = write_move_journal(&config_file, &PendingLibraryMove {
                source: move_src_for_journal,
                destination: move_dst_for_journal,
                is_default,
                phase: "cleaning_source".into(),
            });
        } else {
            clear_move_journal(&config_file);
        }
        Ok(copied)
    }).await.unwrap_or_else(|e| Err(e.to_string()));
    let copied = match saved {
        Ok(copied) => copied,
        Err(err) => {
            if is_move {
                clear_move_journal(&state.paths.config_file);
            }
            log::warn!("storage: kept the original library: {err}");
            state.paths.set_library(before);
            state.engine.restart_with_data_dir().await;
            return Err(err);
        }
    };

    if let Some(copy) = copied {
        let config_file_cleanup = state.paths.config_file.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || {
            if let Err(e) = copy.remove_source() {
                log::warn!("storage: library moved, but some files were kept in {}: {e}", current.display());
            }
            clear_move_journal(&config_file_cleanup);
        }).await;
    }

    let final_path = target_path.to_string_lossy().into_owned();
    log::info!("storage: library location updated to {final_path}");
    Ok(final_path)
}

#[derive(Deserialize, Serialize)]
pub struct RegisteredRoot { kind: String, path: PathBuf }

#[derive(Serialize)]
pub struct DeveloperStorage { #[serde(flatten)] root: RegisteredRoot, #[serde(flatten)] size: Size }

fn registered_storage() -> io::Result<Vec<DeveloperStorage>> {
    if !cfg!(debug_assertions) { return Ok(Vec::new()); }
    let Some(cache) = dirs::cache_dir() else { return Ok(Vec::new()); };
    registered_in(&cache.join("com.forwardfuture.scarlet.development/storage"))
}

/// The build and test folders recorded in `registry`, largest first.
fn registered_in(registry: &Path) -> io::Result<Vec<DeveloperStorage>> {
    let mut out = Vec::new();
    if !plain_dir(registry)? { return Ok(out); }
    for record in fs::read_dir(registry)? {
        let record = record?;
        if !record.file_type()?.is_file() || record.path().extension().and_then(|s| s.to_str()) != Some("json") { continue; }
        let Ok(text) = fs::read(record.path()) else { continue; };
        let Ok(root) = serde_json::from_slice::<RegisteredRoot>(&text) else { continue; };
        if !root.path.is_absolute() || !plain_dir(&root.path)? { continue; }
        let mut size = Size::default();
        match root.kind.as_str() {
            "cargo" => {
                // Keep packaged apps, sidecars and release bundles outside this total.
                for name in ["build","deps","incremental",".fingerprint","examples"] {
                    size.measure(&root.path.join(name))?;
                }
            }
            "scratch" => size.measure(&root.path)?,
            _ => continue,
        }
        out.push(DeveloperStorage { root, size });
    }
    out.sort_by_key(|r| std::cmp::Reverse(r.size.bytes));
    Ok(out)
}

#[tauri::command]
pub async fn developer_storage() -> Result<Vec<DeveloperStorage>, String> {
    tauri::async_runtime::spawn_blocking(registered_storage).await.map_err(|e| e.to_string())?.map_err(|e| {
        log::warn!("storage: measuring developer caches failed: {e}");
        e.to_string()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn write_synced(path: &Path, bytes: &[u8]) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut f = fs::File::create(path).unwrap();
        f.write_all(bytes).unwrap();
        f.sync_all().unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn counts_hardlinked_files_only_when_the_last_link_is_selected() {
        let tmp = tempfile::tempdir().unwrap();
        let a = tmp.path().join("a");
        let b = tmp.path().join("b");
        write_synced(&a, &vec![42; 32768]);
        fs::hard_link(&a, &b).unwrap();
        let mut size = Size::default();
        size.measure(&a).unwrap();
        assert_eq!(size.bytes, 0);
        size.measure(&b).unwrap();
        assert!(size.bytes > 0);
        assert_eq!(size.shared_bytes, 0);
    }

    #[cfg(unix)]
    #[test]
    fn reports_external_hardlinks_in_trashed_projects_as_shared() {
        let tmp = tempfile::tempdir().unwrap();
        let outside = tmp.path().join("outside.mp4");
        let project = tmp.path().join("projects/prj_link/media");
        fs::create_dir_all(&project).unwrap();
        write_synced(&outside, &vec![7; 32768]);
        fs::hard_link(&outside, project.join("kept.mp4")).unwrap();
        let inner_a = project.join("inner_a.mp4");
        write_synced(&inner_a, &vec![8; 16384]);
        fs::hard_link(&inner_a, project.join("inner_b.mp4")).unwrap();

        let measured = measure_projects(tmp.path(), vec![ProjectFiles {
            id: "prj_link".into(), deleted_at: Some("now".into()),
            segments: vec![], renders: vec![], proxies: vec![], unused_graphics: vec![],
        }]).unwrap();
        let s = &measured["prj_link"];
        assert!(s.bytes >= 16384 && s.bytes < 32768);
        assert!(s.shared_bytes >= 32768);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn reports_cloned_blocks_in_trashed_projects_as_shared_until_other_copy_goes() {
        let tmp = tempfile::tempdir().unwrap();
        let outside = tmp.path().join("outside.mp4");
        let project = tmp.path().join("projects/prj_clone/media");
        fs::create_dir_all(&project).unwrap();
        write_synced(&outside, &vec![5; 65536]);
        let cloned = project.join("cloned.mp4");
        let status = std::process::Command::new("/bin/cp").arg("-c").arg(&outside).arg(&cloned).status();
        if !status.is_ok_and(|s| s.success()) { return; }

        let scan = || measure_projects(tmp.path(), vec![ProjectFiles {
            id: "prj_clone".into(), deleted_at: Some("now".into()),
            segments: vec![], renders: vec![], proxies: vec![], unused_graphics: vec![],
        }]).unwrap().remove("prj_clone").unwrap();

        let with_copy = scan();
        if with_copy.estimated { return; }
        assert_eq!(with_copy.bytes, 0);
        assert!(with_copy.shared_bytes >= 65536);

        fs::remove_file(&outside).unwrap();
        let alone = scan();
        assert!(alone.bytes >= 65536);
        assert_eq!(alone.shared_bytes, 0);
    }

    #[test]
    fn separates_cache_from_project_trash_and_rejects_traversal() {
        let tmp = tempfile::tempdir().unwrap();
        let project = tmp.path().join("projects/prj_test");
        fs::create_dir_all(project.join("segments")).unwrap();
        fs::write(project.join("source.mp4"), b"original").unwrap();
        fs::write(project.join("segments/file.mp4"), b"render").unwrap();
        let scan = |id: &str, deleted_at| measure_projects(tmp.path(), vec![ProjectFiles {
            id: id.into(), deleted_at, segments: vec!["file.mp4".into()],
            renders: vec![], proxies: vec![], unused_graphics: vec![],
        }]);
        assert_eq!(scan("prj_test", None).unwrap()["prj_test"].files, 1);
        assert_eq!(scan("prj_test", Some("now".into())).unwrap()["prj_test"].files, 2);
        assert!(scan("../", None).is_err());
    }

    #[test]
    fn measures_renders_proxies_and_unused_graphics_by_category() {
        let tmp = tempfile::tempdir().unwrap();
        let project = tmp.path().join("projects/prj_full");
        write_synced(&project.join("segments/seg.mp4"), &vec![1; 16384]);
        write_synced(&project.join("renders/rnd_1.mp4"), &vec![2; 32768]);
        write_synced(&project.join("proxies/med_1.mp4"), &vec![3; 16384]);
        write_synced(&project.join("proxies/source-abc/0.mp4"), &vec![4; 16384]);
        write_synced(&project.join("media/med_gfx.mov"), &vec![5; 32768]);
        write_synced(&project.join("graphics/gfx_1/index.html"), &vec![6; 8192]);
        // Unlisted footage must never be counted.
        write_synced(&project.join("media/raw.mp4"), &vec![9; 65536]);

        let measured = measure_projects(tmp.path(), vec![ProjectFiles {
            id: "prj_full".into(),
            deleted_at: None,
            segments: vec!["seg.mp4".into()],
            renders: vec!["rnd_1.mp4".into()],
            proxies: vec!["med_1.mp4".into(), "source-abc".into()],
            unused_graphics: vec![UnusedGraphicFiles { media_file: "med_gfx.mov".into(), graphic_dir: Some("gfx_1".into()) }],
        }]).unwrap();
        let s = &measured["prj_full"];
        assert_eq!(s.files, 6);
        assert!(s.segment_bytes > 0);
        assert!(s.render_bytes > 0);
        assert!(s.proxy_bytes > 0);
        assert!(s.graphic_bytes > 0);
        assert_eq!(s.bytes, s.segment_bytes + s.render_bytes + s.proxy_bytes + s.graphic_bytes);

        // Path traversal rejected across every category.
        assert!(measure_projects(tmp.path(), vec![ProjectFiles {
            id: "prj_full".into(), deleted_at: None, segments: vec![], renders: vec!["../media/raw.mp4".into()],
            proxies: vec![], unused_graphics: vec![],
        }]).is_err());
        assert!(measure_projects(tmp.path(), vec![ProjectFiles {
            id: "prj_full".into(), deleted_at: None, segments: vec![], renders: vec![],
            proxies: vec!["../media".into()], unused_graphics: vec![],
        }]).is_err());
        assert!(measure_projects(tmp.path(), vec![ProjectFiles {
            id: "prj_full".into(), deleted_at: None, segments: vec![], renders: vec![],
            proxies: vec![], unused_graphics: vec![UnusedGraphicFiles { media_file: "../raw.mp4".into(), graphic_dir: None }],
        }]).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn never_follows_a_link_out_of_the_library() {
        let tmp = tempfile::tempdir().unwrap();
        let outside = tmp.path().join("outside");
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("big.mov"), vec![1; 4096]).unwrap();
        let project = tmp.path().join("projects/prj_test");
        fs::create_dir_all(project.join("segments")).unwrap();
        fs::write(project.join("segments/file.mp4"), b"render").unwrap();
        // Inside a deleted project: a linked folder and a linked file, beside one real file.
        std::os::unix::fs::symlink(&outside, project.join("linked-folder")).unwrap();
        std::os::unix::fs::symlink(outside.join("big.mov"), project.join("linked.mov")).unwrap();
        let scan = |id: &str, deleted_at: Option<&str>, segments: &[&str]| {
            let files = ProjectFiles {
                id: id.into(), deleted_at: deleted_at.map(String::from),
                segments: segments.iter().map(|s| s.to_string()).collect(),
                renders: vec![], proxies: vec![], unused_graphics: vec![],
            };
            measure_projects(tmp.path(), vec![files])
        };
        assert_eq!(scan("prj_test", Some("now"), &[]).unwrap()["prj_test"].files, 1);
        // A segment that was replaced by a link is not counted, and neither is one that is missing.
        std::os::unix::fs::symlink(outside.join("big.mov"), project.join("segments/swapped.mp4")).unwrap();
        assert_eq!(scan("prj_test", None, &["file.mp4", "swapped.mp4", "missing.mp4"]).unwrap()["prj_test"].files, 1);
        // A segment name that reaches out of the folder is refused outright.
        for name in ["../source.mp4", "a/b.mp4", "/etc/passwd", "..", ""] {
            assert!(scan("prj_test", None, &[name]).is_err(), "{name:?}");
        }
        // A project folder that is itself a link, or a segments folder that is, counts as nothing.
        std::os::unix::fs::symlink(&outside, tmp.path().join("projects/prj_link")).unwrap();
        let linked = scan("prj_link", Some("now"), &[]).unwrap();
        assert_eq!((linked["prj_link"].files, linked["prj_link"].bytes), (0, 0));
        fs::remove_dir_all(project.join("segments")).unwrap();
        std::os::unix::fs::symlink(&outside, project.join("segments")).unwrap();
        assert_eq!(scan("prj_test", None, &["big.mov"]).unwrap()["prj_test"].files, 0);
    }

    #[test]
    fn a_project_with_no_folder_yet_measures_as_empty() {
        let tmp = tempfile::tempdir().unwrap();
        let scan = |id: &str| measure_projects(tmp.path(), vec![ProjectFiles {
            id: id.into(), deleted_at: None, segments: vec!["file.mp4".into()],
            renders: vec![], proxies: vec![], unused_graphics: vec![],
        }]);
        // No library at all, then a library without this project, then a project without renders.
        assert_eq!(scan("prj_new").unwrap()["prj_new"].files, 0);
        fs::create_dir_all(tmp.path().join("projects")).unwrap();
        assert_eq!(scan("prj_new").unwrap()["prj_new"].files, 0);
        fs::create_dir_all(tmp.path().join("projects/prj_new")).unwrap();
        let size = &scan("prj_new").unwrap()["prj_new"];
        assert_eq!((size.files, size.bytes, size.estimated), (0, 0, false));
        for id in ["", ".", "..", "a/b", "/abs"] {
            assert!(scan(id).is_err(), "{id:?}");
        }
    }

    #[test]
    fn says_that_a_cloud_folder_cannot_hold_the_library() {
        // Windows marks OneDrive's own folders as it marks a link, and they aren't one.
        assert_eq!(not_for_a_library(false, true, true),
            Some("Your library can’t be in OneDrive or another cloud folder. Choose a folder on this computer or an external drive."));
        // A link to a folder there, a file and a file kept in the cloud are told what they always were.
        for (link, marked, folder) in [(true, true, false), (false, false, false), (false, true, false)] {
            assert_eq!(not_for_a_library(link, marked, folder), Some("Choose a real folder, not a file or shortcut."));
        }
        assert_eq!(not_for_a_library(false, false, true), None);
        #[cfg(unix)]
        {
            let tmp = tempfile::tempdir().unwrap();
            fs::create_dir(tmp.path().join("folder")).unwrap();
            fs::write(tmp.path().join("file"), b"data").unwrap();
            std::os::unix::fs::symlink(tmp.path().join("folder"), tmp.path().join("shortcut")).unwrap();
            for picked in ["file", "shortcut"] {
                assert_eq!(resolve_library_target(tmp.path(), &tmp.path().join(picked), tmp.path()).unwrap_err(), "Choose a real folder, not a file or shortcut.");
            }
        }
    }

    #[test]
    fn resolves_library_targets_safely_and_copies_without_links() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        let current = tmp.path().join("current");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(current.join("tmp")).unwrap();
        fs::create_dir_all(current.join("skills")).unwrap();
        let mut db_bytes = SQLITE_HEADER.to_vec();
        db_bytes.extend_from_slice(b"test-database-content");
        write_synced(&current.join("scarlet.db"), &db_bytes);
        write_synced(&current.join("scarlet.db-shm"), b"transient");
        write_synced(&current.join("projects/p1/media/clip.mp4"), b"footage");
        write_synced(&current.join("projects/p1/attachments/att_log/scarlet.db-shm"), b"attached file");

        // Same directory reports "same".
        let same = resolve_library_target(&current, &current, &home).unwrap();
        assert_eq!(same.kind, "same");

        // Empty folder is used directly.
        let empty = tmp.path().join("empty-target");
        fs::create_dir_all(&empty).unwrap();
        let info = resolve_library_target(&current, &empty, &home).unwrap();
        assert_eq!(info.kind, "empty");
        assert_eq!(PathBuf::from(&info.target_path), empty);
        assert!(info.target_free_bytes > 0);

        // Non-empty non-library folder auto-targets `<picked>/Scarlet Library`.
        let drive = tmp.path().join("external-ssd");
        fs::create_dir_all(&drive).unwrap();
        fs::write(drive.join("other-docs.txt"), b"keep").unwrap();
        let info2 = resolve_library_target(&current, &drive, &home).unwrap();
        assert_eq!(info2.kind, "empty");
        assert_eq!(PathBuf::from(&info2.target_path), drive.join(LIBRARY_SUBDIR_NAME));

        // Reject a folder nested inside the current library.
        let nested = current.join("nested");
        fs::create_dir_all(&nested).unwrap();
        assert!(resolve_library_target(&current, &nested, &home).is_err());

        // Copying library copies regular files, skips .db-shm, and passes verification.
        let moved = drive.join(LIBRARY_SUBDIR_NAME);
        let copy = copy_library_dir(&current, &moved).unwrap();
        verify_copied_library(&current, &moved).unwrap();
        assert!(moved.join("projects/p1/media/clip.mp4").is_file());
        assert!(!moved.join("scarlet.db-shm").exists());
        assert_eq!(fs::read(moved.join("projects/p1/attachments/att_log/scarlet.db-shm")).unwrap(), b"attached file");

        // Inspecting the moved folder (or its parent drive) recognizes it as an existing library!
        let existing = resolve_library_target(&current, &moved, &home).unwrap();
        assert_eq!(existing.kind, "existing_library");
        let existing_via_parent = resolve_library_target(&current, &drive, &home).unwrap();
        assert_eq!(existing_via_parent.kind, "existing_library");
        assert_eq!(PathBuf::from(&existing_via_parent.target_path), moved);

        copy.verify_source().unwrap();
        copy.remove_source().unwrap();
        assert!(!current.exists());
        assert_eq!(fs::read(moved.join("projects/p1/media/clip.mp4")).unwrap(), b"footage");
    }

    #[test]
    fn move_finishes_after_the_engine_regenerates_its_session_and_linked_media_list() {
        for phase in ["move", "copying", "cleaning_source"] {
            let tmp = tempfile::tempdir().unwrap();
            let src = tmp.path().join("current");
            let dst = tmp.path().join("moved");
            write_synced(&src.join("scarlet.db"), SQLITE_HEADER);
            write_synced(&src.join("access-token"), b"workspace token");
            write_synced(&src.join("desktop-session.json"), b"previous session");
            write_synced(&src.join("linked-media.json"), b"previous paths");
            let attachment = "projects/p/attachments/a/desktop-session.json";
            write_synced(&src.join(attachment), b"attached file");
            let copy = if phase == "move" {
                let copy = copy_library_dir(&src, &dst).unwrap();
                assert!(!dst.join("desktop-session.json").exists());
                assert!(!dst.join("linked-media.json").exists());
                copy
            } else {
                // An interrupted move from an older build can already have different session files.
                write_synced(&dst.join("desktop-session.json"), b"interrupted session");
                if phase == "copying" {
                    copy_library_dir_resuming(&src, &dst).unwrap()
                } else {
                    write_synced(&dst.join("scarlet.db"), SQLITE_HEADER);
                    write_synced(&dst.join("access-token"), b"workspace token");
                    write_synced(&dst.join(attachment), b"attached file");
                    verified_originals(&src, &dst).unwrap()
                }
            };
            write_synced(&dst.join("desktop-session.json"), b"new session");
            write_synced(&dst.join("linked-media.json"), b"refreshed paths");
            copy.verify_source().unwrap();
            copy.remove_source().unwrap();
            assert!(!src.exists(), "{phase} left a duplicate library");
            assert_eq!(fs::read(dst.join(attachment)).unwrap(), b"attached file");
            assert_eq!(fs::read(dst.join("access-token")).unwrap(), b"workspace token");
        }
    }

    #[test]
    fn move_still_checks_nested_files_with_runtime_names_and_the_original_session() {
        for changed_source in [false, true] {
            let tmp = tempfile::tempdir().unwrap();
            let src = tmp.path().join("current");
            let dst = tmp.path().join("moved");
            let attachment = "projects/p/attachments/a/linked-media.json";
            write_synced(&src.join("scarlet.db"), SQLITE_HEADER);
            write_synced(&src.join(attachment), b"attached file");
            write_synced(&src.join("desktop-session.json"), b"old session");
            let copy = copy_library_dir(&src, &dst).unwrap();
            if changed_source {
                write_synced(&src.join("desktop-session.json"), b"another engine");
                assert!(copy.verify_source().is_err());
            } else {
                fs::remove_file(dst.join(attachment)).unwrap();
                assert!(copy.remove_source().is_err());
            }
            assert_eq!(fs::read(src.join(attachment)).unwrap(), b"attached file");
        }
    }

    #[test]
    fn move_preserves_original_files_added_after_final_verification() {
        let tmp = tempfile::tempdir().unwrap();
        let current = tmp.path().join("current");
        let moved = tmp.path().join("moved");
        let clip = Path::new("projects/p1/media/clip.mp4");
        let late = Path::new("projects/p1/media/added.mp4");
        write_synced(&current.join("scarlet.db"), SQLITE_HEADER);
        write_synced(&current.join(clip), b"version one");
        let copy = copy_library_dir(&current, &moved).unwrap();
        copy.verify_source().unwrap();
        write_synced(&current.join(late), b"added while opening");

        assert!(copy.remove_source().is_err());
        assert!(current.join(late).is_file(), "the new file was lost");
        assert!(!current.join(clip).exists());
        assert_eq!(fs::read(moved.join(clip)).unwrap(), b"version one");
    }

    #[test]
    fn move_keeps_an_original_that_changed_while_the_new_library_opened() {
        let tmp = tempfile::tempdir().unwrap();
        let current = tmp.path().join("current");
        let moved = tmp.path().join("moved");
        let clip = Path::new("projects/p1/media/clip.mp4");
        write_synced(&current.join("scarlet.db"), SQLITE_HEADER);
        write_synced(&current.join(clip), b"version one");
        let copy = copy_library_dir(&current, &moved).unwrap();
        write_synced(&current.join(clip), b"updated version");

        assert!(copy.verify_source().is_err());
        assert!(copy.remove_source().is_err());
        assert_eq!(fs::read(current.join(clip)).unwrap(), b"updated version");
        assert_eq!(fs::read(moved.join(clip)).unwrap(), b"version one");
    }

    #[cfg(unix)]
    #[test]
    fn a_librarys_links_move_with_it_and_leave_nothing_behind() {
        use std::os::unix::fs::symlink;
        for phase in ["move", "copying", "cleaning_source"] {
            let tmp = tempfile::tempdir().unwrap();
            let src = tmp.path().join("current");
            let dst = tmp.path().join("moved");
            let python = tmp.path().join("system/python3");
            write_synced(&python, b"python");
            write_synced(&src.join("scarlet.db"), SQLITE_HEADER);
            write_synced(&src.join("projects/p/media/clip.mp4"), b"footage");
            // CrisperWhisper's Python environment: links to the computer's Python, and between its own files.
            let env = Path::new("models/crisperwhisper/venv");
            write_synced(&src.join(env).join("lib/site.py"), b"module");
            fs::create_dir_all(src.join(env).join("bin")).unwrap();
            let links = [("lib64", Path::new("lib")), ("bin/python3", python.as_path()), ("bin/python", Path::new("python3"))];
            for (name, target) in links { symlink(target, src.join(env).join(name)).unwrap(); }
            let copy = if phase == "move" { copy_library_dir(&src, &dst).unwrap() } else {
                // The first link had already arrived when the move was cut off.
                fs::create_dir_all(dst.join(env)).unwrap();
                symlink("lib", dst.join(env).join("lib64")).unwrap();
                let copy = copy_library_dir_resuming(&src, &dst).unwrap();
                if phase == "copying" { copy } else { verified_originals(&src, &dst).unwrap() }
            };
            copy.verify_source().unwrap();
            copy.remove_source().unwrap();
            assert!(!src.exists(), "{phase} left originals behind");
            for (name, target) in links { assert_eq!(fs::read_link(dst.join(env).join(name)).unwrap(), target); }
            assert_eq!(fs::read(dst.join(env).join("bin/python")).unwrap(), b"python");
            assert_eq!(fs::read(dst.join(env).join("lib64/site.py")).unwrap(), b"module");
            assert_eq!(fs::read(&python).unwrap(), b"python");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_link_the_new_folder_cannot_hold_stays_in_the_old_library() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("current");
        let dst = tmp.path().join("moved");
        let bin = Path::new("models/crisperwhisper/venv/bin");
        write_synced(&src.join("scarlet.db"), SQLITE_HEADER);
        write_synced(&src.join("projects/p/media/clip.mp4"), b"footage");
        fs::create_dir_all(src.join(bin)).unwrap();
        symlink("/usr/bin/true", src.join(bin).join("python")).unwrap();
        // Stands in for a drive that takes files and folders but no links.
        fs::create_dir_all(dst.join(bin)).unwrap();
        fs::set_permissions(dst.join(bin), fs::Permissions::from_mode(0o500)).unwrap();

        let copy = copy_library_dir_resuming(&src, &dst).unwrap();
        assert!(copy.remove_source().is_err());
        fs::set_permissions(dst.join(bin), fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(fs::read_link(src.join(bin).join("python")).unwrap(), Path::new("/usr/bin/true"));
        assert!(!src.join("projects").exists(), "the footage stayed for the sake of a link");
        assert_eq!(fs::read(dst.join("projects/p/media/clip.mp4")).unwrap(), b"footage");
    }

    #[test]
    fn working_files_the_new_librarys_engine_clears_keep_nothing_behind() {
        for cut_off in [false, true] {
            let tmp = tempfile::tempdir().unwrap();
            let src = tmp.path().join("current");
            let dst = tmp.path().join("moved");
            write_synced(&src.join("scarlet.db"), SQLITE_HEADER);
            write_synced(&src.join("projects/p/media/clip.mp4"), b"footage");
            for piece in ["0.mp4", "1.mp4"] { write_synced(&src.join("tmp/watch-edit/a").join(piece), b"drawn for the model to watch"); }
            let mut copy = copy_library_dir(&src, &dst).unwrap();
            // The engine clears these each time it opens a library, usually before it is ready.
            fs::remove_dir_all(dst.join("tmp/watch-edit")).unwrap();
            if cut_off {
                // The next launch picks up the clean-up. By then a piece can have been drawn again.
                fs::remove_file(src.join("scarlet.db")).unwrap();
                write_synced(&dst.join("tmp/watch-edit/a/0.mp4"), b"drawn since");
                copy = verified_originals(&src, &dst).unwrap();
            }
            copy.verify_source().unwrap();
            copy.remove_source().unwrap();
            assert!(!src.exists());
            assert_eq!(fs::read(dst.join("projects/p/media/clip.mp4")).unwrap(), b"footage");
        }
    }

    #[test]
    fn only_the_originals_whose_copy_is_missing_or_changed_stay() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("current");
        let dst = tmp.path().join("moved");
        write_synced(&src.join("scarlet.db"), SQLITE_HEADER);
        write_synced(&src.join("projects/p/media/fine.mp4"), b"fine");
        write_synced(&src.join("projects/p/media/lost.mp4"), b"lost");
        write_synced(&src.join("skills/story/SKILL.md"), b"first version");
        // The day after, the new library's engine makes today's backup and clears the oldest.
        write_synced(&src.join("backups/scarlet-auto-2026-12-12.db"), b"oldest backup");
        let copy = copy_library_dir(&src, &dst).unwrap();
        fs::remove_file(dst.join("backups/scarlet-auto-2026-12-12.db")).unwrap();
        fs::remove_file(dst.join("projects/p/media/lost.mp4")).unwrap();
        write_synced(&dst.join("skills/story/SKILL.md"), b"changed since it was copied");
        copy.verify_source().unwrap();

        let kept = copy.remove_source().unwrap_err().to_string();
        assert!(kept.starts_with("3 of them copied"), "{kept}");
        assert_eq!(fs::read(src.join("projects/p/media/lost.mp4")).unwrap(), b"lost");
        assert_eq!(fs::read(src.join("skills/story/SKILL.md")).unwrap(), b"first version");
        assert_eq!(fs::read(src.join("backups/scarlet-auto-2026-12-12.db")).unwrap(), b"oldest backup");
        assert!(!src.join("projects/p/media/fine.mp4").exists() && !src.join("scarlet.db").exists());
        assert_eq!(fs::read(dst.join("projects/p/media/fine.mp4")).unwrap(), b"fine");
    }

    #[test]
    fn a_clean_up_starts_with_the_database_and_only_while_nothing_else_has_written_to_it() {
        for written in ["scarlet.db", "scarlet.db-wal", "notes.txt"] {
            let tmp = tempfile::tempdir().unwrap();
            let src = tmp.path().join("current");
            let dst = tmp.path().join("moved");
            for file in ["scarlet.db", "scarlet.db-wal", "notes.txt"] { write_synced(&src.join(file), SQLITE_HEADER); }
            for n in 0..20 { write_synced(&src.join(format!("clip {n}.mp4")), b"footage"); }
            let mut copy = copy_library_dir(&src, &dst).unwrap();
            copy.verify_source().unwrap();
            // The clean-up goes backwards, so this is the first file it comes to after the database.
            copy.originals.sort_by_key(|(path, _)| path.ends_with("notes.txt"));
            write_synced(&src.join(written), b"SQLite format 3\0another engine's work");
            assert!(copy.remove_source().is_err());
            let left = (0..20).filter(|n| src.join(format!("clip {n}.mp4")).exists()).count();
            assert_eq!(left, 20, "{written} changed, and recordings were removed from under another engine");
            if written == "notes.txt" {
                // Cut off there, what is left can't be taken for a library, and the next launch removes it.
                assert!(!src.join("scarlet.db").exists() && !src.join("scarlet.db-wal").exists());
                fs::copy(dst.join(written), src.join(written)).unwrap();
                write_synced(&dst.join("scarlet.db"), b"SQLite format 3\0changed as Scarlet opened it");
                verified_originals(&src, &dst).unwrap().remove_source().unwrap();
                assert!(!src.exists());
            } else {
                assert!(src.join("scarlet.db").exists() && src.join("scarlet.db-wal").exists());
            }
        }
    }

    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn a_database_that_cannot_be_deleted_keeps_the_whole_old_library() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("current");
        let dst = tmp.path().join("moved");
        let files = ["scarlet.db", "scarlet.db-wal", "projects/p/media/clip.mp4", "skills/story/SKILL.md"];
        for file in files { write_synced(&src.join(file), SQLITE_HEADER); }
        let copy = copy_library_dir(&src, &dst).unwrap();
        copy.verify_source().unwrap();
        // On Windows a file that is open in another program can't be deleted. On a Mac a locked one stands in for it.
        #[cfg(windows)]
        let open = {
            use std::os::windows::fs::OpenOptionsExt;
            fs::OpenOptions::new().read(true).share_mode(3).open(src.join("scarlet.db")).unwrap()
        };
        #[cfg(target_os = "macos")]
        let lock = |flag| std::process::Command::new("/usr/bin/chflags").args([flag, src.join("scarlet.db").to_str().unwrap()]).status().unwrap();
        #[cfg(target_os = "macos")]
        assert!(lock("uchg").success());
        let done = copy.remove_source();
        #[cfg(windows)]
        drop(open);
        #[cfg(target_os = "macos")]
        assert!(lock("nouchg").success());
        assert!(done.is_err());
        for file in files { assert!(src.join(file).exists(), "{file} went, and the old folder still passes for a whole library"); }
    }

    #[test]
    fn a_file_named_as_a_drive_names_its_own_is_copied_and_kept_like_any_other() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("current");
        let dst = tmp.path().join("moved");
        // One is the editor's own, and one is what a drive kept for a file that has gone since.
        let named = [("skills/story/._notes.txt", &b"the editor's own"[..]), ("projects/p/media/._gone.mp4", b"\x00\x05\x16\x07 of a file")];
        write_synced(&src.join("scarlet.db"), SQLITE_HEADER);
        write_synced(&src.join("skills/story/notes.txt"), b"notes");
        for (file, holds) in named { write_synced(&src.join(file), holds); }
        let copy = copy_library_dir(&src, &dst).unwrap();
        for (file, holds) in named { assert_eq!(fs::read(dst.join(file)).unwrap(), holds, "{file}"); }
        // Their copies have gone, so they stay. macOS deletes such files with the last of their folder.
        for (file, _) in named { fs::remove_file(dst.join(file)).unwrap(); }
        assert!(copy.remove_source().is_err());
        for (file, _) in named { assert!(src.join(file).exists(), "{file} was lost"); }
    }

    #[test]
    fn nothing_is_removed_once_the_new_library_or_its_database_is_gone() {
        for gone in ["", "scarlet.db"] {
            let tmp = tempfile::tempdir().unwrap();
            let src = tmp.path().join("current");
            let dst = tmp.path().join("moved");
            let files = ["scarlet.db", "scarlet.db-wal", "desktop-session.json", "projects/p/media/clip.mp4"];
            for file in files { write_synced(&src.join(file), SQLITE_HEADER); }
            let copy = copy_library_dir(&src, &dst).unwrap();
            // A drive pulled out takes the whole library with it.
            if gone.is_empty() { fs::remove_dir_all(&dst).unwrap(); } else { fs::remove_file(dst.join(gone)).unwrap(); }
            assert!(copy.remove_source().is_err());
            for file in files { assert_eq!(fs::read(src.join(file)).unwrap(), SQLITE_HEADER, "{file}"); }
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_drive_pulled_out_during_the_clean_up_ends_it() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("current");
        let dst = tmp.path().join("moved");
        let rest = ["desktop-session.json", "tmp/watch-edit/a/0.mp4", "projects/p/media/clip.mp4"];
        write_synced(&src.join("scarlet.db"), SQLITE_HEADER);
        for file in rest { write_synced(&src.join(file), b"kept"); }
        // The new library is reached through a link that is cleaned up right after the database, and then it is gone.
        let drive = src.join("drive");
        std::os::unix::fs::symlink(&dst, &drive).unwrap();
        let mut copy = copy_library_dir(&src, &dst).unwrap();
        copy.originals.sort_by_key(|(path, _)| *path == drive);
        for (path, _) in &mut copy.destinations { *path = drive.join(path.strip_prefix(&dst).unwrap()); }
        copy.destination = drive.clone();

        assert!(copy.remove_source().is_err());
        assert!(!drive.is_symlink() && !src.join("scarlet.db").exists());
        for file in rest { assert_eq!(fs::read(src.join(file)).unwrap(), b"kept", "{file}"); }
    }

    /// A small disk image stands in for an external drive, mounted out of sight.
    #[cfg(target_os = "macos")]
    struct ExFatDrive { root: PathBuf, _image: tempfile::TempDir }

    #[cfg(target_os = "macos")]
    impl ExFatDrive {
        fn hdiutil(args: &[&str]) -> bool {
            std::process::Command::new("/usr/bin/hdiutil").args(args).output().is_ok_and(|done| done.status.success())
        }

        fn new() -> Option<Self> {
            let folder = tempfile::tempdir().unwrap();
            let (image, root) = (folder.path().join("drive.dmg"), folder.path().join("drive"));
            fs::create_dir(&root).unwrap();
            let made = Self::hdiutil(&["create", "-quiet", "-size", "48m", "-fs", "ExFAT", "-volname", "Drive", image.to_str()?])
                && Self::hdiutil(&["attach", "-quiet", "-nobrowse", "-noautoopen", "-mountpoint", root.to_str()?, image.to_str()?]);
            made.then_some(Self { root, _image: folder })
        }
    }

    #[cfg(target_os = "macos")]
    impl Drop for ExFatDrive {
        fn drop(&mut self) { Self::hdiutil(&["detach", "-quiet", "-force", self.root.to_str().unwrap()]); }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_library_moves_from_one_exfat_drive_to_another_and_leaves_nothing_behind() {
        let (Some(one), Some(two)) = (ExFatDrive::new(), ExFatDrive::new()) else {
            eprintln!("skipped: no disk image could be made here");
            return;
        };
        let copy = tempfile::Builder::new().tempfile_in(&one.root).unwrap();
        fs::write(one.root.join("taken.mp4"), b"someone else's").unwrap();
        assert_eq!(publish(copy, &one.root.join("taken.mp4")).unwrap_err().kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(fs::read(one.root.join("taken.mp4")).unwrap(), b"someone else's");
        let clip = Path::new("projects/p/media/clip.mp4");
        let beside = Path::new("projects/p/media/._clip.mp4");
        let python = Path::new("models/crisperwhisper/venv/bin/python");
        let note = |args: &[&str], file: PathBuf| std::process::Command::new("/usr/bin/xattr").args(args).arg(file).output().unwrap();
        for copy_library in [copy_library_dir as fn(&Path, &Path) -> io::Result<LibraryCopy>, copy_library_dir_resuming] {
            let tmp = tempfile::tempdir().unwrap();
            let mac = tmp.path().join("current");
            write_synced(&mac.join("scarlet.db"), SQLITE_HEADER);
            write_synced(&mac.join(clip), &vec![7; 300_000]);
            // These drives keep a Mac file's attributes in a second file beside it, and give an empty file no lasting number.
            assert!(note(&["-w", "com.example.note", "kept"], mac.join(clip)).status.success());
            write_synced(&mac.join("backups/.scarlet-backup-lock"), b"");
            fs::create_dir_all(mac.join(python).parent().unwrap()).unwrap();
            std::os::unix::fs::symlink("/usr/bin/true", mac.join(python)).unwrap();
            // Copied from such a drive by hand, a library brings those second files along.
            write_synced(&mac.join(beside), b"\x00\x05\x16\x07 of another day");
            let (first, second, other) = (one.root.join("Scarlet Library"), two.root.join("Scarlet Library"), two.root.join("Another folder"));
            for (from, to) in [(&mac, &first), (&first, &second), (&second, &other), (&other, &mac), (&mac, &first), (&first, &mac)] {
                let copy = copy_library(from, to).unwrap();
                copy.verify_source().unwrap();
                copy.remove_source().unwrap();
                assert!(!from.exists(), "{} was left behind", from.display());
                assert_eq!(fs::read(to.join(clip)).unwrap(), vec![7; 300_000]);
                assert_eq!(note(&["-p", "com.example.note"], to.join(clip)).stdout, b"kept\n");
                assert!(to.join("backups/.scarlet-backup-lock").exists() && to.join(python).is_symlink());
            }
            assert!(!mac.join(beside).exists(), "a drive's own file was taken for one of the library's");
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn an_interrupted_move_to_a_drive_that_has_filled_up_is_given_up_before_the_recordings_are_compared() {
        let Some(drive) = ExFatDrive::new() else {
            eprintln!("skipped: no disk image could be made here");
            return;
        };
        let tmp = tempfile::tempdir().unwrap();
        let (src, _, paths, config) = half_made_move(tmp.path());
        let away = drive.root.join("Scarlet Library");
        write_synced(&away.join("projects/p/media/first.mp4"), b"first");
        // What a drive has room for is counted once the unfinished copy has gone.
        write_synced(&away.join("projects/p/media/.scarlet-move-partial-long"), &vec![1; 20 << 20]);
        let long = fs::OpenOptions::new().write(true).open(src.join("projects/p/media/long.mp4")).unwrap();
        let resume = |length: u64| { long.set_len(length).unwrap(); copy_library_dir_resuming(&src, &away).err().map(|e| e.to_string()) };
        assert_eq!(resume(60 << 20).as_deref(), Some("The new drive has no room for the rest of the library."));
        assert_eq!(resume(30 << 20), None);
        assert_eq!(resume(30 << 20), None, "what had arrived was counted again");
        fs::remove_file(away.join("projects/p/media/long.mp4")).unwrap();
        fs::remove_file(away.join("scarlet.db")).unwrap();

        long.set_len(60 << 20).unwrap();
        let journal = PendingLibraryMove { destination: away.clone(), ..read_move_journal(&paths.config_file).unwrap() };
        write_move_journal(&paths.config_file, &journal).unwrap();
        assert!(settle_library(&LibraryHold::take(&paths.config_file), &paths, &Mutex::new(config)).is_none());
        assert!(!move_journal_path(&paths.config_file).exists(), "every launch compares all the recordings again");
        assert_eq!(paths.data_dir(), src);
        assert_eq!(fs::read(away.join("projects/p/media/first.mp4")).unwrap(), b"first");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_library_does_not_move_to_a_network_drive() {
        // The folder a Mac keeps for network home folders is one, with or without a network. macOS doesn't always let it be
        // listed, so it is picked as the home folder, which Scarlet never looks through.
        let network = Path::new("/System/Volumes/Data/home");
        let mounted = std::process::Command::new("/sbin/mount").output().unwrap().stdout;
        if !String::from_utf8_lossy(&mounted).contains(" on /System/Volumes/Data/home (autofs") {
            eprintln!("skipped: this Mac has no network folder");
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let (src, _, paths, config) = half_made_move(tmp.path());
        assert_eq!(resolve_library_target(&src, network, network).unwrap_err(), "Choose a folder on a local or external drive.");
        // Nor is one that was cut off on its way there finished, at this launch or the next.
        let destination = network.join("Scarlet Library");
        assert_eq!(copy_library_dir_resuming(&src, &destination).err().unwrap().to_string(), "Scarlet can't open a library on a network drive.");
        let journal = PendingLibraryMove { destination, ..read_move_journal(&paths.config_file).unwrap() };
        write_move_journal(&paths.config_file, &journal).unwrap();
        assert!(settle_library(&LibraryHold::take(&paths.config_file), &paths, &Mutex::new(config)).is_none());
        assert!(!move_journal_path(&paths.config_file).exists() && paths.data_dir() == src);
    }

    #[test]
    fn switching_requires_the_existing_library_the_editor_selected() {
        let tmp = tempfile::tempdir().unwrap();
        let dest = tmp.path().join("selected");
        write_synced(&dest.join("scarlet.db"), SQLITE_HEADER);
        prepare_library_switch(&dest).unwrap();
        fs::rename(&dest, tmp.path().join("renamed")).unwrap();
        assert!(prepare_library_switch(&dest).is_err());
        assert!(!dest.exists());
        fs::create_dir(&dest).unwrap();
        assert!(prepare_library_switch(&dest).is_err());
    }

    #[test]
    fn move_rechecks_the_exact_folder_after_the_editor_confirms() {
        let tmp = tempfile::tempdir().unwrap();
        let current = tmp.path().join("current");
        let destination = tmp.path().join("destination");
        write_synced(&current.join("scarlet.db"), SQLITE_HEADER);
        fs::create_dir(&destination).unwrap();
        let selection = resolve_library_target(&current, &destination, tmp.path()).unwrap();
        assert_eq!(selection.kind, "empty");
        write_synced(&destination.join("notes.txt"), b"my notes");

        let result = prepare_library_move(&current, Path::new(&selection.target_path), tmp.path());
        assert!(result.is_err());
        assert_eq!(fs::read(destination.join("notes.txt")).unwrap(), b"my notes");
        assert!(!destination.join("scarlet.db").exists());
    }

    #[test]
    fn a_failed_library_copy_leaves_the_selected_folder_available_for_retry() {
        let tmp = tempfile::tempdir().unwrap();
        let current = tmp.path().join("current");
        let destination = tmp.path().join("destination");
        write_synced(&current.join("scarlet.db"), b"incomplete");
        write_synced(&current.join("projects/p1/media/clip.mp4"), b"footage");
        fs::create_dir(&destination).unwrap();

        assert!(prepare_library_move(&current, &destination, tmp.path()).is_err());
        assert!(is_empty_dir(&destination).unwrap());
        write_synced(&current.join("scarlet.db"), SQLITE_HEADER);
        prepare_library_move(&current, &destination, tmp.path()).unwrap();
        assert_eq!(fs::read(destination.join("projects/p1/media/clip.mp4")).unwrap(), b"footage");
    }

    #[test]
    fn a_library_is_measured_while_the_engine_clears_its_working_files() {
        for working in ["part.mp4", "render/frame.png"] {
            let tmp = tempfile::tempdir().unwrap();
            let library = tmp.path().join("current");
            for n in 0..5 { write_synced(&library.join(format!("tmp/{n}-{working}")), b"working file"); }
            let mut seen = Vec::new();
            visit_library(&library, Path::new(""), &mut |path, _| {
                seen.push(path.to_owned());
                // All of them go once the first is looked at, and with it what is in it.
                if path != Path::new("tmp") {
                    for entry in fs::read_dir(library.join("tmp"))? {
                        let entry = entry?.path();
                        if entry.is_dir() { fs::remove_dir_all(entry)?; } else { fs::remove_file(entry)?; }
                    }
                }
                Ok(())
            }).unwrap();
            assert_eq!(seen.len(), 2, "{seen:?}");
            assert_eq!(library_copy_bytes(&library).unwrap(), 0);
        }
        // A library that is not there at all is no empty one.
        assert!(library_copy_bytes(&tempfile::tempdir().unwrap().path().join("gone")).is_err());
    }

    /// A library Finder has shown, down to the folder with the footage.
    fn library_seen_in_finder(root: &Path) -> (PathBuf, PathBuf) {
        let (src, dst) = (root.join("current"), root.join("moved"));
        write_synced(&src.join("scarlet.db"), SQLITE_HEADER);
        write_synced(&src.join("projects/p/media/clip.mp4"), b"footage");
        for dir in ["", "projects", "projects/p/media"] { write_synced(&src.join(dir).join(".DS_Store"), b"the old folder's view"); }
        (src, dst)
    }

    #[test]
    fn a_new_folder_finder_has_shown_takes_the_library_like_any_empty_one() {
        let tmp = tempfile::tempdir().unwrap();
        let (src, dst) = library_seen_in_finder(tmp.path());
        write_synced(&dst.join(".DS_Store"), b"the new folder's view");
        let picked = resolve_library_target(&src, &dst, tmp.path()).unwrap();
        assert_eq!((picked.kind.as_str(), Path::new(&picked.target_path)), ("empty", dst.as_path()));
        assert_eq!(picked.library_bytes, SQLITE_HEADER.len() as u64 + 7, "Finder's files were counted");
        let copy = prepare_library_move(&src, &dst, tmp.path()).unwrap();
        copy.verify_source().unwrap();
        copy.remove_source().unwrap();
        assert!(!src.exists(), "folders with only Finder's files were left behind");
        assert_eq!(fs::read(dst.join("projects/p/media/clip.mp4")).unwrap(), b"footage");
        assert_eq!(fs::read(dst.join(".DS_Store")).unwrap(), b"the new folder's view");
        assert!(!dst.join("projects/.DS_Store").exists());
    }

    #[test]
    fn what_finder_writes_into_the_old_library_never_stops_its_move() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let tmp = tempfile::tempdir().unwrap();
        let (src, dst) = library_seen_in_finder(tmp.path());
        let shown_again = || for dir in ["", "projects/p", "projects/p/media"] {
            let _ = fs::remove_file(src.join(dir).join(".DS_Store"));
            fs::write(src.join(dir).join(".DS_Store"), b"shown another way").unwrap();
        };
        // Once while the library is copied, and once while the new one opens.
        let copied = AtomicBool::new(false);
        let copy = std::thread::scope(|scope| {
            scope.spawn(|| {
                while !dst.join(MOVE_INCOMPLETE_MARKER).exists() && !copied.load(Ordering::SeqCst) { std::thread::yield_now(); }
                shown_again();
            });
            let copy = copy_library_dir(&src, &dst);
            copied.store(true, Ordering::SeqCst);
            copy
        }).unwrap();
        shown_again();
        copy.verify_source().unwrap();
        copy.remove_source().unwrap();
        assert!(!src.exists(), "folders with only Finder's files were left behind");
        assert_eq!(fs::read(dst.join("projects/p/media/clip.mp4")).unwrap(), b"footage");
    }

    #[test]
    fn a_file_finder_is_just_replacing_is_still_finders() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join(".DS_Store");
        fs::write(&file, b"the old folder's view").unwrap();
        let listed = fs::symlink_metadata(&file).unwrap();
        fs::remove_file(&file).unwrap();
        assert!(passed_over(&file, &listed));
        fs::create_dir(&file).unwrap();
        assert!(!passed_over(&file, &fs::symlink_metadata(&file).unwrap()));
    }

    #[test]
    fn a_copy_that_fails_while_finder_shows_it_can_go_to_the_same_place_again() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let tmp = tempfile::tempdir().unwrap();
        let (src, _) = library_seen_in_finder(tmp.path());
        // A damaged database is found once everything else is copied. That takes a moment here, for Finder to look inside.
        write_synced(&src.join("scarlet.db"), b"damaged");
        for n in 0..300 { fs::write(src.join(format!("projects/p/media/{n}.mp4")), b"footage").unwrap(); }
        let drive = tmp.path().join("drive");
        write_synced(&drive.join("other-docs.txt"), b"keep");
        let dst = drive.join(LIBRARY_SUBDIR_NAME);
        let failed = AtomicBool::new(false);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                while !dst.join("projects/p").exists() && !failed.load(Ordering::SeqCst) { std::thread::yield_now(); }
                for dir in ["", "projects"] { let _ = fs::write(dst.join(dir).join(".DS_Store"), b"the new folder's view"); }
            });
            let copy = prepare_library_move(&src, &dst, tmp.path());
            failed.store(true, Ordering::SeqCst);
            assert!(copy.is_err());
        });
        let again = resolve_library_target(&src, &drive, tmp.path()).unwrap();
        assert_eq!((again.kind.as_str(), Path::new(&again.target_path)), ("empty", dst.as_path()));
        write_synced(&src.join("scarlet.db"), SQLITE_HEADER);
        prepare_library_move(&src, &dst, tmp.path()).unwrap();
        assert_eq!(fs::read(dst.join("projects/p/media/clip.mp4")).unwrap(), b"footage");
    }

    #[test]
    fn a_move_cut_off_is_finished_whatever_finder_wrote_meanwhile() {
        for phase in ["copying", "cleaning_source"] {
            let tmp = tempfile::tempdir().unwrap();
            let (src, dst) = library_seen_in_finder(tmp.path());
            for dir in ["", "projects"] { write_synced(&dst.join(dir).join(".DS_Store"), b"the new folder's view"); }
            let mut copy = copy_library_dir_resuming(&src, &dst).unwrap();
            if phase == "cleaning_source" { copy = verified_originals(&src, &dst).unwrap(); }
            fs::write(src.join("projects/p/.DS_Store"), b"shown since").unwrap();
            copy.verify_source().unwrap();
            copy.remove_source().unwrap();
            assert!(!src.exists(), "{phase}: the old library's folders were left behind");
            assert_eq!(fs::read(dst.join("projects/.DS_Store")).unwrap(), b"the new folder's view");
            assert_eq!(fs::read(dst.join("projects/p/media/clip.mp4")).unwrap(), b"footage");
        }
    }

    #[test]
    fn a_file_of_the_library_is_never_taken_for_one_of_finders() {
        let tmp = tempfile::tempdir().unwrap();
        let (src, dst) = library_seen_in_finder(tmp.path());
        let named = [".DS_Store.txt", "DS_Store", ".localized.mp4", "._notes.txt", "projects/p/attachments/.DS_Store/notes.txt", "projects/p/attachments/.localized/notes.txt"];
        for file in named { write_synced(&src.join(file), b"the editor's own"); }
        let bytes = SQLITE_HEADER.len() + 7 + named.len() * b"the editor's own".len();
        assert_eq!(library_copy_bytes(&src).unwrap(), bytes as u64);
        let copy = copy_library_dir(&src, &dst).unwrap();
        for file in named { assert_eq!(fs::read(dst.join(file)).unwrap(), b"the editor's own", "{file}"); }
        // Saved beside one of Finder's, a new recording still stops the move, and nothing of it goes.
        fs::write(src.join("projects/p/media/.DS_Store"), b"shown since").unwrap();
        copy.verify_source().unwrap();
        fs::write(src.join("projects/p/media/added.mp4"), b"new footage").unwrap();
        assert!(copy.verify_source().is_err());
        assert!(copy.remove_source().is_err());
        for left in ["added.mp4", ".DS_Store"] { assert!(src.join("projects/p/media").join(left).exists(), "{left}"); }
        assert_eq!(fs::read(src.join("projects/p/media/added.mp4")).unwrap(), b"new footage");
    }

    #[test]
    fn a_library_never_lands_loose_in_one_of_the_systems_own_folders() {
        let tmp = tempfile::tempdir().unwrap();
        let (src, _) = library_seen_in_finder(tmp.path());
        // macOS keeps this file in Movies, Documents and the like. A new account has nothing else in them.
        let movies = tmp.path().join("Movies");
        for file in [".localized", ".DS_Store"] { write_synced(&movies.join(file), b""); }
        let picked = resolve_library_target(&src, &movies, tmp.path()).unwrap();
        assert_eq!(Path::new(&picked.target_path), movies.join(LIBRARY_SUBDIR_NAME));
    }

    #[test]
    fn moving_a_library_counts_the_bytes_its_linked_copies_will_write() {
        let tmp = tempfile::tempdir().unwrap();
        let source = tmp.path().join("linked-original");
        let current = tmp.path().join("current");
        let destination = tmp.path().join("destination");
        let bytes = vec![1u8; 1024 * 1024];
        write_synced(&source, &bytes);
        fs::create_dir(&current).unwrap();
        fs::create_dir(&destination).unwrap();
        fs::hard_link(&source, current.join("first.mp4")).unwrap();
        fs::hard_link(&source, current.join("second.mp4")).unwrap();
        write_synced(&current.join("scarlet.db-shm"), b"transient");
        let selection = resolve_library_target(&current, &destination, tmp.path()).unwrap();
        assert_eq!(selection.library_bytes, 2 * bytes.len() as u64);
    }

    #[test]
    fn the_library_setting_changes_only_after_opening_and_saving_succeed() {
        use crate::engine::EngineStatus;
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("desktop.json");
        let old = Some("old".to_string());
        let new = Some("new".to_string());
        let mut config = AppConfig { data_dir: old.clone(), ..Default::default() };
        config.save(&file).unwrap();
        let status = |state: &str| EngineStatus { state: state.into(), ..Default::default() };
        for state in ["starting", "error"] {
            assert!(save_open_library(status(state), &mut config, &file, new.clone()).is_err());
            assert_eq!(config.data_dir, old);
            assert_eq!(AppConfig::load(&file).data_dir, old);
        }
        assert!(save_open_library(status("ready"), &mut config, &file.join("unwritable"), new.clone()).is_err());
        assert_eq!(config.data_dir, old);
        save_open_library(status("ready"), &mut config, &file, new.clone()).unwrap();
        assert_eq!(AppConfig::load(&file).data_dir, new);
    }

    #[test]
    fn going_back_to_the_default_library_gets_past_settings_that_cannot_be_read() {
        use crate::engine::EngineStatus;
        let ready = || EngineStatus { state: "ready".into(), ..Default::default() };
        let tmp = tempfile::tempdir().unwrap();
        let (_, _, paths, _) = half_made_move(tmp.path());
        clear_move_journal(&paths.config_file);
        let damaged = serde_json::json!({ "dataDir": tmp.path().join("current") }).to_string().replace('}', ",}");
        fs::write(&paths.config_file, &damaged).unwrap();
        let mut config = read_settings(&paths);
        assert!(paths.ensure().is_err(), "the start went on without the library");
        // Any other library leaves the file as it is.
        assert!(save_open_library(ready(), &mut config, &paths.config_file, Some("elsewhere".into())).is_err());
        assert_eq!(fs::read_to_string(&paths.config_file).unwrap(), damaged);
        save_open_library(ready(), &mut config, &paths.config_file, None).unwrap();
        // It is the one that opens from now on, and other settings are saved again.
        config.change(&paths.config_file, false, |next| next.max_parallel = Some(6)).unwrap();
        read_settings(&paths);
        paths.ensure().unwrap();
        assert_eq!(paths.data_dir(), paths.default_data_dir);
    }

    #[cfg(unix)]
    #[test]
    fn the_default_library_opens_even_where_the_settings_can_be_neither_read_nor_saved() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let (_, _, paths, _) = half_made_move(tmp.path());
        let folder = paths.config_file.parent().unwrap().to_owned();
        let mode = |path: &Path, mode| fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
        mode(&paths.config_file, 0o000);
        mode(&folder, 0o500);
        // Root reads any file, so there is nothing to see there.
        if fs::read(&paths.config_file).is_ok() { return; }
        let mut config = read_settings(&paths);
        let stopped = paths.ensure();
        let ready = crate::engine::EngineStatus { state: "ready".into(), ..Default::default() };
        let opened = save_open_library(ready, &mut config, &paths.config_file, None);
        mode(&folder, 0o700);
        mode(&paths.config_file, 0o600);
        assert!(stopped.is_err(), "the start went on without the library");
        // It stays open until Scarlet closes. Closing it again would lock the editor out.
        assert_eq!(opened, Ok(()));
        assert!(AppConfig::load(&paths.config_file).data_dir.is_some());
    }

    #[test]
    fn lists_registered_build_folders_largest_first_and_skips_bad_records() {
        let tmp = tempfile::tempdir().unwrap();
        let registry = tmp.path().join("registry");
        // No registry yet: nothing registered, not an error.
        assert!(registered_in(&registry).unwrap().is_empty());
        fs::create_dir_all(&registry).unwrap();
        let cargo = tmp.path().join("target-debug");
        for (folder, bytes) in [("deps", 300), ("build", 200), ("bundle", 1_000_000)] {
            write_synced(&cargo.join(folder).join("blob"), &vec![7; bytes]);
        }
        let scratch = tmp.path().join("scratch");
        write_synced(&scratch.join("nested").join("clip.mp4"), &vec![7; 100_000]);
        let record = |name: &str, text: String| fs::write(registry.join(name), text).unwrap();
        record("a.json", serde_json::json!({ "kind": "cargo", "path": cargo }).to_string());
        record("b.json", serde_json::json!({ "kind": "scratch", "path": scratch }).to_string());
        // Skipped: an unknown kind, a path that is relative or gone, a record that isn't JSON or isn't a .json file.
        record("c.json", serde_json::json!({ "kind": "docker", "path": scratch }).to_string());
        record("d.json", serde_json::json!({ "kind": "scratch", "path": "relative/folder" }).to_string());
        record("e.json", serde_json::json!({ "kind": "scratch", "path": tmp.path().join("deleted") }).to_string());
        record("f.json", "{\"kind\":".into());
        record("g.txt", serde_json::json!({ "kind": "scratch", "path": scratch }).to_string());
        fs::create_dir(registry.join("h.json")).unwrap();

        let listed = registered_in(&registry).unwrap();
        assert_eq!(listed.iter().map(|r| (r.root.kind.as_str(), r.root.path.clone())).collect::<Vec<_>>(), [("scratch", scratch.clone()), ("cargo", cargo.clone())]);
        // A scratch folder counts whole. A cargo folder counts its build output, not the packaged app beside it.
        assert_eq!((listed[0].size.files, listed[1].size.files), (1, 2));
        assert!(listed[1].size.bytes < 100_000, "counted the bundle: {} bytes", listed[1].size.bytes);
        // The window reads one flat object per folder.
        let shown = serde_json::to_value(&listed[1]).unwrap();
        assert_eq!((&shown["kind"], &shown["files"]), (&serde_json::json!("cargo"), &serde_json::json!(2)));
        assert!(shown.get("path").is_some() && shown.get("bytes").is_some() && shown.get("links").is_none());
    }

    #[test]
    fn recovery_preserves_different_files_of_equal_size_in_both_phases() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("old");
        let dst = tmp.path().join("new");
        let file = "skills/story/SKILL.md";
        let mut original = vec![1; 256 * 1024];
        let old = original.clone();
        *original.last_mut().unwrap() = 2;
        write_synced(&src.join(file), &original);
        write_synced(&dst.join(file), &old);
        assert!(copy_library_dir_resuming(&src, &dst).is_err());
        assert!(verified_originals(&src, &dst).is_err());
        assert_eq!(fs::read(src.join(file)).unwrap(), original);
        assert_eq!(fs::read(dst.join(file)).unwrap(), old);
    }

    #[test]
    fn recovery_does_not_pair_a_database_with_an_unrelated_log_or_overwrite_a_changed_database() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("original");
        let dst = tmp.path().join("copy");
        write_synced(&src.join("scarlet.db"), SQLITE_HEADER);
        write_synced(&dst.join("scarlet.db-wal"), b"another log");
        assert!(copy_library_dir_resuming(&src, &dst).is_err());
        assert!(!dst.join("scarlet.db").exists());
        fs::remove_file(dst.join("scarlet.db-wal")).unwrap();
        write_synced(&dst.join("scarlet.db"), b"another database");
        assert!(copy_library_dir_resuming(&src, &dst).is_err());
        assert_eq!(fs::read(dst.join("scarlet.db")).unwrap(), b"another database");
        assert_eq!(fs::read(src.join("scarlet.db")).unwrap(), SQLITE_HEADER);
    }

    /// Only dropped, its hold could outlast it for as long as another test takes to start a program.
    fn close(scarlet: Arc<LibraryHold>) { scarlet.file.as_ref().unwrap().unlock().unwrap(); }

    #[test]
    fn the_library_moves_only_while_no_other_scarlet_is_open() {
        let tmp = tempfile::tempdir().unwrap();
        // The first launch of all makes the settings folder.
        let config_file = tmp.path().join("settings/desktop.json");
        let here = LibraryHold::take(&config_file);
        let other = LibraryHold::take(&config_file);
        for _ in 0..2 {
            assert!(hold_for_change(&here, "move").is_err(), "the move went ahead under another open Scarlet");
            assert!(hold_for_change(&other, "move").is_err(), "asking let go of the first one's hold");
        }
        // Nothing is deleted by these.
        for mode in ["switch", "reset"] { assert!(hold_for_change(&here, mode).unwrap().is_none()); }
        close(other);
        let moving = hold_for_change(&here, "move").unwrap();
        assert!(moving.is_some());
        assert!(LibraryHold::take(&config_file).waits());
        // Once it is moved, others open beside it again.
        drop(moving);
        let next = LibraryHold::take(&config_file);
        assert!(!next.waits() && next.alone().is_none());
    }

    #[test]
    fn scarlet_opens_and_moves_its_library_where_no_file_can_be_held() {
        let tmp = tempfile::tempdir().unwrap();
        fs::write(tmp.path().join("settings"), b"a file where the folder would be").unwrap();
        let library = LibraryHold::take(&tmp.path().join("settings/desktop.json"));
        assert!(!library.waits());
        assert!(hold_for_change(&library, "move").unwrap().is_some());
    }

    /// A move of `current` to `moved` that has copied one recording and part of the next.
    fn half_made_move(root: &Path) -> (PathBuf, PathBuf, Paths, AppConfig) {
        let (src, dst) = (root.join("current"), root.join("moved"));
        write_synced(&src.join("scarlet.db"), SQLITE_HEADER);
        write_synced(&src.join("projects/p/media/first.mp4"), b"first");
        write_synced(&src.join("projects/p/media/long.mp4"), b"a long recording");
        for dir in ["tmp", "skills"] { fs::create_dir_all(src.join(dir)).unwrap(); }
        write_synced(&dst.join("projects/p/media/first.mp4"), b"first");
        write_synced(&dst.join("projects/p/media/.scarlet-move-partial-long"), b"a long");
        let config_file = root.join("settings/desktop.json");
        let config = AppConfig { data_dir: Some(src.to_string_lossy().into_owned()), ..Default::default() };
        config.save(&config_file).unwrap();
        write_move_journal(&config_file, &PendingLibraryMove {
            source: src.clone(), destination: dst.clone(), is_default: false, phase: "copying".into(),
        }).unwrap();
        let paths = Paths::new(config_file, root.join("default"), src.clone(), root.join("work"), root.join("logs"), None, root.to_path_buf());
        (src, dst, paths, config)
    }

    #[test]
    fn a_launch_leaves_a_move_alone_while_another_scarlet_makes_it_and_opens_what_it_made() {
        // A move holds the library for some seconds before it is written down.
        for written_down in [true, false] {
            let tmp = tempfile::tempdir().unwrap();
            let (src, dst, paths, config) = half_made_move(tmp.path());
            if !written_down { clear_move_journal(&paths.config_file); }
            let moving = LibraryHold::take(&paths.config_file).alone().unwrap();
            let library = LibraryHold::take(&paths.config_file);
            let config = Arc::new(Mutex::new(config));
            let opening = std::thread::spawn({
                let (paths, config) = (paths.clone(), config.clone());
                move || settle_library(&library, &paths, &config).is_some()
            });
            std::thread::sleep(Duration::from_millis(200));
            assert_eq!(fs::read(dst.join("projects/p/media/.scarlet-move-partial-long")).unwrap(), b"a long", "the other Scarlet's copy was deleted");
            assert!(!opening.is_finished() && paths.data_dir() == src, "it opened the library in the middle of the move");
            // The other Scarlet finishes, and lets go.
            let moved = Some(dst.to_string_lossy().into_owned());
            AppConfig { data_dir: moved.clone(), ..Default::default() }.save(&paths.config_file).unwrap();
            clear_move_journal(&paths.config_file);
            drop(moving);
            assert!(!opening.join().unwrap(), "it finished a move that was already done");
            assert_eq!(paths.data_dir(), dst);
            assert_eq!(config.lock().unwrap().data_dir, moved);
        }
    }

    #[test]
    fn an_unfinished_move_is_finished_once_no_other_scarlet_is_open() {
        let tmp = tempfile::tempdir().unwrap();
        let (src, dst, paths, config) = half_made_move(tmp.path());
        let config = Mutex::new(config);
        let other = LibraryHold::take(&paths.config_file);
        let library = LibraryHold::take(&paths.config_file);
        assert!(settle_library(&library, &paths, &config).is_none());
        assert_eq!(paths.data_dir(), src);
        assert!(move_journal_path(&paths.config_file).exists() && !dst.join("scarlet.db").exists());

        close(other);
        // Where a drive needs a name taken before a copy can have it, the move can be cut off in between.
        for name in ["scarlet.db", "projects/p/media/long.mp4"] { write_synced(&dst.join(name), b""); }
        let recovered = settle_library(&library, &paths, &config).unwrap();
        assert_eq!(fs::read(dst.join("projects/p/media/long.mp4")).unwrap(), b"a long recording");
        assert!(LibraryHold::take(&paths.config_file).waits(), "another Scarlet could open before the old library is gone");
        recovered.finish(&paths, &crate::engine::EngineStatus { state: "ready".into(), data_dir: dst.to_string_lossy().into_owned(), ..Default::default() });
        assert!(!src.exists() && !LibraryHold::take(&paths.config_file).waits());
        assert_eq!((paths.data_dir(), config.lock().unwrap().data_dir.clone()), (dst.clone(), Some(dst.to_string_lossy().into_owned())));
    }

    #[test]
    fn an_unfinished_move_waits_until_the_settings_can_be_read() {
        crate::util::test_log::capture();
        let tmp = tempfile::tempdir().unwrap();
        let (_, dst, paths, config) = half_made_move(tmp.path());
        let (library, config) = (LibraryHold::take(&paths.config_file), Mutex::new(config));
        let saved = fs::read_to_string(&paths.config_file).unwrap();
        // A hand edit left a comma behind the library's folder.
        fs::write(&paths.config_file, saved.replace("\n}", ",\n}")).unwrap();
        assert!(settle_library(&library, &paths, &config).is_none());
        assert!(move_journal_path(&paths.config_file).exists(), "the move was forgotten");
        assert!(dst.join("projects/p/media/.scarlet-move-partial-long").exists());
        // Whoever looks for the editor's library goes by the log. None was opened.
        let logged = |library: &Path| crate::util::test_log::find(&["opening the library in", &library.to_string_lossy()]).is_some();
        assert!(!logged(&paths.default_data_dir), "the log says the default library was opened");
        fs::write(&paths.config_file, saved).unwrap();
        assert!(settle_library(&library, &paths, &config).is_some());
        assert_eq!(paths.data_dir(), dst);
        assert!(logged(&dst));
    }

    #[test]
    fn finishing_a_move_keeps_what_another_scarlet_saved_meanwhile() {
        for copied in [false, true] {
            let tmp = tempfile::tempdir().unwrap();
            let (src, dst, paths, mut config) = half_made_move(tmp.path());
            AppConfig { max_parallel: Some(6), ..config.clone() }.save(&paths.config_file).unwrap();
            if copied {
                write_synced(&dst.join("scarlet.db"), SQLITE_HEADER);
                fs::remove_dir_all(dst.join("projects")).unwrap();
                fs::remove_dir_all(&src).unwrap();
            }
            let alone = LibraryHold::take(&paths.config_file).alone().unwrap();
            assert_eq!(resume_pending_library_move(&paths, &mut config, alone).is_some(), !copied);
            assert_eq!(paths.data_dir(), dst);
            let saved = AppConfig::load(&paths.config_file);
            assert_eq!((saved.data_dir, saved.max_parallel), (Some(dst.to_string_lossy().into_owned()), Some(6)));
        }
    }

    #[test]
    fn an_interrupted_move_that_can_never_finish_is_given_up_once() {
        // Opening either library changes its database. The rest are other work done in one of them since.
        for (phase, differs) in [("copying", "scarlet.db"), ("cleaning_source", "scarlet.db"), ("copying", "scarlet.db-wal"),
            ("copying", "skills/story/SKILL.md"), ("cleaning_source", "skills/story/SKILL.md")] {
            let tmp = tempfile::tempdir().unwrap();
            let (src, dst, paths, mut config) = half_made_move(tmp.path());
            write_synced(&dst.join("projects/p/media/long.mp4"), b"a long recording");
            write_synced(&dst.join("scarlet.db"), SQLITE_HEADER);
            for dir in ["tmp", "skills"] { fs::create_dir_all(dst.join(dir)).unwrap(); }
            if differs.starts_with("skills") { write_synced(&src.join(differs), b"first version"); }
            write_synced(&dst.join(differs), b"SQLite format 3\0changed since it was copied");
            let mut journal = read_move_journal(&paths.config_file).unwrap();
            journal.phase = phase.into();
            write_move_journal(&paths.config_file, &journal).unwrap();
            let opened = if phase == "copying" { &src } else { &dst };
            config.data_dir = Some(opened.to_string_lossy().into_owned());
            config.save(&paths.config_file).unwrap();
            // Reading a library's recordings takes minutes. Here it fails, so this says that nothing got that far.
            #[cfg(unix)]
            if differs == "scarlet.db" {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(src.join("projects/p/media/long.mp4"), fs::Permissions::from_mode(0o000)).unwrap();
            }

            let config = Mutex::new(config);
            assert!(settle_library(&LibraryHold::take(&paths.config_file), &paths, &config).is_none());
            assert!(!move_journal_path(&paths.config_file).exists(), "{phase}, {differs}: every launch compares all the recordings again");
            assert_eq!(&paths.data_dir(), opened);
            for dir in [&src, &dst] {
                for file in ["scarlet.db", "projects/p/media/first.mp4", "projects/p/media/long.mp4"] { assert!(dir.join(file).is_file(), "{file}"); }
            }
        }
    }

    #[test]
    fn an_interrupted_move_waits_for_its_drive_and_is_tried_again_after_a_failure() {
        let tmp = tempfile::tempdir().unwrap();
        let (src, dst, paths, config) = half_made_move(tmp.path());
        let (library, config) = (LibraryHold::take(&paths.config_file), Mutex::new(config));
        let drive = tmp.path().join("drive");
        let journal = PendingLibraryMove { destination: drive.join("Scarlet Library"), ..read_move_journal(&paths.config_file).unwrap() };
        write_move_journal(&paths.config_file, &journal).unwrap();
        assert!(settle_library(&library, &paths, &config).is_none());
        assert!(move_journal_path(&paths.config_file).exists() && !drive.exists());

        // Plugged in, with something in the way of one folder.
        fs::create_dir(&drive).unwrap();
        fs::rename(&dst, &journal.destination).unwrap();
        fs::write(journal.destination.join("skills"), b"").unwrap();
        assert!(settle_library(&library, &paths, &config).is_none());
        assert!(move_journal_path(&paths.config_file).exists(), "one failure ended the move for good");
        assert_eq!(paths.data_dir(), src);
        fs::remove_file(journal.destination.join("skills")).unwrap();
        assert!(settle_library(&library, &paths, &config).is_some());
        assert_eq!(paths.data_dir(), journal.destination);
    }

    /// An older Scarlet that was making the same move undoes its work when this one takes it over.
    #[test]
    fn a_resumed_move_never_settles_for_a_copy_that_has_lost_a_file() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("current");
        let dst = tmp.path().join("moved");
        write_synced(&src.join("scarlet.db"), SQLITE_HEADER);
        fs::create_dir(src.join("media")).unwrap();
        for n in 0..1000 { fs::write(src.join("media").join(format!("{n}.mp4")), b"footage").unwrap(); }
        // Folders are copied in this order, so the first file has been counted as copied once the second arrives.
        let order: Vec<_> = fs::read_dir(src.join("media")).unwrap().map(|entry| dst.join("media").join(entry.unwrap().file_name())).collect();
        write_synced(&order[0], b"footage");
        let undone_in_time = std::thread::spawn(move || {
            while !order[1].exists() { std::thread::yield_now(); }
            fs::remove_file(&order[0]).unwrap();
            !order[999].exists()
        });
        let copy = copy_library_dir_resuming(&src, &dst);
        // A computer too busy to undo it before the last file arrives has nothing to show here.
        if !undone_in_time.join().unwrap() { return; }
        assert!(copy.is_err(), "Scarlet would open a library with a recording missing");
        assert!(!is_scarlet_library(&dst));
    }

    #[test]
    fn a_later_library_selection_supersedes_either_phase_of_an_old_move() {
        let tmp = tempfile::tempdir().unwrap();
        let config_file = tmp.path().join("desktop.json");
        let source = tmp.path().join("old");
        let destination = tmp.path().join("copy");
        let selected = tmp.path().join("selected");
        for dir in [&source, &destination, &selected] {
            write_synced(&dir.join("scarlet.db"), SQLITE_HEADER);
            fs::create_dir_all(dir.join("projects")).unwrap();
        }
        let paths = Paths::new(config_file.clone(), source.clone(), selected.clone(), tmp.path().join("work"), tmp.path().join("logs"), None, tmp.path().to_path_buf());
        let mut config = AppConfig { data_dir: Some(selected.to_string_lossy().into_owned()), ..Default::default() };
        let library = LibraryHold::take(&config_file);
        for phase in ["copying", "cleaning_source"] {
            write_move_journal(&config_file, &PendingLibraryMove {
                source: source.clone(), destination: destination.clone(), is_default: false, phase: phase.into(),
            }).unwrap();
            assert!(resume_pending_library_move(&paths, &mut config, library.alone().unwrap()).is_none());
            assert_eq!(paths.data_dir(), selected);
            assert_eq!(config.data_dir.as_deref(), Some(selected.to_string_lossy().as_ref()));
            assert!(!move_journal_path(&config_file).exists());
            assert!(source.join("scarlet.db").exists());
        }
    }

    #[test]
    fn recovery_keeps_originals_if_a_destination_file_disappears_during_startup() {
        let tmp = tempfile::tempdir().unwrap();
        let src = tmp.path().join("original");
        let dst = tmp.path().join("copy");
        let file = "projects/a/clip.mp4";
        write_synced(&src.join("scarlet.db"), SQLITE_HEADER);
        write_synced(&src.join(file), b"clip");
        let copy = copy_library_dir_resuming(&src, &dst).unwrap();
        fs::remove_file(dst.join(file)).unwrap();
        assert!(copy.remove_source().is_err());
        assert_eq!(fs::read(src.join(file)).unwrap(), b"clip");
    }

    #[test]
    fn resumes_an_interrupted_library_move_across_copying_and_cleaning_phases() {
        let tmp = tempfile::tempdir().unwrap();
        let config_file = tmp.path().join("config/desktop.json");
        fs::create_dir_all(config_file.parent().unwrap()).unwrap();
        let src = tmp.path().join("old-library");
        let dst = tmp.path().join("new-library");
        let mut db_bytes = SQLITE_HEADER.to_vec();
        db_bytes.extend_from_slice(b"real-db-payload");
        write_synced(&src.join("scarlet.db"), &db_bytes);
        write_synced(&src.join("projects/p1/media/clip1.mp4"), b"first-clip-bytes");
        write_synced(&src.join("projects/p1/media/clip2.mp4"), b"second-clip-bytes");
        fs::create_dir_all(src.join("tmp")).unwrap();
        fs::create_dir_all(src.join("skills")).unwrap();

        // Simulate a crash mid-copy: clip1 arrived, a partial copy was left, and the incomplete marker stands.
        write_synced(&dst.join("scarlet.db"), &db_bytes);
        write_synced(&dst.join("projects/p1/media/clip1.mp4"), b"first-clip-bytes");
        write_synced(&dst.join("projects/p1/media/.scarlet-move-partial-crash"), b"partial");
        write_synced(&dst.join("projects/p1/media/.tmpCrashed"), b"keep");
        write_synced(&dst.join(MOVE_INCOMPLETE_MARKER), b"in-progress");
        fs::create_dir_all(dst.join("tmp")).unwrap();
        fs::create_dir_all(dst.join("skills")).unwrap();

        // While the incomplete marker is present, the folder must never be mistaken for an existing complete library.
        assert!(!is_scarlet_library(&dst));

        write_move_journal(&config_file, &PendingLibraryMove {
            source: src.clone(),
            destination: dst.clone(),
            is_default: false,
            phase: "copying".into(),
        }).unwrap();
        let mut config = AppConfig { data_dir: Some(src.to_string_lossy().into_owned()), ..Default::default() };
        config.save(&config_file).unwrap();
        let paths = Paths::new(config_file.clone(), src.clone(), src.clone(), tmp.path().join("work"), tmp.path().join("logs"), None, tmp.path().to_path_buf());
        let library = LibraryHold::take(&config_file);

        let cleanup = resume_pending_library_move(&paths, &mut config, library.alone().unwrap()).unwrap();
        assert!(src.exists());
        cleanup.finish(&paths, &crate::engine::EngineStatus { state: "error".into(), ..Default::default() });
        assert!(src.exists());
        assert!(move_journal_path(&config_file).exists());
        let cleanup = resume_pending_library_move(&paths, &mut config, library.alone().unwrap()).unwrap();
        cleanup.finish(&paths, &crate::engine::EngineStatus { state: "ready".into(), data_dir: dst.to_string_lossy().into_owned(), ..Default::default() });
        assert_eq!(paths.data_dir(), dst);
        assert_eq!(config.data_dir.as_deref(), Some(dst.to_string_lossy().as_ref()));
        assert!(is_scarlet_library(&dst));
        assert!(!dst.join(MOVE_INCOMPLETE_MARKER).exists());
        assert!(!dst.join("projects/p1/media/.scarlet-move-partial-crash").exists());
        assert_eq!(fs::read(dst.join("projects/p1/media/.tmpCrashed")).unwrap(), b"keep");
        assert_eq!(fs::read(dst.join("projects/p1/media/clip2.mp4")).unwrap(), b"second-clip-bytes");
        assert!(!src.exists());
        assert!(!move_journal_path(&config_file).exists());

        // Simulate a crash during `cleaning_source`: config already points at dst2, some verified files remain in src2,
        // and one unverified new file was written to src2 (which must be preserved).
        let src2 = tmp.path().join("src2");
        let dst2 = tmp.path().join("dst2");
        write_synced(&src2.join("scarlet.db"), &db_bytes);
        write_synced(&src2.join("projects/p1/media/clip1.mp4"), b"first-clip-bytes");
        write_synced(&src2.join("projects/p1/media/extra-only-in-src.mp4"), b"keep-me");
        write_synced(&dst2.join("scarlet.db"), &db_bytes);
        write_synced(&dst2.join("projects/p1/media/clip1.mp4"), b"first-clip-bytes");
        fs::create_dir_all(dst2.join("tmp")).unwrap();
        fs::create_dir_all(dst2.join("skills")).unwrap();
        write_move_journal(&config_file, &PendingLibraryMove {
            source: src2.clone(),
            destination: dst2.clone(),
            is_default: false,
            phase: "cleaning_source".into(),
        }).unwrap();
        let mut config2 = AppConfig { data_dir: Some(dst2.to_string_lossy().into_owned()), ..Default::default() };
        let paths2 = Paths::new(config_file.clone(), src2.clone(), dst2.clone(), tmp.path().join("work"), tmp.path().join("logs"), None, tmp.path().to_path_buf());
        let cleanup = resume_pending_library_move(&paths2, &mut config2, library.alone().unwrap()).unwrap();
        cleanup.finish(&paths2, &crate::engine::EngineStatus { state: "ready".into(), data_dir: dst2.to_string_lossy().into_owned(), ..Default::default() });
        assert!(!src2.join("projects/p1/media/clip1.mp4").exists());
        assert_eq!(fs::read(src2.join("projects/p1/media/extra-only-in-src.mp4")).unwrap(), b"keep-me");
        assert!(!move_journal_path(&config_file).exists());
    }

    #[test]
    fn clears_move_journal_when_libraries_diverge_while_preserving_both_copies() {
        use crate::config::{AppConfig, Paths};
        let tmp = tempfile::tempdir().unwrap();
        let config_file = tmp.path().join("desktop.json");
        let library = LibraryHold::take(&config_file);
        let src = tmp.path().join("old");
        let dst = tmp.path().join("new");
        let mut old_db = SQLITE_HEADER.to_vec();
        old_db.extend_from_slice(b"before");
        let mut new_db = SQLITE_HEADER.to_vec();
        new_db.extend_from_slice(b"after!");
        write_synced(&src.join("scarlet.db"), &old_db);
        write_synced(&dst.join("scarlet.db"), &new_db);
        fs::create_dir_all(dst.join("tmp")).unwrap();
        fs::create_dir_all(dst.join("skills")).unwrap();

        // Switched (`cleaning_source`) phase: destination database already changed -> keep original and clear journal.
        write_move_journal(&config_file, &PendingLibraryMove {
            source: src.clone(), destination: dst.clone(), is_default: false, phase: "cleaning_source".into(),
        }).unwrap();
        let paths_switched = Paths::new(config_file.clone(), src.clone(), dst.clone(), tmp.path().join("work"), tmp.path().join("logs"), None, tmp.path().to_path_buf());
        let mut cfg_switched = AppConfig { data_dir: Some(dst.to_string_lossy().into_owned()), ..Default::default() };
        assert!(resume_pending_library_move(&paths_switched, &mut cfg_switched, library.alone().unwrap()).is_none());
        assert!(!move_journal_path(&config_file).exists());
        assert_eq!(fs::read(src.join("scarlet.db")).unwrap(), old_db);
        assert_eq!(fs::read(dst.join("scarlet.db")).unwrap(), new_db);

        // Copying phase: differing file on destination -> keep both copies and clear journal.
        write_move_journal(&config_file, &PendingLibraryMove {
            source: src.clone(), destination: dst.clone(), is_default: false, phase: "copying".into(),
        }).unwrap();
        let paths_copying = Paths::new(config_file.clone(), src.clone(), src.clone(), tmp.path().join("work"), tmp.path().join("logs"), None, tmp.path().to_path_buf());
        let mut cfg_copying = AppConfig { data_dir: Some(src.to_string_lossy().into_owned()), ..Default::default() };
        assert!(resume_pending_library_move(&paths_copying, &mut cfg_copying, library.alone().unwrap()).is_none());
        assert!(!move_journal_path(&config_file).exists());
        assert_eq!(fs::read(src.join("scarlet.db")).unwrap(), old_db);
        assert_eq!(fs::read(dst.join("scarlet.db")).unwrap(), new_db);
    }

    #[test]
    fn reports_whether_a_library_change_is_in_progress() {
        let tmp = tempfile::tempdir().unwrap();
        let (_, dst, paths, config) = half_made_move(tmp.path());
        let here = LibraryHold::take(&paths.config_file);
        assert!(!is_changing_library(&here));
        let guard = CHANGING_LIBRARY.try_lock().unwrap();
        assert!(is_changing_library(&here));
        // One opened during the move only waits for it, and holds the same lock meanwhile. Quitting that one stops nothing.
        let moving = here.alone().unwrap();
        let second = LibraryHold::take(&paths.config_file);
        assert!(!is_changing_library(&second));
        // From then on it opens the library, and can finish a move that was cut off.
        AppConfig { data_dir: Some(dst.to_string_lossy().into_owned()), ..Default::default() }.save(&paths.config_file).unwrap();
        clear_move_journal(&paths.config_file);
        drop(moving);
        assert!(settle_library(&second, &paths, &Mutex::new(config)).is_none());
        assert!(is_changing_library(&second));
        drop(guard);
        assert!(!is_changing_library(&second));
    }

    #[test]
    fn retry_try_lock_retries_interrupted_and_surfaces_other_errors() {
        let mut calls = 0;
        let ok = retry_try_lock(|| {
            calls += 1;
            if calls < 3 { Err(fs::TryLockError::Error(io::Error::from(io::ErrorKind::Interrupted))) } else { Ok(()) }
        });
        assert!(ok.is_ok() && calls == 3);
        let blocked = retry_try_lock(|| Err(fs::TryLockError::WouldBlock));
        assert!(matches!(blocked, Err(fs::TryLockError::WouldBlock)));
        let failed = retry_try_lock(|| Err(fs::TryLockError::Error(io::Error::other("enospc"))));
        assert!(matches!(failed, Err(fs::TryLockError::Error(_))));
    }

    #[test]
    fn overlapping_library_move_never_writes_journal_and_resume_preserves_db() {
        let tmp = tempfile::tempdir().unwrap();
        let config_file = tmp.path().join("desktop.json");
        let src = tmp.path().join("library");
        let nested = src.join("inside");
        write_synced(&src.join("scarlet.db"), SQLITE_HEADER);
        fs::create_dir_all(src.join("tmp")).unwrap();
        fs::create_dir_all(src.join("skills")).unwrap();
        fs::create_dir_all(&nested).unwrap();

        for bad_dst in [&src, &nested] {
            assert!(prepare_library_move_with_journal(&src, bad_dst, tmp.path(), Some((&config_file, false))).is_err());
            assert!(!move_journal_path(&config_file).exists(), "wrote journal for overlapping target {}", bad_dst.display());
        }

        let library = LibraryHold::take(&config_file);
        for (bad_dst, phase) in [(&src, "copying"), (&src, "cleaning_source"), (&nested, "copying")] {
            write_move_journal(&config_file, &PendingLibraryMove {
                source: src.clone(),
                destination: bad_dst.clone(),
                is_default: false,
                phase: phase.into(),
            }).unwrap();
            let paths = Paths::new(config_file.clone(), src.clone(), src.clone(), tmp.path().join("work"), tmp.path().join("logs"), None, tmp.path().to_path_buf());
            let mut config = AppConfig { data_dir: Some(src.to_string_lossy().into_owned()), ..Default::default() };
            assert!(resume_pending_library_move(&paths, &mut config, library.alone().unwrap()).is_none());
            assert!(!move_journal_path(&config_file).exists());
            assert_eq!(fs::read(src.join("scarlet.db")).unwrap(), SQLITE_HEADER);
        }
    }
}
