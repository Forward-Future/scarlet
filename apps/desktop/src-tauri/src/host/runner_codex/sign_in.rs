//! A run's own copy of the user's Codex sign-in, where Windows allows no symbolic link. Codex refuses to save a renewed
//! sign-in to a hard-linked `auth.json`, and only after it has spent the refresh token, so the run gets a copy and
//! whichever side renews it, the other is given it. `codexSignIn.ts` does the same in the TypeScript host.

use std::fs::{self, File, OpenOptions, TryLockError};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::host::spawn::{still_runs, this_scarlet};
use crate::util::{unix_secs_from_iso, unless_held, write_file_atomic};

#[cfg(test)]
#[path = "sign_in_tests.rs"]
mod tests;

/// Kept beside a copy, so a later launch can give back what its run renewed.
const NOTE: &str = "scarlet-sign-in.json";
const EVERY: Duration = Duration::from_millis(500);
/// Codex holds its locks only while it writes. A turn that finds one held leaves it to the next.
const TURN_WAIT: Duration = Duration::from_millis(200);
const LAST_WAIT: Duration = Duration::from_secs(3);

/// The copies runs of this Scarlet are using. Holding this also keeps their writes one at a time.
static ACTIVE: Mutex<Vec<Copy>> = Mutex::new(Vec::new());

fn active() -> MutexGuard<'static, Vec<Copy>> {
    ACTIVE.lock().unwrap_or_else(|e| e.into_inner())
}

/// No tokens, only their mark, and the Scarlet whose run is using the copy.
#[derive(Serialize, Deserialize)]
struct Note {
    from: PathBuf,
    given: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    owner: Option<(u32, String)>,
}

struct Copy {
    id: u64,
    from: PathBuf,
    home: PathBuf,
    /// The mark of the sign-in both sides last had. Empty once the user signed out.
    given: String,
    owner: Option<(u32, String)>,
}

struct SignIn {
    bytes: Vec<u8>,
    value: Option<Value>,
    mark: String,
}

fn auth_in(home: &Path) -> PathBuf {
    home.join("auth.json")
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn remove(path: &Path) -> io::Result<()> {
    match unless_held(|| fs::remove_file(path)) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        done => done,
    }
}

/// The tokens of a ChatGPT sign-in Codex renews itself.
fn managed(value: &Value) -> Option<&Value> {
    let tokens = value.get("tokens").filter(|t| t.is_object() && !text(&t["refresh_token"]).is_empty())?;
    let chatgpt = match &value["auth_mode"] {
        Value::Null => ["OPENAI_API_KEY", "personal_access_token", "bedrock_api_key", "bedrock_access_keys"].iter().all(|k| value[*k].is_null()),
        mode => mode == "chatgpt",
    };
    chatgpt.then_some(tokens)
}

impl SignIn {
    fn new(bytes: Vec<u8>) -> Self {
        let value = serde_json::from_slice::<Value>(&bytes).ok().filter(Value::is_object);
        let mut hash = Sha256::new();
        match value.as_ref().and_then(managed) {
            Some(tokens) => hash.update(serde_json::json!([tokens["refresh_token"], tokens["access_token"]]).to_string()),
            None => {
                hash.update(b"file:");
                hash.update(&bytes);
            }
        }
        SignIn { mark: format!("{:x}", hash.finalize()), bytes, value }
    }

    /// The sign-in in `file`, or none where there is no file.
    fn read(file: &Path) -> io::Result<Option<Self>> {
        match fs::read(file) {
            Ok(bytes) => Ok(Some(Self::new(bytes))),
            Err(e) if matches!(e.kind(), io::ErrorKind::NotFound | io::ErrorKind::NotADirectory) => Ok(None),
            Err(e) => Err(e),
        }
    }

    fn tokens(&self) -> Option<&Value> {
        self.value.as_ref().and_then(managed)
    }

    fn renewed_at(&self) -> Option<i64> {
        unix_secs_from_iso(self.value.as_ref()?["last_refresh"].as_str()?)
    }

    /// Whether this is `was` renewed, by what Codex itself holds a renewal to.
    fn renews(&self, was: &SignIn) -> bool {
        let (Some(a), Some(b)) = (self.tokens(), was.tokens()) else { return false };
        let Some(after) = self.renewed_at() else { return false };
        was.renewed_at().is_none_or(|before| after >= before)
            && ["login_owner_id", "account_id"].iter().all(|k| text(&a[*k]) == text(&b[*k]))
            && user_of(a) == user_of(b)
    }
}

/// The ChatGPT user an ID token names.
fn user_of(tokens: &Value) -> String {
    let claims = text(&tokens["id_token"]).split('.').nth(1).and_then(base64url).and_then(|b| serde_json::from_slice::<Value>(&b).ok()).unwrap_or_default();
    let claims = &claims["https://api.openai.com/auth"];
    claims["chatgpt_user_id"].as_str().filter(|id| !id.is_empty()).unwrap_or_else(|| text(&claims["user_id"])).to_string()
}

fn base64url(encoded: &str) -> Option<Vec<u8>> {
    let (mut out, mut bits, mut held) = (Vec::new(), 0u32, 0);
    for c in encoded.trim_end_matches('=').bytes() {
        let six = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'-' | b'+' => 62,
            b'_' | b'/' => 63,
            _ => return None,
        };
        bits = (bits << 6) | u32::from(six);
        held += 6;
        if held >= 8 {
            held -= 8;
            out.push((bits >> held) as u8);
        }
    }
    Some(out)
}

/// Codex's locks on the sign-ins being compared, let go of when dropped.
struct Locks(Vec<File>);

impl Drop for Locks {
    fn drop(&mut self) {
        // A process started meanwhile can hold the descriptor open for a moment.
        for file in &self.0 {
            let _ = file.unlock();
        }
    }
}

impl Locks {
    /// Take the locks Codex commits a renewal under, in its order: `auth.lock` in its home, then `auth.json.lock`
    /// beside the file. Where a lock can't be made at all, the comparison before each write stands alone.
    fn take(&mut self, home: &Path, until: Instant) -> io::Result<()> {
        let auth = auth_in(home);
        let beside = fs::canonicalize(&auth).unwrap_or(auth).with_file_name("auth.json.lock");
        for path in [home.join("auth.lock"), beside] {
            let Ok(file) = OpenOptions::new().read(true).write(true).create(true).truncate(false).open(path) else { continue };
            loop {
                match file.try_lock() {
                    Ok(()) => {
                        self.0.push(file);
                        break;
                    }
                    Err(TryLockError::WouldBlock) if Instant::now() < until => std::thread::sleep(Duration::from_millis(10)),
                    Err(TryLockError::WouldBlock) => return Err(io::Error::new(io::ErrorKind::TimedOut, "Codex is holding its sign-in lock")),
                    Err(TryLockError::Error(e)) if e.kind() == io::ErrorKind::Interrupted => {}
                    Err(TryLockError::Error(_)) => break,
                }
            }
        }
        Ok(())
    }
}

fn changed() -> io::Error {
    io::Error::other("the sign-in changed while it was being passed on")
}

/// Replace `file` in one step, while it still holds `was`.
fn replace(file: &Path, bytes: &[u8], was: &SignIn) -> io::Result<()> {
    let target = fs::canonicalize(file)?;
    if fs::metadata(&target)?.permissions().readonly() {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, "the sign-in file is read-only"));
    }
    if fs::read(&target)? != was.bytes {
        return Err(changed());
    }
    write_file_atomic(&target, bytes, true)
}

enum Step {
    Nothing,
    Agree(String),
    GiveBack(Vec<u8>, String),
    TakeIn,
    Forget,
}

/// What to do about the two sides since both had `given`. Once the run is over (`last`), only the user's side matters.
fn decide(given: &str, user: Option<&SignIn>, run: Option<&SignIn>, last: bool) -> io::Result<Step> {
    let moved = run.is_some_and(|run| run.mark != given);
    if last && !moved {
        return Ok(Step::Nothing);
    }
    // The user signed out. Nothing brings that back.
    let Some(user) = user else {
        return Ok(if last || (run.is_none() && given.is_empty()) { Step::Nothing } else { Step::Forget });
    };
    let Some(theirs) = &user.value else {
        return if moved && run.is_some_and(|run| run.tokens().is_some()) { Err(io::Error::other("the user's sign-in can't be read")) } else { Ok(Step::Nothing) };
    };
    let Some(run) = run else {
        // A copy Codex itself removed stays gone.
        return Ok(if given.is_empty() { Step::TakeIn } else { Step::Nothing });
    };
    let Some(ours) = &run.value else { return Ok(Step::Nothing) };
    if run.mark == user.mark {
        return Ok(if given == user.mark { Step::Nothing } else { Step::Agree(user.mark.clone()) });
    }
    if user.mark == given && run.renews(user) {
        // Only the tokens move: the other accounts Codex may keep in the user's file stay.
        let mut next = theirs.clone();
        next["tokens"] = ours["tokens"].clone();
        next["last_refresh"] = ours["last_refresh"].clone();
        let bytes = if &next == ours { run.bytes.clone() } else { serde_json::to_vec_pretty(&next)? };
        return Ok(Step::GiveBack(bytes, run.mark.clone()));
    }
    // The user's side changed, or changed as well: theirs stands, as it does for Codex.
    Ok(if last { Step::Nothing } else { Step::TakeIn })
}

impl Copy {
    fn note(&self, owned: bool) -> io::Result<()> {
        let note = Note { from: self.from.clone(), given: self.given.clone(), owner: self.owner.clone().filter(|_| owned) };
        write_file_atomic(&self.home.join(NOTE), &serde_json::to_vec(&note)?, false)
    }

    fn agree(&mut self, given: String, last: bool) -> io::Result<()> {
        self.given = given;
        // Noted after the file is written: a crash between the two leaves both sides alike.
        if last { Ok(()) } else { self.note(true) }
    }

    /// Pass on what either side renewed. True when the user's file got it.
    fn share(&mut self, last: bool) -> io::Result<bool> {
        let (theirs, own) = (auth_in(&self.from), auth_in(&self.home));
        let run = SignIn::read(&own)?;
        if last && run.as_ref().is_none_or(|run| run.mark == self.given) {
            return Ok(false);
        }
        if matches!(decide(&self.given, SignIn::read(&theirs)?.as_ref(), run.as_ref(), last)?, Step::Nothing) {
            return Ok(false);
        }
        let until = Instant::now() + if last { LAST_WAIT } else { TURN_WAIT };
        let mut locks = Locks(Vec::new());
        locks.take(&self.from, until)?;
        locks.take(&self.home, until)?;
        let (user, run) = (SignIn::read(&theirs)?, SignIn::read(&own)?);
        match (decide(&self.given, user.as_ref(), run.as_ref(), last)?, user) {
            (Step::Agree(given), _) => self.agree(given, last)?,
            (Step::GiveBack(bytes, given), Some(user)) => {
                replace(&theirs, &bytes, &user)?;
                self.agree(given, last)?;
                return Ok(true);
            }
            (Step::TakeIn, Some(user)) => {
                match &run {
                    Some(run) => replace(&own, &user.bytes, run)?,
                    None => write_file_atomic(&own, &user.bytes, false)?,
                }
                self.agree(user.mark, last)?;
            }
            (Step::Forget, _) => {
                remove(&own)?;
                self.agree(String::new(), last)?;
            }
            _ => {}
        }
        Ok(false)
    }
}

/// Other runs hold a spent token until they have the one just given back.
fn tell_others(active: &mut [Copy]) {
    let mut gave = false;
    for copy in active.iter_mut() {
        gave |= copy.share(false).unwrap_or(false);
    }
    // Runs looked at before the one that gave it back haven't seen it.
    if gave {
        for copy in active {
            let _ = copy.share(false);
        }
    }
}

fn note_in(home: &Path) -> Option<Note> {
    serde_json::from_slice::<Note>(&fs::read(home.join(NOTE)).ok()?).ok().filter(|note| note.from.is_absolute())
}

fn discard(home: &Path) -> io::Result<()> {
    remove(&auth_in(home))?;
    remove(&home.join(NOTE))
}

fn give_back(active: &mut [Copy], home: &Path, note: Note) -> io::Result<()> {
    let mut copy = Copy { id: 0, from: note.from, home: home.to_path_buf(), given: note.given, owner: None };
    if copy.share(true)? {
        tell_others(active);
    }
    Ok(())
}

/// Clear what an earlier run left of a sign-in in its Codex home: a copy, once what it renewed is given back, or the
/// hard link older versions made, which keeps the user's own Codex from saving a renewal. A symbolic link stays.
pub fn settle(home: &Path) {
    let mut active = active();
    if active.iter().any(|copy| copy.home == home) {
        return;
    }
    let left = fs::symlink_metadata(auth_in(home)).ok();
    if left.as_ref().is_some_and(|meta| !meta.is_file()) {
        return;
    }
    let note = note_in(home);
    if left.is_none() && note.is_none() {
        return;
    }
    let settled = match note {
        Some(Note { owner: Some((pid, ref owner)), .. }) if pid != std::process::id() && still_runs(pid, owner) => return,
        Some(note) => give_back(&mut active, home, note).and_then(|()| discard(home)),
        None => discard(home),
    };
    if let Err(e) = settled {
        log::warn!("[host] could not settle a sign-in an earlier Codex run left: {e}");
    }
}

/// The same for every run's Codex home in `tasks`.
pub fn settle_all(tasks: &Path) {
    for entry in fs::read_dir(tasks).into_iter().flatten().flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.len() > ".codex".len() && name.ends_with(".codex") && entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            settle(&entry.path());
        }
    }
}

fn release_held(active: &mut Vec<Copy>, home: &Path) -> io::Result<()> {
    // An attempt this one replaces in the same home hands over what it has.
    if let Some(at) = active.iter().position(|copy| copy.home == home) {
        if active[at].share(true)? {
            tell_others(active);
        }
        active.remove(at);
    } else if let Some(note) = note_in(home) {
        if fs::symlink_metadata(auth_in(home)).is_ok_and(|meta| meta.is_file()) {
            give_back(active, home, note)?;
        }
    }
    remove(&home.join(NOTE))
}

/// Before a run's Codex home gets its sign-in anew: give back what an earlier attempt there renewed.
pub(super) fn release(home: &Path) -> io::Result<()> {
    release_held(&mut active(), home)
}

/// A copy kept in step with the user's sign-in for as long as this lives. Dropping it, however the run ended, passes
/// on a last renewal and removes the copy.
pub(super) struct CopiedSignIn {
    id: u64,
    stop: Option<Sender<()>>,
}

fn turn(id: u64) -> bool {
    let mut active = active();
    let Some(copy) = active.iter_mut().find(|copy| copy.id == id) else { return false };
    // A failure is tried again on the next turn.
    if copy.share(false).unwrap_or(false) {
        tell_others(&mut active);
    }
    true
}

impl CopiedSignIn {
    /// Give the run's Codex home a copy of the sign-in in the user's.
    pub(super) fn start(from: &Path, home: &Path) -> io::Result<Self> {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        let owner = Some(this_scarlet());
        let id = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        {
            let mut active = active();
            release_held(&mut active, home)?;
            tell_others(&mut active);
            let user = SignIn::read(&auth_in(from))?.ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "the user's sign-in is gone"))?;
            let copy = Copy { id, from: from.to_path_buf(), home: home.to_path_buf(), given: user.mark, owner };
            // Codex locks its own copy with locks of its own.
            for name in ["auth.json", "auth.lock", "auth.json.lock"] {
                remove(&home.join(name))?;
            }
            copy.note(true)?;
            write_file_atomic(&auth_in(home), &user.bytes, false)?;
            active.push(copy);
        }
        let (stop, stopped) = mpsc::channel::<()>();
        let held = Self { id, stop: Some(stop) };
        std::thread::Builder::new().name("codex-sign-in".into()).spawn(move || {
            while stopped.recv_timeout(EVERY) == Err(RecvTimeoutError::Timeout) && turn(id) {}
        })?;
        Ok(held)
    }
}

impl Drop for CopiedSignIn {
    fn drop(&mut self) {
        self.stop.take();
        let mut active = active();
        let Some(at) = active.iter().position(|copy| copy.id == self.id) else { return };
        let mut copy = active.remove(at);
        let ended = copy.share(true).and_then(|gave| {
            if gave {
                tell_others(&mut active);
            }
            discard(&copy.home)
        });
        if let Err(e) = ended {
            // Left for the next run or launch to give back.
            log::warn!("[host] couldn't pass on a renewed Codex sign-in: {e}");
            let _ = copy.note(false);
        }
    }
}
