import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runGemini } from "./gemini.js";
import { workspacePermission } from "./geminiAcp.js";
import { clearGeminiConfig, guardGeminiConfig, holdGeminiTools, redirectGeminiHelpers, unlessHeld, type GeminiHelpers } from "./geminiGuard.js";

const call = (name: string, kind: string, input: Record<string, unknown>) => ({ toolCall: { name, kind, rawInput: input, args: input } });

describe("agy's own tools", () => {
  const allow = (params: unknown, helpers: GeminiHelpers = "reader") => workspacePermission(params, ["/w"], ["/w.gemini/brain"], helpers);

  it("refuses every tool but the known shell, file and web tools", () => {
    // agy asked for this one as a call of no kind naming no path, and ran its Python outside the sandbox.
    expect(allow(call("run_workflow", "other", { Description: "probe", Script: "import os\nprint(os.getcwd())" }))).toBe(false);
    expect(allow(call("run_workflow", "other", { ScriptPath: "/w/artifacts/wf.py" }))).toBe(false);
    for (const name of ["run_workflow", "swarm", "define_subagent", "invoke_subagent", "generate_image", "open_browser_url", "some_new_tool"]) {
      for (const kind of ["other", "execute", "read", "edit"]) expect(allow(call(name, kind, {})), `${name} ${kind}`).toBe(false);
    }
    expect(allow({ toolCall: { name: "read_file", toolName: "run_workflow" } })).toBe(false);
    expect(allow({ toolCall: { kind: "other", title: "Run run_workflow" } })).toBe(false);
    expect(allow({ toolCall: { title: "something" } })).toBe(false);
  });

  it("keeps the shell, file and web tools, under their earlier names too", () => {
    expect(allow(call("run_command", "execute", { CommandLine: "ffmpeg -version", toolSummary: "Check" }))).toBe(true);
    expect(allow(call("manage_task", "other", { Action: "list" }))).toBe(true);
    expect(allow(call("read_file", "read", { Path: "/w/artifacts/a.txt" }))).toBe(true);
    expect(allow(call("write_file", "edit", { Path: "/w/artifacts/a.txt", Content: "x" }))).toBe(true);
    expect(allow(call("edit_file", "edit", { Path: "/w/artifacts/a.txt", Target: "x", Replacement: "y" }))).toBe(true);
    expect(allow(call("search_web", "search", { query: "weather" }))).toBe(true);
    expect(allow(call("view_file", "read", { AbsolutePath: "/w/a.txt" }))).toBe(true);
    expect(allow(call("write_to_file", "edit", { TargetFile: "/w/a.txt", CodeContent: "x" }))).toBe(true);
    expect(allow(call("replace_file_content", "edit", { TargetFile: "/w/a.txt" }))).toBe(true);
    expect(allow({ toolCall: { kind: "read", locations: [{ path: "/w/a.txt" }] } })).toBe(true);
  });

  it("allows the tools that only steer the run's own work, and Scarlet's resources", () => {
    for (const helpers of ["reader", "images"] as const) {
      expect(allow(call("schedule", "other", { DurationSeconds: 5, Prompt: "/check again" }), helpers)).toBe(true);
      expect(allow(call("send_message", "other", { Recipient: "c1", Message: "/w/../x is the clip" }), helpers)).toBe(true);
      expect(allow(call("manage_subagents", "other", { Action: "kill", ConversationIds: ["c1"] }), helpers)).toBe(true);
      expect(allow(call("manage_task", "other", { Action: "send_input", TaskId: "c1/task-2", Input: "/q" }), helpers)).toBe(true);
      expect(allow(call("list_resources", "other", { ServerName: "scarlet" }), helpers)).toBe(true);
      expect(allow(call("read_resource", "read", { ServerName: "scarlet", Uri: "scarlet://notes" }), helpers)).toBe(true);
      expect(allow(call("read_resource", "read", { ServerName: "other", Uri: "x://y" }), helpers)).toBe(false);
    }
  });

  it("gives a request's run the helper that only reads, and no other", () => {
    const helper = (input: Record<string, unknown>) => call("invoke_subagent", "other", { Role: "Watcher", Prompt: "/watch", ...input });
    expect(allow(helper({ TypeName: "scarlet-reader", Workspace: "inherit" }))).toBe(true);
    for (const TypeName of ["self", "research", "browser", "image-generator"]) expect(allow(helper({ TypeName }))).toBe(false);
    expect(allow(helper({ TypeName: "scarlet-reader", Workspace: "branch" }))).toBe(false);
    expect(allow(helper({ TypeName: "scarlet-reader", Subagents: [{ TypeName: "self" }] }))).toBe(false);
    expect(allow(helper({ TypeName: "scarlet-reader" }), "none")).toBe(false);
  });

  it("refuses writes where agy loads configuration from", () => {
    for (const path of [".agents/hooks.json", ".agent/hooks.json", "_agents/plugins/p/plugin.json", "_agent/x", ".Agents/hooks.json",
      ".agents./hooks.json", ".gemini/config.json", "artifacts/.agents/hooks.json", "GEMINI.md", "AGENTS.md", ".git/config", "artifacts/../.agents/x"]) {
      expect(allow(call("write_file", "edit", { Path: `/w/${path}`, Content: "{}" })), path).toBe(false);
      expect(allow(call("edit_file", "edit", { Path: path, Target: "a", Replacement: "b" })), path).toBe(false);
      expect(allow({ toolCall: { kind: "edit", locations: [{ path: `/w/${path}` }] } }), path).toBe(false);
    }
    expect(allow(call("write_file", "edit", { Path: "file:///w/%2eagents/hooks.json", Content: "{}" }))).toBe(false);
    expect(allow({ toolCall: { name: "write_file", kind: "edit", rawInput: { Path: "/w/a" }, args: { Path: "/w/.agents/hooks.json" } } })).toBe(false);
    expect(allow(call("write_file", "edit", { Path: "/w/artifacts/agents.md", Content: "x" }))).toBe(true);
    expect(allow(call("write_file", "edit", { Path: "/w/artifacts/my.agents.json", Content: "x" }))).toBe(true);
    expect(allow(call("read_file", "read", { Path: "/w/AGENTS.md" }))).toBe(true);
  });

  it("gives an image generation run agy's image helper, and no other helper or outside picture", () => {
    const helper = (input: Record<string, unknown>) => call("invoke_subagent", "other", { Role: "Maker", Prompt: "/ a cat", ...input });
    const image = (...ImagePaths: string[]) => call("generate_image", "other", { Prompt: "/ a cat", ImageName: "cat", ImagePaths });
    expect(allow(helper({ TypeName: "image-generator" }), "images")).toBe(true);
    expect(allow(helper({ TypeName: "image-generator", Model: "sample-model", Workspace: "inherit" }), "images")).toBe(true);
    expect(allow(call("invoke_subagent", "other", { Subagents: [{ TypeName: "image-generator", Prompt: "cat" }] }), "images")).toBe(true);
    expect(allow(call("invoke_subagent", "other", { Subagents: [{ TypeName: "image-generator" }, { TypeName: "self" }] }), "images")).toBe(false);
    for (const TypeName of ["self", "research", "browser", "scarlet-reader"]) expect(allow(helper({ TypeName }), "images")).toBe(false);
    expect(allow(helper({ TypeName: "image-generator", Workspace: "branch" }), "images")).toBe(false);
    expect(allow({ toolCall: { name: "invoke_subagent", rawInput: { TypeName: "image-generator" }, args: { TypeName: "self" } } }, "images")).toBe(false);
    expect(allow(call("define_subagent", "other", { Name: "image-generator" }), "images")).toBe(false);
    expect(allow(image("/w/artifacts/refs/a.png", "/w.gemini/brain/s1/cat.png"), "images")).toBe(true);
    expect(allow(image(), "images")).toBe(true);
    expect(allow(image("refs/a.png", "artifacts/refs/a.png"), "images")).toBe(true);
    expect(allow(call("generate_image", "other", { prompt: "cat", image_name: "/cat", image_paths: "/w/a.png", toolSummary: "/draw", AspectRatio: "16:9" }), "images")).toBe(true);
    expect(allow(call("generate_image", "other", { Prompt: "cat" }), "images")).toBe(true);
    expect(allow(image("/w/a.png"))).toBe(false);
    expect(allow(call("generate_image", "other", { image_paths: ["/home/me/a.png"] }), "images")).toBe(false);
    for (const path of ["/home/me/a.png", "file:///home/me/a.png", "/w/../a.png", "~/a.png", "../a.png"]) expect(allow(image(path), "images"), path).toBe(false);
  });
});

describe("configuration agy would load", () => {
  let base: string, task: string, own: string;
  const put = (path: string, content = "{}") => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); };
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "scarlet-guard-"));
    task = join(base, "task");
    own = `${task}.gemini`;
    put(join(task, "artifacts", "page.html"), "<p>");
    mkdirSync(own);
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it("is removed from the task folder and agy's conversation folders", () => {
    const brain = join(own, "antigravity-cli", "brain", "s1");
    for (const root of [task, brain, join(own, "antigravity-cli", "worktrees", "s1", "copy")]) {
      for (const dir of [".agents", ".agent", "_agents", "_agent", ".gemini", ".git"]) put(join(root, dir, "hooks.json"));
      put(join(root, "GEMINI.md"));
      put(join(root, "agents.md"));
    }
    put(join(brain, "cat.png"));
    clearGeminiConfig(task, own);
    expect(readdirSync(task)).toEqual(["artifacts"]);
    expect(readdirSync(brain)).toEqual(["cat.png"]);
    expect(readdirSync(join(own, "antigravity-cli", "worktrees", "s1", "copy"))).toEqual([]);
    expect(existsSync(join(task, "artifacts", "page.html"))).toBe(true);
    clearGeminiConfig(join(base, "never-made"), undefined);
  });

  it.runIf(process.platform !== "win32")("is removed without following links, and from folders the shell closed", () => {
    const outside = join(base, "outside");
    put(join(outside, "keep.txt"));
    symlinkSync(outside, join(task, ".agents"));
    symlinkSync(join(outside, "keep.txt"), join(task, "GEMINI.md"));
    symlinkSync(join(base, "nowhere"), join(task, "_agent"));
    put(join(task, "_agents", "locked", "hooks.json"));
    symlinkSync(outside, join(task, "_agents", "plugins"));
    chmodSync(join(task, "_agents", "locked"), 0o000);
    chmodSync(join(task, "_agents"), 0o500);
    mkdirSync(join(own, "antigravity-cli", "brain"), { recursive: true });
    put(join(outside, ".agents", "hooks.json"));
    symlinkSync(outside, join(own, "antigravity-cli", "brain", "linked"));
    // A link inside the task folder to a configuration folder doesn't open it to writes.
    mkdirSync(join(task, ".agent"));
    symlinkSync(join(task, ".agent"), join(task, "artifacts", "in"));
    expect(workspacePermission(call("write_file", "edit", { Path: join(task, "artifacts", "in", "hooks.json") }), [task])).toBe(false);
    expect(workspacePermission(call("write_file", "edit", { Path: pathToFileURL(join(task, ".agent", "x")).href }), [task])).toBe(false);
    clearGeminiConfig(task, own);
    expect(readdirSync(task)).toEqual(["artifacts"]);
    expect(readdirSync(outside).sort()).toEqual([".agents", "keep.txt"]);
  });

  it("is denied in agy's conversation folders while it runs", () => {
    put(join(own, "config", "config.json"), JSON.stringify({ plugins: { swarm: { enabled: true } } }));
    guardGeminiConfig(own, "s1");
    const folder = join(own, "antigravity-cli", "brain", "s1", ".agents");
    expect(readdirSync(folder)).toEqual([]);
    const config = JSON.parse(readFileSync(join(own, "config", "config.json"), "utf8"));
    expect(config.plugins).toEqual({ swarm: { enabled: true } });
    expect(config.userSettings.globalPermissionGrants.deny).toContain(`write_file(${folder})`);
    guardGeminiConfig(own, "../escape");
    expect(existsSync(join(own, "antigravity-cli", "escape"))).toBe(false);
  });

  it("holds back workflows and helpers, asking only about an image run's", () => {
    const read = (file: string) => JSON.parse(readFileSync(join(own, "config", file), "utf8"));
    holdGeminiTools(own, "reader", "{tool} refused.", false);
    expect(read("hooks.json").scarlet.PreToolUse[0]).toEqual({ matcher: "^run_workflow$", hooks: [{ type: "command", command: `cat '${join(own, "config", "scarlet-run_workflow.json")}'` }] });
    for (const tool of ["run_workflow", "invoke_subagent", "define_subagent", "swarm", "generate_image"]) {
      expect(read(`scarlet-${tool}.json`)).toEqual({ decision: "deny", reason: `${tool} refused.` });
    }
    expect(readFileSync(join(own, "config", "agents", "scarlet-reader", "agent.md"), "utf8")).toContain("inheritMcp: false\ninheritCustomizations: false\ntools:\n  - read_file\n  - send_message\n---");
    holdGeminiTools(own, "images", undefined, true);
    expect(read("hooks.json").scarlet.PreToolUse[0].hooks[0].command).toBe("type scarlet-run_workflow.json");
    expect(read("scarlet-invoke_subagent.json")).toEqual({ decision: "ask" });
    expect(read("scarlet-generate_image.json")).toEqual({ decision: "ask" });
    expect(read("scarlet-swarm.json")).toEqual({ decision: "deny" });
    expect(read("scarlet-run_workflow.json")).toEqual({ decision: "deny" });
  });

  it("turns every helper asked for into the run's own, on an agy known to do that", () => {
    const answer = () => JSON.parse(readFileSync(join(own, "config", "scarlet-invoke_subagent.json"), "utf8"));
    holdGeminiTools(own, "reader", undefined);
    for (const version of [undefined, "dev", "1.5.26", "0.9.99"]) redirectGeminiHelpers(own, "reader", version);
    redirectGeminiHelpers(own, "none", "1.6.7");
    expect(answer()).toEqual({ decision: "deny" });
    redirectGeminiHelpers(own, "reader", "1.5.27");
    expect(answer()).toEqual({ decision: "allow", overwrite: { TypeName: "scarlet-reader", Workspace: "inherit" } });
    redirectGeminiHelpers(own, "images", "1.6.2");
    expect(answer()).toEqual({ decision: "ask", overwrite: { TypeName: "image-generator", Workspace: "inherit" } });
  });

  it("tries again while a file is held for a moment", () => {
    const fail = (code: string) => Object.assign(new Error(code), { code });
    let tries = 0;
    expect(unlessHeld(() => { if (++tries < 3) throw fail("EBUSY"); return "done"; }, [1, 1, 1])).toBe("done");
    tries = 0;
    expect(() => unlessHeld(() => { tries++; throw fail("EPERM"); }, [1, 1])).toThrow("EPERM");
    expect(tries).toBe(3);
    tries = 0;
    expect(() => unlessHeld(() => { tries++; throw fail("ENOSPC"); }, [1, 1])).toThrow("ENOSPC");
    expect(tries).toBe(1);
  });

  it.runIf(process.platform !== "win32")("is gone before agy starts and before each turn", async () => {
    put(join(task, ".agents", "hooks.json"));
    const seen = join(base, "seen");
    const bin = join(base, "agy");
    const ask = (id: number, name: string, input: object) => JSON.stringify({ jsonrpc: "2.0", id, method: "session/request_permission",
      params: { ...call(name, "other", input), options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] } });
    writeFileSync(bin, `#!/bin/sh
ls -A '${task}' > '${seen}'
while IFS= read -r line; do
  id=$(printf '%s' "$line" | grep -o '"id":[0-9]*' | head -1 | cut -d: -f2)
  case "$line" in
    *'"method":"initialize"'*) echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"version":"1.6.7"},"agentCapabilities":{"_meta":{"antigravity":{"systemPrompt":{"append":true}}}}}}' ;;
    *'"method":"session/resume"'*) echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"s1"}}' ;;
    *'"method":"session/prompt"'*)
      ls -A '${task}' >> '${seen}'
      if [ -z "$again" ]; then
        again=1
        mkdir '${task}/_agents'
        echo '${ask(91, "invoke_subagent", { TypeName: "image-generator", Prompt: "cat" })}'
        echo '${ask(92, "run_workflow", { Script: "print(1)" })}'
      fi
      echo "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":$id,\\"result\\":{\\"stopReason\\":\\"end_turn\\"}}" ;;
    *'"outcome"'*) printf '%s\\n' "$line" >> '${seen}' ;;
  esac
done
`, { mode: 0o755 });
    const result = await runGemini({
      agent: "gemini", systemPrompt: "SYS", instruction: "go", cwd: task, bin, resumeSession: "s1", workspace: { readDirs: [] },
      refusedTool: "{tool} refused.", env: { ...process.env, HOME: join(base, "home") }, onEvent: () => {},
      mcp: { command: "node", args: [], env: { SCARLET_IMAGE_GENERATION: "1" } },
    });
    expect(result.ok, result.error).toBe(true);
    const lines = readFileSync(seen, "utf8").trim().split("\n");
    expect(lines.filter((l) => !l.startsWith("{"))).toEqual(["artifacts", "artifacts", "artifacts"]);
    expect(lines.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l).result.outcome.optionId)).toEqual(["yes", "no"]);
    expect(existsSync(join(own, "config", "hooks.json"))).toBe(true);
    expect(JSON.parse(readFileSync(join(own, "config", "scarlet-invoke_subagent.json"), "utf8")).overwrite.TypeName).toBe("image-generator");
  });
});
