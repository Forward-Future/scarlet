//! Disk accounting and custom library location management. All project paths are derived from the local library.
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    io::{self, Read},
    path::{Component, Path, PathBuf},
    time::Duration,
};
use tauri::{AppHandle, State};
use crate::AppState;

const SQLITE_HEADER: &[u8; 16] = b"SQLite format 3\0";
const MOVE_HEADROOM_BYTES: u64 = 256 * 1024 * 1024;
const LIBRARY_SUBDIR_NAME: &str = "Scarlet Library";
static CHANGING_LIBRARY: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Whether a library move, switch, reset, or startup move cleanup is currently running.
pub fn is_changing_library() -> bool {
    CHANGING_LIBRARY.try_lock().is_err()
}

/// Marker error for permanent content divergence between source and destination libraries.
#[derive(Debug)]
struct LibrariesDiffer(String);

impl std::fmt::Display for LibrariesDiffer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for LibrariesDiffer {}

fn libraries_differ(message: impl Into<String>) -> io::Error {
    io::Error::other(LibrariesDiffer(message.into()))
}

fn is_libraries_differ(error: &io::Error) -> bool {
    error.get_ref().is_some_and(|inner| inner.is::<LibrariesDiffer>())
}
const MOVE_JOURNAL_NAME: &str = ".scarlet-library-move.json";
const MOVE_INCOMPLETE_MARKER: &str = ".scarlet-move-incomplete";
const COPY_TEMP_PREFIX: &str = ".scarlet-move-partial-";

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
    segment_bytes: u64,
    #[serde(skip_serializing_if = "is_zero")]
    render_bytes: u64,
    #[serde(skip_serializing_if = "is_zero")]
    proxy_bytes: u64,
    #[serde(skip_serializing_if = "is_zero")]
    graphic_bytes: u64,
    #[cfg(unix)]
    #[serde(skip)]
    links: HashMap<(u64, u64), u64>,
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
                    let count = self.links.entry((meta.dev(), meta.ino())).or_default();
                    *count += 1;
                    if *count < meta.nlink() { return Ok(()); }
                }
            }
            match private_size(path) {
                Some(n) => self.bytes += n,
                None => { self.estimated = true; self.bytes += meta.len(); }
            }
        }
        Ok(())
    }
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

fn is_empty_dir(dir: &Path) -> io::Result<bool> {
    Ok(fs::read_dir(dir)?.next().is_none())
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

fn resolve_library_target(current: &Path, picked: &Path, home: &Path) -> Result<LibraryTargetInfo, String> {
    if !picked.is_absolute() {
        return Err("Choose a folder on a local or external drive.".into());
    }
    let meta = fs::symlink_metadata(picked).map_err(|_| "That folder doesn’t exist.".to_string())?;
    if linked(&meta) || !meta.is_dir() {
        return Err("Choose a real folder, not a file or shortcut.".into());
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

/// Visit each entry a library move will copy. Both the space check and the copy use this list.
fn visit_library(root: &Path, relative: &Path, visit: &mut impl FnMut(&Path, &fs::Metadata) -> io::Result<()>) -> io::Result<()> {
    for entry in fs::read_dir(root.join(relative))? {
        let entry = entry?;
        let name = entry.file_name();
        let meta = fs::symlink_metadata(entry.path())?;
        if linked(&meta) || !(meta.is_file() || meta.is_dir()) { continue; }
        if meta.is_file() && relative.as_os_str().is_empty() && REBUILT_ON_OPEN.iter().any(|n| name == *n) { continue; }
        let path = relative.join(name);
        visit(&path, &meta)?;
        if meta.is_dir() { visit_library(root, &path, visit)?; }
    }
    Ok(())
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
        before.dev() == current.dev() && before.ino() == current.ino()
    };
    #[cfg(windows)]
    let same_file = {
        use std::os::windows::fs::MetadataExt;
        before.creation_time() == current.creation_time()
    };
    if same_file && !linked(&current) && before.file_type() == current.file_type()
        && before.len() == current.len() && before.modified()? == current.modified()? {
        return Ok(());
    }
    Err(io::Error::other(format!("{} changed during the library move.", path.display())))
}

impl LibraryCopy {
    fn verify_source(&self) -> io::Result<()> {
        for (path, meta) in &self.originals {
            check_unchanged(path, meta)?;
        }
        Ok(())
    }

    fn remove_source(self) -> io::Result<()> {
        for (file, written) in &self.destinations {
            check_unchanged(file, written)?;
        }
        for (path, meta) in self.originals.into_iter().rev() {
            if meta.is_dir() {
                // A file can arrive even after verification. Never remove an unrecorded entry.
                fs::remove_dir(path)?;
            } else {
                check_unchanged(&path, &meta)?;
                fs::remove_file(path)?;
            }
        }
        Ok(())
    }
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

/// Create each entry exclusively. On failure, undo only this copy's work, including empty directories it created.
fn copy_library_dir(src: &Path, dst: &Path) -> io::Result<LibraryCopy> {
    let originals = original_root(src)?;
    let mut copied = LibraryCopy { originals, destinations: Vec::new() };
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
            } else {
                let temp = tempfile::Builder::new().prefix(COPY_TEMP_PREFIX).tempfile_in(to.parent().unwrap())?;
                if fs::copy(&from, temp.path())? != meta.len() {
                    return Err(io::Error::other(format!("{} changed while it was being copied.", from.display())));
                }
                let written = temp.as_file().metadata()?;
                temp.persist_noclobber(&to).map_err(|e| e.error)?;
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
        for (file, written) in files {
            if check_unchanged(&file, &written).is_ok() { let _ = fs::remove_file(file); }
        }
        for dir in dirs.into_iter().rev() { let _ = fs::remove_dir(dir); }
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

/// A different complete file may have changed on either drive. Keep both and stay on the original library.
fn copy_library_dir_resuming(src: &Path, dst: &Path) -> io::Result<LibraryCopy> {
    let originals = original_root(src)?;
    let mut copied = LibraryCopy { originals, destinations: Vec::new() };
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    { use std::os::unix::fs::DirBuilderExt; builder.mode(0o700); }
    builder.create(dst)?;
    crate::config::private_directory(dst).map_err(io::Error::other)?;
    if dst.join("scarlet.db-wal").try_exists()? && !src.join("scarlet.db-wal").try_exists()? {
        return Err(libraries_differ("The destination has a different database log. Keeping both libraries."));
    }
    let marker = dst.join(MOVE_INCOMPLETE_MARKER);
    fs::write(&marker, b"in-progress")?;
    clean_partial_temps(dst);
    visit_library(src, Path::new(""), &mut |path, meta| {
        let from = src.join(path);
        let to = dst.join(path);
        if meta.is_dir() {
            if !plain_dir(&to)? {
                builder.create(&to)?;
            }
        } else {
            if to.try_exists()? {
                if !same_contents(&from, meta, &to)? {
                    return Err(libraries_differ(format!("{} differs between libraries. Both copies were kept.", path.display())));
                }
            } else {
                if let Some(parent) = to.parent() {
                    builder.create(parent)?;
                }
                let temp = tempfile::Builder::new().prefix(COPY_TEMP_PREFIX).tempfile_in(to.parent().unwrap())?;
                if fs::copy(&from, temp.path())? != meta.len() {
                    return Err(io::Error::other(format!("{} changed while it was being copied.", from.display())));
                }
                temp.persist_noclobber(&to).map_err(|e| e.error)?;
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
    let _ = fs::remove_file(&marker);
    Ok(copied)
}

/// Rebuild the cleanup list before the destination engine opens and changes its database.
/// A changed file may be the only copy of a newer edit. Keep the original library intact in that case.
fn verified_originals(src: &Path, dst: &Path) -> io::Result<LibraryCopy> {
    if !plain_dir(src)? { return Ok(LibraryCopy { originals: Vec::new(), destinations: Vec::new() }); }
    let mut destinations = Vec::new();
    let mut originals = original_root(src)?;
    visit_library(src, Path::new(""), &mut |path, meta| {
        let from = src.join(path);
        let to = dst.join(path);
        if meta.is_file() && !same_contents(&from, meta, &to)? {
            // Unrelated new files stay put. Never separate the database from its log.
            if to.try_exists()? || path == Path::new("scarlet.db") || path == Path::new("scarlet.db-wal") {
                return Err(libraries_differ("The libraries differ. Keeping the original library."));
            }
        } else {
            if meta.is_file() && !database_file(dst, &to) {
                destinations.push((to.clone(), fs::symlink_metadata(&to)?));
            }
            originals.push((from, meta.clone()));
        }
        Ok(())
    })?;
    Ok(LibraryCopy { originals, destinations })
}

pub(crate) struct RecoveredMove {
    destination: PathBuf,
    copy: LibraryCopy,
}

impl RecoveredMove {
    fn finish(self, paths: &crate::config::Paths, status: &crate::engine::EngineStatus) {
        if status.state != "ready" || paths.data_dir() != self.destination
            || status.data_dir != self.destination.to_string_lossy() { return; }
        if let Err(e) = self.copy.verify_source().and_then(|_| self.copy.remove_source()) {
            log::warn!("storage: kept original files after library recovery: {e}");
        }
        clear_move_journal(&paths.config_file);
    }

    pub(crate) fn when_open(self, paths: crate::config::Paths, engine: std::sync::Arc<crate::engine::EngineManager>) {
        let Ok(guard) = CHANGING_LIBRARY.try_lock() else { return };
        tauri::async_runtime::spawn(async move {
            let status = engine.wait_ready(Duration::from_secs(65)).await;
            let _ = tauri::async_runtime::spawn_blocking(move || {
                let _guard = guard;
                self.finish(&paths, &status);
            }).await;
        });
    }
}

/// Prepare the copy before startup. The engine must open that exact copy before we remove any original.
pub(crate) fn resume_pending_library_move(paths: &crate::config::Paths, config: &mut crate::config::AppConfig) -> Option<RecoveredMove> {
    let mut journal = read_move_journal(&paths.config_file)?;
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
        match verified_originals(&journal.source, &journal.destination) {
            Ok(copy) => copy,
            Err(e) => {
                if is_libraries_differ(&e) {
                    // Once the libraries diverge (for example after opening the destination database),
                    // retrying on future startups cannot make them match; keep originals and stop re-scanning.
                    clear_move_journal(&paths.config_file);
                }
                log::warn!("storage: could not verify original files during move cleanup: {e}");
                return None;
            }
        }
    } else {
        if !plain_dir(&journal.source).unwrap_or(false) {
            if is_scarlet_library(&journal.destination) {
                let mut next = config.clone();
                next.data_dir = location;
                if next.save(&paths.config_file).is_ok() {
                    *config = next;
                    paths.set_data_dir(journal.destination);
                    clear_move_journal(&paths.config_file);
                }
            }
            return None;
        }
        if !plain_dir(journal.destination.parent()?).unwrap_or(false) { return None; }
        match copy_library_dir_resuming(&journal.source, &journal.destination) {
            Ok(copy) => copy,
            Err(e) => {
                if is_libraries_differ(&e) {
                    clear_move_journal(&paths.config_file);
                }
                log::warn!("storage: could not resume library move ({e}); keeping original library");
                return None;
            }
        }
    };
    if config.data_dir != location {
        let mut next = config.clone();
        next.data_dir = location;
        if let Err(e) = next.save(&paths.config_file) {
            log::warn!("storage: saving the recovered library location failed: {e}");
            return None;
        }
        *config = next;
    }
    paths.set_data_dir(journal.destination.clone());
    journal.phase = "cleaning_source".into();
    if let Err(e) = write_move_journal(&paths.config_file, &journal) {
        log::warn!("storage: could not record library cleanup, keeping originals: {e}");
        return None;
    }
    Some(RecoveredMove { destination: journal.destination, copy })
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

fn prepare_library_move(copy_src: &Path, copy_dst: &Path, home: &Path) -> Result<LibraryCopy, String> {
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
    if !info.enough_space {
        return Err("That drive doesn’t have enough free space to copy your library.".into());
    }
    copy_library_dir(copy_src, copy_dst).map_err(|e| format!("Couldn’t finish copying your library: {e}"))
}

fn prepare_library_switch(target: &Path) -> Result<(), String> {
    if !is_scarlet_library(target) {
        return Err("The selected library is no longer in that folder. Choose its location again.".into());
    }
    probe_writable(target)
}

fn save_open_library(status: crate::engine::EngineStatus, config: &mut crate::config::AppConfig,
    config_file: &Path, location: Option<String>) -> Result<(), String> {
    if status.state != "ready" {
        return Err(status.error.unwrap_or_else(|| "Scarlet couldn’t open the new library folder.".into()));
    }
    let mut next = config.clone();
    next.data_dir = location;
    next.save(config_file).map_err(|e| format!("Couldn’t save the new library setting: {e}"))?;
    *config = next;
    Ok(())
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

    let current = state.paths.data_dir();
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
            let _ = write_move_journal(&journal_config, &PendingLibraryMove {
                source: copy_src.clone(),
                destination: copy_dst.clone(),
                is_default,
                phase: "copying".into(),
            });
            match prepare_library_move(&copy_src, &copy_dst, &home) {
                Ok(copy) => Ok(Some(copy)),
                Err(err) => {
                    clear_move_journal(&journal_config);
                    Err(err)
                }
            }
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
            state.paths.set_data_dir(current);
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
        assert_eq!(fs::read(moved.join(clip)).unwrap(), b"version one");
    }

    #[test]
    fn move_keeps_an_original_that_changed_while_the_new_library_opened() {
        let tmp = tempfile::tempdir().unwrap();
        let current = tmp.path().join("current");
        let moved = tmp.path().join("moved");
        let clip = Path::new("projects/p1/media/clip.mp4");
        write_synced(&current.join(clip), b"version one");
        let copy = copy_library_dir(&current, &moved).unwrap();
        write_synced(&current.join(clip), b"updated version");

        assert!(copy.verify_source().is_err());
        assert!(copy.remove_source().is_err());
        assert_eq!(fs::read(current.join(clip)).unwrap(), b"updated version");
        assert_eq!(fs::read(moved.join(clip)).unwrap(), b"version one");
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
        use crate::{config::AppConfig, engine::EngineStatus};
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

    #[test]
    fn a_later_library_selection_supersedes_either_phase_of_an_old_move() {
        use crate::config::{AppConfig, Paths};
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
        for phase in ["copying", "cleaning_source"] {
            write_move_journal(&config_file, &PendingLibraryMove {
                source: source.clone(), destination: destination.clone(), is_default: false, phase: phase.into(),
            }).unwrap();
            assert!(resume_pending_library_move(&paths, &mut config).is_none());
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
        write_synced(&src.join(file), b"clip");
        let copy = copy_library_dir_resuming(&src, &dst).unwrap();
        fs::remove_file(dst.join(file)).unwrap();
        assert!(copy.remove_source().is_err());
        assert_eq!(fs::read(src.join(file)).unwrap(), b"clip");
    }

    #[test]
    fn resumes_an_interrupted_library_move_across_copying_and_cleaning_phases() {
        use crate::config::{AppConfig, Paths};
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

        let cleanup = resume_pending_library_move(&paths, &mut config).unwrap();
        assert!(src.exists());
        cleanup.finish(&paths, &crate::engine::EngineStatus { state: "error".into(), ..Default::default() });
        assert!(src.exists());
        assert!(move_journal_path(&config_file).exists());
        let cleanup = resume_pending_library_move(&paths, &mut config).unwrap();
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
        let cleanup = resume_pending_library_move(&paths2, &mut config2).unwrap();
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
        assert!(resume_pending_library_move(&paths_switched, &mut cfg_switched).is_none());
        assert!(!move_journal_path(&config_file).exists());
        assert_eq!(fs::read(src.join("scarlet.db")).unwrap(), old_db);
        assert_eq!(fs::read(dst.join("scarlet.db")).unwrap(), new_db);

        // Copying phase: differing file on destination -> keep both copies and clear journal.
        write_move_journal(&config_file, &PendingLibraryMove {
            source: src.clone(), destination: dst.clone(), is_default: false, phase: "copying".into(),
        }).unwrap();
        let paths_copying = Paths::new(config_file.clone(), src.clone(), src.clone(), tmp.path().join("work"), tmp.path().join("logs"), None, tmp.path().to_path_buf());
        let mut cfg_copying = AppConfig { data_dir: Some(src.to_string_lossy().into_owned()), ..Default::default() };
        assert!(resume_pending_library_move(&paths_copying, &mut cfg_copying).is_none());
        assert!(!move_journal_path(&config_file).exists());
        assert_eq!(fs::read(src.join("scarlet.db")).unwrap(), old_db);
        assert_eq!(fs::read(dst.join("scarlet.db")).unwrap(), new_db);
    }

    #[test]
    fn reports_whether_a_library_change_is_in_progress() {
        assert!(!is_changing_library());
        let guard = CHANGING_LIBRARY.try_lock().unwrap();
        assert!(is_changing_library());
        drop(guard);
        assert!(!is_changing_library());
    }
}
