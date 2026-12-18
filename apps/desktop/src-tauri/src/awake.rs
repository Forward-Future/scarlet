//! Stay awake for the editor's other computers (Settings → Your other computers, on by default).
//!
//! Locking a computer stops nothing, but the idle sleep that follows takes it off the editor's Tailscale account,
//! and their other computers lose its projects until someone wakes it. While the engine says this computer is linked,
//! has another computer to be reached from and the editor wants it (`GET /devices/keep-awake`), Scarlet holds the
//! system's own keep-awake, as Codex and T3 Code do: on macOS a user-initiated `NSProcessInfo` activity (which also
//! keeps App Nap off Scarlet), on Windows `SetThreadExecutionState`, on Linux a `systemd-inhibit` idle lock, or on GNOME
//! its own suspend lock (`gnome-session-inhibit`). Only idle sleep is held off: the screen still locks and turns off,
//! and the editor can still put the computer to sleep. It is let go as soon as the answer changes, and with Scarlet.

use std::sync::{mpsc, Arc};
use std::time::Duration;

use serde::Deserialize;
use tokio::sync::Notify;

use crate::engine::EngineManager;
use crate::host::api::Api;

/// How often the engine is asked. Idle sleep takes a minute at the least, so this is always in time.
const POLL: Duration = Duration::from_secs(15);
// Windows asks for no reason.
#[cfg_attr(windows, allow(dead_code))]
const REASON: &str = "Scarlet is staying awake so your other computers can reach its projects";

/// Asks the engine and holds or lets go of the keep-awake. `refresh` asks again at once (the Settings switch).
pub struct StayAwake {
    asked: Notify,
}

#[derive(Deserialize)]
struct Reply {
    awake: bool,
}

impl StayAwake {
    pub fn start(engine: Arc<EngineManager>) -> Arc<Self> {
        let me = Arc::new(StayAwake { asked: Notify::new() });
        let run = me.clone();
        tauri::async_runtime::spawn(async move { run.run(engine).await });
        me
    }

    pub fn refresh(&self) {
        self.asked.notify_one();
    }

    async fn run(self: Arc<Self>, engine: Arc<EngineManager>) {
        let mut guard: Option<KeepAwake> = None;
        let mut api: Option<(String, String, Api)> = None;
        // Whether the engine asked last time: a system that offers no keep-awake is tried once per ask, not every poll.
        let mut asked = false;
        loop {
            let want = wanted(&engine, &mut api).await;
            if want && !asked {
                guard = tokio::task::spawn_blocking(KeepAwake::hold).await.ok().flatten();
                if guard.is_some() {
                    log::info!("[awake] holding off idle sleep while linked to your other computers");
                }
            } else if !want && guard.is_some() {
                let held = guard.take();
                let _ = tokio::task::spawn_blocking(move || drop(held)).await;
                log::info!("[awake] idle sleep allowed again");
            }
            asked = want;
            tokio::select! {
                _ = tokio::time::sleep(POLL) => {}
                _ = self.asked.notified() => {}
            }
        }
    }
}

/// The Settings switch changed: ask the engine again now rather than at the next poll.
#[tauri::command]
pub fn stay_awake_refresh(awake: tauri::State<'_, Arc<StayAwake>>) {
    awake.refresh();
}

/// What the engine says now. An engine that isn't ready, or doesn't answer, asks for nothing.
async fn wanted(engine: &EngineManager, api: &mut Option<(String, String, Api)>) -> bool {
    let status = engine.status();
    let (Some(url), Some(token)) = (status.url.as_deref(), status.token.as_deref()) else { return false };
    if status.state != "ready" {
        return false;
    }
    if !api.as_ref().is_some_and(|(u, t, _)| u == url && t == token) {
        *api = Some((url.to_string(), token.to_string(), Api::new(url, token)));
    }
    let (_, _, client) = api.as_ref().unwrap();
    match client.get::<Reply>("/devices/keep-awake").await {
        Ok(reply) => reply.awake,
        Err(e) => {
            // An engine from before this setting has no such route, and nothing to stay awake for.
            if !e.is_status(404) {
                log::debug!("[awake] couldn't ask the engine: {e}");
            }
            false
        }
    }
}

/// The system's keep-awake, held on a thread of its own until dropped (Windows ties it to the thread that set it,
/// and macOS's activity token stays on the thread that took it).
pub struct KeepAwake {
    stop: Option<mpsc::Sender<()>>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl KeepAwake {
    /// None when this system offers none (logged once per attempt).
    pub fn hold() -> Option<KeepAwake> {
        let (stop, stopped) = mpsc::channel::<()>();
        let (ready, started) = mpsc::channel::<bool>();
        let thread = std::thread::Builder::new()
            .name("scarlet-awake".into())
            .spawn(move || {
                let Some(held) = platform::hold() else {
                    let _ = ready.send(false);
                    return;
                };
                let _ = ready.send(true);
                // Until Scarlet lets go, or quits.
                let _ = stopped.recv();
                platform::release(held);
            })
            .ok()?;
        if started.recv().unwrap_or(false) {
            Some(KeepAwake { stop: Some(stop), thread: Some(thread) })
        } else {
            let _ = thread.join();
            None
        }
    }
}

impl Drop for KeepAwake {
    fn drop(&mut self) {
        drop(self.stop.take());
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use objc2_foundation::{NSActivityOptions, NSProcessInfo, NSString};

    pub struct Held(objc2::rc::Retained<objc2::runtime::ProtocolObject<dyn objc2::runtime::NSObjectProtocol>>);

    /// A user-initiated activity: no idle system sleep and no App Nap for Scarlet, while the display may still sleep.
    pub fn hold() -> Option<Held> {
        let info = NSProcessInfo::processInfo();
        Some(Held(info.beginActivityWithOptions_reason(NSActivityOptions::UserInitiated, &NSString::from_str(super::REASON))))
    }

    pub fn release(held: Held) {
        // SAFETY: the activity came from beginActivityWithOptions_reason on this process and is ended once.
        unsafe { NSProcessInfo::processInfo().endActivity(&held.0) };
    }
}

#[cfg(windows)]
mod platform {
    use windows_sys::Win32::System::Power::{SetThreadExecutionState, ES_CONTINUOUS, ES_SYSTEM_REQUIRED};

    pub struct Held;

    /// The system stays on while this thread lives with ES_SYSTEM_REQUIRED set; the display may still turn off.
    pub fn hold() -> Option<Held> {
        // SAFETY: plain Win32 call with documented flags.
        let previous = unsafe { SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) };
        if previous == 0 {
            log::warn!("[awake] Windows refused to keep the computer awake");
            return None;
        }
        Some(Held)
    }

    pub fn release(_held: Held) {
        // SAFETY: as above; clears this thread's request.
        unsafe { SetThreadExecutionState(ES_CONTINUOUS) };
    }
}

#[cfg(target_os = "linux")]
use linux as platform;

/// Unix tests build it too, so its choices can be checked on a Mac.
#[cfg(any(target_os = "linux", all(test, unix)))]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
mod linux {
    use std::process::{Child, Command, Stdio};

    pub struct Held(Child);

    pub fn hold() -> Option<Held> {
        first_held(locks(&std::env::var("XDG_CURRENT_DESKTOP").unwrap_or_default()))
    }

    /// The commands that hold off idle sleep on this desktop, the best one first. Each holds its lock while `cat` runs,
    /// and `cat` ends when Scarlet does, as its input closes.
    pub(super) fn locks(desktop: &str) -> Vec<Command> {
        let mut systemd = Command::new("systemd-inhibit");
        systemd.args(["--what=idle", "--who=Scarlet", &format!("--why={}", super::REASON), "--mode=block", "cat"]);
        // GNOME suspends an idle computer itself, and asks only its own session manager whether it may. Only suspend is
        // held off: with "idle" the screen would no longer lock.
        let mut gnome = Command::new("gnome-session-inhibit");
        gnome.args(["--inhibit", "suspend", "--app-id", "Scarlet", "--reason", super::REASON, "cat"]);
        if desktop.split(':').any(|name| name == "GNOME") { vec![gnome, systemd] } else { vec![systemd] }
    }

    /// The first of these locks the system gives.
    pub(super) fn first_held(commands: Vec<Command>) -> Option<Held> {
        commands.into_iter().find_map(|mut command| {
            let name = command.get_program().to_string_lossy().into_owned();
            match command.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null()).spawn() {
                Ok(mut child) => {
                    // One that can't take the lock (no logind or GNOME session) gives up at once.
                    std::thread::sleep(std::time::Duration::from_millis(300));
                    if let Ok(Some(status)) = child.try_wait() {
                        log::warn!("[awake] couldn't keep the computer awake ({name} {status})");
                        return None;
                    }
                    Some(Held(child))
                }
                Err(e) => {
                    log::warn!("[awake] couldn't keep the computer awake ({name}: {e})");
                    None
                }
            }
        })
    }

    pub fn release(mut held: Held) {
        drop(held.0.stdin.take());
        let _ = held.0.kill();
        let _ = held.0.wait();
    }
}

#[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
mod platform {
    pub struct Held;
    pub fn hold() -> Option<Held> {
        None
    }
    pub fn release(_held: Held) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn holds_until_dropped_and_lets_go_after() {
        let Some(guard) = KeepAwake::hold() else {
            // A system without a keep-awake (a Linux box without systemd) has nothing to hold.
            return;
        };
        #[cfg(target_os = "macos")]
        assert!(holding_awake(), "no keep-awake while held");
        drop(guard);
        #[cfg(target_os = "macos")]
        assert!(!holding_awake(), "the keep-awake outlived its guard");
    }

    #[cfg(unix)]
    #[test]
    fn gnome_is_asked_not_to_suspend_and_other_desktops_keep_the_idle_lock() {
        let commands = |desktop: &str| -> Vec<String> {
            linux::locks(desktop).iter().map(|command| {
                let words: Vec<_> = std::iter::once(command.get_program()).chain(command.get_args()).map(|word| word.to_string_lossy()).collect();
                words.join(" ")
            }).collect()
        };
        let idle = format!("systemd-inhibit --what=idle --who=Scarlet --why={REASON} --mode=block cat");
        // Suspend alone: with "idle" the screen would no longer lock.
        let suspend = format!("gnome-session-inhibit --inhibit suspend --app-id Scarlet --reason {REASON} cat");
        for desktop in ["ubuntu:GNOME", "GNOME"] {
            assert_eq!(commands(desktop), [suspend.clone(), idle.clone()], "{desktop}");
        }
        for desktop in ["KDE", "sway", ""] {
            assert_eq!(commands(desktop), std::slice::from_ref(&idle), "{desktop}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_lock_that_is_missing_or_refused_leaves_it_to_the_next() {
        use std::process::Command;
        let failing = || vec![Command::new("scarlet-test-no-such-command"), Command::new("false")];
        let held = linux::first_held(failing().into_iter().chain([Command::new("cat")]).collect());
        linux::release(held.expect("the last lock was never tried"));
        assert!(linux::first_held(failing()).is_none());
    }

    #[cfg(target_os = "macos")]
    fn holding_awake() -> bool {
        let out = std::process::Command::new("pmset").args(["-g", "assertions"]).output().expect("pmset");
        assert!(out.status.success(), "could not read power assertions");
        // Another running copy of Scarlet can legitimately hold its own assertion with the same reason.
        let owner = format!("pid {}(", std::process::id());
        String::from_utf8_lossy(&out.stdout).lines().any(|line| line.trim_start().starts_with(&owner) && line.contains(REASON))
    }
}
