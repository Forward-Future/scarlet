use std::path::Path;

use super::catalog::describe_agents;
use super::task_runner::{drain_events, log_completion, outcome, stalled_reason, timed_out_reason, Outcome};
use super::types::{CompleteTaskRequest, QuotaBucket, RunResult, RunnerEvent, SubscriptionQuota};
use super::workspace::{claude_config_dir, claude_project_dir, real_path, remove_claude_sessions, remove_control_files};
use super::*;
use super::manager::{run_limits, runs_on, DEFAULT_STALL_MINUTES};
use crate::config::AppConfig;
use crate::util::now_iso;

type EmittedEvents = Arc<StdMutex<Vec<(String, Value)>>>;

/// A host runtime with no window and no CLIs, talking to `server`. The second value is every event it sent
/// to the window.
fn runtime(server: &str, work_root: &Path) -> (Arc<HostRuntime>, EmittedEvents) {
    let sent: EmittedEvents = Arc::new(StdMutex::new(Vec::new()));
    let record = sent.clone();
    let rt = Arc::new(HostRuntime {
        emit: Arc::new(move |event, payload| record.lock().unwrap().push((event.to_string(), payload))),
        api: Api::new(server, "sct_test"),
        server: server.to_string(),
        name: "test (desktop)".into(),
        cancel: CancellationToken::new(),
        engine_lost: AtomicBool::new(false),
        agents: RwLock::new(Vec::new()),
        detecting: Mutex::new(()),
        quota_refreshing: Mutex::new(()),
        claude_confirmation: StdMutex::default(),
        last_quota_at: StdMutex::new(HashMap::new()),
        live_quota: StdMutex::default(),
        running: Arc::new(StdMutex::new(HashMap::new())),
        host_id: StdMutex::new(Some("host_1".into())),
        connected: AtomicBool::new(false),
        wake: Notify::new(),
        subscriptions_changed: Notify::new(),
        paths: Paths::new(
            work_root.join("desktop.json"), work_root.join("data"), work_root.join("data"),
            work_root.to_owned(), work_root.join("logs"), None, work_root.join("home"),
        ),
        // Claude Code's own folder under the test's home, whatever the machine running the tests has set.
        claude_dir: Some(work_root.join("home").join(".claude")),
        mcp: McpLauncher { program: "scarlet-engine".into(), prefix_args: vec![] },
        models: HashMap::new(),
        timeout: None,
        stall: Some(Duration::from_secs(600)),
        max_parallel: AtomicUsize::new(1),
        last_error: StdMutex::new(None),
        undelivered: Arc::default(),
        warm_cleanups: Arc::new(StdMutex::new(HashMap::new())),
    });
    (rt, sent)
}

#[cfg(unix)]
#[tokio::test]
async fn refreshes_model_catalogs_and_keeps_only_the_catalogs_that_failed() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let (mut rt, _) = runtime("http://127.0.0.1:1", dir.path());
    Arc::get_mut(&mut rt).unwrap().mcp = McpLauncher {
        program: "/bin/sh".into(), prefix_args: vec!["-c".into(), r#"echo "$3" > "$2.custom"; /bin/cat "$2.catalog""#.into()],
    };
    let env = HashMap::from([("PATH".to_string(), dir.path().to_string_lossy().into_owned())]);
    let put = |name: &str, text: &str| std::fs::write(dir.path().join(name), text).unwrap();
    for id in ["claude", "codex"] {
        put(id, "#!/bin/sh\nif [ \"$1\" = --version ]; then echo 1.2.3; else /bin/cat \"$0.status\"; fi\n");
        std::fs::set_permissions(dir.path().join(id), std::fs::Permissions::from_mode(0o700)).unwrap();
        put(&format!("{id}.catalog"), r#"{"models":["example"],"model":"example","modelLabels":{"example":"Example"},"modelOptions":{"example":{"efforts":[],"speeds":[],"inputModalities":["image"],"resolvedModel":"sample-v1"}}}"#);
    }
    put("claude.status", r#"{"loggedIn":true,"authMethod":"claude.ai"}"#);
    put("codex.status", "Logged in using ChatGPT");
    put("custom-claude-models.json", r#"["first-custom"]"#);
    assert_eq!(rt.detect_agents(&env).await, None);
    let first = rt.agents.read().await.clone();
    assert_eq!(first[0].models.as_ref().unwrap(), &["example", "first-custom"]);
    assert_eq!(first[0].model_options["example"]["inputModalities"], json!(["image"]));
    assert_eq!(first[0].model_options["example"]["resolvedModel"], json!("sample-v1"));
    assert_eq!(first[0].model_options["first-custom"], json!({"efforts": [], "speeds": []}));
    assert_eq!(first[1].model.as_deref(), Some("example"));
    // Claude Code is asked about the editor's own models too. Codex names each model's effort itself.
    let asked = |id: &str| std::fs::read_to_string(dir.path().join(format!("{id}.custom"))).unwrap().trim().to_string();
    assert_eq!((asked("claude").as_str(), asked("codex").as_str()), ("first-custom", ""));

    put("custom-claude-models.json", r#"["next-custom"]"#);
    put("claude.catalog", r#"{"models":["example"],"model":"example","modelLabels":{"example":"Example"},"modelOptions":{"example":{"efforts":[],"speeds":[],"inputModalities":["audio"]}}}"#);
    put("codex.catalog", "null"); // The engine received no catalog from this CLI.
    assert_eq!(rt.detect_agents(&env).await.as_deref(), Some("Couldn't refresh models for Codex. Try again."));
    let second = rt.agents.read().await.clone();
    assert_eq!(second[0].models.as_ref().unwrap(), &["example", "next-custom"]);
    assert_eq!(second[0].model_options["example"]["inputModalities"], json!(["audio"]));
    assert!(second[0].model_options["next-custom"].get("inputModalities").is_none());
    assert_eq!(second[1], first[1]); // Retain its IDs, labels, options and default.

    put("codex.catalog", r#"{"models":[],"modelLabels":{},"modelOptions":{}}"#);
    put("claude.status", r#"{"loggedIn":false}"#);
    assert_eq!(rt.detect_agents(&env).await, None);
    let third = rt.agents.read().await.clone();
    assert_eq!((third[0].logged_in, &third[0].models), (Some(false), &None));
    assert_eq!(third[1].models, Some(Vec::new()));
    assert!(third[1].model.is_none() && third[1].model_options.is_empty() && third[1].model_labels.is_empty());

    std::fs::remove_file(dir.path().join("codex")).unwrap();
    assert_eq!(rt.detect_agents(&env).await, None);
    let removed = &rt.agents.read().await[1];
    assert!(!removed.installed && removed.models.is_none());
}

#[cfg(unix)]
#[tokio::test]
async fn switching_opencode_off_drops_cached_models_and_skips_probes_until_reenabled() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let (mut rt, _) = runtime("http://127.0.0.1:1", dir.path());
    let bin = dir.path().join("opencode");
    let probe = dir.path().join("opencode.probed");
    std::fs::write(&bin, "#!/bin/sh\necho version >> \"$0.probed\"\necho 1.2.3\n").unwrap();
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o700)).unwrap();
    Arc::get_mut(&mut rt).unwrap().mcp = McpLauncher {
        program: "/bin/sh".into(),
        prefix_args: vec!["-c".into(), r#"echo models >> "$2.probed"; echo '{"models":["local/demo"],"modelLabels":{},"modelOptions":{}}'"#.into()],
    };
    let base = HashMap::from([("PATH".to_string(), dir.path().to_string_lossy().into_owned())]);
    let mut settings = providers::ProviderSettings::default();
    for off in [false, true, false] {
        settings.opencode.disabled = off;
        let env = providers::with_settings(base.clone(), &settings);
        assert_eq!(rt.detect_agents(&env).await, None);
        let agents = rt.agents.read().await;
        let oc = agents.iter().find(|a| a.id == "opencode").unwrap();
        assert_eq!(oc.installed, !off);
        if off {
            assert!(oc.models.is_none() && !catalog::lacks_models(oc));
            assert!(!probe.exists());
        } else {
            assert_eq!(oc.models.as_ref().unwrap(), &["local/demo"]);
            assert_eq!(std::fs::read_to_string(&probe).unwrap(), "version\nmodels\n");
            std::fs::remove_file(&probe).unwrap();
        }
        drop(agents);
        assert_eq!(rt.idle_agents().await.0.contains(&"opencode".into()), !off);
    }
}

#[tokio::test]
async fn a_heartbeat_that_gets_through_clears_the_error_a_failed_call_left() {
    let engine = api::fake::engine(|_, _| (200, r#"{"cancelled":[]}"#.into())).await;
    let dir = tempfile::tempdir().unwrap();
    let (rt, sent) = runtime(&engine.url, dir.path());
    // A claim failed a moment ago: Settings shows the host as disconnected, with the reason.
    rt.set_error(Some("claim failed: connection refused".into()));
    rt.heartbeat().await;
    let status = rt.status();
    assert!(status.connected);
    assert_eq!(status.error, None, "a stale error stayed beside a connected host");
    // The window is told, so Settings drops the error without being reopened.
    {
        let sent = sent.lock().unwrap();
        let (event, last) = sent.last().unwrap();
        assert_eq!(event, "host://status");
        assert_eq!((&last["connected"], &last["error"]), (&json!(true), &Value::Null));
    }
    // An error left beside a host that already shows as connected goes the same way: the other loop's call
    // got through between this one failing and saying so.
    rt.set_error(Some("claim failed: connection refused".into()));
    rt.heartbeat().await;
    assert_eq!(rt.status().error, None);
}

#[tokio::test]
async fn a_delayed_heartbeat_loop_sends_one_catch_up_heartbeat_not_a_burst() {
    // Long enough that a heartbeat a busy machine delivers late can't pass for a burst.
    let every = Duration::from_secs(1);
    let times = Arc::new(StdMutex::new(Vec::<std::time::Instant>::new()));
    let record = times.clone();
    let slow = AtomicBool::new(true);
    let engine = api::fake::engine(move |route, _| {
        if route == "POST /api/hosts/host_1/heartbeat" {
            record.lock().unwrap().push(std::time::Instant::now());
            // Hold the first heartbeat across four missed ticks, the way a wake after sleep finds the interval far behind.
            if slow.swap(false, Ordering::SeqCst) {
                std::thread::sleep(Duration::from_millis(4300));
            }
        }
        (200, r#"{"cancelled":[]}"#.into())
    }).await;
    let dir = tempfile::tempdir().unwrap();
    let (rt, _) = runtime(&engine.url, dir.path());
    let looping = tokio::spawn(rt.clone().heartbeat_loop(every));
    until("three heartbeats", || times.lock().unwrap().len() >= 3).await;
    rt.cancel.cancel();
    tokio::time::timeout(Duration::from_secs(10), looping).await.expect("the loop did not stop").unwrap();
    let times = times.lock().unwrap();
    // After the stalled call returns, one catch-up heartbeat runs and the next waits a full interval.
    let gap = times[2].duration_since(times[1]);
    assert!(gap >= Duration::from_millis(500), "missed ticks burst back to back: gap between 2nd and 3rd heartbeat was {gap:?}");
}

fn task(id: &str) -> Task {
    serde_json::from_value(json!({ "id": id, "projectId": "prj_1", "agent": "claude", "instruction": "Cut the pauses", "startedAt": "2026-11-08T10:00:00.000Z" })).unwrap()
}

/// A task for an assistant this host has no runner for. Run to the end, it fails there: no test of the run
/// loop can start a real CLI on the machine it runs on.
fn unrunnable(id: &str) -> Task {
    Task { agent: "storyboard".into(), ..task(id) }
}

/// What a Claude run has on disk: the file with the engine token in its folder, beside its artifacts, and its
/// session in Claude Code's own store. Gives the folder and the session.
fn claude_run_files(rt: &HostRuntime, task: &Task) -> (PathBuf, PathBuf) {
    let folder = rt.run_dir(task);
    std::fs::create_dir_all(folder.join(".scarlet")).unwrap();
    std::fs::create_dir_all(folder.join("artifacts")).unwrap();
    std::fs::write(folder.join(".scarlet").join("mcp.json"), "sct_test").unwrap();
    let session = claude_project_dir(&real_path(&folder).unwrap(), rt.claude_dir.as_deref().unwrap()).unwrap();
    std::fs::create_dir_all(&session).unwrap();
    (folder, session)
}

/// Whether a finished run's Claude session went.
fn session_gone(session: &Path) -> bool {
    !session.exists()
}

/// Wait for something another task is about to do.
async fn until(what: &str, done: impl Fn() -> bool) {
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    while !done() {
        assert!(std::time::Instant::now() < deadline, "timed out waiting for {what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn a_host_the_engine_forgot_registers_again_on_its_next_heartbeat() {
    crate::util::test_log::capture();
    let engine = api::fake::engine(|route, _| match route {
        "POST /api/hosts/host_1/heartbeat" => (404, r#"{"error":{"code":"not_found","message":"No such host"}}"#.into()),
        "POST /api/hosts/register" => (200, r#"{"host":{"id":"host_2","name":"test (desktop)"}}"#.into()),
        _ => (500, String::new()),
    }).await;
    let dir = tempfile::tempdir().unwrap();
    let (rt, _) = runtime(&engine.url, dir.path());
    rt.connected.store(true, Ordering::SeqCst);
    rt.heartbeat().await;
    // Registered under the new id, connected, and with no error left from the heartbeat that failed.
    let status = rt.status();
    assert_eq!((status.host_id.as_deref(), status.connected, status.error), (Some("host_2"), true, None));
    assert_eq!(engine.bodies("POST /api/hosts/register")[0]["name"], json!("test (desktop)"));
    let (level, _) = crate::util::test_log::find(&["heartbeat failed: No such host (not_found 404)"]).expect("the failed heartbeat was not logged");
    assert_eq!(level, log::Level::Warn);

    // A heartbeat that fails for another reason leaves the host as it was, with the reason on show.
    let (rt, _) = runtime(&format!("{}/nowhere", engine.url), dir.path());
    rt.connected.store(true, Ordering::SeqCst);
    rt.heartbeat().await;
    let status = rt.status();
    assert_eq!((status.host_id.as_deref(), status.connected), (Some("host_1"), false));
    assert!(status.error.as_deref().unwrap().starts_with("heartbeat failed: "), "{:?}", status.error);
}

#[tokio::test]
async fn completes_a_task_with_the_changes_it_made_and_clears_its_control_files() {
    crate::util::test_log::capture();
    let engine = api::fake::engine(|route, body| match route {
        // The engine answers with the changes it holds for the task.
        "POST /api/tasks/tsk_finish/complete" => (200, json!({
            "task": { "state": serde_json::from_str::<Value>(body).unwrap()["state"], "changeIds": ["chg_1", "chg_2", "chg_3"] }
        }).to_string()),
        _ => (200, "{}".into()),
    }).await;
    let dir = tempfile::tempdir().unwrap();
    let (rt, _) = runtime(&engine.url, dir.path());
    let task = task("tsk_finish");
    let folder = rt.run_dir(&task);
    std::fs::create_dir_all(folder.join(".scarlet")).unwrap();
    std::fs::create_dir_all(folder.join("artifacts")).unwrap();
    std::fs::write(folder.join(".scarlet").join("mcp.json"), "sct_test").unwrap();
    std::fs::write(folder.join("artifacts").join("cut.otio"), "kept").unwrap();

    rt.complete(&task, "done", Some("Cut two pauses.".into()), None).await;
    let sent = &engine.bodies("POST /api/tasks/tsk_finish/complete")[0];
    assert_eq!(sent, &json!({ "state": "done", "ifStartedAt": "2026-11-08T10:00:00.000Z", "interrupted": false, "summary": "Cut two pauses." }));
    // The file with the engine token is gone. What the run made stays.
    assert!(!folder.join(".scarlet").exists() && folder.join("artifacts").join("cut.otio").exists());
    let (level, _) = crate::util::test_log::find(&["[host] completion task=tsk_finish", "requested=done state=done outcome=accepted", "changes=3"]).expect("no completion line");
    assert_eq!(level, log::Level::Info);

    // A run the host cut short is marked as one the editor can resume, and its failure is a warning.
    rt.finish(&task, "failed", None, Some("stalled: the agent wrote nothing for 10 minutes".into()), true).await;
    let sent = &engine.bodies("POST /api/tasks/tsk_finish/complete")[1];
    assert_eq!((&sent["state"], &sent["interrupted"], &sent["error"]), (&json!("failed"), &json!(true), &json!("stalled: the agent wrote nothing for 10 minutes")));
    assert!(sent.get("summary").is_none());
    let (level, _) = crate::util::test_log::find(&["[host] completion task=tsk_finish", "requested=failed state=failed outcome=accepted"]).expect("no failure line");
    assert_eq!(level, log::Level::Warn);

    // Cancelled by the editor is not an interruption. Cancelled because the app is quitting is.
    rt.complete(&task, "cancelled", None, Some("cancelled".into())).await;
    rt.cancel.cancel();
    rt.complete(&task, "cancelled", None, Some("host shutting down".into())).await;
    let sent = engine.bodies("POST /api/tasks/tsk_finish/complete");
    assert_eq!((&sent[2]["interrupted"], &sent[3]["interrupted"]), (&json!(false), &json!(true)));
}

#[tokio::test]
async fn completes_a_task_without_reading_it_again() {
    crate::util::test_log::capture();
    let engine = api::fake::engine(|_, _| (200, "{}".into())).await;
    let dir = tempfile::tempdir().unwrap();
    let (rt, _) = runtime(&engine.url, dir.path());
    rt.complete(&task("tsk_noread"), "done", Some("Done.".into()), None).await;
    // The engine already has the run's changes: the completion is all the host sends.
    let routes: Vec<String> = engine.seen.lock().unwrap().iter().map(|(route, _)| route.clone()).collect();
    assert_eq!(routes, ["POST /api/tasks/tsk_noread/complete"]);
    assert_eq!(engine.bodies("POST /api/tasks/tsk_noread/complete")[0], json!({ "state": "done", "ifStartedAt": "2026-11-08T10:00:00.000Z", "interrupted": false, "summary": "Done." }));
    // An answer without a state confirms delivery without claiming it was saved as done.
    let (level, _) = crate::util::test_log::find(&["[host] completion task=tsk_noread", "requested=done state=unknown outcome=unconfirmed", "changes=0"]).expect("no completion line");
    assert_eq!(level, log::Level::Info);
}

#[tokio::test]
async fn a_run_the_engine_hands_to_a_later_attempt_keeps_its_session() {
    let engine = api::fake::engine(|route, _| match route {
        // Paused: the engine ends this attempt and hands its session to the one that resumes the run.
        "POST /api/tasks/tsk_paused/complete" => (200, json!({ "task": { "state": "cancelled", "sessionCarriesOn": true } }).to_string()),
        _ => (200, json!({ "task": { "state": "cancelled" } }).to_string()),
    }).await;
    let dir = tempfile::tempdir().unwrap();
    let (rt, _) = runtime(&engine.url, dir.path());
    let with_codex_home = |task: &Task| {
        let (folder, session) = claude_run_files(&rt, task);
        let codex_home = runner_codex::codex_home_dir(&folder);
        std::fs::create_dir_all(&codex_home).unwrap();
        (folder, session, codex_home)
    };
    let paused = task("tsk_paused");
    let (folder, session, codex_home) = with_codex_home(&paused);
    rt.complete(&paused, "cancelled", None, Some("cancelled".into())).await;
    // The host didn't cut it short, and says so; the file with the token goes as ever.
    assert_eq!(engine.bodies("POST /api/tasks/tsk_paused/complete")[0]["interrupted"], json!(false));
    assert!(!folder.join(".scarlet").exists());
    // The CLI sessions stay for the attempt that carries on in them.
    assert!(session.exists(), "the Claude session the resumed attempt carries on in was removed");
    assert!(codex_home.exists(), "the Codex home the resumed attempt carries on in was removed");

    // The same completion with no hand-over is the run's end: they go.
    let stopped = task("tsk_stopped");
    let (_, session, codex_home) = with_codex_home(&stopped);
    rt.complete(&stopped, "cancelled", None, Some("cancelled".into())).await;
    assert!(session_gone(&session) && !codex_home.exists());

    // A clean completion with sessionWarmUntil keeps CLI session files alive while removing .scarlet control files.
    let warm_until = "2099-01-01T00:00:00.000Z";
    let warm_engine = api::fake::engine(move |_, _| {
        (200, json!({ "task": { "state": "done", "sessionWarmUntil": warm_until } }).to_string())
    }).await;
    let warm_dir = tempfile::tempdir().unwrap();
    let (warm_rt, _) = runtime(&warm_engine.url, warm_dir.path());
    let warm_task = task("tsk_warm");
    let (warm_folder, warm_session) = claude_run_files(&warm_rt, &warm_task);
    warm_rt.complete(&warm_task, "done", Some("Done.".into()), None).await;
    assert!(!warm_folder.join(".scarlet").exists(), "control files must be removed immediately");
    assert!(warm_session.exists(), "warm session should stay on disk until its TTL expires");

    // A follow-up that claims the same warm folder updates its active run_dir inside prepare so the predecessor leaves it untouched.
    let follow_engine = api::fake::engine(|route, _| {
        if route.starts_with("GET /api/tasks/tsk_follow/prompt") {
            (200, json!({
                "systemPrompt": "SYS",
                "instruction": "Follow up",
                "resumeSession": "sess_1",
                "sessionWorkspaceId": "tsk_warm"
            }).to_string())
        } else {
            (200, json!({ "task": { "state": "done" } }).to_string())
        }
    }).await;
    let follow_dir = tempfile::tempdir().unwrap();
    let (follow_rt, _) = runtime(&follow_engine.url, follow_dir.path());
    let pred = task("tsk_warm");
    let follow = task("tsk_follow");
    let pred_run = Arc::new(RunningTask::new(pred.project_id.clone(), pred.agent.clone(), CancellationToken::new(), follow_rt.run_dir(&pred)));
    let follow_run = Arc::new(RunningTask::new(follow.project_id.clone(), follow.agent.clone(), CancellationToken::new(), follow_rt.run_dir(&follow)));
    follow_rt.running.lock().unwrap().insert(pred.id.clone(), pred_run.clone());
    follow_rt.running.lock().unwrap().insert(follow.id.clone(), follow_run.clone());
    let (pred_folder, pred_session) = claude_run_files(&follow_rt, &pred);
    let prepared = follow_rt.prepare_for_run(&follow, false, Some(&follow_run)).await.unwrap();
    assert_eq!(prepared.cwd, pred_folder);
    assert_eq!(*follow_run.run_dir.lock().unwrap(), pred_folder);
    follow_rt.complete_attempt(&pred, "done", Some("Done.".into()), None, Some(&pred_run)).await;
    assert!(pred_folder.join(".scarlet").exists(), "predecessor must leave control files once follow-up owns the warm folder");
    assert!(pred_session.exists(), "predecessor must leave CLI session once follow-up owns the warm folder");
    warm_rt.cancel.cancel();
    follow_rt.cancel.cancel();
}

#[tokio::test]
async fn a_run_paused_on_a_question_keeps_its_session_and_drops_the_file_with_its_token() {
    let engine = api::fake::engine(|route, _| match route {
        "POST /api/tasks/tsk_ask/question" | "POST /api/tasks/tsk_older/question" => (200, r#"{"waiting":true}"#.into()),
        _ => (500, String::new()),
    }).await;
    let dir = tempfile::tempdir().unwrap();
    let (rt, _) = runtime(&engine.url, dir.path());
    let ask = task("tsk_ask");
    let (folder, session) = claude_run_files(&rt, &ask);
    std::fs::write(folder.join(".scarlet").join("system.md"), "SYS").unwrap();
    rt.ask_editor(&ask, "Keep the cold open?", Some("s1"), &CancellationToken::new(), None).await;
    assert_eq!(engine.bodies("POST /api/tasks/tsk_ask/question"), [json!({ "text": "Keep the cold open?", "sessionId": "s1", "startedAt": "2026-11-08T10:00:00.000Z" })]);
    // Paused, not over: nothing is completed, and the session and folder stay for the answer.
    assert!(engine.bodies("POST /api/tasks/tsk_ask/complete").is_empty());
    assert!(session.exists() && folder.join("artifacts").exists() && folder.join(".scarlet").join("system.md").exists());
    // The file with the engine token doesn't wait two weeks for the folder's prune. The resumed run writes its own.
    assert!(!folder.join(".scarlet").join("mcp.json").exists(), "the token stayed on disk through the pause");

    // An attempt that pauses beside a newer one at the same run leaves the newer one's file alone.
    let older = task("tsk_older");
    let newer = Task { resume_root_id: Some("tsk_older".into()), ..task("tsk_newer") };
    for attempt in [&older, &newer] {
        let run = RunningTask::new(attempt.project_id.clone(), attempt.agent.clone(), CancellationToken::new(), rt.run_dir(attempt));
        rt.running.lock().unwrap().insert(attempt.id.clone(), Arc::new(run));
    }
    let (folder, _) = claude_run_files(&rt, &newer);
    rt.ask_editor(&older, "Which take?", None, &CancellationToken::new(), None).await;
    assert!(folder.join(".scarlet").join("mcp.json").exists(), "the newer attempt's control file was removed");
}

#[tokio::test]
async fn a_paused_or_interrupted_opencode_run_keeps_its_session_but_not_its_copied_sign_in() {
    let engine = api::fake::engine(|route, _| match route {
        "POST /api/tasks/tsk_oc_auth/question" => (200, r#"{"waiting":true}"#.into()),
        _ => (200, r#"{"task":{"state":"done"}}"#.into()),
    }).await;
    let dir = tempfile::tempdir().unwrap();
    let (rt, _) = runtime(&engine.url, dir.path());
    let oc = Task { agent: "opencode".into(), ..task("tsk_oc_auth") };
    let folder = rt.run_dir(&oc);
    let mut home_os = folder.as_os_str().to_os_string();
    home_os.push(".opencode");
    let home = PathBuf::from(home_os);
    let auth = home.join("data").join("opencode").join("auth.json");
    let session = home.join("session").join("ses_1.db");
    std::fs::create_dir_all(auth.parent().unwrap()).unwrap();
    std::fs::create_dir_all(session.parent().unwrap()).unwrap();
    std::fs::write(&auth, r#"{"demo":{"type":"api","key":"dummy"}}"#).unwrap();
    std::fs::write(&session, "session").unwrap();

    // Paused on a question: the copy goes now; the session the answer resumes in stays.
    rt.ask_editor(&oc, "Keep the cold open?", Some("ses_1"), &CancellationToken::new(), None).await;
    assert!(!auth.exists(), "the copied sign-in stayed on disk through the pause");
    assert!(session.exists(), "the paused run's session was removed");

    // Interrupted (the host hard-killed the bridge, so its own exit cleanup never ran): same.
    std::fs::write(&auth, r#"{"demo":{"type":"api","key":"dummy"}}"#).unwrap();
    rt.finish(&oc, "cancelled", None, Some("cancelled".into()), true).await;
    assert!(!auth.exists(), "the copied sign-in stayed on disk after the interrupted run");
    assert!(session.exists(), "the interrupted run's session was removed");

    // Beside a newer attempt at the same run, the older attempt's ending leaves the newer one's copy alone.
    let newer = Task { agent: "opencode".into(), resume_root_id: Some(oc.id.clone()), ..task("tsk_oc_newer") };
    let older_run = Arc::new(RunningTask::new(oc.project_id.clone(), oc.agent.clone(), CancellationToken::new(), rt.run_dir(&oc)));
    let newer_run = Arc::new(RunningTask::new(newer.project_id.clone(), newer.agent.clone(), CancellationToken::new(), rt.run_dir(&newer)));
    assert_eq!(rt.run_dir(&newer), folder);
    rt.running.lock().unwrap().insert(oc.id.clone(), older_run.clone());
    rt.running.lock().unwrap().insert(newer.id.clone(), newer_run);
    std::fs::write(&auth, r#"{"demo":{"type":"api","key":"dummy"}}"#).unwrap();
    rt.complete_attempt(&oc, "cancelled", None, Some("cancelled".into()), Some(&older_run)).await;
    assert!(auth.exists(), "the older attempt removed the newer attempt's copied sign-in");
    assert!(session.exists());

    // And when the successor itself ends, its copy goes — the session still stays for a resume.
    rt.finish(&newer, "cancelled", None, Some("cancelled".into()), true).await;
    assert!(!auth.exists(), "the successor attempt's copied sign-in stayed after it ended");
    assert!(session.exists(), "the successor's session was removed");
}

#[tokio::test]
async fn copied_opencode_sign_in_is_removed_only_for_the_attempt_that_owns_the_folder() {
    let dir = tempfile::tempdir().unwrap();
    let (rt, _) = runtime("http://127.0.0.1:1", dir.path());
    let oc = Task { agent: "opencode".into(), ..task("tsk_oc_owner") };
    let folder = rt.run_dir(&oc);
    let auth = opencode_home(&folder).join("data").join("opencode").join("auth.json");
    let session = opencode_home(&folder).join("session").join("ses_1.db");
    std::fs::create_dir_all(auth.parent().unwrap()).unwrap();
    std::fs::create_dir_all(session.parent().unwrap()).unwrap();
    std::fs::write(&session, "session").unwrap();
    std::fs::write(&auth, r#"{"demo":{"type":"api","key":"dummy"}}"#).unwrap();

    rt.remove_copied_opencode_auth_if_owner(&oc, None, &folder).await;
    assert!(!auth.exists(), "the copied sign-in stayed with no newer attempt");
    assert!(session.exists(), "the session was removed with no newer attempt");

    let newer = Task { agent: "opencode".into(), resume_root_id: Some(oc.id.clone()), ..task("tsk_oc_owner_newer") };
    let older_run = Arc::new(RunningTask::new(oc.project_id.clone(), oc.agent.clone(), CancellationToken::new(), rt.run_dir(&oc)));
    let newer_run = Arc::new(RunningTask::new(newer.project_id.clone(), newer.agent.clone(), CancellationToken::new(), rt.run_dir(&newer)));
    assert_eq!(rt.run_dir(&newer), folder);
    rt.running.lock().unwrap().insert(oc.id.clone(), older_run.clone());
    rt.running.lock().unwrap().insert(newer.id.clone(), newer_run.clone());
    std::fs::write(&auth, r#"{"demo":{"type":"api","key":"dummy"}}"#).unwrap();

    rt.remove_copied_opencode_auth_if_owner(&oc, Some(&older_run), &folder).await;
    assert!(auth.exists(), "the older attempt removed the newer attempt's copied sign-in");
    assert!(session.exists(), "the older attempt removed the newer attempt's session");

    rt.remove_copied_opencode_auth_if_owner(&newer, Some(&newer_run), &folder).await;
    assert!(!auth.exists(), "the copied sign-in stayed for the attempt that owns the folder");
    assert!(session.exists(), "the newer attempt's session was removed");
}

/// The isolated OpenCode home next to a run folder: the folder's path with `.opencode` appended.
fn opencode_home(folder: &Path) -> PathBuf {
    let mut home = folder.as_os_str().to_os_string();
    home.push(".opencode");
    PathBuf::from(home)
}

/// A fake `opencode` where the runner resolves it: on the assistant PATH under the test home.
fn install_fake_opencode(rt: &HostRuntime) {
    let prefix = crate::util::assistant_prefix(&rt.paths.home);
    #[cfg(windows)]
    {
        std::fs::create_dir_all(&prefix).unwrap();
        let comspec = std::env::var("ComSpec").unwrap_or_else(|_| "C:\\Windows\\System32\\cmd.exe".into());
        std::fs::copy(comspec, prefix.join("opencode.exe")).unwrap();
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let bin = prefix.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let cli = bin.join("opencode");
        std::fs::write(&cli, "#!/bin/sh\nexit 0\n").unwrap();
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o700)).unwrap();
    }
}

/// Point the runtime's bridge at a script in the work root: `/bin/sh <script>` on Unix, that script
/// under PowerShell on Windows. The bridge runs as `<launcher> opencode-run`, with the run's prompt
/// on stdin and the run folder as its working directory. Gives the script's path.
fn install_bridge(rt: &mut Arc<HostRuntime>, dir: &Path, stem: &str, script: &str) -> PathBuf {
    let ext = if cfg!(windows) { "ps1" } else { "sh" };
    let path = dir.join(format!("{stem}.{ext}"));
    std::fs::write(&path, script).unwrap();
    Arc::get_mut(rt).unwrap().mcp = if cfg!(windows) {
        McpLauncher {
            program: "powershell.exe".into(),
            prefix_args: vec![
                "-NoProfile".into(),
                "-ExecutionPolicy".into(),
                "Bypass".into(),
                "-File".into(),
                path.to_string_lossy().into_owned(),
            ],
        }
    } else {
        McpLauncher { program: "/bin/sh".into(), prefix_args: vec![path.to_string_lossy().into_owned()] }
    };
    path
}

#[cfg(windows)]
const QUESTION_BRIDGE: &str = r##"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[void][Console]::In.ReadToEnd()
$opencodeHome = (Get-Location).Path + ".opencode"
New-Item -ItemType Directory -Force -Path "$opencodeHome/data/opencode" | Out-Null
New-Item -ItemType Directory -Force -Path "$opencodeHome/session" | Out-Null
[System.IO.File]::WriteAllText("$opencodeHome/data/opencode/auth.json", '{"demo":{"type":"api","key":"dummy"}}')
[System.IO.File]::WriteAllText("$opencodeHome/session/ses_1.db", "session")
[Console]::WriteLine('{"result":{"ok":true,"summary":"","question":"Keep it?","sessionId":"ses_1"}}')
exit 0
"##;

#[cfg(unix)]
const QUESTION_BRIDGE: &str = r##"
cat > /dev/null
home="$(pwd).opencode"
mkdir -p "$home/data/opencode" "$home/session"
printf '%s' '{"demo":{"type":"api","key":"dummy"}}' > "$home/data/opencode/auth.json"
printf 'session' > "$home/session/ses_1.db"
echo '{"result":{"ok":true,"summary":"","question":"Keep it?","sessionId":"ses_1"}}'
exit 0
"##;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn cancelling_while_posting_an_opencode_question_leaves_no_copied_sign_in() {
    let dir = tempfile::tempdir().unwrap();
    let (mut rt, _) = runtime("http://127.0.0.1:1", dir.path());
    let oc = Task { agent: "opencode".into(), ..task("tsk_oc_cancel") };
    let folder = rt.task_dir("prj_1", "tsk_oc_cancel");
    let home = opencode_home(&folder);
    let auth = home.join("data").join("opencode").join("auth.json");
    let session = home.join("session").join("ses_1.db");
    install_fake_opencode(&rt);
    struct Gate {
        auth_present: Option<bool>,
        arrived: bool,
        release: bool,
    }
    let gate = Arc::new((StdMutex::new(Gate { auth_present: None, arrived: false, release: false }), std::sync::Condvar::new()));
    let (gate_seen, auth_seen) = (gate.clone(), auth.clone());
    let engine = api::fake::engine(move |route, _| {
        if route.contains("/prompt") {
            return (200, r#"{"systemPrompt":"SYSTEM","instruction":"Ask me"}"#.into());
        }
        if route == "POST /api/tasks/tsk_oc_cancel/question" {
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            let mut gate = gate_seen.0.lock().unwrap();
            gate.auth_present = Some(auth_seen.exists());
            gate.arrived = true;
            gate_seen.1.notify_all();
            while !gate.release {
                let now = std::time::Instant::now();
                if now >= deadline {
                    break;
                }
                let (guard, _) = gate_seen.1.wait_timeout(gate, deadline - now).unwrap();
                gate = guard;
            }
            return (200, r#"{"waiting":true}"#.into());
        }
        (200, "{}".into())
    }).await;
    let wired = Arc::get_mut(&mut rt).unwrap();
    wired.api = Api::new(&engine.url, "sct_test");
    wired.server = engine.url.clone();
    install_bridge(&mut rt, dir.path(), "bridge-question", QUESTION_BRIDGE);

    let cancel = CancellationToken::new();
    let host = rt.clone();
    let run_cancel = cancel.clone();
    let running = tokio::spawn(async move { host.run_task(oc, run_cancel).await });
    until("the question post", || gate.0.lock().unwrap().arrived).await;
    cancel.cancel();
    {
        let mut released = gate.0.lock().unwrap();
        released.release = true;
        gate.1.notify_all();
    }
    tokio::time::timeout(Duration::from_secs(10), running).await.expect("the run did not finish after the cancel").unwrap();
    assert_eq!(gate.0.lock().unwrap().auth_present, Some(false), "the copied sign-in was still on disk when the question was posted");
    assert!(session.exists(), "the cancelled run's session was removed");
    assert!(
        engine.seen.lock().unwrap().iter().any(|(route, _)| route == "POST /api/tasks/tsk_oc_cancel/question"),
        "the question was never posted"
    );
}

#[cfg(windows)]
const RETRY_BRIDGE: &str = r##"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[void][Console]::In.ReadToEnd()
$marker = "$PSCommandPath.old-cwd"
$probe = "$PSCommandPath.probe"
$opencodeHome = (Get-Location).Path + ".opencode"
New-Item -ItemType Directory -Force -Path "$opencodeHome/data/opencode" | Out-Null
New-Item -ItemType Directory -Force -Path "$opencodeHome/session" | Out-Null
if (-not (Test-Path -LiteralPath $marker)) {
  [System.IO.File]::WriteAllText($marker, (Get-Location).Path)
  [System.IO.File]::WriteAllText("$opencodeHome/data/opencode/auth.json", '{"demo":{"type":"api","key":"dummy"}}')
  [System.IO.File]::WriteAllText("$opencodeHome/session/ses_1.db", "session")
  [Console]::WriteLine('{"result":{"ok":false,"summary":"","sessionId":"ses_1","resumeFailed":true}}')
} else {
  $old = [System.IO.File]::ReadAllText($marker)
  if (Test-Path -LiteralPath "$old.opencode/data/opencode/auth.json") {
    [System.IO.File]::WriteAllText($probe, "present")
  } else {
    [System.IO.File]::WriteAllText($probe, "gone")
  }
  [System.IO.File]::WriteAllText("$opencodeHome/data/opencode/auth.json", '{"demo":{"type":"api","key":"dummy"}}')
  [System.IO.File]::WriteAllText("$opencodeHome/session/ses_2.db", "session")
  [Console]::WriteLine('{"result":{"ok":true,"summary":"Done.","sessionId":"ses_2"}}')
}
exit 0
"##;

#[cfg(unix)]
const RETRY_BRIDGE: &str = r##"
cat > /dev/null
marker="$0.old-cwd"
probe="$0.probe"
home="$(pwd).opencode"
mkdir -p "$home/data/opencode" "$home/session"
if [ ! -f "$marker" ]; then
  printf '%s' "$(pwd)" > "$marker"
  printf '%s' '{"demo":{"type":"api","key":"dummy"}}' > "$home/data/opencode/auth.json"
  printf 'session' > "$home/session/ses_1.db"
  echo '{"result":{"ok":false,"summary":"","sessionId":"ses_1","resumeFailed":true}}'
else
  old="$(cat "$marker")"
  if [ -f "$old.opencode/data/opencode/auth.json" ]; then printf 'present' > "$probe"; else printf 'gone' > "$probe"; fi
  printf '%s' '{"demo":{"type":"api","key":"dummy"}}' > "$home/data/opencode/auth.json"
  printf 'session' > "$home/session/ses_2.db"
  echo '{"result":{"ok":true,"summary":"Done.","sessionId":"ses_2"}}'
fi
exit 0
"##;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failed_opencode_resume_removes_the_old_folders_copied_sign_in_before_retry() {
    let dir = tempfile::tempdir().unwrap();
    let (mut rt, _) = runtime("http://127.0.0.1:1", dir.path());
    let oc = Task { agent: "opencode".into(), ..task("tsk_oc_retry") };
    let old_folder = rt.task_dir("prj_1", "tsk_oc_old");
    let new_folder = rt.task_dir("prj_1", "tsk_oc_retry");
    assert_ne!(old_folder, new_folder);
    let old_home = opencode_home(&old_folder);
    let old_auth = old_home.join("data").join("opencode").join("auth.json");
    let old_session = old_home.join("session").join("ses_1.db");
    let new_auth = opencode_home(&new_folder).join("data").join("opencode").join("auth.json");
    install_fake_opencode(&rt);
    let fresh_saw_auth = Arc::new(StdMutex::new(None::<bool>));
    let (fresh_saw, old_auth_seen) = (fresh_saw_auth.clone(), old_auth.clone());
    let engine = api::fake::engine(move |route, _| {
        if route.contains("/prompt") && route.contains("fresh=1") {
            *fresh_saw.lock().unwrap() = Some(old_auth_seen.exists());
            return (200, r#"{"systemPrompt":"SYSTEM","instruction":"Retry fresh"}"#.into());
        }
        if route.contains("/prompt") {
            return (200, r#"{"systemPrompt":"SYSTEM","instruction":"Initial","sessionWorkspaceId":"tsk_oc_old"}"#.into());
        }
        (200, r#"{"task":{"state":"done"}}"#.into())
    }).await;
    let wired = Arc::get_mut(&mut rt).unwrap();
    wired.api = Api::new(&engine.url, "sct_test");
    wired.server = engine.url.clone();
    let script = install_bridge(&mut rt, dir.path(), "bridge-retry", RETRY_BRIDGE);
    let probe = PathBuf::from(format!("{}.probe", script.to_string_lossy()));

    tokio::time::timeout(
        Duration::from_secs(30),
        rt.clone().run_task(oc, CancellationToken::new()),
    ).await.expect("the run did not finish");
    assert!(!old_auth.exists(), "the old folder's copied sign-in stayed after the failed resume");
    assert!(old_session.exists(), "the old folder's session was removed");
    assert_eq!(*fresh_saw_auth.lock().unwrap(), Some(false), "the old folder's copied sign-in was still there when the fresh retry was prepared");
    assert_eq!(
        std::fs::read_to_string(&probe).unwrap().trim(),
        "gone",
        "the retry bridge still found the old folder's copied sign-in"
    );
    assert!(!new_auth.exists(), "the new folder's copied sign-in stayed after the retry");
}

/// The engine leaves a request waiting for its answer when a run it asked in ends as if finished: the answer carries on
/// in that run's session, so it stays.
#[tokio::test]
async fn a_run_that_ends_with_its_question_still_open_keeps_its_session() {
    let engine = api::fake::engine(|route, _| match route {
        "POST /api/tasks/tsk_open/complete" => (200, r#"{"task":{"state":"waiting_for_user"}}"#.into()),
        _ => (500, String::new()),
    }).await;
    let dir = tempfile::tempdir().unwrap();
    let (rt, _) = runtime(&engine.url, dir.path());
    let open = Task { agent: "gemini".into(), ..task("tsk_open") };
    let session = runner_gemini::gemini_dir(&rt.run_dir(&open));
    std::fs::create_dir_all(&session).unwrap();
    rt.complete(&open, "done", Some("Asked which take to keep.".into()), None).await;
    assert_eq!(engine.bodies("POST /api/tasks/tsk_open/complete").len(), 1);
    assert!(session.exists(), "the session the editor's answer carries on in was removed");
}

#[test]
fn logs_the_engine_state_when_it_differs_from_the_host_outcome() {
    crate::util::test_log::capture();
    let ack = api::CompletionAck { state: Some("queued".into()), ..Default::default() };
    let request = CompleteTaskRequest { state: "done".into(), if_started_at: None, summary: None,
        error: None, interrupted: false, engine_lost: false, session_id: None };
    log_completion("tsk_changed", &request, Some(&ack), 12);
    assert!(crate::util::test_log::find(&["[host] completion task=tsk_changed", "requested=done state=queued outcome=changed elapsedMs=12"]).is_some());
}

#[tokio::test]
async fn a_completion_the_engine_misses_is_posted_again() {
    crate::util::test_log::capture();
    let posts = std::sync::atomic::AtomicUsize::new(0);
    let engine = api::fake::engine(move |route, _| match route {
        // The engine times out on the first completion it is sent for this task and takes the next.
        "POST /api/tasks/tsk_again/complete" if posts.fetch_add(1, Ordering::SeqCst) == 0 => (408, String::new()),
        // It takes none of these.
        "POST /api/tasks/tsk_lost/complete" | "POST /api/tasks/tsk_closing/complete" => (503, String::new()),
        _ => (200, "{}".into()),
    }).await;
    let dir = tempfile::tempdir().unwrap();
    let (rt, _) = runtime(&engine.url, dir.path());

    let again = task("tsk_again");
    let (folder, session) = claude_run_files(&rt, &again);
    rt.complete(&again, "done", Some("Cut two pauses.".into()), None).await;
    // Forgotten after the one post, the task stays running at the engine, which then calls it interrupted and
    // runs the finished request a second time.
    let sent = engine.bodies("POST /api/tasks/tsk_again/complete");
    assert_eq!(sent.len(), 2, "the completion the engine missed was not posted again");
    // The same completion, tied to its attempt: the engine ignores a copy of one it already has.
    assert_eq!((&sent[1], &sent[1]["ifStartedAt"]), (&sent[0], &json!("2026-11-08T10:00:00.000Z")));
    let (level, _) = crate::util::test_log::find(&["complete failed for task tsk_again: Request Timeout (http_error 408)"]).expect("the missed post was not logged");
    assert_eq!(level, log::Level::Warn);
    // It landed, so the run is over: the file with the token and the session both go.
    assert!(!folder.join(".scarlet").exists() && session_gone(&session));

    // Three tries, then the host lets the task go. The file with the token still goes. The session stays, as
    // an interrupted run's does: the engine takes the run for interrupted and resumes it there.
    let lost = task("tsk_lost");
    let (folder, session) = claude_run_files(&rt, &lost);
    rt.complete(&lost, "done", Some("Cut two pauses.".into()), None).await;
    assert_eq!(engine.bodies("POST /api/tasks/tsk_lost/complete").len(), 3);
    assert!(!folder.join(".scarlet").exists() && folder.join("artifacts").exists());
    assert!(session.exists(), "the session the engine's resume carries on in was removed");

    // While the app quits, one try: quitting doesn't wait on an engine that may already be gone.
    rt.cancel.cancel();
    rt.complete(&task("tsk_closing"), "cancelled", None, Some("host shutting down".into())).await;
    assert_eq!(engine.bodies("POST /api/tasks/tsk_closing/complete").len(), 1);
}

#[tokio::test]
async fn a_run_the_engine_crash_cut_short_is_reported_to_the_engine_that_comes_back() {
    crate::util::test_log::capture();
    // The engine has crashed: nothing answers at its address.
    let gone = format!("http://{}", std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap());
    let dir = tempfile::tempdir().unwrap();
    let (stopping, _) = runtime(&gone, dir.path());
    // The host stops with it, and its run ends as interrupted. The one try finds no engine.
    stopping.cancel.cancel();
    stopping.complete(&task("tsk_crash"), "cancelled", None, Some("cancelled".into())).await;

    // The engine is started again, and a host with it. Once registered, it tells the engine the run stopped, so
    // the engine resumes it now instead of after 90 seconds of silence.
    let engine = api::fake::engine(|_, _| (200, "{}".into())).await;
    let (mut started, _) = runtime(&engine.url, dir.path());
    Arc::get_mut(&mut started).unwrap().undelivered = stopping.undelivered.clone();
    let delivering = tokio::spawn(started.clone().deliver_loop());
    until("the interruption to reach the engine", || !engine.bodies("POST /api/tasks/tsk_crash/complete").is_empty()).await;
    let sent = &engine.bodies("POST /api/tasks/tsk_crash/complete")[0];
    assert_eq!((&sent["state"], &sent["interrupted"], &sent["ifStartedAt"]), (&json!("cancelled"), &json!(true), &json!("2026-11-08T10:00:00.000Z")));
    // As a lost worker's: a run that crashes the engine each time it runs stops resuming by itself.
    assert_eq!(sent["engineLost"], json!(true));

    // A run of the old host that ends after the new host registered is reported as it ends.
    stopping.complete(&task("tsk_late"), "cancelled", None, Some("cancelled".into())).await;
    until("the late interruption to reach the engine", || !engine.bodies("POST /api/tasks/tsk_late/complete").is_empty()).await;
    assert_eq!(engine.bodies("POST /api/tasks/tsk_crash/complete").len(), 1, "the interruption was sent twice");
    started.cancel.cancel();
    delivering.await.unwrap();
}

#[tokio::test]
async fn deliver_loop_retries_transient_503_completions_with_backoff_instead_of_deadlocking() {
    let attempts = std::sync::atomic::AtomicUsize::new(0);
    let engine = api::fake::engine(move |route, _| match route {
        "POST /api/tasks/tsk_503/complete" if attempts.fetch_add(1, Ordering::SeqCst) == 0 => (503, String::new()),
        _ => (200, "{}".into()),
    }).await;
    let dir = tempfile::tempdir().unwrap();
    let (rt, _) = runtime(&engine.url, dir.path());
    rt.undelivered.hand_over("tsk_503", CompleteTaskRequest {
        state: "done".into(),
        if_started_at: Some("2026-11-08T10:00:00.000Z".into()),
        interrupted: false,
        engine_lost: false,
        summary: Some("All done.".into()),
        error: None,
        session_id: Some("sess_ok".into()),
    }, None);
    let delivering = tokio::spawn(rt.clone().deliver_loop());
    until("the 503 completion to be retried and accepted", || engine.bodies("POST /api/tasks/tsk_503/complete").len() >= 2).await;
    let sent = engine.bodies("POST /api/tasks/tsk_503/complete");
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[1]["sessionId"], json!("sess_ok"));
    assert!(rt.undelivered.completions.lock().unwrap().is_empty());
    rt.cancel.cancel();
    delivering.await.unwrap();
}

#[tokio::test]
async fn an_attempt_that_ends_beside_a_newer_one_leaves_their_folder_to_it() {
    let engine = api::fake::engine(|_, _| (200, "{}".into())).await;
    let dir = tempfile::tempdir().unwrap();
    let (rt, _) = runtime(&engine.url, dir.path());
    // The editor stopped a run and resumed it before its CLI had wound down: two attempts at work in one folder.
    let stopped = task("tsk_stopped");
    let resumed = Task { resume_root_id: Some("tsk_stopped".into()), ..task("tsk_resumed") };
    assert_eq!(rt.run_dir(&resumed), rt.run_dir(&stopped));
    for attempt in [&stopped, &resumed] {
        let run = RunningTask::new(attempt.project_id.clone(), attempt.agent.clone(), CancellationToken::new(), rt.run_dir(attempt));
        rt.running.lock().unwrap().insert(attempt.id.clone(), Arc::new(run));
    }
    // The resumed attempt has written its control files, and carries on in the session the first one opened.
    let (folder, session) = claude_run_files(&rt, &resumed);

    // The stopped attempt ends, and reports it as ever. Cleaning up as if alone, it would take the files the
    // resumed one runs on: its CLI starts with no Scarlet tools, or its next resume finds no session.
    rt.complete(&stopped, "cancelled", None, Some("cancelled".into())).await;
    assert_eq!(engine.bodies("POST /api/tasks/tsk_stopped/complete")[0]["state"], json!("cancelled"));
    assert!(folder.join(".scarlet").join("mcp.json").exists(), "the newer attempt's control files were removed");
    assert!(session.exists(), "the session the newer attempt works in was removed");

    // The folder is the newer attempt's to clean when it ends, whether or not the older one is still listed.
    rt.complete(&resumed, "done", Some("Cut two pauses.".into()), None).await;
    assert!(!folder.join(".scarlet").exists() && session_gone(&session) && folder.join("artifacts").exists());
}

#[tokio::test]
async fn a_reclaimed_attempt_for_the_same_task_leaves_its_folder_to_the_newer_one() {
    let engine = api::fake::engine(|_, _| (200, "{}".into())).await;
    let dir = tempfile::tempdir().unwrap();
    let (rt, _) = runtime(&engine.url, dir.path());
    let first = Task { started_at: Some("2026-04-01T10:00:00Z".into()), ..task("tsk_same") };
    let second = Task { started_at: Some("2026-04-01T10:01:00Z".into()), ..task("tsk_same") };
    let first_run = Arc::new(RunningTask::new(first.project_id.clone(), first.agent.clone(), CancellationToken::new(), rt.run_dir(&first)));
    let second_run = Arc::new(RunningTask::new(second.project_id.clone(), second.agent.clone(), CancellationToken::new(), rt.run_dir(&second)));
    // Simulate launch() inserting the second attempt for the same task id while the first is still winding down.
    rt.running.lock().unwrap().insert(first.id.clone(), first_run.clone());
    if let Some(previous) = rt.running.lock().unwrap().insert(second.id.clone(), second_run.clone()) {
        previous.superseded.store(true, Ordering::SeqCst);
        previous.cancel.cancel();
    }
    assert!(first_run.cancel.is_cancelled(), "replacing a running attempt cancels the prior one");
    let (folder, session) = claude_run_files(&rt, &second);

    // The superseded first attempt finishes and must not delete the second attempt's control files or session.
    rt.complete_attempt(&first, "cancelled", None, Some("cancelled".into()), Some(&first_run)).await;
    assert!(folder.join(".scarlet").join("mcp.json").exists(), "superseded attempt removed the newer attempt's control files");
    assert!(session.exists(), "superseded attempt removed the newer attempt's Claude session");

    // When the newer attempt finishes, it owns cleanup of the shared folder.
    rt.complete_attempt(&second, "done", Some("Done.".into()), None, Some(&second_run)).await;
    assert!(!folder.join(".scarlet").exists() && session_gone(&session) && folder.join("artifacts").exists());
}

#[tokio::test]
async fn a_task_claimed_as_the_app_quits_is_handed_back_without_starting_a_cli() {
    let engine = api::fake::engine(|_, _| (200, "{}".into())).await;
    let dir = tempfile::tempdir().unwrap();
    let (rt, _) = runtime(&engine.url, dir.path());
    let cancel = rt.cancel.child_token();
    rt.cancel.cancel();
    rt.run_task(unrunnable("tsk_quit"), cancel).await;
    let sent = &engine.bodies("POST /api/tasks/tsk_quit/complete")[0];
    assert_eq!((&sent["state"], &sent["error"], &sent["interrupted"]), (&json!("cancelled"), &json!("host shutting down"), &json!(true)));
    // Nothing was prepared for it: no prompt asked for, no folder made.
    assert!(!engine.seen.lock().unwrap().iter().any(|(route, _)| route.contains("/prompt")));
    assert!(!rt.run_dir(&task("tsk_quit")).exists());
}

#[tokio::test]
async fn a_task_whose_prompt_cannot_be_fetched_fails_with_the_reason() {
    let engine = api::fake::engine(|route, _| match route {
        r if r.starts_with("GET /api/tasks/tsk_noprompt/prompt") => (409, r#"{"error":{"code":"conflict","message":"The project is closed"}}"#.into()),
        _ => (200, "{}".into()),
    }).await;
    let dir = tempfile::tempdir().unwrap();
    let (rt, _sent) = runtime(&engine.url, dir.path());
    let task = unrunnable("tsk_noprompt");
    rt.run_task(task.clone(), CancellationToken::new()).await;
    // The prompt was asked for with the run's own artifacts folder.
    let asked = engine.seen.lock().unwrap().iter().find(|(route, _)| route.contains("/prompt")).unwrap().0.clone();
    assert!(asked.contains(&format!("workDir={}", api::urlencode(&rt.run_dir(&task).join("artifacts").to_string_lossy()))), "{asked}");
    // The editor sees why, in the task's events and on the task.
    let event = &engine.bodies("POST /api/tasks/tsk_noprompt/events")[0];
    assert_eq!((&event["type"], &event["text"]), (&json!("error"), &json!("Could not prepare task: The project is closed (conflict 409)")));
    let done = &engine.bodies("POST /api/tasks/tsk_noprompt/complete")[0];
    assert_eq!((&done["state"], &done["error"]), (&json!("failed"), &json!("The project is closed (conflict 409)")));
    // None of the CLI's control files is left in the folder made for it.
    let left = std::fs::read_dir(rt.run_dir(&task)).map(|dir| dir.flatten().filter(|e| e.file_name() != "artifacts").count()).unwrap_or(0);
    assert_eq!(left, 0);
}

#[tokio::test]
async fn a_run_reports_its_start_its_failure_and_its_end_in_that_order() {
    crate::util::test_log::capture();
    let engine = api::fake::engine(|route, _| match route {
        r if r.starts_with("GET /api/tasks/tsk_flow/prompt") => (200, r#"{"systemPrompt":"SYSTEM","instruction":"Cut the pauses"}"#.into()),
        "POST /api/tasks/tsk_flow/complete" => (200, r#"{"task":{"state":"failed"}}"#.into()),
        _ => (200, "{}".into()),
    }).await;
    let dir = tempfile::tempdir().unwrap();
    let (rt, _sent) = runtime(&engine.url, dir.path());
    let job = unrunnable("tsk_flow");
    let expected = format!("[host] task-started task={} kind={}", job.id, job.kind);
    rt.run_task(job, CancellationToken::new()).await;
    let routes: Vec<String> = engine.seen.lock().unwrap().iter().map(|(route, _)| route.split('?').next().unwrap().to_string()).collect();
    assert_eq!(routes, [
        "GET /api/tasks/tsk_flow/prompt",
        // Saved before the CLI could do anything, so a claim that never started can be told from one that did.
        "POST /api/tasks/tsk_flow/events",
        "POST /api/tasks/tsk_flow/events",
        "POST /api/tasks/tsk_flow/complete",
    ]);
    let events = engine.bodies("POST /api/tasks/tsk_flow/events");
    assert_eq!((&events[0]["type"], &events[0]["text"]), (&json!("log"), &json!("Starting the editing agent.")));
    assert_eq!((&events[1]["type"], &events[1]["text"]), (&json!("error"), &json!("no runner for agent \"storyboard\"")));
    let done = &engine.bodies("POST /api/tasks/tsk_flow/complete")[0];
    assert_eq!((&done["state"], &done["error"], &done["interrupted"]), (&json!("failed"), &json!("no runner for agent \"storyboard\""), &json!(false)));
    // Both ends of the run are in the log under the task's id.
    let (_, start) = crate::util::test_log::find(&["[host] task-started task=tsk_flow"]).expect("no start line");
    assert_eq!(start, expected);
    let (_, end) = crate::util::test_log::find(&["[host] task-ended task=tsk_flow"]).expect("no exit line");
    assert_eq!(end, "[host] task-ended task=tsk_flow");
    let (level, _) = crate::util::test_log::find(&["[host] completion task=tsk_flow", "requested=failed state=failed outcome=accepted"]).expect("no failure line");
    assert_eq!(level, log::Level::Warn);
}

#[tokio::test]
async fn a_run_whose_start_cannot_be_saved_never_starts_its_cli() {
    let engine = api::fake::engine(|route, _| match route {
        r if r.starts_with("GET /api/tasks/tsk_nostart/prompt") => (200, r#"{"systemPrompt":"SYSTEM","instruction":"Cut the pauses"}"#.into()),
        "POST /api/tasks/tsk_nostart/events" => (409, r#"{"error":{"code":"conflict","message":"The task was cancelled"}}"#.into()),
        _ => (200, "{}".into()),
    }).await;
    let dir = tempfile::tempdir().unwrap();
    let (rt, _) = runtime(&engine.url, dir.path());
    rt.run_task(unrunnable("tsk_nostart"), CancellationToken::new()).await;
    // One event tried, and the task failed with the engine's reason. A run that got as far as its CLI
    // would have posted a second event.
    assert_eq!(engine.bodies("POST /api/tasks/tsk_nostart/events").len(), 1);
    let done = &engine.bodies("POST /api/tasks/tsk_nostart/complete")[0];
    assert_eq!((&done["state"], &done["error"]), (&json!("failed"), &json!("The task was cancelled (conflict 409)")));
}

#[tokio::test]
async fn an_event_carries_the_time_the_cli_wrote_it_not_the_time_it_was_sent() {
    // A slow engine: it takes 300 ms to answer the first event it is sent.
    let slow = AtomicBool::new(true);
    let engine = api::fake::engine(move |route, _| {
        if route == "POST /api/tasks/tsk_late/events" && slow.swap(false, Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(300));
        }
        (200, "{}".into())
    }).await;
    let dir = tempfile::tempdir().unwrap();
    let (rt, _sent) = runtime(&engine.url, dir.path());
    let (sink, consumer) = rt.forward_events(rt.api.clone(), "tsk_late", Some("2026-11-08T10:00:00.000Z".into()));
    // The CLI writes two lines back to back, then asks its question and ends.
    let before = now_iso();
    sink(RunnerEvent::new("tool", "scarlet.timeline_get"));
    sink(RunnerEvent::new("log", "Read the timeline."));
    let after = now_iso();
    sink(RunnerEvent::new("question", "Which take?"));
    sink(RunnerEvent::new("result", "Done."));
    drop(sink);
    drain_events("tsk_late", consumer).await;
    // The question and the result reach the engine another way. The rest is sent on in the order written.
    let posted = engine.bodies("POST /api/tasks/tsk_late/events");
    assert!(posted.iter().all(|event| event["startedAt"] == "2026-11-08T10:00:00.000Z"));
    assert_eq!(posted.iter().map(|event| event["text"].as_str().unwrap()).collect::<Vec<_>>(), ["scarlet.timeline_get", "Read the timeline."]);
    // Each carries the moment it was written. The second waited behind the first for its turn to be sent: stamped
    // then, a backlog would bunch at one instant, later than events the engine saved meanwhile.
    let stamped: Vec<&str> = posted.iter().map(|event| event["at"].as_str().unwrap()).collect();
    assert!(stamped.iter().all(|at| before.as_str() <= *at && *at <= after.as_str()), "written between {before} and {after}, stamped {stamped:?}");
}

#[tokio::test]
async fn prepares_a_private_folder_and_an_mcp_identity_for_each_attempt() {
    let engine = api::fake::engine(|route, _| match route {
        r if r.contains("/prompt") => (200, r#"{"systemPrompt":"SYSTEM","instruction":"The editor said yes","resumeSession":"s1"}"#.into()),
        _ => (200, "{}".into()),
    }).await;
    let dir = tempfile::tempdir().unwrap();
    let (mut rt, _) = runtime(&engine.url, dir.path());
    {
        let rt = Arc::get_mut(&mut rt).unwrap();
        rt.timeout = Some(Duration::from_secs(45 * 60));
        rt.models = HashMap::from([("claude".to_string(), "opus".to_string())]);
    }
    // A second attempt at an interrupted run: it works in the first attempt's folder, under its own id.
    let attempt = Task { resume_root_id: Some("tsk_first".into()), ..task("tsk_second") };
    let prepared = rt.prepare(&attempt, true).await.unwrap();
    assert_eq!(prepared.cwd, rt.task_dir("prj_1", "tsk_first"));
    assert_ne!(prepared.cwd, rt.task_dir("prj_1", "tsk_second"));
    assert_eq!((prepared.system_prompt.as_str(), prepared.instruction.as_str(), prepared.resume_session.as_deref()), ("SYSTEM", "The editor said yes", Some("s1")));
    let artifacts = prepared.cwd.join("artifacts");
    assert!(artifacts.is_dir());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&prepared.cwd).unwrap().permissions().mode() & 0o777, 0o700);
    }
    // The MCP server it starts speaks for this attempt, with the model from settings when the task names none.
    let env = &prepared.mcp.env;
    let value = |key: &str| env.get(key).map(String::as_str);
    assert_eq!((value("SCARLET_TASK"), value("SCARLET_PROJECT"), value("SCARLET_MODEL")), (Some("tsk_second"), Some("prj_1"), Some("opus")));
    assert_eq!((value("SCARLET_TASK_STARTED_AT"), value("SCARLET_TOKEN")), (Some("2026-11-08T10:00:00.000Z"), Some("sct_test")));
    assert_eq!((value("SCARLET_SERVER"), value("SCARLET_WORKDIR")), (Some(engine.url.as_str()), Some(artifacts.to_string_lossy().as_ref())));
    // The engine is asked for a fresh prompt, and told the cap on the run so the prompt can say so.
    let asked = engine.seen.lock().unwrap()[0].0.clone();
    assert!(asked.starts_with("GET /api/tasks/tsk_second/prompt?workDir=") && asked.ends_with("&fresh=1&timeLimit=45"), "{asked}");
    // Task folders are named by a hash, so neither id can steer a path.
    let hostile = rt.task_dir("../../prj", "../tsk");
    assert_eq!(hostile.parent(), Some(dir.path().join("tasks-v2").as_path()));
    assert!(hostile.file_name().unwrap().to_string_lossy().chars().all(|c| c.is_ascii_hexdigit()));
}

/// An app opened from the Dock or Finder, or on Windows, doesn't have `~/.local/bin` on its PATH, where Scarlet's Setup
/// puts ffmpeg and ffprobe. A request's shell gets launchers for them all the same, and may read their folder.
#[cfg(unix)]
#[tokio::test]
async fn a_request_gets_the_media_tools_setup_installed_off_the_apps_path() {
    const BARE: &str = "SCARLET_TEST_BARE_PATH";
    if std::env::var_os(BARE).is_none() {
        // Run again in a process of its own, with the bare PATH such an app starts with and no login shell to ask.
        let name = concat!(module_path!(), "::a_request_gets_the_media_tools_setup_installed_off_the_apps_path");
        let name = name.split_once("::").unwrap().1;
        let bare = tempfile::tempdir().unwrap();
        let out = std::process::Command::new(std::env::current_exe().unwrap())
            .args([name, "--exact", "--nocapture"])
            .env(BARE, "1").env("PATH", bare.path()).env("SHELL", "/usr/bin/false")
            .env_remove("FFMPEG_PATH").env_remove("FFPROBE_PATH")
            .output().unwrap();
        let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
        assert!(out.status.success() && text.contains("1 passed"), "{text}");
        return;
    }
    let engine = api::fake::engine(|route, _| match route {
        r if r.contains("/prompt") => (200, r#"{"systemPrompt":"SYSTEM","instruction":"Cut the pauses","workspace":true}"#.into()),
        _ => (200, "{}".into()),
    }).await;
    let dir = tempfile::tempdir().unwrap();
    let (rt, _) = runtime(&engine.url, dir.path());
    let installed = crate::ffmpeg::install_dir(&rt.paths.home);
    std::fs::create_dir_all(&installed).unwrap();
    for tool in ["ffmpeg", "ffprobe"] {
        std::fs::write(installed.join(tool), "#!/bin/sh\n").unwrap();
    }
    let prepared = rt.prepare(&task("tsk_tools"), false).await.unwrap();
    let ws = prepared.workspace.unwrap();
    let tools = ws.bin_dir.as_ref().unwrap().path();
    assert_eq!(tools.parent(), prepared.cwd.parent());
    assert!(ws.read_dirs.iter().any(|dir| dir == tools));
    for tool in ["ffmpeg", "ffprobe"] {
        assert_eq!(std::fs::read_to_string(tools.join(tool)).unwrap(), super::workspace::launcher(&installed.join(tool).to_string_lossy()));
    }
    assert!(ws.read_dirs.contains(&installed), "{:?}", ws.read_dirs);
}

#[tokio::test]
async fn the_claim_loop_registers_again_when_forgotten_and_runs_what_it_claims() {
    let claims = std::sync::atomic::AtomicUsize::new(0);
    let engine = api::fake::engine(move |route, _| match route {
        "POST /api/hosts/host_1/claim?wait=25" => (404, r#"{"error":{"code":"not_found","message":"No such host"}}"#.into()),
        "POST /api/hosts/register" => (200, r#"{"host":{"id":"host_2","name":"test (desktop)"}}"#.into()),
        // The first claim under the new id gets a task, the ones after it nothing.
        "POST /api/hosts/host_2/claim?wait=25" | "POST /api/hosts/host_2/claim?wait=0" if claims.fetch_add(1, Ordering::SeqCst) == 0 => {
            (200, json!({ "task": { "id": "tsk_claimed", "projectId": "prj_1", "agent": "storyboard", "instruction": "x" } }).to_string())
        }
        r if r.contains("/claim?") => (200, r#"{"task":null}"#.into()),
        r if r.contains("/prompt") => (500, r#"{"error":{"code":"internal","message":"no prompt"}}"#.into()),
        _ => (200, "{}".into()),
    }).await;
    let dir = tempfile::tempdir().unwrap();
    let (rt, _) = runtime(&engine.url, dir.path());
    *rt.agents.write().await = vec![
        AgentAvailability { id: "claude".into(), installed: true, logged_in: Some(true), ..Default::default() },
        AgentAvailability { id: "codex".into(), installed: true, logged_in: Some(false), ..Default::default() },
        AgentAvailability { id: "gemini".into(), installed: false, ..Default::default() },
    ];
    let looping = tokio::spawn(rt.clone().claim_loop());
    until("the host to register again", || rt.host_id.lock().unwrap().as_deref() == Some("host_2")).await;
    // Only an installed, signed-in assistant is offered for work.
    let first = &engine.bodies("POST /api/hosts/host_1/claim?wait=25")[0];
    assert_eq!((&first["agents"], &first["desktopPid"]), (&json!(["claude"]), &json!(std::process::id())));
    // It waits five seconds after a failed claim unless something wakes it.
    rt.wake.notify_one();
    until("the claimed task to be completed", || !engine.bodies("POST /api/tasks/tsk_claimed/complete").is_empty()).await;
    until("the task to leave the running list", || rt.running.lock().unwrap().is_empty()).await;
    let status = rt.status();
    assert_eq!((status.connected, status.error, status.running.len()), (true, None, 0));
    rt.cancel.cancel();
    tokio::time::timeout(Duration::from_secs(10), looping).await.expect("the loop did not stop").unwrap();
}

#[tokio::test]
async fn offers_only_assistants_with_a_free_slot() {
    let dir = tempfile::tempdir().unwrap();
    let (rt, _) = runtime("http://127.0.0.1:1", dir.path());
    let ready = |id: &str| AgentAvailability { id: id.into(), installed: true, logged_in: Some(true), ..Default::default() };
    // "cursor" is not a CLI this host can run, whatever detection says.
    *rt.agents.write().await = vec![ready("claude"), ready("codex"), ready("cursor")];
    assert_eq!(rt.idle_agents().await, (vec!["claude".to_string(), "codex".to_string()], false));
    // One task per assistant here: claude is full, and the loop is told so it claims without a long wait.
    let run = Arc::new(RunningTask::new("prj_1".into(), "claude".into(), CancellationToken::new(), PathBuf::new()));
    rt.running.lock().unwrap().insert("tsk_1".into(), run);
    assert_eq!(rt.idle_agents().await, (vec!["codex".to_string()], true));
    // A full request slot leaves claude's side checks free: an edit's own checks never wait behind it.
    assert_eq!(rt.check_agents().await, (vec!["claude".to_string(), "codex".to_string()], false));
}

#[tokio::test]
async fn side_checks_run_in_slots_of_their_own() {
    let dir = tempfile::tempdir().unwrap();
    let (rt, _) = runtime("http://127.0.0.1:1", dir.path());
    let ready = |id: &str| AgentAvailability { id: id.into(), installed: true, logged_in: Some(true), ..Default::default() };
    *rt.agents.write().await = vec![ready("gemini")];
    let check = || Arc::new(RunningTask::new("prj_1".into(), "gemini".into(), CancellationToken::new(), PathBuf::new()).side_check(true));
    // One request slot and two check slots here (max_parallel 1). Checks never take the request's slot.
    assert_eq!(side_check_slots(1), 2);
    rt.running.lock().unwrap().insert("chk_1".into(), check());
    assert_eq!(rt.idle_agents().await, (vec!["gemini".to_string()], false));
    assert_eq!(rt.check_agents().await, (vec!["gemini".to_string()], false));
    rt.running.lock().unwrap().insert("chk_2".into(), check());
    assert_eq!(rt.idle_agents().await, (vec!["gemini".to_string()], false));
    assert_eq!(rt.check_agents().await, (vec![], true));
    // And a request doesn't take a check's slot.
    let run = Arc::new(RunningTask::new("prj_1".into(), "gemini".into(), CancellationToken::new(), PathBuf::new()));
    rt.running.lock().unwrap().insert("tsk_1".into(), run);
    assert_eq!(rt.idle_agents().await, (vec![], true));
    rt.running.lock().unwrap().remove("chk_1");
    assert_eq!(rt.check_agents().await, (vec!["gemini".to_string()], false));
}

#[test]
fn requests_at_once_defaults_to_four_and_stays_within_one_to_the_limit() {
    assert_eq!(requests_at_once(None), DEFAULT_MAX_PARALLEL);
    assert_eq!(requests_at_once(Some(0)), 1);
    assert_eq!(requests_at_once(Some(8)), 8);
    assert_eq!(requests_at_once(Some(MAX_PARALLEL_LIMIT + 5)), MAX_PARALLEL_LIMIT);
}

#[test]
fn reports_only_adjustable_request_limits_across_projects() {
    let dir = tempfile::tempdir().unwrap();
    let (rt, events) = runtime("http://127.0.0.1:1", dir.path());
    let add = |project: &str, agent: &str, check: bool| {
        let run = RunningTask::new(project.into(), agent.into(), CancellationToken::new(), PathBuf::new());
        let mut runs = rt.running.lock().unwrap();
        let id = format!("request_{}", runs.len());
        runs.insert(id, Arc::new(run.side_check(check)));
    };
    rt.set_max_parallel(2);
    add("first", "a", false);
    add("first", "a", true);
    add("first", "b", false);
    assert!(rt.status().request_limits_reached.is_empty());
    add("second", "a", false);
    assert_eq!(rt.status().request_limits_reached, HashMap::from([("a".into(), 2)]));
    rt.set_max_parallel(3);
    assert_eq!(events.lock().unwrap().last().unwrap().1["requestLimitsReached"], json!({}));
    rt.set_max_parallel(1);
    assert_eq!(rt.status().request_limits_reached, HashMap::from([("a".into(), 1), ("b".into(), 1)]));
    rt.set_max_parallel(MAX_PARALLEL_LIMIT);
    for _ in 2..MAX_PARALLEL_LIMIT {
        add("second", "a", false);
    }
    assert!(rt.status().request_limits_reached.is_empty());
}

#[tokio::test]
async fn requests_at_once_changes_while_runs_go_on() {
    let dir = tempfile::tempdir().unwrap();
    let (rt, _) = runtime("http://127.0.0.1:1", dir.path());
    *rt.agents.write().await = vec![AgentAvailability { id: "claude".into(), installed: true, logged_in: Some(true), ..Default::default() }];
    let run = || Arc::new(RunningTask::new("prj_1".into(), "claude".into(), CancellationToken::new(), PathBuf::new()));
    rt.running.lock().unwrap().insert("tsk_1".into(), run());
    // One at once: the running request fills the runtime.
    assert_eq!(rt.idle_agents().await, (vec![], true));
    // Raised: the same runtime takes another request beside the one already running.
    rt.set_max_parallel(2);
    assert_eq!(rt.idle_agents().await, (vec!["claude".to_string()], false));
    rt.running.lock().unwrap().insert("tsk_2".into(), run());
    rt.running.lock().unwrap().insert("tsk_3".into(), run());
    // Lowered below what is running: nothing is stopped, the host just claims no more.
    rt.set_max_parallel(1);
    assert_eq!(rt.running.lock().unwrap().len(), 3);
    assert_eq!(rt.idle_agents().await, (vec![], true));
    // And it never goes past the limit.
    rt.set_max_parallel(100);
    assert_eq!(rt.max_parallel(), MAX_PARALLEL_LIMIT);
}

#[tokio::test]
async fn a_local_model_server_runs_one_request_and_one_check_at_a_time() {
    let dir = tempfile::tempdir().unwrap();
    let (rt, _) = runtime("http://127.0.0.1:1", dir.path());
    rt.set_max_parallel(4);
    let ready = |id: &str| AgentAvailability {
        id: id.into(),
        installed: true,
        logged_in: Some(true),
        models: Some(vec!["m".into()]),
        ..Default::default()
    };
    // A provider that isn't reachable, has no tool models, or had its key refused takes no work.
    let off = AgentAvailability { id: "lmstudio".into(), ..Default::default() };
    let empty = AgentAvailability { models: Some(vec![]), ..ready("lmstudio") };
    let refused = AgentAvailability { logged_in: Some(false), ..ready("openrouter") };
    *rt.agents.write().await = vec![ready("claude"), ready("ollama"), off, empty, refused.clone()];
    assert_eq!(rt.idle_agents().await, (vec!["claude".to_string(), "ollama".to_string()], false));
    *rt.agents.write().await = vec![ready("ollama"), ready("openrouter")];
    let run = |agent: &str, check: bool| Arc::new(RunningTask::new("prj_1".into(), agent.into(), CancellationToken::new(), PathBuf::new()).side_check(check));
    // One request on Ollama fills it: the computer has one GPU. OpenRouter takes four as the CLIs do.
    rt.running.lock().unwrap().insert("tsk_1".into(), run("ollama", false));
    rt.set_max_parallel(1);
    assert!(rt.status().request_limits_reached.is_empty());
    rt.set_max_parallel(4);
    rt.running.lock().unwrap().insert("tsk_2".into(), run("openrouter", false));
    assert_eq!(rt.idle_agents().await, (vec!["openrouter".to_string()], true));
    // Its own side check still has a slot, so the request never waits behind itself. A second doesn't.
    assert_eq!(rt.check_agents().await, (vec!["ollama".to_string(), "openrouter".to_string()], false));
    rt.running.lock().unwrap().insert("chk_1".into(), run("ollama", true));
    assert_eq!(rt.check_agents().await, (vec!["openrouter".to_string()], true));
}

#[test]
fn side_check_kinds_and_slots_match_the_engine() {
    assert!(is_side_check("area_check") && is_side_check("instruction_check") && is_side_check("watch_review_check") && is_side_check("layer_check") && is_side_check("layout_check") && is_side_check("learning_check") && is_side_check("batch_summary") && is_side_check("skill_edit"));
    assert!(!is_side_check("edit") && !is_side_check("revise"));
    assert_eq!((side_check_slots(1), side_check_slots(3), side_check_slots(8)), (2, 6, 12));
}

/// The engine's `model-catalog` as a script, on a host that finds every assistant on its PATH: it prints the
/// list in `<script>.<assistant>.json` and fails while there is none. It notes each assistant it is asked
/// about in `<script>.asked`, and waits for as long as `<script>.hold` is there. Gives the script.
#[cfg(unix)]
fn catalog_script(rt: &mut Arc<HostRuntime>) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let rt = Arc::get_mut(rt).unwrap();
    // Scarlet's own folder of assistants is on every child's PATH, so these are found where none is installed.
    // They are only looked up: the script never starts the assistant it is asked about.
    let bin = crate::util::assistant_prefix(&rt.paths.home).join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    for cli in CLI_AGENTS {
        let bin_name = detect::cli_binary(cli);
        std::fs::write(bin.join(bin_name), "").unwrap();
        std::fs::set_permissions(bin.join(bin_name), std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let script = rt.paths.work_dir.join("engine.sh");
    std::fs::write(
        &script,
        "echo \"$2\" >> \"$0.asked\"\nwhile [ -e \"$0.hold\" ]; do sleep 0.05; done\nif [ -e \"$0.$2.err\" ]; then cat \"$0.$2.err\" >&2; exit 1; fi\nexec cat \"$0.$2.json\"\n",
    )
    .unwrap();
    rt.mcp = McpLauncher { program: "/bin/sh".into(), prefix_args: vec![script.to_string_lossy().into_owned()] };
    script
}

#[cfg(unix)]
#[tokio::test]
async fn asks_again_for_a_model_list_it_could_not_read() {
    crate::util::test_log::capture();
    let engine = api::fake::engine(|_, _| (200, r#"{"cancelled":[]}"#.into())).await;
    let dir = tempfile::tempdir().unwrap();
    let (mut rt, sent) = runtime(&engine.url, dir.path());
    let script = catalog_script(&mut rt);
    let beside = |name: &str| PathBuf::from(format!("{}.{name}", script.display()));
    let asked = || std::fs::read_to_string(beside("asked")).unwrap_or_default();
    let heartbeats = || engine.bodies("POST /api/hosts/host_1/heartbeat");
    let ready = |id: &str| AgentAvailability { id: id.into(), installed: true, logged_in: Some(true), ..Default::default() };
    // At launch Claude's list could not be read. ChatGPT's was, and Gemini is signed out: neither is asked about.
    let at_launch = || vec![ready("claude"), AgentAvailability { models: Some(vec!["gpt-5.5".into()]), ..ready("codex") }, AgentAvailability { logged_in: Some(false), ..ready("gemini") }];
    *rt.agents.write().await = at_launch();

    // It still can't be read: Claude is left without a list, and neither the engine nor the window is told anything.
    assert!(rt.load_missing_catalogs().await);
    assert_eq!(asked(), "claude\n", "the model list was not asked for again");
    assert!(heartbeats().is_empty() && sent.lock().unwrap().is_empty());

    // Now it can. Claude has its models, so the picker has one to offer.
    std::fs::write(beside("claude.json"), r#"{"models":["opus","sonnet"],"model":"opus","modelLabels":{"opus":"Opus"},"modelOptions":{"opus":{"efforts":[]}}}"#).unwrap();
    assert!(!rt.load_missing_catalogs().await);
    let claude = rt.agents.read().await[0].clone();
    assert_eq!((claude.models, claude.model.as_deref()), (Some(vec!["opus".to_string(), "sonnet".to_string()]), Some("opus")));
    assert_eq!((claude.model_labels.get("opus").map(String::as_str), claude.model_options.contains_key("opus")), (Some("Opus"), true));
    // The engine is sent the list at once, and the window is told.
    assert_eq!(heartbeats()[0]["agents"][0]["models"], json!(["opus", "sonnet"]));
    let (event, status) = sent.lock().unwrap().last().cloned().unwrap();
    assert_eq!((event.as_str(), &status["agents"][0]["models"]), ("host://status", &json!(["opus", "sonnet"])));
    let (level, _) = crate::util::test_log::find(&["model list read on a later try", "claude (signed in, 2 models)"]).expect("no log line for the list");
    assert_eq!(level, log::Level::Info);
    // With none missing, nobody is asked.
    assert!(!rt.load_missing_catalogs().await);
    assert_eq!((asked().as_str(), heartbeats().len()), ("claude\nclaude\n", 1));

    // A refresh that finishes while a list is being asked for has the newer answer, and keeps it.
    *rt.agents.write().await = at_launch();
    std::fs::write(beside("hold"), "").unwrap();
    let asking = tokio::spawn({
        let rt = rt.clone();
        async move { rt.load_missing_catalogs().await }
    });
    until("the list to be asked for", || asked().lines().count() == 3).await;
    rt.agents.write().await[0].models = Some(vec!["haiku".into()]);
    std::fs::remove_file(beside("hold")).unwrap();
    assert!(!asking.await.unwrap());
    assert_eq!(rt.agents.read().await[0].models, Some(vec!["haiku".to_string()]));
    assert_eq!(heartbeats().len(), 1, "a list nobody took was sent to the engine");

    // A host that has stopped tells nobody: its engine may be gone, and the window shows the host after it.
    *rt.agents.write().await = at_launch();
    let told = sent.lock().unwrap().len();
    rt.cancel.cancel();
    assert!(!rt.load_missing_catalogs().await);
    assert_eq!((heartbeats().len(), sent.lock().unwrap().len()), (1, told));
}

#[cfg(unix)]
#[tokio::test]
async fn keeps_asking_for_a_missing_model_list_until_it_is_read_or_the_host_stops() {
    const SOON: [Duration; 3] = [Duration::from_millis(20); 3];
    const NEVER: [Duration; 1] = [Duration::from_secs(3600)];
    let engine = api::fake::engine(|_, _| (200, r#"{"cancelled":[]}"#.into())).await;
    let dir = tempfile::tempdir().unwrap();
    let (mut rt, _) = runtime(&engine.url, dir.path());
    let script = catalog_script(&mut rt);
    let beside = |name: &str| PathBuf::from(format!("{}.{name}", script.display()));
    let tries = || std::fs::read_to_string(beside("asked")).unwrap_or_default().lines().count();
    let without_a_list = || vec![AgentAvailability { id: "claude".into(), installed: true, logged_in: Some(true), ..Default::default() }];
    let run = |waits: &'static [Duration]| tokio::time::timeout(Duration::from_secs(30), rt.clone().catalog_loop(waits));
    *rt.agents.write().await = without_a_list();

    // The list can't be read: it is asked for after each wait, and then no more.
    run(&SOON).await.expect("the loop did not end");
    assert_eq!(tries(), 3, "the model list was not asked for again");
    assert!(rt.agents.read().await[0].models.is_none());

    // Once it is read nothing is left to ask for, and the loop ends there.
    std::fs::write(beside("claude.json"), r#"{"models":["opus"],"modelLabels":{},"modelOptions":{}}"#).unwrap();
    run(&SOON).await.expect("the loop did not end");
    assert_eq!((tries(), rt.agents.read().await[0].models.clone()), (4, Some(vec!["opus".to_string()])));
    assert_eq!(engine.bodies("POST /api/hosts/host_1/heartbeat").len(), 1);
    // One that starts with nothing missing asks nobody.
    run(&SOON).await.expect("the loop did not end");
    assert_eq!(tries(), 4);

    // A host that stops is not kept waiting for the next try.
    *rt.agents.write().await = without_a_list();
    rt.cancel.cancel();
    run(&NEVER).await.expect("the loop outlived the host");
    assert_eq!(tries(), 4);
}

#[cfg(unix)]
#[tokio::test]
async fn resolves_timed_out_startup_sign_in_status_during_catalog_retries() {
    let engine = api::fake::engine(|_, _| (200, r#"{"cancelled":[]}"#.into())).await;
    let dir = tempfile::tempdir().unwrap();
    let (mut rt, sent) = runtime(&engine.url, dir.path());
    let script = catalog_script(&mut rt);
    let beside = |name: &str| PathBuf::from(format!("{}.{name}", script.display()));
    let heartbeats = || engine.bodies("POST /api/hosts/host_1/heartbeat");

    // Startup probe timed out: sign-in status is unknown (`logged_in: None`), not signed out.
    let unknown = || vec![AgentAvailability { id: "gemini".into(), installed: true, logged_in: None, ..Default::default() }];
    *rt.agents.write().await = unknown();

    // 1. Transient failure leaves status unknown and keeps retrying.
    std::fs::write(beside("gemini.err"), "[models] gemini: timed_out\n").unwrap();
    assert!(rt.load_missing_catalogs().await);
    assert_eq!(rt.agents.read().await[0].logged_in, None);
    assert!(heartbeats().is_empty());

    // 2. Successful catalog load confirms subscription sign-in, copies plan, and stops retrying.
    std::fs::remove_file(beside("gemini.err")).unwrap();
    std::fs::write(
        beside("gemini.json"),
        r#"{"models":["test-model-a"],"model":"test-model-a","plan":"Test Plan","modelLabels":{"test-model-a":"Test Model A"},"modelOptions":{}}"#,
    )
    .unwrap();
    assert!(!rt.load_missing_catalogs().await);
    let recovered = rt.agents.read().await[0].clone();
    assert_eq!(recovered.logged_in, Some(true));
    assert_eq!(recovered.auth.as_deref(), Some("subscription"));
    assert_eq!(recovered.plan.as_deref(), Some("Test Plan"));
    assert_eq!(recovered.models, Some(vec!["test-model-a".to_string()]));
    assert_eq!(heartbeats().len(), 1);
    assert!(!sent.lock().unwrap().is_empty());

    // 3. Genuine auth_required error settles an unknown status to signed out and stops retrying.
    *rt.agents.write().await = unknown();
    std::fs::remove_file(beside("gemini.json")).unwrap();
    std::fs::write(beside("gemini.err"), "[models] gemini: auth_required\n").unwrap();
    assert!(!rt.load_missing_catalogs().await);
    let signed_out = rt.agents.read().await[0].clone();
    assert_eq!(signed_out.logged_in, Some(false));
    assert_eq!(signed_out.auth, None);
    assert_eq!(heartbeats().len(), 2);
}

#[cfg(unix)]
#[tokio::test]
async fn gemini_session_rejection_overrides_an_apparently_successful_model_probe() {
    let engine = api::fake::engine(|_, _| (200, r#"{"cancelled":[]}"#.into())).await;
    let dir = tempfile::tempdir().unwrap();
    let (mut rt, _) = runtime(&engine.url, dir.path());
    let script = catalog_script(&mut rt);
    std::fs::write(format!("{}.gemini.err", script.display()), "[models] gemini: auth_required\n").unwrap();
    *rt.agents.write().await = vec![AgentAvailability {
        id: "gemini".into(), installed: true, logged_in: Some(true), auth: Some("subscription".into()), ..Default::default()
    }];
    assert!(!rt.load_missing_catalogs().await);
    let agents = rt.agents.read().await;
    assert_eq!((agents[0].logged_in, &agents[0].auth), (Some(false), &None));
}

#[cfg(unix)]
#[tokio::test]
async fn gemini_keeps_a_cached_login_offline_but_does_not_confirm_a_new_attempt_with_it() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let (mut rt, _) = runtime("http://127.0.0.1:1", dir.path());
    Arc::get_mut(&mut rt).unwrap().mcp = McpLauncher {
        program: "/bin/sh".into(), prefix_args: vec!["-c".into(), "exit 1".into()],
    };
    let cli = dir.path().join("agy");
    std::fs::write(&cli, "#!/bin/sh\necho 'network is unreachable' >&2\nexit 1\n").unwrap();
    std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o700)).unwrap();
    let env = HashMap::from([("PATH".into(), dir.path().to_string_lossy().into_owned())]);
    *rt.agents.write().await = vec![AgentAvailability {
        id: "gemini".into(), installed: true, logged_in: Some(true), auth: Some("subscription".into()), ..Default::default()
    }];
    rt.detect_agents_then(&env, None, |fresh| {
        let google = fresh.iter().find(|a| a.id == "gemini").unwrap();
        assert!(google.installed);
        assert_eq!((google.logged_in, &google.auth), (None, &None));
    }).await;
    let agents = rt.agents.read().await;
    let google = agents.iter().find(|a| a.id == "gemini").unwrap();
    assert_eq!((google.logged_in, google.auth.as_deref()), (Some(true), Some("subscription")));
}

/// What a launch finds: Claude Code and Codex in `dir`, signed in with their plans, and the engine as a script
/// whose `model-catalog` gives each its list in `<script>.<assistant>.json`. A list waits while `<script>.hold` is
/// there, and then for the seconds in `<script>.delay`; each one given is noted in `<script>.asked`. Anything else
/// the engine is asked (the plans' limits) it can't answer. Gives the environment to look in and the script.
#[cfg(unix)]
fn launch_clis(rt: &mut Arc<HostRuntime>, dir: &Path) -> (HashMap<String, String>, PathBuf) {
    use std::os::unix::fs::PermissionsExt;
    let put = |name: &str, text: &str| std::fs::write(dir.join(name), text).unwrap();
    for id in ["claude", "codex"] {
        put(id, "#!/bin/sh\nif [ \"$1\" = --version ]; then echo 1.2.3; else /bin/cat \"$0.status\"; fi\n");
        std::fs::set_permissions(dir.join(id), std::fs::Permissions::from_mode(0o700)).unwrap();
        // The newest published version is the one installed, so no registry is asked.
        update::remember_latest(id, Some("1.2.3"));
    }
    put("claude.status", r#"{"loggedIn":true,"authMethod":"claude.ai"}"#);
    put("codex.status", "Logged in using ChatGPT");
    let script = dir.join("engine.sh");
    put("engine.sh", "[ \"$1\" = model-catalog ] || exit 1\nwhile [ -e \"$0.hold\" ]; do /bin/sleep 0.02; done\n\
        [ -e \"$0.delay\" ] && /bin/sleep \"$(/bin/cat \"$0.delay\")\"\necho \"$2\" >> \"$0.asked\"\nexec /bin/cat \"$0.$2.json\"\n");
    for id in ["claude", "codex"] {
        put(&format!("engine.sh.{id}.json"), r#"{"models":["example"],"model":"example","modelLabels":{"example":"Example"},"modelOptions":{"example":{"efforts":[],"speeds":[]}}}"#);
    }
    let rt = Arc::get_mut(rt).unwrap();
    rt.mcp = McpLauncher { program: "/bin/sh".into(), prefix_args: vec![script.to_string_lossy().into_owned()] };
    *rt.host_id.lock().unwrap() = None;
    (HashMap::from([("PATH".to_string(), dir.to_string_lossy().into_owned())]), script)
}

#[cfg(unix)]
#[tokio::test]
async fn interrupted_claude_status_keeps_a_confirmed_subscription_until_a_real_sign_out() {
    let dir = tempfile::tempdir().unwrap();
    let (mut rt, _) = runtime("http://127.0.0.1:1", dir.path());
    let (env, _) = launch_clis(&mut rt, dir.path());
    rt.detect_agents(&env).await;
    let before = rt.agents.read().await[0].clone();
    assert_eq!((before.logged_in, before.auth.as_deref()), (Some(true), Some("subscription")));

    // The CLI was interrupted before it could report its status. It can still list model aliases.
    let cli = dir.path().join("claude");
    let original = std::fs::read_to_string(&cli).unwrap();
    std::fs::write(&cli, "#!/bin/sh\nif [ \"$1\" = --version ]; then echo 1.2.3; else kill -TERM $$; fi\n").unwrap();
    rt.detect_agents_then(&env, None, |fresh| {
        assert_ne!(fresh[0].logged_in, Some(true), "an interrupted check cannot confirm a new login");
    }).await;
    assert_eq!(rt.agents.read().await[0], before);

    // A stray key must not silently change billing while the subscription check is interrupted.
    let mut keyed = env.clone();
    keyed.insert("ANTHROPIC_API_KEY".into(), "test".into());
    rt.detect_agents(&keyed).await;
    assert_eq!(rt.agents.read().await[0], before);

    // At first launch there is no confirmed login. A model list alone must not create one.
    rt.agents.write().await.clear();
    rt.detect_agents(&env).await;
    assert_eq!(rt.agents.read().await[0].logged_in, Some(false));

    rt.detect_agents(&keyed).await;
    assert_eq!(rt.agents.read().await[0].auth.as_deref(), Some("api_key"));

    *rt.agents.write().await = vec![before];
    std::fs::write(cli, original).unwrap();
    std::fs::write(dir.path().join("claude.status"), r#"{"loggedIn":false,"authMethod":"none"}"#).unwrap();
    rt.detect_agents(&env).await;
    assert_eq!(rt.agents.read().await[0].logged_in, Some(false));
}

/// A Gemini run holds agy's gate until its session opens. One stuck there kept the sign-in and the models of Claude and
/// Codex from being checked too.
#[cfg(unix)]
#[tokio::test]
async fn checks_the_other_assistants_while_a_gemini_run_is_stuck_on_its_start() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let (mut rt, _) = runtime("http://127.0.0.1:1", dir.path());
    let (env, _) = launch_clis(&mut rt, dir.path());
    let agy = dir.path().join("agy");
    std::fs::write(&agy, "#!/bin/sh\nif [ \"$1\" = --version ]; then echo 1.2.3; else echo example; fi\n").unwrap();
    std::fs::set_permissions(&agy, std::fs::Permissions::from_mode(0o700)).unwrap();
    std::fs::copy(dir.path().join("engine.sh.codex.json"), dir.path().join("engine.sh.gemini.json")).unwrap();
    // What the picker needs of each, without the model servers the machine running the test may have.
    let known = |agents: &[AgentAvailability]| agents.iter().filter(|a| ["claude", "codex", "gemini"].contains(&a.id.as_str()))
        .map(|a| (a.id.clone(), a.logged_in, a.models.clone())).collect::<Vec<_>>();
    rt.detect_agents(&env).await;
    let before = known(&rt.agents.read().await);
    assert!(before.len() == 3 && before.iter().all(|(_, signed_in, models)| *signed_in == Some(true) && models.is_some()), "{before:?}");

    // Codex signs out meanwhile, and the check says so. Gemini couldn't be asked: what was known of it stands.
    std::fs::write(dir.path().join("codex.status"), "Not logged in").unwrap();
    let stuck = runner_gemini::gemini_auth_gate().lock_owned().await;
    let check = runner_gemini::SHORT_CHECK_WAIT.scope(Duration::from_millis(300), rt.detect_agents(&env));
    let error = tokio::time::timeout(Duration::from_secs(10), check).await
        .expect("the check of Claude and Codex waits for as long as a Gemini run can't start");
    drop(stuck);
    let mut expected = before;
    expected[1].1 = Some(false);
    expected[1].2 = None;
    assert_eq!(known(&rt.agents.read().await), expected);
    assert_eq!(error.as_deref(), Some("Couldn't refresh models for Gemini. Try again."));

    // Nor does a key in the environment change how Gemini is paid for, though the stuck run ends in time for its models.
    let mut keyed = env.clone();
    keyed.insert("GEMINI_API_KEY".into(), "test".into());
    for auth in ["subscription", "api_key"] {
        rt.agents.write().await[2].auth = Some(auth.into());
        let stuck = runner_gemini::gemini_auth_gate().lock_owned().await;
        let (told, answered) = tokio::sync::oneshot::channel();
        let ends = async {
            let _ = answered.await;
            drop(stuck);
        };
        tokio::join!(runner_gemini::SHORT_CHECK_WAIT.scope(Duration::from_millis(300), rt.detect_agents_then(&keyed, Some(told), |_| {})), ends);
        assert_eq!(rt.agents.read().await[2].auth.as_deref(), Some(auth));
    }
}

/// A claim that offers both of `launch_clis`' assistants (and whatever model server the machine running the test has).
fn offers_both(claim: &Value) -> bool {
    let offered = claim["agents"].as_array().cloned().unwrap_or_default();
    offered.contains(&json!("claude")) && offered.contains(&json!("codex"))
}

/// An engine for a launch: it registers the host as host_2 and has no task for it. `on_register` runs before it
/// answers the registration.
async fn launch_engine(on_register: impl Fn() + Send + Sync + 'static) -> api::fake::Engine {
    api::fake::engine(move |route, _| match route {
        "POST /api/hosts/register" => {
            on_register();
            (200, r#"{"host":{"id":"host_2","name":"test (desktop)"}}"#.into())
        }
        r if r.contains("/claim?") => (200, r#"{"task":null}"#.into()),
        _ => (200, r#"{"cancelled":[]}"#.into()),
    }).await
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn registers_before_the_model_lists_are_read_and_takes_work_once_they_are() {
    let engine = launch_engine(|| {}).await;
    let dir = tempfile::tempdir().unwrap();
    let (mut rt, sent) = runtime(&engine.url, dir.path());
    let (env, script) = launch_clis(&mut rt, dir.path());
    let beside = |name: &str| PathBuf::from(format!("{}.{name}", script.display()));
    std::fs::write(beside("hold"), "").unwrap();
    let running = tokio::spawn(rt.clone().run_with(env));

    // The CLIs have answered and their lists are still being read: the host is registered, and offers nothing yet.
    until("the host to register", || rt.host_id.lock().unwrap().as_deref() == Some("host_2")).await;
    assert_eq!(engine.bodies("POST /api/hosts/register")[0]["agents"], json!([]));
    let status = rt.full_status().await;
    assert!(status.connected && status.agents.is_empty(), "{status:?}");
    // Nothing is claimed for an assistant whose models can't be checked, and the engine isn't sent a list without them.
    tokio::time::sleep(Duration::from_millis(300)).await;
    let claims = || engine.seen.lock().unwrap().iter().filter(|(r, _)| r.contains("/claim?")).count();
    let heartbeats = || engine.bodies("POST /api/hosts/host_2/heartbeat");
    assert_eq!((claims(), heartbeats().len()), (0, 0));
    assert!(sent.lock().unwrap().iter().all(|(_, s)| s["agents"] == json!([])), "the window was shown assistants without their models");

    // The lists come in: one heartbeat takes them to the engine, the window is told, and work is taken.
    std::fs::remove_file(beside("hold")).unwrap();
    until("the model lists to reach the engine", || !heartbeats().is_empty()).await;
    let beat = &heartbeats()[0]["agents"];
    assert_eq!((&beat[0]["id"], &beat[0]["models"], &beat[1]["id"], &beat[1]["models"]), (&json!("claude"), &json!(["example"]), &json!("codex"), &json!(["example"])));
    until("a claim for both assistants", || engine.bodies("POST /api/hosts/host_2/claim?wait=25").iter().any(offers_both)).await;
    let (event, status) = sent.lock().unwrap().iter().rev().find(|(_, s)| s["agents"] != json!([])).cloned().unwrap();
    assert_eq!((event.as_str(), &status["agents"][1]["models"]), ("host://status", &json!(["example"])));
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(heartbeats().len(), 1, "the model lists were sent more than once");
    rt.cancel.cancel();
    tokio::time::timeout(Duration::from_secs(10), running).await.expect("the host did not stop").unwrap();
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn model_lists_read_while_the_registration_is_on_its_way_follow_it_once() {
    let dir = tempfile::tempdir().unwrap();
    let script = dir.path().join("engine.sh");
    let (hold, asked) = (PathBuf::from(format!("{}.hold", script.display())), PathBuf::from(format!("{}.asked", script.display())));
    // The engine lets the lists be read while it registers the host, and answers only once both are in.
    let engine = launch_engine(move || {
        let _ = std::fs::remove_file(&hold);
        let deadline = std::time::Instant::now() + Duration::from_secs(20);
        while std::fs::read_to_string(&asked).unwrap_or_default().lines().count() < 2 && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        std::thread::sleep(Duration::from_millis(300));
    }).await;
    let (mut rt, _) = runtime(&engine.url, dir.path());
    let (env, _) = launch_clis(&mut rt, dir.path());
    std::fs::write(format!("{}.hold", script.display()), "").unwrap();
    let running = tokio::spawn(rt.clone().run_with(env));
    let heartbeats = || engine.bodies("POST /api/hosts/host_2/heartbeat");
    until("the model lists to reach the engine", || !heartbeats().is_empty()).await;
    assert_eq!(engine.bodies("POST /api/hosts/register")[0]["agents"], json!([]));
    assert_eq!(heartbeats()[0]["agents"][0]["models"], json!(["example"]));
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(heartbeats().len(), 1);
    rt.cancel.cancel();
    tokio::time::timeout(Duration::from_secs(10), running).await.expect("the host did not stop").unwrap();
}

/// How long a launch takes to register and to take work with model lists that take 1.5 s to read, the way the host
/// launched before (every list read, then the registration) and as it does now. `cargo test launch_timings --
/// --ignored --nocapture` prints them.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn launch_timings() {
    const RUNS: usize = 5;
    let mut before = Vec::new();
    let mut now = Vec::new();
    for _ in 0..RUNS {
        // Before: detect everything, then register.
        let engine = launch_engine(|| {}).await;
        let dir = tempfile::tempdir().unwrap();
        let (mut rt, _) = runtime(&engine.url, dir.path());
        let (env, script) = launch_clis(&mut rt, dir.path());
        std::fs::write(format!("{}.delay", script.display()), "1.5").unwrap();
        let started = std::time::Instant::now();
        let _ = rt.detect_agents(&env).await;
        rt.register().await.unwrap();
        before.push(started.elapsed());

        // Now: register once the CLIs have answered; the lists follow.
        let engine = launch_engine(|| {}).await;
        let dir = tempfile::tempdir().unwrap();
        let (mut rt, _) = runtime(&engine.url, dir.path());
        let (env, script) = launch_clis(&mut rt, dir.path());
        std::fs::write(format!("{}.delay", script.display()), "1.5").unwrap();
        let started = std::time::Instant::now();
        let running = tokio::spawn(rt.clone().run_with(env));
        until("the host to register", || rt.host_id.lock().unwrap().is_some()).await;
        let registered = started.elapsed();
        until("a claim for both assistants", || engine.bodies("POST /api/hosts/host_2/claim?wait=25").iter().any(offers_both)).await;
        now.push((registered, started.elapsed()));
        rt.cancel.cancel();
        let _ = tokio::time::timeout(Duration::from_secs(10), running).await;
    }
    let ms = |d: &Duration| d.as_millis();
    println!("before: registered (and could claim) after {:?} ms", before.iter().map(ms).collect::<Vec<_>>());
    println!("now:    registered after {:?} ms", now.iter().map(|(r, _)| ms(r)).collect::<Vec<_>>());
    println!("now:    first claim with both assistants after {:?} ms", now.iter().map(|(_, c)| ms(c)).collect::<Vec<_>>());
}

fn codex_quota(remaining: f64, fetched_at: &str) -> SubscriptionQuota {
    SubscriptionQuota {
        plan: Some("Plus".into()),
        buckets: vec![QuotaBucket { id: "5h".into(), label: "5 hours".into(), window: None, remaining_percent: remaining, resets_at: None }],
        unlimited: None,
        fetched_at: fetched_at.into(),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_same_limits_read_again_tell_nobody_and_changes_reach_the_engine_at_most_every_few_seconds() {
    const EVERY: Duration = Duration::from_millis(1500);
    let times = Arc::new(StdMutex::new(Vec::<std::time::Instant>::new()));
    let record = times.clone();
    let engine = api::fake::engine(move |route, _| {
        if route == "POST /api/hosts/host_1/heartbeat" {
            record.lock().unwrap().push(std::time::Instant::now());
        }
        (200, r#"{"cancelled":[]}"#.into())
    }).await;
    let dir = tempfile::tempdir().unwrap();
    let (rt, sent) = runtime(&engine.url, dir.path());
    *rt.agents.write().await = vec![AgentAvailability {
        id: "codex".into(), installed: true, logged_in: Some(true), auth: Some("subscription".into()), plan: Some("Plus".into()),
        quota: Some(codex_quota(80.0, "2026-11-29T10:00:00.000Z")), ..Default::default()
    }];
    let heartbeats = || engine.bodies("POST /api/hosts/host_1/heartbeat");

    // The same limits, read a moment later: kept, with the time they were read, and nobody is told.
    rt.take_live_quota("codex", codex_quota(80.0, "2026-11-29T10:00:05.000Z"), EVERY).await;
    assert_eq!(rt.agents.read().await[0].quota.as_ref().unwrap().fetched_at, "2026-11-29T10:00:05.000Z");
    assert_eq!((heartbeats().len(), sent.lock().unwrap().len()), (0, 0));

    // A change goes to the engine and the window at once.
    rt.take_live_quota("codex", codex_quota(70.0, "2026-11-29T10:00:10.000Z"), EVERY).await;
    assert_eq!(heartbeats().len(), 1);
    assert_eq!(heartbeats()[0]["agents"][0]["quota"]["buckets"][0]["remainingPercent"], json!(70.0));
    assert_eq!(sent.lock().unwrap().last().unwrap().0, "host://status");

    // Two more soon after: one word, once the few seconds are up, with the latest.
    let later = tokio::spawn({
        let rt = rt.clone();
        async move { rt.take_live_quota("codex", codex_quota(60.0, "2026-11-29T10:00:11.000Z"), EVERY).await }
    });
    // The list can be locked just as it is looked at, while the change is written: not kept yet.
    until("the second change to be kept", || {
        rt.agents.try_read().is_ok_and(|agents| agents[0].quota.as_ref().unwrap().buckets[0].remaining_percent == 60.0)
    }).await;
    rt.take_live_quota("codex", codex_quota(50.0, "2026-11-29T10:00:12.000Z"), EVERY).await;
    assert_eq!(heartbeats().len(), 1, "a change reached the engine less than the few seconds after the last");
    later.await.unwrap();
    assert_eq!(heartbeats().len(), 2);
    assert_eq!(heartbeats()[1]["agents"][0]["quota"]["buckets"][0]["remainingPercent"], json!(50.0));
    let times = times.lock().unwrap();
    assert!(times[1].duration_since(times[0]) >= Duration::from_secs(1), "{:?}", times[1].duration_since(times[0]));
}

#[test]
fn expired_quota_buckets_ignore_epoch_zero_and_future_resets() {
    let now = 1_796_160_000; // 2026-12-01T21:20:00Z
    let mk = |resets_at: Option<&str>| SubscriptionQuota {
        plan: None,
        buckets: vec![QuotaBucket {
            id: "g-5h".into(),
            label: "Gemini · 5h".into(),
            window: Some("5h".into()),
            remaining_percent: 51.0,
            resets_at: resets_at.map(String::from),
        }],
        unlimited: None,
        fetched_at: "2026-12-01T21:19:00Z".into(),
    };
    assert!(!agents::quota_has_expired_bucket(&mk(None), now));
    assert!(!agents::quota_has_expired_bucket(&mk(Some("1970-01-01T00:00:00Z")), now));
    assert!(!agents::quota_has_expired_bucket(&mk(Some("2026-12-01T22:00:00Z")), now));
    assert!(agents::quota_has_expired_bucket(&mk(Some("2026-12-01T21:19:59Z")), now));
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn refresh_quota_publishes_fast_providers_before_slow_ones_and_retries_failures() {
    use std::os::unix::fs::PermissionsExt;
    let engine = api::fake::engine(|_, _| (200, r#"{"cancelled":[]}"#.into())).await;
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().join("home").join(".local").join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    for cli in ["claude", "agy"] {
        let p = bin.join(cli);
        std::fs::write(&p, "#!/bin/sh\nexit 0\n").unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let log_file = dir.path().join("probes.log");
    let claude_gate = dir.path().join("release_claude");
    let claude_ok = dir.path().join("claude_ok");
    let script = format!(
        r#"printf '%s\n' "$1" >> '{log}'
if [ "$1" = "gemini" ]; then
  printf '{{"fetchedAt":"2026-12-01T21:20:00.000Z","buckets":[{{"id":"gemini-5h","label":"Gemini · 5h","window":"5h","remainingPercent":99,"resetsAt":"2099-01-01T00:00:00.000Z"}}]}}'
  exit 0
fi
if [ "$1" = "claude" ]; then
  while [ ! -f '{gate}' ]; do sleep 0.02; done
  if [ -f '{ok}' ]; then
    printf '{{"fetchedAt":"2026-12-01T21:20:00.000Z","buckets":[{{"id":"five_hour","label":"5-hour","window":"5h","remainingPercent":80,"resetsAt":"2099-01-01T00:00:00.000Z"}}]}}'
    exit 0
  fi
  echo "[quota] claude: probe timed out" >&2
  printf 'null'
  exit 0
fi
"#,
        log = log_file.display(),
        gate = claude_gate.display(),
        ok = claude_ok.display(),
    );
    let (mut rt, _) = runtime(&engine.url, dir.path());
    Arc::get_mut(&mut rt).unwrap().mcp = McpLauncher { program: "/bin/sh".into(), prefix_args: vec!["-c".into(), script] };
    *rt.agents.write().await = vec![
        AgentAvailability { id: "claude".into(), installed: true, logged_in: Some(true), auth: Some("subscription".into()), ..Default::default() },
        AgentAvailability { id: "gemini".into(), installed: true, logged_in: Some(true), auth: Some("subscription".into()), ..Default::default() },
    ];

    let first = tokio::spawn({
        let rt = rt.clone();
        async move { rt.refresh_quota(false, None).await }
    });
    // Gemini publishes via heartbeat while Claude is still blocked on its gate.
    until("gemini quota published before claude finishes", || {
        engine.bodies("POST /api/hosts/host_1/heartbeat").iter().any(|b| {
            b["agents"].as_array().is_some_and(|a| {
                a.iter().any(|x| x["id"] == "gemini" && x["quota"]["buckets"][0]["remainingPercent"] == json!(99.0))
            })
        })
    })
    .await;
    // Release Claude to fail cleanly with stderr diagnostic (null stdout).
    std::fs::write(&claude_gate, "go").unwrap();
    first.await.unwrap();
    assert!(rt.agents.read().await.iter().find(|a| a.id == "claude").unwrap().quota.is_none());

    // A non-forced refresh retries ONLY failed Claude; fresh Gemini is skipped.
    std::fs::write(&log_file, "").unwrap();
    std::fs::write(&claude_ok, "ok").unwrap();
    rt.refresh_quota(false, None).await;
    let second_probes = std::fs::read_to_string(&log_file).unwrap();
    assert_eq!(second_probes.lines().collect::<Vec<_>>(), vec!["claude"]);
    assert_eq!(
        rt.agents.read().await.iter().find(|a| a.id == "claude").unwrap().quota.as_ref().unwrap().buckets[0].remaining_percent,
        80.0
    );

    // An elapsed resets_at forces a non-forced refresh for that provider even within the 60 s TTL.
    {
        let mut agents = rt.agents.write().await;
        agents.iter_mut().find(|a| a.id == "gemini").unwrap().quota.as_mut().unwrap().buckets[0].resets_at =
            Some("2020-01-01T00:00:00.000Z".into());
    }
    std::fs::write(&log_file, "").unwrap();
    rt.refresh_quota(false, None).await;
    let third_probes = std::fs::read_to_string(&log_file).unwrap();
    assert_eq!(third_probes.lines().collect::<Vec<_>>(), vec!["gemini"]);

    // A Gemini run stuck on its start keeps agy's gate. The refresh ends without Gemini's limits.
    let _stuck = runner_gemini::gemini_auth_gate().lock_owned().await;
    std::fs::write(&log_file, "").unwrap();
    let limits = runner_gemini::SHORT_CHECK_WAIT.scope(Duration::from_millis(300), rt.refresh_quota(true, None));
    tokio::time::timeout(Duration::from_secs(10), limits).await
        .expect("the limits wait for as long as a Gemini run can't start");
    assert_eq!(std::fs::read_to_string(&log_file).unwrap(), "claude\n");
}

#[test]
fn reads_what_to_do_with_a_run_off_its_result() {
    let ten = Some(Duration::from_secs(600));
    let read = |result: &RunResult| outcome(result, false, None, ten);
    let said = RunResult { summary: "Cut two pauses.".into(), ..Default::default() };

    // Finished: its summary, or a plain "Done." when it said nothing.
    assert_eq!(read(&RunResult { ok: true, ..said.clone() }), Outcome::Done { summary: "Cut two pauses.".into() });
    assert_eq!(read(&RunResult { ok: true, ..Default::default() }), Outcome::Done { summary: "Done.".into() });

    // Cancelled wins over everything, whether the runner saw it or only the host did.
    assert_eq!(read(&RunResult { aborted: true, ok: true, question: Some("Keep?".into()), ..said.clone() }), Outcome::Cancelled { summary: Some("Cut two pauses.".into()) });
    assert_eq!(outcome(&RunResult { ok: true, ..Default::default() }, true, None, ten), Outcome::Cancelled { summary: None });

    // A question the result carries pauses the task. Even a run that failed after asking pauses: the editor's answer
    // starts the next attempt.
    assert_eq!(read(&RunResult { ok: true, question: Some("Keep the cold open?".into()), ..Default::default() }), Outcome::Question("Keep the cold open?".into()));
    assert_eq!(read(&RunResult { error: Some("exited 1".into()), question: Some("Which take?".into()), ..Default::default() }), Outcome::Question("Which take?".into()));

    // Failed on its own: the runner's reason, and nothing to resume.
    assert_eq!(read(&RunResult { error: Some("claude exited with code 1".into()), ..said.clone() }), Outcome::Failed { error: "claude exited with code 1".into(), summary: Some("Cut two pauses.".into()), stopped: false });
    assert_eq!(read(&RunResult::default()), Outcome::Failed { error: "agent failed".into(), summary: None, stopped: false });

    // Stopped by the host: the reason names the limit, and the editor can resume.
    let stalled = RunResult { timed_out: true, stalled: true, error: Some("stalled".into()), ..Default::default() };
    assert_eq!(read(&stalled), Outcome::Failed { error: "stalled: the agent wrote nothing for 10 minutes".into(), summary: None, stopped: true });
    let capped = RunResult { timed_out: true, error: Some("timed out".into()), ..Default::default() };
    assert_eq!(outcome(&capped, false, Some(Duration::from_secs(45 * 60)), ten), Outcome::Failed { error: "timed out after 45 minutes, the limit for one agent run".into(), summary: None, stopped: true });
    // A timeout with no cap set here keeps the runner's own word for it.
    assert_eq!(read(&capped), Outcome::Failed { error: "timed out".into(), summary: None, stopped: true });
}

#[test]
fn describes_the_assistants_it_found_on_one_line() {
    let found = [
        AgentAvailability { id: "claude".into(), installed: true, logged_in: Some(true), auth: Some("subscription".into()), version: Some("2.1.316".into()), models: Some(vec!["opus".into(), "sonnet".into()]), ..Default::default() },
        AgentAvailability { id: "codex".into(), installed: true, logged_in: Some(false), ..Default::default() },
        AgentAvailability { id: "gemini".into(), installed: false, ..Default::default() },
    ];
    assert_eq!(describe_agents(&found), "claude 2.1.316 (signed in, subscription, 2 models); codex (signed out, no model list); gemini not installed");
}

/// Claude Code was updated under a run with Ollama, LM Studio or OpenRouter, which is filed under the provider's name.
#[test]
fn a_run_with_another_provider_has_claude_code_running() {
    for provider in types::EXTRA_PROVIDERS {
        assert!(runs_on(provider, "claude"), "{provider}");
        assert!(!runs_on(provider, "codex") && !runs_on(provider, "gemini"), "{provider}");
    }
    for cli in types::CLI_AGENTS {
        assert!(runs_on(cli, cli), "{cli}");
    }
    assert!(!runs_on("codex", "claude") && !runs_on("gemini", "claude") && !runs_on("claude", "codex") && !runs_on("claude", "ollama"));
}

#[test]
fn zero_minutes_turns_a_limit_off() {
    let limits = |timeout, stall| run_limits(&AppConfig { timeout_minutes: timeout, stall_minutes: stall, ..Default::default() });
    let minutes = |m: u64| Some(Duration::from_secs(m * 60));
    // Unset: no cap on a working agent, and the default stall window.
    assert_eq!(limits(None, None), (None, minutes(DEFAULT_STALL_MINUTES)));
    assert_eq!(limits(Some(45), Some(3)), (minutes(45), minutes(3)));
    // The standalone host reads 0 as "off". Here it used to mean one minute.
    assert_eq!(limits(Some(0), Some(0)), (None, None));
    // A number too large to count in seconds is a limit that never comes, not a crash.
    assert_eq!(limits(Some(u64::MAX), None).0, Some(Duration::from_secs(u64::MAX)));
}

#[test]
fn stop_reasons_name_the_limit() {
    assert_eq!(timed_out_reason(Duration::from_secs(45 * 60)), "timed out after 45 minutes, the limit for one agent run");
    assert_eq!(timed_out_reason(Duration::from_secs(30)), "timed out after 1 minute, the limit for one agent run");
    assert_eq!(stalled_reason(Duration::from_secs(DEFAULT_STALL_MINUTES * 60)), "stalled: the agent wrote nothing for 10 minutes");
}

#[tokio::test]
async fn missed_cancellation_stops_only_the_cancelled_cli_on_heartbeat() {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api = Api::new(&format!("http://{}", listener.local_addr().unwrap()), "sct_test");
    let engine = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut headers = BufReader::new(&mut stream).lines();
        let mut authenticated = false;
        while let Some(line) = headers.next_line().await.unwrap() {
            if line.is_empty() { break; }
            if let Some((name, value)) = line.split_once(':') {
                if name.eq_ignore_ascii_case("authorization") {
                    authenticated = value.trim() == "Bearer sct_test";
                }
            }
        }
        assert!(authenticated, "heartbeat must use the engine token");
        let body = r#"{"cancelled":["stopped"]}"#;
        stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
    });
    let worker = || Arc::new(RunningTask::new("new".into(), "codex".into(), CancellationToken::new(), PathBuf::new()));
    let (stopped, active) = (worker(), worker());
    let running = StdMutex::new(HashMap::from([("stopped".into(), stopped.clone()), ("active".into(), active.clone())]));
    heartbeat_workers(&api, "host", &[], &running).await.unwrap();
    engine.await.unwrap();
    assert!(stopped.cancel.is_cancelled());
    assert!(!active.cancel.is_cancelled());
}

#[test]
fn finished_task_folders_keep_only_artifacts_and_old_ones_are_pruned() {
    let root = tempfile::tempdir().unwrap();
    let task = root.path().join("tasks-v2").join("t1");
    std::fs::create_dir_all(task.join(".scarlet")).unwrap();
    std::fs::create_dir_all(task.join("artifacts")).unwrap();
    std::fs::write(task.join(".scarlet").join("mcp.json"), "token").unwrap();
    std::fs::write(task.join("AGENTS.md"), "SYS").unwrap();
    std::fs::write(task.join("artifacts").join("cut.otio"), "kept").unwrap();
    remove_control_files(&task).unwrap();
    let names: Vec<_> = std::fs::read_dir(&task).unwrap().map(|e| e.unwrap().file_name()).collect();
    assert_eq!(names, ["artifacts"]);
    // A resumed attempt's own folder has no artifacts and goes away entirely.
    let attempt = root.path().join("tasks-v2").join("t2");
    std::fs::create_dir_all(attempt.join(".scarlet")).unwrap();
    remove_control_files(&attempt).unwrap();
    assert!(!attempt.exists());

    let tasks_root = root.path().join("tasks-v2");
    let day = Duration::from_secs(86_400);
    let now = std::time::SystemTime::now();
    // A later retry rewrote an artifact; the folders themselves look old.
    let in_use = tasks_root.join("t3");
    std::fs::create_dir_all(in_use.join("artifacts")).unwrap();
    let edit = std::fs::File::create(in_use.join("artifacts").join("edit.otio")).unwrap();
    edit.set_modified(now + 10 * day).unwrap();
    prune_task_dirs(&tasks_root, now + 13 * day, None);
    assert!(task.exists());
    prune_task_dirs(&tasks_root, now + 15 * day, None);
    assert!(!task.exists());
    assert!(in_use.exists());
}

#[test]
fn names_a_claude_project_folder_as_claude_code_does_for_a_path_with_an_emoji() {
    // Claude Code reads the path as JavaScript does, in UTF-16 units: 🎬 is two of them, so two dashes. é is one.
    let claude = Path::new("/c");
    let cwd = Path::new("/Users/me/🎬 Café/tasks-v2/ab12");
    assert_eq!(claude_project_dir(cwd, claude), Some(claude.join("projects").join("-Users-me----Caf--tasks-v2-ab12")));
}

#[test]
fn removes_only_the_claude_project_folder_named_after_the_task_folder() {
    let home = tempfile::tempdir().unwrap();
    // Escaping checked against Claude Code 2.1.316: real path, every non-alphanumeric character as "-".
    let cwd = Path::new("/Users/me/Library/Application Support/com.forwardfuture.scarlet/work/tasks-v2/ab12");
    let name = "-Users-me-Library-Application-Support-com-forwardfuture-scarlet-work-tasks-v2-ab12";
    let claude = home.path().join(".claude");
    assert_eq!(claude_project_dir(cwd, &claude), Some(claude.join("projects").join(name)));
    let projects = home.path().join(".claude").join("projects");
    for n in [name, "-Users-me-Library-Application-Support-com-forwardfuture-scarlet-work-tasks-v2-cd34", "-Users-me-project"] {
        std::fs::create_dir_all(projects.join(n)).unwrap();
    }
    // Claude Code 2.1.316 keeps a session's to-do list apart from its transcript, in ~/.claude/tasks/<session id>.
    let (run, other) = ("3f1c2b9e-0000-4000-8000-000000000000", "9a8b7c6d-1111-4000-8000-000000000000");
    std::fs::write(projects.join(name).join(format!("{run}.jsonl")), "{}").unwrap();
    std::fs::write(projects.join("-Users-me-project").join(format!("{other}.jsonl")), "{}").unwrap();
    // Two files in the task's project folder that are no session. Read as an id, the second would name ~/.claude.
    for stray in ["notes.jsonl", "...jsonl"] {
        std::fs::write(projects.join(name).join(stray), "{}").unwrap();
    }
    let lists = home.path().join(".claude").join("tasks");
    for list in [run, other, "notes"] {
        std::fs::create_dir_all(lists.join(list)).unwrap();
        std::fs::write(lists.join(list).join("1.json"), "{}").unwrap();
    }
    remove_claude_sessions(Path::new("/Users/me/project"), &claude).unwrap(); // not a task folder
    remove_claude_sessions(cwd, &claude).unwrap();
    let names = |dir: &Path| {
        let mut names: Vec<_> = std::fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        names.sort();
        names
    };
    assert_eq!(names(&projects), ["-Users-me-Library-Application-Support-com-forwardfuture-scarlet-work-tasks-v2-cd34", "-Users-me-project"]);
    // The run's list goes with its session. Another session's stays, and so does a folder that isn't named by a session id.
    assert_eq!(names(&lists), [other, "notes"]);
}

#[test]
fn finds_claude_sessions_wherever_claude_code_keeps_them() {
    let home = Path::new("/Users/me");
    let env = |dir: Option<&str>| dir.map(|d| ("CLAUDE_CONFIG_DIR".to_string(), d.to_string())).into_iter().collect::<HashMap<_, _>>();
    assert_eq!(claude_config_dir(&env(None), home), Some(home.join(".claude")));
    // A folder of the user's own: its sessions are removed there, not left for ever.
    let own = std::env::temp_dir().join("claude-config");
    assert_eq!(claude_config_dir(&env(Some(own.to_str().unwrap())), home), Some(own));
    // One named from wherever the CLI starts, or empty, is nowhere Scarlet can speak for.
    assert_eq!(claude_config_dir(&env(Some("relative/claude")), home), None);
    assert_eq!(claude_config_dir(&env(Some("")), home), None);

    // Removing and pruning both look in that folder.
    let root = tempfile::tempdir().unwrap();
    let claude = root.path().join("my-claude");
    let task = root.path().join("tasks-v2").join("t1");
    std::fs::create_dir_all(&task).unwrap();
    let real = real_path(&task).unwrap();
    let session = claude_project_dir(&real, &claude).unwrap();
    assert!(session.starts_with(claude.join("projects")));
    std::fs::create_dir_all(&session).unwrap();
    remove_claude_sessions(&real, &claude).unwrap();
    assert!(!session.exists());
    std::fs::create_dir_all(&session).unwrap();
    prune_task_dirs(&root.path().join("tasks-v2"), std::time::SystemTime::now() + Duration::from_secs(15 * 86_400), Some(&claude));
    assert!(!session.exists() && !task.exists());
}

#[test]
fn finds_the_claude_project_folder_of_a_path_too_long_to_name_whole() {
    let root = tempfile::tempdir().unwrap();
    let claude = root.path().join(".claude");
    let projects = claude.join("projects");
    // Two task folders deep enough that Claude Code's names keep only their first 200 characters, which they share.
    let deep = Path::new("/").join("w".repeat(190)).join("tasks-v2");
    let (mine, other) = (deep.join("aaaa1111"), deep.join("aaaa2222"));
    let full: String = mine.to_string_lossy().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    assert!(full.len() > 200);
    let prefix = &full[..200];
    // Claude Code adds a hash of the path. Each folder's sessions name the cwd they ran in.
    let session = |hash: &str, cwd: &Path| {
        let dir = projects.join(format!("{prefix}-{hash}"));
        std::fs::create_dir_all(&dir).unwrap();
        let lines = [json!({"type":"summary","summary":"Trim"}), json!({"type":"user","cwd": cwd.to_string_lossy(),"sessionId":"s"})];
        std::fs::write(dir.join("3f1c2b9e-0000-4000-8000-000000000000.jsonl"), lines.map(|l| l.to_string()).join("\n")).unwrap();
        dir
    };
    let theirs = session("1x2y3z", &other);
    let ours = session("9q8r7s", &mine);
    // A folder with no session to say whose it is, and one whose name goes on past a hash, are no one's.
    std::fs::create_dir_all(projects.join(format!("{prefix}-abc"))).unwrap();
    std::fs::create_dir_all(projects.join(format!("{prefix}-abc.d"))).unwrap();
    assert_eq!(claude_project_dir(&mine, &claude), Some(ours.clone()));
    assert_eq!(claude_project_dir(&other, &claude), Some(theirs.clone()));
    assert_eq!(claude_project_dir(&deep.join("aaaa3333"), &claude), None);
    remove_claude_sessions(&mine, &claude).unwrap();
    assert!(!ours.exists() && theirs.exists());
}

#[test]
fn mcp_spec_points_at_the_engine_mcp_subcommand() {
    let sidecar = McpLauncher { program: "C:\\Scarlet\\scarlet-engine.exe".into(), prefix_args: vec![] };
    let spec = sidecar.spec("http://127.0.0.1:5123", "sct_t", "prj_1", Some("task_1"), "claude", Some("opus"), "C:\\work\\task_1");
    assert_eq!(spec.command, "C:\\Scarlet\\scarlet-engine.exe");
    assert_eq!(spec.args, ["mcp"]);
    assert_eq!(spec.env.get("SCARLET_SERVER").map(String::as_str), Some("http://127.0.0.1:5123"));
    assert_eq!(spec.env.get("SCARLET_TOKEN").map(String::as_str), Some("sct_t"));
    assert_eq!(spec.env.get("SCARLET_TASK").map(String::as_str), Some("task_1"));
    assert_eq!(spec.env.get("SCARLET_MODEL").map(String::as_str), Some("opus"));
    assert_eq!(spec.env.get("SCARLET_WORKDIR").map(String::as_str), Some("C:\\work\\task_1"));

    // Dev fallback: node + cli.js, then the same `mcp …` flags; no task/model when absent.
    let dev = McpLauncher { program: "node".into(), prefix_args: vec!["C:/repo/apps/server/dist/cli.js".into()] };
    let spec = dev.spec("http://127.0.0.1:4000", "t", "p", None, "codex", None, "/w");
    assert_eq!(&spec.args[..2], &["C:/repo/apps/server/dist/cli.js", "mcp"]);
    assert!(!spec.args.contains(&"--task".to_string()));
    assert!(!spec.args.contains(&"--model".to_string()));
    assert!(!spec.env.contains_key("SCARLET_TASK"));
    // The generated Claude MCP config embeds exactly this spec.
    let cfg: Value = serde_json::from_str(&runner_claude::command::mcp_config_json(&spec)).unwrap();
    assert_eq!(cfg["mcpServers"]["scarlet"]["command"], json!("node"));
    assert_eq!(cfg["mcpServers"]["scarlet"]["args"][1], json!("mcp"));
    assert_eq!(cfg["mcpServers"]["scarlet"]["env"]["SCARLET_PROJECT"], json!("p"));
    let gem = runner_gemini::acp_mcp_server(&spec);
    assert_eq!(gem["args"], json!(spec.args));
}

#[test]
fn classifies_and_rewrites_auth_errors_into_plain_sign_in_messages() {
    assert!(task_runner::is_auth_error("Not logged in · Please run /login"));
    assert!(task_runner::is_auth_error("unexpected status 401 Unauthorized: Missing bearer or basic authentication in header"));
    assert!(task_runner::is_auth_error("Reconnecting... 1/5 (401 Unauthorized)"));
    assert!(!task_runner::is_auth_error("segment 4010 failed to render"));
    assert!(!task_runner::is_auth_error("network timeout while streaming"));

    assert_eq!(
        task_runner::plain_auth_error("claude", "Not logged in · Please run /login").as_deref(),
        Some("Not signed in to Claude Code. Sign in to Claude Code in Settings, then try again."),
    );
    assert_eq!(
        task_runner::plain_auth_error("codex", "unexpected status 401 Unauthorized").as_deref(),
        Some("Not signed in to Codex. Sign in to Codex in Settings, then try again."),
    );
    assert_eq!(
        task_runner::plain_auth_error("gemini", "Please sign in with agy login").as_deref(),
        Some("Not signed in to Gemini. Sign in to Gemini in Settings, then try again."),
    );
    assert_eq!(task_runner::plain_auth_error("openrouter", "401 Unauthorized"), None);
    assert_eq!(task_runner::plain_auth_error("claude", "rate limit exceeded"), None);
}

#[cfg(unix)]
#[tokio::test]
async fn a_rejected_claude_request_only_keeps_its_login_with_fresh_subscription_limits() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let (mut rt, _) = runtime("http://127.0.0.1:1", dir.path());
    let bin = rt.paths.home.join(".local/bin");
    std::fs::create_dir_all(&bin).unwrap();
    let cli = bin.join("claude");
    std::fs::write(&cli, "#!/bin/sh\nexit 1\n").unwrap();
    std::fs::set_permissions(cli, std::fs::Permissions::from_mode(0o700)).unwrap();
    // Only the stand-in engine runs. Its reply is independent of the last limits in the picker.
    let reply = dir.path().join("reply");
    Arc::get_mut(&mut rt).unwrap().mcp = McpLauncher {
        program: "/bin/sh".into(),
        prefix_args: vec!["-c".into(), r#"[ "$1" = subscription-quota ] && [ "$2" = claude ] || exit 1
echo probe >> "$0.log"
/bin/cat "$0""#.into(), reply.to_string_lossy().into_owned()],
    };
    let limits = SubscriptionQuota {
        fetched_at: now_iso(), buckets: vec![QuotaBucket { id: "5h".into(), label: "5 hours".into(), ..Default::default() }], ..Default::default()
    };
    *rt.agents.write().await = vec![AgentAvailability {
        id: "claude".into(), installed: true, logged_in: Some(true), auth: Some("subscription".into()), quota: Some(limits.clone()), ..Default::default()
    }];
    let message = "API Error: 401 OAuth token has expired";
    let result = RunResult { error: Some(message.into()), summary: message.into(), ..Default::default() };
    let check = || rt.checked_outcome("claude", &result, &rt.cancel);
    let rejected = outcome(&result, false, None, None);
    assert_eq!(check().await, rejected, "the failed probe cannot reuse cached limits");
    std::fs::write(&reply, r#"{"fetchedAt":"now","buckets":[]}"#).unwrap();
    assert_eq!(check().await, rejected);
    std::fs::write(&reply, serde_json::to_string(&limits).unwrap()).unwrap();
    let retry = Outcome::Failed { error: "Claude couldn’t finish this request. Try again.".into(), summary: None, stopped: false };
    let (a, b) = tokio::join!(check(), check());
    assert_eq!(a, retry);
    assert_eq!(b, retry);
    assert_eq!(std::fs::read_to_string(reply.with_extension("log")).unwrap().lines().count(), 3, "overlapping failures share one probe");
    std::fs::remove_file(&reply).unwrap();
    assert_eq!(check().await, rejected, "the next failure needs new evidence");
    std::fs::write(&reply, serde_json::to_string(&limits).unwrap()).unwrap();
    rt.agents.write().await[0].auth = Some("api_key".into());
    assert_eq!(check().await, rejected, "a subscription cannot verify an API key");
}

#[tokio::test]
async fn marks_a_cli_agent_signed_out_and_notifies_engine_and_window() {
    let engine = api::fake::engine(|_, _| (200, r#"{"cancelled":[]}"#.into())).await;
    let dir = tempfile::tempdir().unwrap();
    let (rt, sent) = runtime(&engine.url, dir.path());
    *rt.agents.write().await = vec![
        AgentAvailability {
            id: "codex".into(),
            installed: true,
            logged_in: Some(true),
            quota: Some(types::SubscriptionQuota {
                plan: None,
                buckets: vec![],
                unlimited: None,
                fetched_at: "2026-12-01T00:00:00Z".into(),
            }),
            ..Default::default()
        },
        AgentAvailability {
            id: "openrouter".into(),
            installed: true,
            logged_in: Some(true),
            ..Default::default()
        },
    ];
    rt.last_quota_at.lock().unwrap().insert("codex".into(), std::time::Instant::now());

    rt.mark_agent_signed_out("codex").await;
    let agents = rt.agents.read().await;
    assert_eq!(agents[0].logged_in, Some(false));
    assert!(agents[0].quota.is_none());
    assert!(!rt.last_quota_at.lock().unwrap().contains_key("codex"));
    let heartbeats = engine.bodies("POST /api/hosts/host_1/heartbeat");
    assert_eq!(heartbeats.len(), 1);
    assert_eq!(heartbeats[0]["agents"][0]["loggedIn"], json!(false));
    assert!(heartbeats[0]["agents"][0].get("quota").is_none());
    assert_eq!(sent.lock().unwrap().last().map(|(e, _)| e.as_str()), Some("host://status"));

    // Calling again is a no-op, and non-CLI providers are ignored.
    drop(agents);
    rt.mark_agent_signed_out("codex").await;
    rt.mark_agent_signed_out("openrouter").await;
    assert_eq!(engine.bodies("POST /api/hosts/host_1/heartbeat").len(), 1);
    assert_eq!(rt.agents.read().await[1].logged_in, Some(true));
}

/// npm takes a program away before it downloads the new one. The engine here refuses the prompt a run asks for first, so
/// no assistant is started.
#[tokio::test]
async fn a_run_waits_while_npm_replaces_the_program_it_uses() {
    use crate::host::runner::testing::shadowed_cli;
    let _one = update::UPDATE_TEST.lock().await;
    for (cli, package, run_agent) in [("codex", "@openai/codex", "codex"), ("claude", "@anthropic-ai/claude-code", "claude"), ("claude", "@anthropic-ai/claude-code", "openrouter")] {
        let engine = api::fake::engine(|route, _| if route.contains("/prompt") {
            (409, r#"{"error":{"code":"conflict","message":"The project is closed"}}"#.into())
        } else { (200, "{}".into()) }).await;
        let dir = tempfile::tempdir().unwrap();
        let (rt, _) = runtime(&engine.url, dir.path());
        let (env, program) = shadowed_cli(dir.path(), cli);
        let modules = program.parent().unwrap().join("node_modules");
        std::fs::create_dir_all(modules.join(package)).unwrap();
        std::fs::write(modules.join(package).join("package.json"), "{}").unwrap();
        let asked = |id: &str| engine.seen.lock().unwrap().iter().any(|(route, _)| route.contains(&format!("/api/tasks/{id}/prompt")));
        let start = |id: &str, cancel: &CancellationToken| {
            let (rt, job, cancel) = (rt.clone(), Task { agent: run_agent.into(), ..task(id) }, cancel.clone());
            tokio::spawn(async move { rt.run_task(job, cancel).await })
        };

        // Held at its last question before npm starts, an update has the program already.
        let mut updating = Box::pin(update::update_in(cli, dir.path(), env.clone(), std::future::pending()));
        assert!(futures_util::poll!(&mut updating).is_pending());
        let (go_on, stop) = (CancellationToken::new(), CancellationToken::new());
        let (waits, stopped) = (start("tsk_waits", &go_on), start("tsk_stopped", &stop));
        rt.run_task(unrunnable("tsk_other"), CancellationToken::new()).await;
        assert!(asked("tsk_other"), "a run of another program waited");
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert!(!asked("tsk_waits"), "{run_agent}: the run started while {cli} was being replaced");
        stop.cancel();
        stopped.await.unwrap();
        assert!(!asked("tsk_stopped"));
        assert_eq!(engine.bodies("POST /api/tasks/tsk_stopped/complete")[0]["state"], json!("cancelled"));

        drop(updating);
        tokio::time::timeout(Duration::from_secs(5), waits).await.expect("the run never went on").unwrap();
        assert!(asked("tsk_waits"));
        // Refused, since a run is going, an update holds nothing up.
        assert!(update::update_in(cli, dir.path(), env.clone(), async { true }).await.is_err());
        tokio::time::timeout(Duration::from_secs(5), start("tsk_after", &go_on)).await.expect("a refused update held a run up").unwrap();

        // Claude Code installed on its own keeps the old copy until the new one is there, however long that takes.
        if run_agent == "claude" {
            std::fs::remove_dir_all(&modules).unwrap();
            let mut updating = Box::pin(update::update_in(cli, dir.path(), env, std::future::pending()));
            assert!(futures_util::poll!(&mut updating).is_pending());
            tokio::time::timeout(Duration::from_secs(5), start("tsk_native", &go_on)).await.expect("its own update held a run up").unwrap();
            assert!(asked("tsk_native"));
        }
    }
}
