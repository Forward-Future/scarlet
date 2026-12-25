import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as machine from "./machine.js";
import { createProject, emptyTimeline, timelineFromKeepRanges } from "@scarlet/timeline";
import type { AgentAvailability, AgentHost, Task } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import type { Ctx } from "../context.js";
import { createVersionBranch, updateBranchHead } from "./branches.js";
import { heardAnswer, helperAnswer, listenerFor, listenFor, watcherFor, watchFor } from "./listening.js";
import { taskPrompt } from "./taskPrompts.js";
import { appendTaskEvent, cancelTask, completeTask, createTask } from "./tasks.js";
import { claimTask } from "./taskQueue.js";
import { ensureProjectHead, storeVersion } from "./timeline.js";

let dataDir: string;
let workspace: ScarletApp;
let ctx: Ctx;
const by = { type: "human", name: "Editor" } as const;
const ask = { mediaId: "mic", from: 1074.5, to: 1089.75, question: "Where does the abandoned first try end?" };

function deliver(task: Task, clip: Record<string, unknown>) {
  appendTaskEvent(ctx, ctx.repos.tasks.get(task.id)!, { type: "log", text: "", data: { kind: "helper_delivery", ...clip } });
}

beforeEach(async () => {
  // These tasks can be claimed synchronously, before the first macOS memory sample.
  vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 2, burst: 0, lowMemory: false });
  dataDir = await mkdtemp(join(tmpdir(), "scarlet-listening-"));
  workspace = createApp({ dataDir, env: {}, log: () => {} });
  ({ ctx } = workspace);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await ctx.close();
  await rm(dataDir, { recursive: true, force: true });
});

function hostWith(agents: AgentAvailability[], seenAgo = 0): AgentHost {
  return ctx.repos.hosts.put({ id: `host_${agents.map(a => a.id).join("_")}`, name: "Mac", userId: "user", platform: "darwin", online: true, agents,
    lastSeenAt: new Date(Date.now() - seenAgo).toISOString() });
}
function request(agent: "claude" | "codex" | "gemini" = "claude", model?: string): Task {
  const project = ctx.repos.projects.insert(createProject("Interview"));
  ctx.repos.projects.putMedia(project.id, { id: "mic", name: "mic", path: "mic.wav", kind: "audio", duration: 2000, hasAudio: true }, "ready");
  return createTask(ctx, { projectId: project.id, kind: "edit", agent, model, instruction: "Cut the dialogue", createdBy: by });
}

const source: AgentAvailability = { id: "codex", installed: true, model: "first", models: ["first", "second"],
  modelOptions: { first: { efforts: [], speeds: [], inputModalities: ["text", "audio"] }, second: { efforts: [], speeds: [], inputModalities: ["text"] } } };

it("takes the selected entry or the claiming host's default, and refreshes on a new claim", () => {
  const capable = hostWith([source]);
  const own = claimTask(ctx, capable, request("codex").id)!;
  expect(own.inputModalities).toEqual(["text", "audio"]);
  expect(listenerFor(ctx, own)).toBeUndefined();
  const selected = claimTask(ctx, capable, request("codex", "second").id)!;
  expect(selected.inputModalities).toEqual(["text"]);
  expect(listenerFor(ctx, selected)).toMatchObject({ agent: source.id, model: "first" });
  const updated = hostWith([{ ...source, modelOptions: undefined }]);
  ctx.repos.tasks.put({ ...own, state: "queued", hostId: null });
  expect(claimTask(ctx, updated, own.id)!.inputModalities).toBeUndefined();
});

it("uses the host's actual default when an older catalog omits inputs", () => {
  const host = hostWith([{ id: "gemini", installed: true, model: "first" }, source]);
  const own = claimTask(ctx, host, request("gemini").id)!;
  expect(own.model).toBeUndefined();
  expect(listenerFor(ctx, own)).toMatchObject({ agent: source.id, model: "first" });
});

it("runs a helper only on a host that can deliver the passage and keeps its inputs for that attempt", async () => {
  const capable = hostWith([source]);
  const other = hostWith([{ ...source, modelOptions: undefined }, { id: "claude", installed: true }]);
  const elsewhere = claimTask(ctx, other, request("codex", "first").id)!;
  expect(elsewhere.inputModalities).toBeUndefined();
  expect(await listenFor(ctx, elsewhere.id, ask, 0)).toMatchObject({ state: "listening", by: { model: "first" } });
  const [pending] = ctx.repos.tasks.select("kind = 'listen_check'");
  expect(() => claimTask(ctx, other, pending!.id)).toThrow("host has no usable");
  const helper = claimTask(ctx, capable, undefined, [], undefined, [source.id])!;
  expect(helper).toMatchObject({ kind: "listen_check", model: "first", inputModalities: ["text", "audio"] });
  hostWith([{ ...source, modelOptions: undefined }]);
  expect(taskPrompt(ctx, ctx.repos.tasks.get(helper.id)!).instruction).toContain("each part comes back as audio");
});

it("picks a model that can hear for a request whose model can't, Gemini first, and none for one that hears itself", () => {
  const claude = request("claude");
  expect(listenerFor(ctx, claude)).toBeUndefined();
  hostWith([{ id: "claude", installed: true }, { id: "codex", installed: true, models: ["gpt-6.2-sol", "gpt-6-astra-audio"] }]);
  // This host provided names alone.
  expect(listenerFor(ctx, claude)).toBeUndefined();
  hostWith([{ id: "gemini", installed: true }]);
  expect(listenerFor(ctx, claude)).toEqual({ agent: "gemini" });
  // A request on a model that hears plays the recording itself.
  expect(listenerFor(ctx, request("gemini"))).toBeUndefined();
  expect(listenerFor(ctx, request("codex", "gpt-6-astra-audio"))).toEqual({ agent: "gemini" });
});

it("leaves out a model that isn't signed in or a host that has gone quiet", () => {
  const claude = request("claude");
  hostWith([{ id: "gemini", installed: true, loggedIn: false }]);
  expect(listenerFor(ctx, claude)).toBeUndefined();
  hostWith([{ id: "gemini", installed: true }, { id: "codex", installed: true }], 10 * 60_000);
  expect(listenerFor(ctx, claude)).toBeUndefined();
});

// Work handed to another model goes by the request's own rule: a model that hears listens for it when one is signed
// in, and with none there is no listening.
it("picks a listener for work handed to a model that can't hear, and none when no model that hears is signed in", () => {
  const claude = request("gemini");
  const handOff = createTask(ctx, { projectId: claude.projectId, kind: "hand_off", agent: "claude", instruction: "Cut the dialogue",
    context: { checksTaskId: claude.id, handOff: { typeId: "cutting", name: "Cutting", brief: "Cut the dialogue" } }, createdBy: by });
  expect(listenerFor(ctx, handOff)).toBeUndefined();
  hostWith([{ id: "claude", installed: true }, { id: "gemini", installed: true }]);
  expect(listenerFor(ctx, handOff)).toEqual({ agent: "gemini" });
  // Handed to a model that hears, it plays the recording itself.
  const hears = createTask(ctx, { projectId: claude.projectId, kind: "hand_off", agent: "gemini", instruction: "Cut the dialogue",
    context: { checksTaskId: claude.id, handOff: { typeId: "cutting", name: "Cutting", brief: "Cut the dialogue" } }, createdBy: by });
  expect(listenerFor(ctx, hears)).toBeUndefined();
});

it("says plainly when no model can hear, and starts nothing", async () => {
  const claude = request("claude");
  expect(await listenFor(ctx, claude.id, ask, 0)).toEqual({ state: "unavailable", reason: "No model that can hear is signed in on this computer." });
  expect(ctx.repos.tasks.select("kind = 'listen_check'")).toHaveLength(0);
  expect(ctx.repos.taskEvents.list(claude.id, "conversation").filter(e => e.data?.warning === "model_unavailable")).toEqual([]);
});

it("records a conversation warning when an explicitly picked listener is unavailable, not on automatic", async () => {
  hostWith([{ id: "claude", installed: true, loggedIn: true }, { id: "gemini", installed: true, loggedIn: false }]);
  const autoTask = request("claude");
  expect((await listenFor(ctx, autoTask.id, ask, 0)).state).toBe("unavailable");
  expect(ctx.repos.taskEvents.list(autoTask.id, "conversation").filter(e => e.data?.warning === "model_unavailable")).toEqual([]);

  ctx.repos.settings.update({ listening: "gemini:sample-model" });
  const explicitTask = createTask(ctx, { projectId: autoTask.projectId, kind: "edit", agent: "claude", instruction: "Check the join", createdBy: by });
  expect((await listenFor(ctx, explicitTask.id, ask, 0)).state).toBe("unavailable");
  expect(ctx.repos.taskEvents.list(explicitTask.id, "conversation").filter(e => e.data?.warning === "model_unavailable")).toHaveLength(1);
});

it("has the listener hear the passage beside the request, while it works, and gives the request its words", async () => {
  const host = hostWith([{ id: "claude", installed: true }, { id: "gemini", installed: true }]);
  const claude = request("claude");
  expect(claimTask(ctx, host, claude.id)?.state).toBe("claimed");
  expect(await listenFor(ctx, claude.id, ask, 0)).toEqual({ state: "listening", by: { agent: "gemini" } });
  const [check] = ctx.repos.tasks.select("kind = 'listen_check'");
  expect(check).toMatchObject({ agent: "gemini", context: { checksTaskId: claude.id, listenCheck: ask } });
  // Its prompt is about the passage, and it is launched with agy's file viewer, which is how Gemini hears.
  const prompt = taskPrompt(ctx, check!, { workDir: "/tmp/run" });
  expect(prompt.workspace).toBe(true);
  expect(prompt.systemPrompt).toMatch(/^# You are listening to one passage of a recording/);
  expect(prompt.instruction).toContain("Where does the abandoned first try end?");
  expect(prompt.instruction).toContain("Open that file with your own file viewer to hear it.");
  // A side check: it starts in a check slot while the request holds its own.
  expect(claimTask(ctx, host, undefined, [], undefined, ["gemini"])?.id).toBe(check!.id);
  deliver(check!, { ...ask, audio: true });
  completeTask(ctx, ctx.repos.tasks.get(check!.id)!, { state: "done", summary: "HEARD\nThe first try ends at 1077.9 s on “pace”." });
  // Asked again for the same passage and question, the answer already given comes back, with no second listen.
  expect(await listenFor(ctx, claude.id, ask, 0)).toEqual({ state: "heard", answer: "The first try ends at 1077.9 s on “pace”.", by: { agent: "gemini" } });
  expect(await listenFor(ctx, claude.id, { ...ask, question: " Where does the abandoned first try end? " }, 0)).toMatchObject({ state: "heard" });
  expect(ctx.repos.tasks.select("kind = 'listen_check'")).toHaveLength(1);
  // A different question is a listen of its own.
  await listenFor(ctx, claude.id, { ...ask, question: "Is “which” said whole?" }, 0);
  expect(ctx.repos.tasks.select("kind = 'listen_check'")).toHaveLength(2);
});

it("keeps a verbatim listen separate from an ordinary question about the same passage", async () => {
  const host = hostWith([{ id: "claude", installed: true }, { id: "gemini", installed: true }]);
  const task = claimTask(ctx, host, request().id)!;
  await listenFor(ctx, task.id, ask, 0);
  const [first] = ctx.repos.tasks.select("kind = 'listen_check'");
  deliver(first!, { ...ask, audio: true });
  completeTask(ctx, ctx.repos.tasks.get(first!.id)!, { state: "done", summary: "HEARD\nAt the end." });
  const verbatim = { ...ask, verbatim: true as const };
  expect(await listenFor(ctx, task.id, verbatim, 0)).toMatchObject({ state: "listening" });
  await listenFor(ctx, task.id, verbatim, 0);
  const checks = ctx.repos.tasks.select("kind = 'listen_check'", [], "rowid");
  expect(checks).toHaveLength(2);
  expect(checks[1]!.context.listenCheck).toMatchObject(verbatim);
  expect(await listenFor(ctx, task.id, ask, 0)).toMatchObject({ state: "heard", answer: "At the end." });
});

it("starts a listen only while its request works, and stops it with the request", async () => {
  const host = hostWith([{ id: "claude", installed: true }, { id: "gemini", installed: true }]);
  const claude = request("claude");
  expect(claimTask(ctx, host, claude.id)?.state).toBe("claimed");
  await listenFor(ctx, claude.id, ask, 0);
  const [check] = ctx.repos.tasks.select("kind = 'listen_check'");
  cancelTask(ctx, ctx.repos.tasks.get(claude.id)!);
  expect(ctx.repos.tasks.get(check!.id)?.state).toBe("cancelled");
  expect(claimTask(ctx, host, undefined, [], undefined, ["gemini"])).toBeNull();
});

it("follows the editor's listening setting: one model they picked, or none when off, with no other swapped in", async () => {
  const claude = request("claude");
  hostWith([{ id: "claude", installed: true }, { id: "gemini", installed: true, models: ["gemini-4-neon", "claude-opus-5-5"] },
    { id: "codex", installed: true, models: ["gpt-6.2-sol", "gpt-6-astra-audio"] }]);
  expect(listenerFor(ctx, claude)).toEqual({ agent: "gemini" });
  // A third-party model run through agy cannot hear WAV files itself, so Gemini listens for it too.
  expect(listenerFor(ctx, request("gemini", "claude-opus-5-5"))).toEqual({ agent: "gemini" });
  expect(listenerFor(ctx, request("gemini", "gemini-4-neon"))).toBeUndefined();
  ctx.repos.settings.update({ listening: "codex:gpt-6-astra-audio" });
  expect(listenerFor(ctx, claude)).toBeUndefined();
  ctx.repos.settings.update({ listening: "gemini:gemini-4-neon" });
  expect(listenerFor(ctx, claude)).toEqual({ agent: "gemini", model: "gemini-4-neon" });
  // A model that can't hear (including a third-party model on agy), or one not signed in, is never used.
  ctx.repos.settings.update({ listening: "gemini:claude-opus-5-5" });
  expect(listenerFor(ctx, claude)).toBeUndefined();
  ctx.repos.settings.update({ listening: "codex:gpt-6.2-sol" });
  expect(listenerFor(ctx, claude)).toBeUndefined();
  ctx.repos.settings.update({ listening: "off" });
  expect(listenerFor(ctx, claude)).toBeUndefined();
  expect(await listenFor(ctx, claude.id, ask, 0)).toEqual({ state: "unavailable", reason: "The editor turned listening off." });
});

describe("watching", () => {
  const watchAsk = { mediaId: "cam", from: 20, to: 32, question: "When does the lower third land?" };
  function videoRequest(agent: "claude" | "gemini" = "claude", model?: string): Task {
    const task = request(agent, model);
    ctx.repos.projects.putMedia(task.projectId, { id: "cam", name: "Camera", path: "cam.mp4", kind: "video", duration: 60, hasAudio: true }, "ready");
    return task;
  }

  it("does not pile up video checks when memory is low, keeps answers and recovers", async () => {
    const host = hostWith([{ id: "claude", installed: true }, { id: "gemini", installed: true }]);
    const parent = claimTask(ctx, host, videoRequest().id)!;
    const memory = vi.mocked(machine.effectiveRenderLimits);
    expect(await watchFor(ctx, parent.id, watchAsk, 0)).toMatchObject({ state: "watching" });
    const checks = () => ctx.repos.tasks.select("kind = 'listen_check'");
    const [check] = checks();
    deliver(check!, { ...watchAsk, video: true, audio: false });
    completeTask(ctx, ctx.repos.tasks.get(check!.id)!, { state: "done", summary: "SEEN\nA title." });

    memory.mockReturnValue({ concurrency: 1, burst: 0, lowMemory: true });
    expect(await watchFor(ctx, parent.id, watchAsk, 0)).toMatchObject({ state: "seen", answer: "A title." });
    const more = Array.from({ length: 5 }, (_, i) => ({ ...watchAsk, from: i }));
    const results = await Promise.all(more.map(ask => watchFor(ctx, parent.id, ask, 0)));
    expect(checks()).toHaveLength(1);
    for (const result of results) expect(result).toMatchObject({ state: "unavailable", reason: expect.stringMatching(/memory/i) });
    expect(ctx.repos.taskEvents.list(parent.id, "conversation").filter(e => e.data?.kind === "editor_progress" && /memory/i.test(e.text))).toHaveLength(1);

    memory.mockReturnValue({ concurrency: 2, burst: 0, lowMemory: false });
    expect(await watchFor(ctx, parent.id, more[0]!, 0)).toMatchObject({ state: "watching" });
    expect(checks()).toHaveLength(2);
  });

  it("holds queued video checks when memory drops without blocking audio, then resumes", async () => {
    const host = hostWith([{ id: "claude", installed: true }, { id: "gemini", installed: true }]);
    const parent = claimTask(ctx, host, videoRequest().id)!;
    const memory = vi.mocked(machine.effectiveRenderLimits);
    await watchFor(ctx, parent.id, watchAsk, 0);
    const claim = () => claimTask(ctx, host, undefined, [], undefined, ["gemini"]);
    memory.mockReturnValue({ concurrency: 1, burst: 0, lowMemory: true });
    await listenFor(ctx, parent.id, ask, 0);
    expect(claim()?.context.listenCheck).toEqual(ask);
    expect(claim()).toBeNull();
    expect(await watchFor(ctx, parent.id, watchAsk, 0)).toMatchObject({ state: "unavailable", reason: expect.stringMatching(/memory/i) });
    memory.mockReturnValue({ concurrency: 2, burst: 0, lowMemory: false });
    expect(claim()?.context.watchCheck).toEqual(watchAsk);
    expect(claim()).toBeNull();
  });

  it("stops waiting for a blocked clip but lets a model finish watching a delivered clip", async () => {
    const host = hostWith([{ id: "claude", installed: true }, { id: "gemini", installed: true }]);
    const parent = claimTask(ctx, host, videoRequest().id)!;
    const second = { ...watchAsk, from: 0 };
    const claim = () => claimTask(ctx, host, undefined, [], undefined, ["gemini"])!;
    const pending = watchFor(ctx, parent.id, watchAsk, 5_000);
    const blocked = claim();
    await watchFor(ctx, parent.id, second, 0);
    const viewing = claim();
    deliver(viewing, { ...second, video: true });
    vi.mocked(machine.effectiveRenderLimits).mockReturnValue({ concurrency: 1, burst: 0, lowMemory: true });
    expect(await watchFor(ctx, parent.id, second, 0)).toMatchObject({ state: "watching" });
    expect(await watchFor(ctx, parent.id, watchAsk, 0)).toMatchObject({ state: "unavailable", reason: expect.stringMatching(/memory/i) });
    completeTask(ctx, blocked, { state: "done", summary: "NOT SEEN\nThe clip could not be prepared." });
    expect(await pending).toMatchObject({ state: "unavailable", reason: expect.stringMatching(/memory/i) });
    completeTask(ctx, ctx.repos.tasks.get(viewing.id)!, { state: "done", summary: "SEEN\nA title." });
    expect(await watchFor(ctx, parent.id, second, 0)).toMatchObject({ state: "seen", answer: "A title." });
  });

  it("keeps hearing and vision choices independent and reuses only matching checks", async () => {
    const parent = videoRequest();
    const host = hostWith([{ id: parent.agent, installed: true }, { ...source, modelOptions: {
      first: { efforts: [{ id: "a" }, { id: "b" }], speeds: [{ id: "c" }], inputModalities: ["audio", "image"] },
    } }]);
    const model = `${source.id}:${source.model}`;
    const listening = { model, effort: "a", serviceTier: "c" };
    const watching = { model, effort: "b" };
    ctx.repos.settings.update({ listening, watching });
    claimTask(ctx, host, parent.id);
    await listenFor(ctx, parent.id, ask, 0);
    await watchFor(ctx, parent.id, watchAsk, 0);
    const claim = () => claimTask(ctx, host, undefined, [], undefined, [source.id]);
    expect(claim()).toMatchObject({ model: source.model, effort: "a", serviceTier: "c", context: { listenCheck: ask } });
    const watch = claim();
    expect(watch).toMatchObject({ model: source.model, effort: "b", context: { watchCheck: watchAsk } });
    expect(watch?.serviceTier).toBeUndefined();
    await watchFor(ctx, parent.id, watchAsk, 0);
    expect(claim()).toBeNull();
    ctx.repos.settings.update({ watching: listening });
    await watchFor(ctx, parent.id, watchAsk, 0);
    expect(claim()).toMatchObject({ model: source.model, effort: "a", serviceTier: "c", context: { watchCheck: watchAsk } });
  });

  it("drops options offered only on a host that cannot watch the clip", async () => {
    const parent = videoRequest();
    const host = hostWith([{ id: parent.agent, installed: true }, { ...source, modelOptions: {
      first: { efforts: [], speeds: [{ id: "c" }], inputModalities: ["video"] },
    } }]);
    hostWith([{ ...source, modelOptions: {
      first: { efforts: [{ id: "a" }], speeds: [{ id: "c" }], inputModalities: ["text"] },
    } }]);
    ctx.repos.settings.update({ watching: { model: `${source.id}:${source.model}`, effort: "a", serviceTier: "c" } });
    claimTask(ctx, host, parent.id);
    await watchFor(ctx, parent.id, watchAsk, 0);
    const check = claimTask(ctx, host, undefined, [], undefined, [source.id]);
    expect(check).toMatchObject({ kind: "listen_check", serviceTier: "c" });
    expect(check?.effort).toBeUndefined();
  });

  it("uses the claiming host's video entry for the request and for helpers independently of audio", async () => {
    const host = hostWith([{ ...source, modelOptions: {
      ...source.modelOptions, second: { efforts: [], speeds: [], inputModalities: ["video"] },
    } }, { id: "claude", installed: true }]);
    const own = claimTask(ctx, host, request("codex", "second").id)!;
    expect(watcherFor(ctx, own)).toBeUndefined();
    expect(listenerFor(ctx, own)).toEqual({ agent: source.id, model: "first" });
    const parent = claimTask(ctx, host, videoRequest().id)!;
    expect(await watchFor(ctx, parent.id, watchAsk, 0)).toMatchObject({ state: "watching", by: { agent: source.id, model: "second" } });
    const helper = claimTask(ctx, host, undefined, [], undefined, [source.id])!;
    expect(helper).toMatchObject({ kind: "listen_check", inputModalities: ["video"] });
    const prompt = taskPrompt(ctx, helper);
    expect(prompt.instruction).toContain("watch_video");
    expect(prompt.systemPrompt).toContain("Audio is unavailable");
    expect(prompt.systemPrompt).not.toContain("SEEN AND HEARD");
  });

  it("routes Vision to inline frames and sound without claiming MP4 playback", async () => {
    const model = "sample-review";
    const host = hostWith([{ id: "claude", installed: true }, { id: "codex", installed: true, models: [model],
      modelOptions: { [model]: { efforts: [], speeds: [], inputModalities: ["text", "image", "audio"] } } }]);
    ctx.repos.settings.update({ watching: "codex:sample-review" });
    const parent = claimTask(ctx, host, videoRequest().id)!;
    expect(await watchFor(ctx, parent.id, watchAsk, 0)).toMatchObject({ state: "watching", by: { agent: "codex", model } });
    const helper = claimTask(ctx, host, undefined, [], undefined, ["codex"])!;
    expect(helper.model).toBe(model);
    const prompt = taskPrompt(ctx, helper);
    expect(prompt.instruction).toContain("watch_video");
    expect(prompt.instruction).not.toContain("MP4");
    const result = () => helperAnswer(ctx, { ...helper, summary: "SEEN AND HEARD\nA title appears." });
    deliver(helper, { ...watchAsk, frames: true, video: false, audio: true, to: 28 });
    expect(result()).toHaveProperty("error");
    deliver(helper, { ...watchAsk, frames: true, video: false, audio: true, from: 28 });
    expect(result()).toMatchObject({ heard: true, answer: expect.stringContaining("A title appears.") });
    const dense = { ...watchAsk, slow: 4 };
    const detail = { ...helper, summary: "SEEN AND HEARD\nThe title follows the beat.", context: { ...helper.context, watchCheck: dense } };
    expect(helperAnswer(ctx, detail)).toHaveProperty("error");
    deliver(helper, { ...dense, frames: true, video: false, audio: true });
    expect(helperAnswer(ctx, detail)).toMatchObject({ heard: true });
  });

  it("keeps a video helper off a host offering only sound for the same choice", async () => {
    const viewer: AgentAvailability = { id: "gemini", installed: true, model: "first",
      modelOptions: { first: { efforts: [], speeds: [], inputModalities: ["text", "audio", "video"] } } };
    const capable = hostWith([viewer]);
    const limited = hostWith([{ ...viewer, modelOptions: source.modelOptions }, { id: "claude", installed: true }]);
    const parent = claimTask(ctx, limited, videoRequest().id)!;
    expect(await watchFor(ctx, parent.id, watchAsk, 0)).toMatchObject({ state: "watching", by: { model: "first" } });
    expect(claimTask(ctx, limited, undefined, [], undefined, [viewer.id])).toBeNull();
    expect(claimTask(ctx, capable, undefined, [], undefined, [viewer.id])).toMatchObject({
      kind: "listen_check", model: "first", inputModalities: ["text", "audio", "video"],
    });
  });

  it("picks a Gemini model that watches video independently of Hearing, and none for one that watches itself", async () => {
    const claude = videoRequest("claude");
    expect(watcherFor(ctx, claude)).toBeUndefined();
    // The CLI's default model doesn't watch: another of its models that does is used.
    hostWith([
      { id: "claude", installed: true },
      { id: "codex", installed: true, models: ["gpt-6-astra-audio"] },
      { id: "gemini", installed: true, model: "gemini-3.8-flash", models: ["gemini-3.8-flash", "gemini-4-neon", "gemini-4-carbon"] },
    ]);
    expect(watcherFor(ctx, claude)).toEqual({ agent: "gemini", model: "gemini-4-neon" });
    expect(watcherFor(ctx, videoRequest("gemini", "claude-opus-5-5"))).toEqual({ agent: "gemini", model: "gemini-4-neon" });
    expect(watcherFor(ctx, videoRequest("gemini", "gemini-4-neon"))).toBeUndefined();
    // Hearing and Vision are separate: one Gemini model can hear while another watches, and turning Hearing off leaves Vision on.
    ctx.repos.settings.update({ listening: "gemini:gemini-3.8-flash", watching: "gemini:gemini-4-carbon" });
    expect(listenerFor(ctx, claude)).toEqual({ agent: "gemini", model: "gemini-3.8-flash" });
    expect(watcherFor(ctx, claude)).toEqual({ agent: "gemini", model: "gemini-4-carbon" });
    ctx.repos.settings.update({ listening: "off", watching: "auto" });
    expect(listenerFor(ctx, claude)).toBeUndefined();
    expect(watcherFor(ctx, claude)).toEqual({ agent: "gemini", model: "gemini-4-neon" });
    // Turning Vision off leaves Hearing on, and picking an unavailable Vision model never swaps in another.
    ctx.repos.settings.update({ listening: "auto", watching: "gemini:gemini-4-argon" });
    expect(watcherFor(ctx, claude)).toBeUndefined();
    ctx.repos.settings.update({ watching: "off" });
    expect(listenerFor(ctx, claude)).toEqual({ agent: "gemini", model: "gemini-3.8-flash" });
    expect(watcherFor(ctx, claude)).toBeUndefined();
    expect(await watchFor(ctx, claude.id, watchAsk, 0)).toEqual({ state: "unavailable", reason: "The editor turned vision off." });
  });

  it("has the watcher watch the stretch beside the request, pinned to the edit it asked about, and gives back its words", async () => {
    const claude = videoRequest("claude");
    expect(await watchFor(ctx, claude.id, watchAsk, 0)).toEqual({ state: "unavailable", reason: "No model that watches video is signed in on this computer." });
    expect(ctx.repos.tasks.select("kind = 'listen_check'")).toHaveLength(0);
    const host = hostWith([{ id: "claude", installed: true }, { id: "gemini", installed: true, model: "gemini-4-neon", models: ["gemini-4-neon"] }]);
    expect(claimTask(ctx, host, claude.id)?.state).toBe("claimed");
    expect(await watchFor(ctx, claude.id, watchAsk, 0)).toEqual({ state: "watching", by: { agent: "gemini", model: "gemini-4-neon" } });
    const [check] = ctx.repos.tasks.select("kind = 'listen_check'");
    expect(check).toMatchObject({ agent: "gemini", model: "gemini-4-neon", instruction: "Watch Camera from 20 s to 32 s", context: { checksTaskId: claude.id, watchCheck: watchAsk } });
    const prompt = taskPrompt(ctx, check!, { workDir: "/tmp/run" });
    expect(prompt.workspace).toBe(true);
    expect(prompt.systemPrompt).toMatch(/^# You are watching one stretch of video/);
    expect(prompt.instruction).toContain("When does the lower third land?");
    expect(prompt.instruction).toContain("watch_video");
    deliver(check!, { ...watchAsk, video: true, audio: false });
    completeTask(ctx, ctx.repos.tasks.get(check!.id)!, { state: "done", summary: "SEEN\nIt slides in at 24.0 s." });
    expect(await watchFor(ctx, claude.id, watchAsk, 0)).toEqual({ state: "seen", answer: "It slides in at 24.0 s.", by: { agent: "gemini", model: "gemini-4-neon" } });
    expect(ctx.repos.tasks.select("kind = 'listen_check'")).toHaveLength(1);
    await expect(watchFor(ctx, claude.id, { ...watchAsk, to: 1900 }, 0)).rejects.toThrow(/up to 30 minutes/);
    // Slowed for a closer look, it is another watch, and the run is told to slow it.
    expect(await watchFor(ctx, claude.id, { ...watchAsk, to: 24, slow: 4 }, 0)).toEqual({ state: "watching", by: { agent: "gemini", model: "gemini-4-neon" } });
    const slowed = ctx.repos.tasks.select("kind = 'listen_check'").find(task => task.context.watchCheck?.slow === 4)!;
    expect(slowed.instruction).toBe("Watch Camera from 20 s to 24 s, 4 times slower");
    expect(taskPrompt(ctx, slowed, { workDir: "/tmp/run" }).instruction).toMatch(/`slow` 4/);
    await expect(watchFor(ctx, claude.id, { ...watchAsk, mediaId: "mic" }, 0)).rejects.toThrow(/no picture/);
  });
});

it.each(["watch", "listen"] as const)("reuses a confirmed %s only while the requested pictures and sound are unchanged", async how => {
  const task = request();
  const host = hostWith([{ id: "claude", installed: true }, { id: "gemini", installed: true }]);
  claimTask(ctx, host, task.id);
  const { projectId } = task;
  ctx.paths.ensureProject(projectId);
  const recording = join(ctx.paths.media(projectId), "take.mp4");
  await writeFile(recording, "first recording");
  ctx.repos.projects.putMedia(projectId, { id: "take", name: "take", path: "take.mp4", kind: "video", duration: 60, hasAudio: true }, "ready");
  const cut = timelineFromKeepRanges(projectId, "take", [{ start: 0, end: 12 }, { start: 16, end: 25 }]);
  const original = storeVersion(ctx, projectId, cut, { parent: null }).version;
  const passage = { from: 1, to: 4, question: "What happens here?" };
  const run = (version: string, again = false, part = passage) =>
    (how === "watch" ? watchFor : listenFor)(ctx, task.id, { version, ...part }, 0, again);
  const checks = () => ctx.repos.tasks.select("kind = 'listen_check'");
  const pending = how === "watch" ? "watching" : "listening";
  expect((await run(original)).state).toBe(pending);
  const [check] = checks();
  deliver(check!, { ...passage, version: original, audio: true, video: how === "watch" });
  completeTask(ctx, ctx.repos.tasks.get(check!.id)!, { state: "done", summary: (how === "watch" ? "SEEN AND HEARD" : "HEARD") + "\nThe introduction." });
  const save = (index: number, patch: { volume?: number; opacity?: number; sourceIn?: number }) => {
    const next = structuredClone(cut);
    Object.assign(next.tracks[0]!.clips[index]!, patch);
    return storeVersion(ctx, projectId, next, { parent: original }).version;
  };
  const later = save(1, { sourceIn: 20 });
  expect(later).not.toBe(original);
  expect(await run(later)).toMatchObject({ answer: "The introduction.", ...(how === "watch" && { heard: true }) });
  expect(checks()).toHaveLength(1);
  expect((await run(save(0, { volume: 0.5 }))).state).toBe(pending);
  expect((await run(save(0, { opacity: 0.5 }))).state).toBe(pending);
  expect((await run(save(0, { sourceIn: 0.003 }))).state).toBe(pending);
  expect((await run(later, false, { ...passage, from: 1.0001 })).state).toBe(pending);
  expect((await run(later, false, { ...passage, question: "What happens next?" })).state).toBe(pending);
  expect((await run(later, true)).state).toBe(pending);
  // A change outside the question can still affect every word through the master gain.
  const normalized = structuredClone(cut);
  normalized.audioEffects = [{ type: "loudnorm", enabled: true, params: { i: -16 } }];
  const firstMix = storeVersion(ctx, projectId, normalized, { parent: original }).version;
  expect((await run(firstMix)).state).toBe(pending);
  const mix = checks().find(t => (t.context.listenCheck ?? t.context.watchCheck)?.version === firstMix)!;
  deliver(mix, { ...passage, version: firstMix, audio: true, video: how === "watch" });
  completeTask(ctx, ctx.repos.tasks.get(mix.id)!, { state: "done", summary: (how === "watch" ? "SEEN AND HEARD" : "HEARD") + "\nThe level is even." });
  Object.assign(normalized.tracks[0]!.clips[1]!, { volume: 0.25 });
  const secondMix = storeVersion(ctx, projectId, normalized, { parent: firstMix }).version;
  expect((await run(secondMix)).state).toBe(pending);
  await writeFile(recording, "different footage under the same name");
  expect((await run(original)).state).toBe(pending);
  expect(checks()).toHaveLength(10);
});

// A length read off a rounded figure overshoots by a hair, and the clip made of such a stretch stops where the footage does.
describe.each([["watch", "edit"], ["watch", "recording"], ["listen", "edit"], ["listen", "recording"]] as const)("a %s of the end of the %s", (how, which) => {
  // 371 frames at 30 fps, which no decimal writes in full.
  const length = 371 / 30;
  function ending() {
    const task = request();
    const host = hostWith([{ id: task.agent, installed: true }, { id: "gemini", installed: true }]);
    ctx.repos.projects.putMedia(task.projectId, { id: "take", name: "take", path: "take.mp4", kind: "video", duration: length, fps: 30, hasAudio: true }, "ready");
    const { version } = storeVersion(ctx, task.projectId, timelineFromKeepRanges(task.projectId, "take", [{ start: 0, end: length }]), { parent: null });
    claimTask(ctx, host, task.id);
    const target = which === "edit" ? { version } : { mediaId: "take" };
    return { target, run: (to: number, from = 8) => (how === "watch" ? watchFor : listenFor)(ctx, task.id, { ...target, from, to, question: "How does it end?" }, 0) };
  }
  const checks = () => ctx.repos.tasks.select("kind = 'listen_check'");

  it("is answered once, however far past the end it was asked to go", async () => {
    const { target, run } = ending();
    await run(12.37);
    const [check] = checks();
    deliver(check!, { ...target, from: 8, to: length, audio: true, video: how === "watch" });
    completeTask(ctx, ctx.repos.tasks.get(check!.id)!, { state: "done", summary: (how === "watch" ? "SEEN" : "HEARD") + "\nIt ends on the logo." });
    for (const to of [12.37, 13, length]) expect(await run(to)).toMatchObject({ answer: "It ends on the logo." });
    expect(checks()).toHaveLength(1);
  });

  it("sends the helper to a time the footage reaches, and leaves a stretch before the end as asked", async () => {
    const { run } = ending();
    for (const to of [length, 12.3]) await run(to);
    const told = checks().map(check => Number(/`to` ([\d.]+)/.exec(taskPrompt(ctx, check, { workDir: "/tmp/run" }).instruction)![1]));
    expect(Math.max(...told)).toBeLessThanOrEqual(length);
    // Its last frame is in the stretch.
    expect(Math.max(...told)).toBeGreaterThan(370 / 30);
    expect(told).toContain(12.3);
  });

  it("is refused where nothing is left to play, before a helper starts", async () => {
    const { run } = ending();
    for (const from of [length, 14]) await expect(run(15, from)).rejects.toThrow(`is 12.37 s long: choose a stretch that starts before it ends.`);
    expect(checks()).toHaveLength(0);
  });
});

// A run closed with nothing to say ("Done.") or a helper that couldn't open the file heard nothing: neither is handed
// back as an answer, nor kept for the next ask (2026-11-30).
it("hands back no answer for a reply that heard nothing, and listens again on the next ask", async () => {
  expect(heardAnswer("Done.")).toEqual({ error: "The helper finished without an answer." });
  expect(heardAnswer("  ")).toEqual({ error: "The helper finished without an answer." });
  expect(heardAnswer("NOT HEARD: the file played no sound.")).toEqual({ error: "the file played no sound." });
  expect(heardAnswer("NOT SEEN\nThe clip wouldn't open.")).toEqual({ error: "The clip wouldn't open." });
  expect(heardAnswer("I couldn't open the audio file, so I cannot tell.")).toHaveProperty("error");
  expect(heardAnswer("SEEN\nThe cut looks clean.")).toHaveProperty("error");
  expect(heardAnswer("HEARD")).toHaveProperty("error");
  expect(heardAnswer("SEEN\nA chart.", "SEEN")).toEqual({ answer: "A chart." });
  expect(heardAnswer("SEEN AND HEARD\nA chart as the speaker says hello.", "SEEN")).toEqual({ answer: "A chart as the speaker says hello.", heard: true });
  expect(heardAnswer("HEARD\nHe says “we can verify” twice, at 1460.2 s and 1462.9 s.")).toEqual({ answer: "He says “we can verify” twice, at 1460.2 s and 1462.9 s." });

  const host = hostWith([{ id: "claude", installed: true }, { id: "gemini", installed: true }]);
  const claude = request("claude");
  expect(claimTask(ctx, host, claude.id)?.state).toBe("claimed");
  await listenFor(ctx, claude.id, ask, 0);
  const [first] = ctx.repos.tasks.select("kind = 'listen_check'");
  completeTask(ctx, ctx.repos.tasks.get(first!.id)!, { state: "done", summary: "Done." });
  expect(await listenFor(ctx, claude.id, ask, 0)).toMatchObject({ state: "listening" });
  const checks = ctx.repos.tasks.select("kind = 'listen_check'");
  expect(checks).toHaveLength(2);
  const second = checks.find(t => t.id !== first!.id)!;
  completeTask(ctx, ctx.repos.tasks.get(second.id)!, { state: "done", summary: "NOT HEARD: the WAV wouldn't open." });
  expect(await listenFor(ctx, claude.id, ask, 0)).toMatchObject({ state: "listening" });
  const third = ctx.repos.tasks.select("kind = 'listen_check' AND state = 'queued'")[0]!;
  completeTask(ctx, third, { state: "done", summary: "I couldn't open the audio file, so I cannot tell." });
  expect(await listenFor(ctx, claude.id, ask, 0)).toMatchObject({ state: "listening" });
  expect(ctx.repos.tasks.select("kind = 'listen_check'")).toHaveLength(4);
});

it("never caches an acknowledgement without delivery of the whole passage on the requested recording and voice", async () => {
  hostWith([{ id: "gemini", installed: true }]);
  const parent = request("claude");
  const passage = { ...ask, voice: "me" as const };
  const listen = () => listenFor(ctx, parent.id, passage, 0);
  const queued = () => ctx.repos.tasks.select("kind = 'listen_check' AND state = 'queued'")[0]!;
  const summary = "HEARD\nThe line starts over.";
  expect((await listen()).state).toBe("listening");
  completeTask(ctx, queued(), { state: "done", summary });
  expect((await listen()).state).toBe("listening");
  const partial = queued();
  deliver(partial, { ...passage, audio: true, to: 1080 });
  deliver(partial, { ...passage, audio: true, from: 1081 });
  deliver(partial, { ...passage, audio: true, mediaId: "other" });
  deliver(partial, { ...passage, audio: true, voice: "other voices" });
  completeTask(ctx, partial, { state: "done", summary });
  expect((await listen()).state).toBe("listening");
  const full = queued();
  deliver(full, { ...passage, audio: true, from: 1082.5 });
  deliver(full, { ...passage, audio: true, to: 1082.5 });
  completeTask(ctx, full, { state: "done", summary });
  expect(await listen()).toMatchObject({ state: "heard", answer: "The line starts over." });
});

it("validates a watch against the delivered version, speed and sound, and a Learn listen against its reference", () => {
  const parent = request("claude");
  const part = { from: 0, to: 8, question: "What happens?" };
  const check = (context: Task["context"]) => createTask(ctx, { projectId: parent.projectId, kind: "listen_check",
    agent: "gemini", instruction: "Inspect", context: { checksTaskId: parent.id, ...context }, createdBy: by, state: "running" });
  const watch = check({ watchCheck: { ...part, version: "current" } });
  const watched = () => helperAnswer(ctx, { ...watch, summary: "SEEN AND HEARD\nThe title appears as she speaks." });
  deliver(watch, { ...part, version: "previous", video: true, audio: true });
  deliver(watch, { ...part, version: "current", video: true, audio: true, slow: 2 });
  deliver(watch, { ...part, version: "current", video: true, audio: false });
  expect(watched()).toHaveProperty("error");
  deliver(watch, { ...part, version: "current", video: true, audio: true });
  expect(watched()).toMatchObject({ heard: true });
  const reference = check({ listenCheck: { ...part, learnSessionId: "study", learnVideoId: "music" } });
  const heard = () => helperAnswer(ctx, { ...reference, summary: "HEARD\nMusic." });
  deliver(reference, { ...part, learnSessionId: "study", learnVideoId: "other", audio: true });
  expect(heard()).toHaveProperty("error");
  deliver(reference, { ...part, learnSessionId: "study", learnVideoId: "music", audio: true });
  expect(heard()).toEqual({ answer: "Music." });
});

it("listens afresh when the request asks again, and hears the edit itself pinned to the version asked about", async () => {
  const host = hostWith([{ id: "claude", installed: true }, { id: "gemini", installed: true }]);
  const claude = request("claude");
  expect(claimTask(ctx, host, claude.id)?.state).toBe("claimed");
  await listenFor(ctx, claude.id, ask, 0);
  const [first] = ctx.repos.tasks.select("kind = 'listen_check'");
  deliver(first!, { ...ask, audio: true });
  completeTask(ctx, ctx.repos.tasks.get(first!.id)!, { state: "done", summary: "HEARD\nThe first try ends at 1077.9 s." });
  expect(await listenFor(ctx, claude.id, ask, 0)).toMatchObject({ state: "heard" });
  expect(await listenFor(ctx, claude.id, ask, 0, true)).toMatchObject({ state: "listening" });
  expect(ctx.repos.tasks.select("kind = 'listen_check'")).toHaveLength(2);
  // The edit: no recording named, its head pinned so the helper hears what was asked about.
  const edit = { version: "head", from: 0, to: 25, question: "What is said, and does any point sound like a rough edit?" };
  expect(await listenFor(ctx, claude.id, edit, 0)).toMatchObject({ state: "listening" });
  const heardEdit = ctx.repos.tasks.select("kind = 'listen_check'").find(t => t.context.listenCheck?.version)!;
  const head = heardEdit.context.listenCheck!.version!;
  expect(head).not.toBe("head");
  expect(heardEdit.context.listenCheck).toEqual({ version: head, from: 0, to: 25, question: edit.question });
  const prompt = taskPrompt(ctx, heardEdit, { workDir: "/tmp/run" });
  expect(prompt.systemPrompt).toMatch(/^# You are listening to one passage of the edit/);
  expect(prompt.instruction).toContain(`\`version\` ${head}, \`from\` 0 and \`to\` 25`);
  expect(prompt.systemPrompt).toContain("make the first line of your reply NOT HEARD");
});

// A clip edited in the background while the editor has another mix open: what its helpers hear and watch is the
// clip's own latest version, and they work in the clip's mix (2026-11-30).
it("hears and watches a background mix's own latest version, and files its helpers under that mix", async () => {
  const host = hostWith([{ id: "claude", installed: true }, { id: "gemini", installed: true, model: "gemini-4-neon", models: ["gemini-4-neon"] }]);
  const open = request("claude");
  const projectId = open.projectId;
  ctx.repos.projects.putMedia(projectId, { id: "cam", name: "Camera", path: "cam.mp4", kind: "video", duration: 60, hasAudio: true }, "ready");
  const mainHead = ensureProjectHead(ctx, projectId).head;
  createVersionBranch(ctx, { id: "usr_editor", name: "Editor" }, projectId, { name: "Clip 5", settings: { aspect: "9:16" } });
  const clipHead = storeVersion(ctx, projectId, { ...emptyTimeline(projectId), name: "Clip 5" },
    { parent: mainHead, author: { type: "scarlet", name: "Scarlet" }, description: "Clip 5" }).version!;
  updateBranchHead(ctx, projectId, "Clip 5", clipHead);
  expect(clipHead).not.toBe(mainHead);
  expect(ctx.repos.projects.header(projectId)).toMatchObject({ branch: "main", head: mainHead });
  const clip = createTask(ctx, { projectId, kind: "edit", agent: "claude", instruction: "Cut clip 5", context: { branch: "Clip 5" }, createdBy: by });
  expect(claimTask(ctx, host, clip.id)?.state).toBe("claimed");
  const question = "Does the opening line play whole?";
  await listenFor(ctx, clip.id, { version: "head", from: 0, to: 5, question }, 0);
  await watchFor(ctx, clip.id, { version: "head", from: 0, to: 5, question }, 0);
  await watchFor(ctx, clip.id, { from: 5, to: 10, question }, 0);
  const checks = ctx.repos.tasks.select("kind = 'listen_check'");
  expect(checks.map(c => [c.context.branch, (c.context.listenCheck ?? c.context.watchCheck)!.version]))
    .toEqual([["Clip 5", clipHead], ["Clip 5", clipHead], ["Clip 5", clipHead]]);
  // An exact version is watched as asked, by a helper in the same mix.
  await watchFor(ctx, clip.id, { version: mainHead, from: 0, to: 5, question }, 0);
  expect(ctx.repos.tasks.select("kind = 'listen_check'").find(c => c.context.watchCheck?.version === mainHead)?.context.branch).toBe("Clip 5");
  // The editor's own request on the open mix still hears that mix.
  expect(claimTask(ctx, host, open.id)?.state).toBe("claimed");
  await listenFor(ctx, open.id, { version: "head", from: 0, to: 5, question }, 0);
  expect(ctx.repos.tasks.select("kind = 'listen_check'").find(c => c.context.checksTaskId === open.id)?.context)
    .toMatchObject({ branch: "main", listenCheck: { version: mainHead } });
});

it("stops spawning listen and watch checks after a non-retryable assistant failure", async () => {
  const host = hostWith([{ id: "claude", installed: true }, { id: "gemini", installed: true, loggedIn: true, model: "gemini-4-neon", models: ["gemini-4-neon"] }]);
  const claude = request("claude");
  ctx.repos.projects.putMedia(claude.projectId, { id: "cam", name: "Camera", path: "cam.mp4", kind: "video", duration: 60, hasAudio: true }, "ready");
  expect(claimTask(ctx, host, claude.id)?.state).toBe("claimed");

  // Rate-limited helper: cancels queued checks on the same agent and returns unavailable on later asks instead of looping.
  expect(await listenFor(ctx, claude.id, ask, 0)).toMatchObject({ state: "listening" });
  expect(await listenFor(ctx, claude.id, { ...ask, from: 10, to: 20 }, 0)).toMatchObject({ state: "listening" });
  const [first, queued] = ctx.repos.tasks.select("kind = 'listen_check'", [], "created_at ASC, rowid ASC");
  expect(claimTask(ctx, host, undefined, [], undefined, ["gemini"])?.id).toBe(first!.id);
  completeTask(ctx, ctx.repos.tasks.get(first!.id)!, { state: "failed", error: "Rate limit exceeded (429)" });
  expect(ctx.repos.tasks.get(queued!.id)?.state).toBe("cancelled");
  expect(await listenFor(ctx, claude.id, { ...ask, from: 30, to: 40 }, 0)).toEqual({
    state: "unavailable",
    reason: "Rate limit exceeded (429)",
  });
  expect(await watchFor(ctx, claude.id, { mediaId: "cam", from: 1, to: 5, question: "What happens?" }, 0)).toEqual({
    state: "unavailable",
    reason: "Rate limit exceeded (429)",
  });
  // No new listen_check tasks were spawned after the rate-limit failure.
  expect(ctx.repos.tasks.select("kind = 'listen_check'")).toHaveLength(2);
});

it("marks the host's assistant signed out immediately when a task fails with a sign-in error", async () => {
  const host = hostWith([{ id: "claude", installed: true }, { id: "gemini", installed: true, loggedIn: true, model: "gemini-4-neon", models: ["gemini-4-neon"] }]);
  const claude = request("claude");
  expect(claimTask(ctx, host, claude.id)?.state).toBe("claimed");
  const hostUpdates: AgentHost[] = [];
  ctx.bus.on("ws", ev => { if (ev.type === "host.updated") hostUpdates.push(ev.host); });
  await listenFor(ctx, claude.id, ask, 0);
  const check = ctx.repos.tasks.select("project_id = ? AND kind = 'listen_check'", [claude.projectId])[0]!;
  expect(claimTask(ctx, host, undefined, [], undefined, ["gemini"])?.id).toBe(check.id);
  completeTask(ctx, ctx.repos.tasks.get(check.id)!, {
    state: "failed",
    error: "Not signed in to Gemini. Sign in to Gemini in Settings, then try again.",
  });
  expect(ctx.repos.hosts.get(host.id)?.agents.find(a => a.id === "gemini")?.loggedIn).toBe(false);
  expect(hostUpdates.at(-1)?.agents.find(a => a.id === "gemini")?.loggedIn).toBe(false);
  expect(listenerFor(ctx, claude)).toBeUndefined();
});

describe("a helper that comes back while the request still works", () => {
  const agents: AgentAvailability[] = [{ id: "claude", installed: true },
    { id: "gemini", installed: true, loggedIn: true, model: "gemini-4-neon", models: ["gemini-4-neon"] }];
  const watchAsk = { mediaId: "cam", from: 1, to: 5, question: "What happens?" };
  const checks = () => ctx.repos.tasks.select("kind = 'listen_check'", [], "created_at ASC, rowid ASC");
  function working() {
    const claude = request("claude");
    ctx.repos.projects.putMedia(claude.projectId, { id: "cam", name: "Camera", path: "cam.mp4", kind: "video", duration: 60, hasAudio: true }, "ready");
    expect(claimTask(ctx, hostWith(agents), claude.id)?.state).toBe("claimed");
    return claude;
  }
  /** The host starts the check waiting longest and its CLI answers with `error`. */
  function failNext(error: string) {
    const check = claimTask(ctx, hostWith(agents), undefined, [], undefined, ["gemini"])!;
    return completeTask(ctx, ctx.repos.tasks.get(check.id)!, { state: "failed", error });
  }

  it("listens and watches again once the editor has signed in, and tries once when the sign-in still fails", async () => {
    const signIn = "Not signed in to Gemini. Sign in to Gemini in Settings, then try again.";
    const claude = working();
    await listenFor(ctx, claude.id, ask, 0);
    failNext(signIn);
    const signedOut = { state: "unavailable", reason: "Gemini is signed out, so Hearing isn’t available." };
    expect(await listenFor(ctx, claude.id, ask, 0)).toEqual(signedOut);
    expect(checks()).toHaveLength(1);

    // The editor signs in, and the host says so.
    hostWith(agents);
    expect(await listenFor(ctx, claude.id, ask, 0)).toMatchObject({ state: "listening" });
    const behind = watchFor(ctx, claude.id, watchAsk, 5_000);
    expect(checks()).toHaveLength(3);
    failNext(signIn);
    // The check waiting behind that one is told why it was stopped.
    expect(await behind).toEqual({ state: "unavailable", reason: signIn });
    expect(await listenFor(ctx, claude.id, ask, 0)).toEqual(signedOut);
    expect(await watchFor(ctx, claude.id, watchAsk, 0)).toMatchObject({ state: "unavailable" });
    expect(checks()).toHaveLength(3);

    // Stopped, signed in and resumed, the request's next attempt isn't held to that failure either.
    cancelTask(ctx, ctx.repos.tasks.get(claude.id)!);
    const resumed = createTask(ctx, { projectId: claude.projectId, kind: "edit", agent: "claude", instruction: claude.instruction, createdBy: by, resumeRootId: claude.id });
    expect(claimTask(ctx, hostWith(agents), resumed.id)?.state).toBe("claimed");
    expect(await listenFor(ctx, resumed.id, ask, 0)).toMatchObject({ state: "listening" });
    expect(checks()).toHaveLength(4);

    // Stopped by the editor while that check waits, it isn't told of the old failure, and nor is the editor.
    const stopped = listenFor(ctx, resumed.id, ask, 5_000);
    cancelTask(ctx, ctx.repos.tasks.get(resumed.id)!);
    expect(await stopped).toMatchObject({ state: "failed", error: "The listening was stopped." });
    expect(ctx.repos.taskEvents.list(resumed.id, "conversation").filter(e => e.data?.warning)).toEqual([]);
  });

  it.each(["Rate limit exceeded (429)", "gemini CLI not found on PATH"])("asks a helper that is offered all along again a few minutes after “%s”, not at each call", async error => {
    const claude = working();
    await listenFor(ctx, claude.id, ask, 0);
    let failed = failNext(error);
    for (let tries = 1; tries <= 2; tries++) {
      expect(await listenFor(ctx, claude.id, ask, 0)).toEqual({ state: "unavailable", reason: error });
      expect(await watchFor(ctx, claude.id, watchAsk, 0)).toEqual({ state: "unavailable", reason: error });
      expect(checks()).toHaveLength(tries);
      ctx.repos.tasks.put({ ...failed, finishedAt: new Date(Date.now() - 10 * 60_000).toISOString() });
      expect(await listenFor(ctx, claude.id, ask, 0)).toMatchObject({ state: "listening" });
      expect(checks()).toHaveLength(tries + 1);
      failed = failNext(error);
    }
  });
});

// 2026-12-22: a listener whose limit was used up was asked again every five minutes, 51 times, a few checks at once.
it("waits longer each time a listener's limit is met again, for every request, until it works", async () => {
  const host = hostWith([{ id: "claude", installed: true }, { id: "gemini", installed: true, loggedIn: true }]);
  const error = "Rate limit exceeded (429)";
  const checks = () => ctx.repos.tasks.select("kind = 'listen_check' AND state = 'queued'");
  const { projectId, createdBy } = request("claude");
  // Another request each time: the limit is the account's, whichever request met it.
  const asker = () => { const task = createTask(ctx, { projectId, kind: "edit", agent: "claude", instruction: "Tighten this", createdBy }); return ctx.repos.tasks.put({ ...task, state: "running", hostId: host.id, startedAt: new Date().toISOString() }); };
  const listen = async () => (await listenFor(ctx, asker().id, ask, 0)).state;
  const end = (body: Parameters<typeof completeTask>[2]) => {
    const [check] = checks();
    completeTask(ctx, ctx.repos.tasks.put({ ...check!, state: "running", hostId: host.id, startedAt: new Date().toISOString() }), body);
  };
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    for (const minutes of [5, 10, 20, 40, 60, 60]) {
      expect(await listen()).toBe("listening");
      end({ state: "failed", error });
      vi.setSystemTime(Date.now() + (minutes - 1) * 60_000);
      ctx.repos.hosts.put({ ...host, lastSeenAt: new Date().toISOString() });
      expect(await listen()).toBe("unavailable");
      vi.setSystemTime(Date.now() + 60_000);
      ctx.repos.hosts.put({ ...host, lastSeenAt: new Date().toISOString() });
    }
    // One that works again starts over.
    expect(await listen()).toBe("listening");
    end({ state: "done", summary: "A hum." });
    vi.setSystemTime(Date.now() + 1000);
    expect(await listen()).toBe("listening");
    end({ state: "failed", error });
    vi.setSystemTime(Date.now() + 5 * 60_000);
    ctx.repos.hosts.put({ ...host, lastSeenAt: new Date().toISOString() });
    expect(await listen()).toBe("listening");
  } finally { vi.useRealTimers(); }
});

it("still retries transient listen failures like crashes", async () => {
  const host = hostWith([{ id: "claude", installed: true }, { id: "gemini", installed: true, loggedIn: true }]);
  const claude = request("claude");
  expect(claimTask(ctx, host, claude.id)?.state).toBe("claimed");
  await listenFor(ctx, claude.id, ask, 0);
  const [first] = ctx.repos.tasks.select("kind = 'listen_check'");
  completeTask(ctx, ctx.repos.tasks.get(first!.id)!, { state: "failed", error: "gemini exited with code 1" });
  expect(await listenFor(ctx, claude.id, ask, 0)).toMatchObject({ state: "listening" });
  expect(ctx.repos.tasks.select("kind = 'listen_check'")).toHaveLength(2);
});

it("gives an offline local listener time to recover after two failures on the same request", async () => {
  const host = hostWith([{ id: "claude", installed: true }, { ...source, id: "ollama" }]);
  const parent = request();
  expect(claimTask(ctx, host, parent.id)?.state).toBe("claimed");
  for (const error of ["fetch failed", "service unavailable"]) {
    expect(await listenFor(ctx, parent.id, ask, 0)).toMatchObject({ state: "listening" });
    const check = claimTask(ctx, host, undefined, [], undefined, ["ollama"])!;
    completeTask(ctx, check, { state: "failed", error });
  }
  expect(await listenFor(ctx, parent.id, ask, 0)).toMatchObject({ state: "unavailable" });
  expect(ctx.repos.tasks.select("kind = 'listen_check'")).toHaveLength(2);
  // A deliberate retry is still allowed, even while automatic retries are cooling down.
  expect(await listenFor(ctx, parent.id, ask, 0, true)).toMatchObject({ state: "listening" });
  const retry = claimTask(ctx, host, undefined, [], undefined, ["ollama"])!;
  completeTask(ctx, retry, { state: "failed", error: "fetch failed" });
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61000);
  expect(await listenFor(ctx, parent.id, ask, 0)).toMatchObject({ state: "listening" });
});
