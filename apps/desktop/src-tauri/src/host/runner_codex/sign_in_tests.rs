use super::*;
use serde_json::json;

struct Homes {
    _dir: tempfile::TempDir,
    user: PathBuf,
    tasks: PathBuf,
    run: PathBuf,
}

fn homes() -> Homes {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let (user, tasks) = (root.join("user"), root.join("tasks-v2"));
    let run = tasks.join("a.codex");
    fs::create_dir_all(&user).unwrap();
    fs::create_dir_all(&run).unwrap();
    save(&user, &sign_in("one", 1));
    Homes { _dir: dir, user, tasks, run }
}

/// An ID token for user `u1`, and one for `u2`.
const U1: &str = "e30.eyJodHRwczovL2FwaS5vcGVuYWkuY29tL2F1dGgiOnsiY2hhdGdwdF91c2VyX2lkIjoidTEifX0.sig";
const U2: &str = "e30.eyJodHRwczovL2FwaS5vcGVuYWkuY29tL2F1dGgiOnsiY2hhdGdwdF91c2VyX2lkIjoidTIifX0.sig";

fn sign_in(token: &str, minute: u32) -> Value {
    json!({
        "auth_mode": "chatgpt", "OPENAI_API_KEY": null,
        "tokens": { "id_token": U1, "access_token": format!("a-{token}"), "refresh_token": format!("r-{token}"), "account_id": "acc", "login_owner_id": "owner" },
        "last_refresh": format!("2026-12-01T10:{minute:02}:00.123456789Z"),
    })
}

fn save(home: &Path, value: &Value) {
    fs::write(auth_in(home), serde_json::to_vec_pretty(value).unwrap()).unwrap();
}

fn saved(home: &Path) -> Value {
    serde_json::from_slice(&fs::read(auth_in(home)).unwrap()).unwrap()
}

fn token(home: &Path) -> String {
    text(&saved(home)["tokens"]["refresh_token"]).trim_start_matches("r-").to_string()
}

/// What a crash leaves: the files, and nobody keeping them in step.
fn crash(copy: CopiedSignIn) {
    active().retain(|c| c.id != copy.id);
}

#[test]
fn reads_the_user_an_id_token_names() {
    assert_eq!(user_of(&json!({ "id_token": U1 })), "u1");
    assert_eq!(user_of(&json!({ "id_token": "nonsense" })), "");
}

#[test]
fn a_renewal_goes_both_ways_while_the_run_lasts_and_the_copy_goes_after() {
    let h = homes();
    let copy = CopiedSignIn::start(&h.user, &h.run).unwrap();
    assert!(fs::symlink_metadata(auth_in(&h.run)).unwrap().is_file());
    assert!(!fs::read_to_string(h.run.join(NOTE)).unwrap().contains("r-one"));

    save(&h.run, &sign_in("two", 2));
    // The background turn passes it on by itself.
    let until = Instant::now() + Duration::from_secs(10);
    while token(&h.user) != "two" && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert_eq!(fs::read(auth_in(&h.user)).unwrap(), fs::read(auth_in(&h.run)).unwrap());

    save(&h.user, &sign_in("three", 3));
    turn(copy.id);
    assert_eq!(token(&h.run), "three");

    save(&h.run, &sign_in("four", 4));
    drop(copy);
    assert_eq!(token(&h.user), "four");
    assert!(!auth_in(&h.run).exists() && !h.run.join(NOTE).exists());
    let mut left: Vec<_> = fs::read_dir(&h.user).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
    left.sort();
    assert_eq!(left, ["auth.json", "auth.json.lock", "auth.lock"]);
}

#[test]
fn other_accounts_in_the_users_file_stay() {
    let h = homes();
    let mut user = sign_in("one", 1);
    user["other_sessions"] = json!([sign_in("other", 1)]);
    save(&h.user, &user);
    let copy = CopiedSignIn::start(&h.user, &h.run).unwrap();
    save(&h.run, &sign_in("two", 2));
    drop(copy);
    assert_eq!(token(&h.user), "two");
    assert_eq!(saved(&h.user)["other_sessions"], user["other_sessions"]);
}

#[test]
fn the_users_newer_or_different_sign_in_stands() {
    let h = homes();
    let with = |key: &str, value: &str| {
        let mut other = sign_in("other", 5);
        other["tokens"][key] = json!(value);
        other
    };
    let key = json!({ "auth_mode": "apikey", "OPENAI_API_KEY": "sk-sample" });
    // Both sides changed: the user's wins, and the run follows it.
    for theirs in [sign_in("theirs", 3), with("account_id", "elsewhere"), with("login_owner_id", "again"), key.clone()] {
        save(&h.user, &sign_in("one", 1));
        let copy = CopiedSignIn::start(&h.user, &h.run).unwrap();
        {
            let _held = active();
            save(&h.user, &theirs);
            save(&h.run, &sign_in("mine", 4));
        }
        turn(copy.id);
        assert_eq!(saved(&h.user), theirs);
        assert_eq!(saved(&h.run), theirs);
        drop(copy);
        assert_eq!(saved(&h.user), theirs);
    }
    // What the run's side holds is no renewal of the user's.
    for mine in [with("account_id", "elsewhere"), with("login_owner_id", "again"), with("id_token", U2), sign_in("older", 0), key] {
        save(&h.user, &sign_in("one", 1));
        let copy = CopiedSignIn::start(&h.user, &h.run).unwrap();
        save(&h.run, &mine);
        drop(copy);
        assert_eq!(saved(&h.user), sign_in("one", 1));
    }
}

#[test]
fn a_sign_in_the_user_removed_stays_removed() {
    let h = homes();
    let copy = CopiedSignIn::start(&h.user, &h.run).unwrap();
    fs::remove_file(auth_in(&h.user)).unwrap();
    save(&h.run, &sign_in("two", 2));
    turn(copy.id);
    assert!(!auth_in(&h.user).exists() && !auth_in(&h.run).exists());
    // Signing in again reaches the run.
    save(&h.user, &sign_in("again", 3));
    turn(copy.id);
    assert_eq!(token(&h.run), "again");
    fs::remove_file(auth_in(&h.user)).unwrap();
    save(&h.run, &sign_in("four", 4));
    drop(copy);
    assert!(!auth_in(&h.user).exists());
}

#[test]
fn waits_for_codexs_locks() {
    let h = homes();
    for lock in [h.user.join("auth.lock"), h.user.join("auth.json.lock"), h.run.join("auth.lock")] {
        save(&h.user, &sign_in("one", 1));
        let copy = CopiedSignIn::start(&h.user, &h.run).unwrap();
        let held = OpenOptions::new().read(true).write(true).create(true).truncate(false).open(&lock).unwrap();
        held.lock().unwrap();
        save(&h.run, &sign_in("two", 2));
        turn(copy.id);
        assert_eq!(token(&h.user), "one", "{}", lock.display());
        let ending = std::thread::spawn(move || drop(copy));
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(token(&h.user), "one");
        held.unlock().unwrap();
        ending.join().unwrap();
        assert_eq!(token(&h.user), "two");
    }
}

#[test]
fn runs_at_the_same_time_share_each_renewal() {
    let h = homes();
    let (b, c) = (h.tasks.join("b.codex"), h.tasks.join("c.codex"));
    fs::create_dir_all(&b).unwrap();
    fs::create_dir_all(&c).unwrap();
    let first = CopiedSignIn::start(&h.user, &h.run).unwrap();
    let second = CopiedSignIn::start(&h.user, &b).unwrap();
    save(&h.run, &sign_in("two", 2));
    turn(first.id);
    assert_eq!(token(&b), "two");
    // A run that starts gets what another has just renewed.
    save(&b, &sign_in("three", 3));
    let third = CopiedSignIn::start(&h.user, &c).unwrap();
    assert_eq!(token(&c), "three");
    assert_eq!(token(&h.run), "three");
    // Clearing leftovers leaves running copies alone.
    settle_all(&h.tasks);
    assert!(auth_in(&b).exists());
    drop((first, second, third));
    assert_eq!(token(&h.user), "three");
}

#[test]
fn a_newer_attempt_in_the_same_home_keeps_its_copy() {
    let h = homes();
    let old = CopiedSignIn::start(&h.user, &h.run).unwrap();
    save(&h.run, &sign_in("two", 2));
    let new = CopiedSignIn::start(&h.user, &h.run).unwrap();
    drop(old);
    assert_eq!((token(&h.user), token(&h.run)), ("two".into(), "two".into()));
    drop(new);
    assert!(!auth_in(&h.run).exists());
}

#[test]
fn a_renewal_left_by_a_crash_is_given_back_later() {
    let h = homes();
    crash(CopiedSignIn::start(&h.user, &h.run).unwrap());
    save(&h.run, &sign_in("two", 2));
    settle_all(&h.tasks);
    assert_eq!(token(&h.user), "two");
    assert!(!auth_in(&h.run).exists() && !h.run.join(NOTE).exists());

    // The next attempt at the same task finds it too.
    crash(CopiedSignIn::start(&h.user, &h.run).unwrap());
    save(&h.run, &sign_in("three", 3));
    let next = CopiedSignIn::start(&h.user, &h.run).unwrap();
    assert_eq!((token(&h.user), token(&h.run)), ("three".into(), "three".into()));
    crash(next);

    // Unless the user has moved on since.
    save(&h.run, &sign_in("four", 4));
    save(&h.user, &sign_in("theirs", 5));
    settle(&h.run);
    assert_eq!(token(&h.user), "theirs");
    assert!(!auth_in(&h.run).exists());
}

#[test]
fn a_renewal_that_cant_be_given_back_yet_is_kept() {
    let h = homes();
    let copy = CopiedSignIn::start(&h.user, &h.run).unwrap();
    save(&h.run, &sign_in("two", 2));
    fs::write(auth_in(&h.user), "{").unwrap();
    drop(copy);
    assert_eq!(token(&h.run), "two");
    assert!(release(&h.run).is_err());
    save(&h.user, &sign_in("one", 1));
    settle_all(&h.tasks);
    assert_eq!(token(&h.user), "two");
}

#[test]
fn clears_hard_links_older_versions_left() {
    let h = homes();
    let other = h.tasks.join("b.codex");
    fs::create_dir_all(&other).unwrap();
    fs::hard_link(auth_in(&h.user), auth_in(&other)).unwrap();
    // A home of the user's own is no run's.
    let own = h.tasks.join(".codex");
    fs::create_dir_all(&own).unwrap();
    save(&own, &sign_in("own", 1));
    #[cfg(unix)]
    std::os::unix::fs::symlink(auth_in(&h.user), auth_in(&h.run)).unwrap();
    settle_all(&h.tasks);
    assert!(!auth_in(&other).exists());
    assert_eq!((token(&h.user), token(&own)), ("one".into(), "own".into()));
    #[cfg(unix)]
    assert!(fs::symlink_metadata(auth_in(&h.run)).unwrap().file_type().is_symlink());
}

#[cfg(unix)]
mod runs {
    use super::*;
    use crate::host::runner::testing::{fake_cli, options};
    use crate::host::runner_codex::{run_codex, NO_LINKS};
    use crate::host::types::RunResult;

    /// Run a stand-in Codex where links are refused. With `cancel`, the run is stopped once its renewal is given back.
    async fn run(h: &Homes, script: &str, cancel: bool) -> RunResult {
        NO_LINKS.lock().unwrap().push(h.user.clone());
        let cwd = h.tasks.join("a");
        fs::create_dir_all(&cwd).unwrap();
        let root = h.user.parent().unwrap();
        fs::write(root.join("next.json"), sign_in("two", 2).to_string()).unwrap();
        let script = format!("#!/bin/sh\nnext='{}'\n{script}", root.join("next.json").display());
        let bin = fake_cli(root, &[], "");
        fs::write(&bin, script).unwrap();
        let (mut opts, _) = options("codex", &cwd, Some(bin));
        crate::util::env_remove_ci(&mut opts.env, &["CODEX_HOME"]);
        crate::util::env_remove_ci(&mut opts.env, crate::host::detect::api_key_vars("codex"));
        opts.env.insert("CODEX_HOME".into(), h.user.to_string_lossy().into_owned());
        opts.timeout = Some(Duration::from_secs(15));
        if cancel {
            let (stop, user) = (opts.cancel.clone(), h.user.clone());
            tokio::spawn(async move {
                while token(&user) != "two" {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                stop.cancel();
            });
        }
        run_codex(opts).await
    }

    const SERVER: &str = r#"
test "$1" = app-server || exit 9
test -f "$CODEX_HOME/auth.json" && test ! -L "$CODEX_HOME/auth.json" || exit 8
read -r r; echo '{"id":1,"result":{}}'
read -r r; read -r r
echo '{"id":2,"result":{"thread":{"id":"t1","ephemeral":false},"model":"sample-model","approvalPolicy":"never","activePermissionProfile":{"id":"scarlet"}}}'
read -r r
echo '{"id":3,"result":{"turn":{"id":"turn1"}}}'
cp "$next" "$CODEX_HOME/auth.json"
"#;

    #[tokio::test]
    async fn gives_back_a_renewal_however_the_run_ends() {
        let done = r#"echo '{"method":"turn/completed","params":{"threadId":"t1","turn":{"id":"turn1","status":"completed"}}}'"#;
        let ask = r#"echo '{"method":"item/completed","params":{"threadId":"t1","turnId":"turn1","item":{"type":"mcpToolCall","id":"q","server":"scarlet","tool":"task_question","arguments":{"text":"Keep it?"},"status":"completed"}}}'
read -r r
echo '{"method":"turn/completed","params":{"threadId":"t1","turn":{"id":"turn1","status":"interrupted"}}}'"#;
        for (end, cancel) in [(done, false), (ask, false), ("", true)] {
            let h = homes();
            // Left by an older Scarlet in another task's home.
            let other = h.tasks.join("b.codex");
            fs::create_dir_all(&other).unwrap();
            fs::hard_link(auth_in(&h.user), auth_in(&other)).unwrap();
            let result = run(&h, &format!("{SERVER}{end}\ncat >/dev/null\n"), cancel).await;
            assert_eq!(result.aborted, cancel, "{result:?}");
            assert_eq!(result.ok, !cancel, "{result:?}");
            assert_eq!(result.question.is_some(), end == ask, "{result:?}");
            assert_eq!(token(&h.user), "two");
            assert!(!auth_in(&h.run).exists() && !auth_in(&other).exists());
        }
    }

    #[tokio::test]
    async fn gives_back_a_renewal_from_codex_exec() {
        let h = homes();
        let script = r#"test "$1" = exec || exit 2
cat >/dev/null
cp "$next" "$CODEX_HOME/auth.json"
echo '{"type":"turn.completed"}'
"#;
        let result = run(&h, script, false).await;
        assert!(result.ok, "{result:?}");
        assert_eq!(token(&h.user), "two");
        assert!(!auth_in(&h.run).exists());
    }
}
