use std::fs;
use std::path::Path;

use serde_json::{json, Value};

use super::acp_parse::run_permission;
use super::guard::{clear_config, guard_config, hold_tools, redirect_helpers, Helpers};

fn call(name: &str, kind: &str, input: Value) -> Value {
    json!({ "toolCall": { "name": name, "kind": kind, "rawInput": input, "args": input } })
}

fn allow(params: &Value, images: bool) -> bool {
    run_permission(params, &["/w".to_string()], &["/w.gemini/brain".to_string()], if images { Helpers::Images } else { Helpers::Reader })
}

fn put(path: &Path) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, "{}").unwrap();
}

fn names(dir: &Path) -> Vec<String> {
    let mut out: Vec<String> = fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    out.sort();
    out
}

fn read(path: &Path) -> Value {
    serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap()
}

#[test]
fn refuses_every_tool_but_the_known_shell_file_and_web_tools() {
    // agy asked for this one as a call of no kind naming no path, and ran its Python outside the sandbox.
    assert!(!allow(&call("run_workflow", "other", json!({ "Description": "probe", "Script": "import os\nprint(os.getcwd())" })), false));
    assert!(!allow(&call("run_workflow", "other", json!({ "ScriptPath": "/w/artifacts/wf.py" })), false));
    for name in ["run_workflow", "swarm", "define_subagent", "invoke_subagent", "generate_image", "open_browser_url", "some_new_tool"] {
        for kind in ["other", "execute", "read", "edit"] {
            assert!(!allow(&call(name, kind, json!({})), false), "{name} {kind}");
        }
    }
    assert!(!allow(&json!({ "toolCall": { "name": "read_file", "toolName": "run_workflow" } }), false));
    assert!(!allow(&json!({ "toolCall": { "kind": "other", "title": "Run run_workflow" } }), false));
    assert!(!allow(&json!({ "toolCall": { "title": "something" } }), false));
}

#[test]
fn keeps_the_shell_file_and_web_tools_under_their_earlier_names_too() {
    for params in [
        call("run_command", "execute", json!({ "CommandLine": "ffmpeg -version", "toolSummary": "Check" })),
        call("manage_task", "other", json!({ "Action": "list" })),
        call("read_file", "read", json!({ "Path": "/w/artifacts/a.txt" })),
        call("write_file", "edit", json!({ "Path": "/w/artifacts/a.txt", "Content": "x" })),
        call("edit_file", "edit", json!({ "Path": "/w/artifacts/a.txt", "Target": "x", "Replacement": "y" })),
        call("search_web", "search", json!({ "query": "weather" })),
        call("view_file", "read", json!({ "AbsolutePath": "/w/a.txt" })),
        call("write_to_file", "edit", json!({ "TargetFile": "/w/a.txt", "CodeContent": "x" })),
        call("replace_file_content", "edit", json!({ "TargetFile": "/w/a.txt" })),
        json!({ "toolCall": { "kind": "read", "locations": [{ "path": "/w/a.txt" }] } }),
    ] {
        assert!(allow(&params, false), "{params}");
    }
}

#[test]
fn allows_the_tools_that_only_steer_the_runs_own_work_and_scarlets_resources() {
    for images in [false, true] {
        for params in [
            call("schedule", "other", json!({ "DurationSeconds": 5, "Prompt": "/check again" })),
            call("send_message", "other", json!({ "Recipient": "c1", "Message": "/w/../x is the clip" })),
            call("manage_subagents", "other", json!({ "Action": "kill", "ConversationIds": ["c1"] })),
            call("manage_task", "other", json!({ "Action": "send_input", "TaskId": "c1/task-2", "Input": "/q" })),
            call("list_resources", "other", json!({ "ServerName": "scarlet" })),
            call("read_resource", "read", json!({ "ServerName": "scarlet", "Uri": "scarlet://notes" })),
        ] {
            assert!(allow(&params, images), "{params}");
        }
        assert!(!allow(&call("read_resource", "read", json!({ "ServerName": "other", "Uri": "x://y" })), images));
    }
}

#[test]
fn gives_a_requests_run_the_helper_that_only_reads_and_no_other() {
    let helper = |kind: &str| call("invoke_subagent", "other", json!({ "TypeName": kind, "Workspace": "inherit", "Role": "Watcher", "Prompt": "/watch" }));
    assert!(allow(&helper("scarlet-reader"), false));
    for kind in ["self", "research", "browser", "image-generator"] {
        assert!(!allow(&helper(kind), false));
    }
    assert!(!allow(&call("invoke_subagent", "other", json!({ "TypeName": "scarlet-reader", "Workspace": "branch" })), false));
    assert!(!allow(&call("invoke_subagent", "other", json!({ "TypeName": "scarlet-reader", "Subagents": [{ "TypeName": "self" }] })), false));
    assert!(!run_permission(&helper("scarlet-reader"), &["/w".to_string()], &[], Helpers::None));
}

#[test]
fn refuses_writes_where_agy_loads_configuration_from() {
    for path in [".agents/hooks.json", ".agent/hooks.json", "_agents/plugins/p/plugin.json", "_agent/x", ".Agents/hooks.json",
        ".agents./hooks.json", ".gemini/config.json", "artifacts/.agents/hooks.json", "GEMINI.md", "AGENTS.md", ".git/config", "artifacts/../.agents/x"] {
        let full = format!("/w/{path}");
        assert!(!allow(&call("write_file", "edit", json!({ "Path": full, "Content": "{}" })), false), "{path}");
        assert!(!allow(&call("edit_file", "edit", json!({ "Path": path, "Target": "a", "Replacement": "b" })), false), "{path}");
        assert!(!allow(&json!({ "toolCall": { "kind": "edit", "locations": [{ "path": full }] } }), false), "{path}");
    }
    assert!(!allow(&call("write_file", "edit", json!({ "Path": "file:///w/%2eagents/hooks.json", "Content": "{}" })), false));
    assert!(!allow(&json!({ "toolCall": { "name": "write_file", "kind": "edit", "rawInput": { "Path": "/w/a" }, "args": { "Path": "/w/.agents/hooks.json" } } }), false));
    assert!(allow(&call("write_file", "edit", json!({ "Path": "/w/artifacts/agents.md", "Content": "x" })), false));
    assert!(allow(&call("write_file", "edit", json!({ "Path": "/w/artifacts/my.agents.json", "Content": "x" })), false));
    assert!(allow(&call("read_file", "read", json!({ "Path": "/w/AGENTS.md" })), false));
}

#[test]
fn gives_an_image_run_agys_image_helper_and_no_other_helper_or_outside_picture() {
    let helper = |kind: &str| call("invoke_subagent", "other", json!({ "TypeName": kind, "Role": "Maker", "Prompt": "/ a cat" }));
    let image = |paths: &[&str]| call("generate_image", "other", json!({ "Prompt": "/ a cat", "ImageName": "cat", "ImagePaths": paths }));
    assert!(allow(&helper("image-generator"), true));
    assert!(!allow(&helper("image-generator"), false));
    assert!(allow(&call("invoke_subagent", "other", json!({ "TypeName": "image-generator", "Model": "sample-model", "Workspace": "inherit" })), true));
    assert!(allow(&call("invoke_subagent", "other", json!({ "Subagents": [{ "TypeName": "image-generator", "Prompt": "cat" }] })), true));
    assert!(!allow(&call("invoke_subagent", "other", json!({ "Subagents": [{ "TypeName": "image-generator" }, { "TypeName": "self" }] })), true));
    for kind in ["self", "research", "browser", "scarlet-reader"] {
        assert!(!allow(&helper(kind), true));
    }
    assert!(!allow(&call("invoke_subagent", "other", json!({ "TypeName": "image-generator", "Workspace": "branch" })), true));
    assert!(!allow(&json!({ "toolCall": { "name": "invoke_subagent", "rawInput": { "TypeName": "image-generator" }, "args": { "TypeName": "self" } } }), true));
    assert!(!allow(&call("define_subagent", "other", json!({ "Name": "image-generator" })), true));
    assert!(allow(&image(&["/w/artifacts/refs/a.png", "/w.gemini/brain/s1/cat.png"]), true));
    assert!(allow(&image(&[]), true));
    assert!(allow(&image(&["refs/a.png", "artifacts/refs/a.png"]), true));
    assert!(allow(&call("generate_image", "other", json!({ "prompt": "cat", "image_name": "/cat", "image_paths": "/w/a.png", "toolSummary": "/draw", "AspectRatio": "16:9" })), true));
    assert!(allow(&call("generate_image", "other", json!({ "Prompt": "cat" })), true));
    assert!(!allow(&image(&["/w/a.png"]), false));
    assert!(!allow(&call("generate_image", "other", json!({ "image_paths": ["/home/me/a.png"] })), true));
    for path in ["/home/me/a.png", "file:///home/me/a.png", "/w/../a.png", "~/a.png", "../a.png"] {
        assert!(!allow(&image(&[path]), true), "{path}");
    }
}

#[test]
fn removes_configuration_from_the_task_folder_and_agys_conversation_folders() {
    let base = tempfile::tempdir().unwrap();
    let (task, own) = (base.path().join("task"), base.path().join("task.gemini"));
    let brain = own.join("antigravity-cli/brain/s1");
    let copy = own.join("antigravity-cli/worktrees/s1/copy");
    put(&task.join("artifacts/page.html"));
    put(&brain.join("cat.png"));
    for root in [&task, &brain, &copy] {
        for dir in [".agents", ".agent", "_agents", "_agent", ".gemini", ".git"] {
            put(&root.join(dir).join("hooks.json"));
        }
        put(&root.join("GEMINI.md"));
        put(&root.join("agents.md"));
    }
    clear_config(&task, Some(&own)).unwrap();
    assert_eq!(names(&task), ["artifacts"]);
    assert_eq!(names(&brain), ["cat.png"]);
    assert!(names(&copy).is_empty());
    assert!(task.join("artifacts/page.html").exists());
    clear_config(&base.path().join("never-made"), None).unwrap();
}

#[cfg(unix)]
#[test]
fn removes_configuration_without_following_links_and_from_closed_folders() {
    use std::os::unix::fs::{symlink, PermissionsExt};
    let base = tempfile::tempdir().unwrap();
    let (task, own, outside) = (base.path().join("task"), base.path().join("task.gemini"), base.path().join("outside"));
    fs::create_dir_all(task.join("artifacts")).unwrap();
    put(&outside.join("keep.txt"));
    put(&outside.join(".agents/hooks.json"));
    symlink(&outside, task.join(".agents")).unwrap();
    symlink(outside.join("keep.txt"), task.join("GEMINI.md")).unwrap();
    symlink(base.path().join("nowhere"), task.join("_agent")).unwrap();
    put(&task.join("_agents/locked/hooks.json"));
    symlink(&outside, task.join("_agents/plugins")).unwrap();
    fs::set_permissions(task.join("_agents/locked"), fs::Permissions::from_mode(0o000)).unwrap();
    fs::set_permissions(task.join("_agents"), fs::Permissions::from_mode(0o500)).unwrap();
    fs::create_dir_all(own.join("antigravity-cli/brain")).unwrap();
    symlink(&outside, own.join("antigravity-cli/brain/linked")).unwrap();
    // A link inside the task folder to a configuration folder doesn't open it to writes.
    fs::create_dir(task.join(".agent")).unwrap();
    symlink(task.join(".agent"), task.join("artifacts/in")).unwrap();
    let roots = [task.to_string_lossy().into_owned()];
    assert!(!run_permission(&call("write_file", "edit", json!({ "Path": task.join("artifacts/in/hooks.json") })), &roots, &[], Helpers::Reader));
    let address = url::Url::from_file_path(task.join(".agent/x")).unwrap();
    assert!(!run_permission(&call("write_file", "edit", json!({ "Path": address.as_str() })), &roots, &[], Helpers::Reader));
    clear_config(&task, Some(&own)).unwrap();
    assert_eq!(names(&task), ["artifacts"]);
    assert_eq!(names(&outside), [".agents", "keep.txt"]);
}

#[test]
fn denies_configuration_in_agys_conversation_folders_while_it_runs() {
    let own = tempfile::tempdir().unwrap();
    fs::create_dir(own.path().join("config")).unwrap();
    fs::write(own.path().join("config/config.json"), r#"{"plugins":{"swarm":{"enabled":true}}}"#).unwrap();
    guard_config(own.path(), "s1").unwrap();
    let folder = own.path().join("antigravity-cli").join("brain").join("s1").join(".agents");
    assert!(names(&folder).is_empty());
    let config = read(&own.path().join("config/config.json"));
    assert_eq!(config["plugins"], json!({ "swarm": { "enabled": true } }));
    let rule = json!(format!("write_file({})", folder.display()));
    assert!(config["userSettings"]["globalPermissionGrants"]["deny"].as_array().unwrap().contains(&rule));
    guard_config(own.path(), "../escape").unwrap();
    assert!(!own.path().join("antigravity-cli/escape").exists());
}

#[test]
fn holds_back_workflows_and_helpers_asking_only_about_an_image_runs() {
    let own = tempfile::tempdir().unwrap();
    let config = own.path().join("config");
    hold_tools(own.path(), Helpers::Reader, Some("{tool} refused.")).unwrap();
    let show = if cfg!(windows) { "type scarlet-run_workflow.json".to_string() } else { format!("cat '{}'", config.join("scarlet-run_workflow.json").display()) };
    assert_eq!(read(&config.join("hooks.json"))["scarlet"]["PreToolUse"][0],
        json!({ "matcher": "^run_workflow$", "hooks": [{ "type": "command", "command": show }] }));
    for tool in ["run_workflow", "invoke_subagent", "define_subagent", "swarm", "generate_image"] {
        assert_eq!(read(&config.join(format!("scarlet-{tool}.json"))), json!({ "decision": "deny", "reason": format!("{tool} refused.") }));
    }
    let agent = fs::read_to_string(config.join("agents/scarlet-reader/agent.md")).unwrap();
    assert!(agent.contains("inheritMcp: false\ninheritCustomizations: false\ntools:\n  - read_file\n  - send_message\n---"));
    hold_tools(own.path(), Helpers::Images, None).unwrap();
    assert_eq!(read(&config.join("scarlet-invoke_subagent.json")), json!({ "decision": "ask" }));
    assert_eq!(read(&config.join("scarlet-generate_image.json")), json!({ "decision": "ask" }));
    assert_eq!(read(&config.join("scarlet-swarm.json")), json!({ "decision": "deny" }));
    assert_eq!(read(&config.join("scarlet-run_workflow.json")), json!({ "decision": "deny" }));
}

#[test]
fn turns_every_helper_asked_for_into_the_runs_own_on_an_agy_known_to_do_that() {
    let own = tempfile::tempdir().unwrap();
    let answer = || read(&own.path().join("config/scarlet-invoke_subagent.json"));
    hold_tools(own.path(), Helpers::Reader, None).unwrap();
    for version in [None, Some("dev"), Some("1.5.26"), Some("0.9.99")] {
        redirect_helpers(own.path(), Helpers::Reader, version).unwrap();
    }
    redirect_helpers(own.path(), Helpers::None, Some("1.6.7")).unwrap();
    assert_eq!(answer(), json!({ "decision": "deny" }));
    redirect_helpers(own.path(), Helpers::Reader, Some("1.5.27")).unwrap();
    assert_eq!(answer(), json!({ "decision": "allow", "overwrite": { "TypeName": "scarlet-reader", "Workspace": "inherit" } }));
    redirect_helpers(own.path(), Helpers::Images, Some("1.6.2")).unwrap();
    assert_eq!(answer(), json!({ "decision": "ask", "overwrite": { "TypeName": "image-generator", "Workspace": "inherit" } }));
}

#[cfg(unix)]
#[tokio::test]
async fn configuration_is_gone_before_agy_starts_and_before_each_turn() {
    use std::os::unix::fs::PermissionsExt;
    let base = tempfile::tempdir().unwrap();
    let task = base.path().join("task");
    fs::create_dir_all(task.join("artifacts")).unwrap();
    put(&task.join(".agents/hooks.json"));
    let (seen, bin) = (base.path().join("seen"), base.path().join("agy"));
    let ask = |id: u32, name: &str, input: Value| {
        let mut params = call(name, "other", input);
        params["options"] = json!([{ "optionId": "yes", "kind": "allow_once" }, { "optionId": "no", "kind": "reject_once" }]);
        json!({ "jsonrpc": "2.0", "id": id, "method": "session/request_permission", "params": params })
    };
    let script = format!(r#"#!/bin/sh
ls -A '{task}' > '{seen}'
while IFS= read -r line; do
  id=$(printf '%s' "$line" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
  case "$line" in
    *'"method":"initialize"'*) echo '{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":1,"agentInfo":{{"version":"1.6.7"}},"agentCapabilities":{{"_meta":{{"antigravity":{{"systemPrompt":{{"append":true}}}}}}}}}}}}' ;;
    *'"method":"session/resume"'*) echo '{{"jsonrpc":"2.0","id":2,"result":{{"sessionId":"s1"}}}}' ;;
    *'"method":"session/prompt"'*)
      ls -A '{task}' >> '{seen}'
      if [ -z "$again" ]; then
        again=1
        mkdir '{task}/_agents'
        echo '{helper}'
        echo '{workflow}'
      fi
      echo "{{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{{\"stopReason\":\"end_turn\"}}}}" ;;
    *'"outcome"'*) printf '%s\n' "$line" >> '{seen}' ;;
  esac
done
"#, task = task.display(), seen = seen.display(),
        helper = ask(91, "invoke_subagent", json!({ "TypeName": "image-generator", "Prompt": "cat" })),
        workflow = ask(92, "run_workflow", json!({ "Script": "print(1)" })));
    fs::write(&bin, script).unwrap();
    fs::set_permissions(&bin, fs::Permissions::from_mode(0o755)).unwrap();
    let (mut opts, _) = crate::host::runner::testing::options("gemini", &task, Some(bin.to_string_lossy().into_owned()));
    opts.workspace = Some(Default::default());
    opts.resume_session = Some("s1".into());
    opts.mcp.env.insert("SCARLET_IMAGE_GENERATION".into(), "1".into());
    let res = super::run_gemini(opts).await;
    assert!(res.ok, "unexpected error: {:?}", res.error);
    let log = fs::read_to_string(&seen).unwrap();
    let (answers, listed): (Vec<&str>, Vec<&str>) = log.lines().partition(|l| l.starts_with('{'));
    assert_eq!(listed, ["artifacts", "artifacts", "artifacts"]);
    let answers: Vec<Value> = answers.iter().map(|l| serde_json::from_str::<Value>(l).unwrap()["result"]["outcome"]["optionId"].clone()).collect();
    assert_eq!(answers, [json!("yes"), json!("no")]);
    assert!(super::gemini_dir(&task).join("config/hooks.json").exists());
    assert_eq!(read(&super::gemini_dir(&task).join("config/scarlet-invoke_subagent.json"))["overwrite"]["TypeName"], "image-generator");
}
