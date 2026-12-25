import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProject } from "@scarlet/timeline";
import type { Task, TaskKind } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { localUser } from "../auth.js";
import { proposeChange, submitDialogueCuts } from "./changes.js";
import { heardSlips, passagesOver, slipsIn, writtenWords, type PlayedWord } from "./heardSlips.js";
import * as machine from "./machine.js";
import { claimTask } from "./taskQueue.js";
import { taskPrompt } from "./taskPrompts.js";
import { appendTaskEvent, completeTask, createTask } from "./tasks.js";
import { resolveTimeline } from "./timeline.js";

/** Each word as the edit plays it, a third of a second long, with `gap` seconds before the words named. */
function played(text: string, gaps: Record<number, number> = {}): PlayedWord[] {
  let at = 0;
  return text.split(" ").map((word, index) => {
    at += gaps[index] ?? 0;
    const start = +at.toFixed(3), end = +(at += .33).toFixed(3);
    return { token: word.toLowerCase(), start, end, mediaId: "cam", source: { start: start + 100, end: end + 100 }, index: index + 40, track: "a1", clip: "one", clipSource: { start: 100, end: 160 } };
  });
}

describe("what a listener wrote down", () => {
  it("reads a dash straight after a word as the word breaking off, and no other dash", () => {
    const words = writtenWords("“The big bomb dropped.” All— the so-called labs [breath—] — which is odd -- it's—it's (pause) *done*");
    expect(words.filter(w => w.cut).map(w => w.text)).toEqual(["All—", "it's—"]);
    expect(words.map(w => w.token)).toEqual(["the", "big", "bomb", "dropped", "all", "the", "socalled", "labs", "which", "is", "odd", "its", "its", "done"]);
  });

  it("places a false start by the transcript's own word where the transcript joined it to the line after it", () => {
    const words = played("and then the big bomb dropped All the major AI labs and security companies", { 7: .8 });
    expect(slipsIn("and then the big bomb dropped. All— the major AI labs and security companies", words, { start: 0, end: 60 }, 700))
      .toEqual([{ mediaId: "cam", source: words[6]!.source, token: "all", word: 46, heard: "and then the big bomb dropped. All— the major AI labs and security" }]);
  });

  it("puts a word the transcript lacks in the space around it, and leaves the word the line goes on from alone", () => {
    const stray = played("will the rest be briefed in what is happening We also have systems to maintain", { 9: 2 });
    expect(slipsIn("will the rest be briefed in what is happening? Us— We also have systems to maintain", stray, { start: 0, end: 60 }, 700))
      .toMatchObject([{ source: { start: stray[8]!.source.end, end: stray[9]!.source.start }, token: "us" }]);
    const again = played("so I think that the model is better than it was before", { 4: .5 });
    const [slip] = slipsIn("so I think that the— the model is better than it was before", again, { start: 0, end: 60 }, 700);
    expect(slip).toMatchObject({ source: { start: again[3]!.source.end, end: again[4]!.source.start } });
    expect(slip).not.toHaveProperty("word");
  });

  it("puts one heard at a join on the side with room for it", () => {
    const two = (w: PlayedWord, more = {}) => ({ ...w, clip: "two", source: { start: w.source.start + 50, end: w.source.end + 50 }, ...more });
    const words = played("we were told this is a very big deal for all of us", { 6: .42 });
    const out = words[5]!.source.end;
    const said = "we were told this is a ser— very big deal for all of us";
    const next = { clipSource: { start: words[6]!.source.start + 50 - .02, end: 200 } };
    expect(slipsIn(said, words.map((w, i) => i < 6 ? { ...w, clipSource: { start: 100, end: out + .4 } } : two(w, next)), { start: 0, end: 60 }, 700))
      .toMatchObject([{ source: { start: out, end: out + .4 }, token: "ser" }]);
    // Another microphone's clip runs on for a minute while the next word is said on this one: the space ends where that word is said.
    const [slip] = slipsIn(said, words.map((w, i) => i < 6 ? w : two(w, { ...next, track: "a2" })), { start: 0, end: 60 }, 700);
    expect(slip!.source.start).toBeCloseTo(out, 3);
    expect(slip!.source.end).toBeCloseTo(out + .42, 3);
  });

  it("doesn't count the words a passage cuts into, unless the video starts or ends there", () => {
    const words = played("so that is the whole story and I will see you next time");
    const text = "So— that is the whole story and I will see you next ti—";
    expect(slipsIn(text, words, { start: 30, end: 60 }, 700)).toEqual([]);
    expect(slipsIn(text, words, { start: 0, end: 5 }, 5).map(s => s.token)).toEqual(["so", "ti"]);
  });

  it("counts the first word of a line the passage starts in the quiet before", () => {
    // A title card before it: the passage begins 1.5 s ahead of the line, and the line opens on a false start.
    const words = played("All the major AI labs then put out one joint statement", { 0: 11.5 });
    expect(slipsIn("All— the major AI labs then put out one joint statement", words, { start: 10, end: 60 }, 700)).toMatchObject([{ token: "all", word: 40 }]);
    // Its last word can be cut in two by the passage's end even where the transcript has nobody speaking.
    expect(slipsIn("All the major AI labs then put out one joint statement a—", words, { start: 10, end: 17 }, 700)).toEqual([]);
    expect(slipsIn("All the major AI labs then put out one joint statement a—", words, { start: 10, end: 17 }, 17)).toHaveLength(1);
  });

  it("doesn't count a word cut in two where one of the passage's files ends and the next begins", () => {
    const words = played("we heard back from the major labs about this and then the major labs said it again").map(w => ({ ...w, start: w.start + 58, end: w.end + 58 }));
    const at = words.findIndex(w => w.start <= 60 && w.end > 60);
    const text = words.map((w, i) => i === at ? `${w.token.slice(0, 2)}— ${w.token}` : i === 12 ? `${w.token.slice(0, 2)}— ${w.token}` : w.token).join(" ");
    expect(slipsIn(text, words, { start: 0, end: 120 }, 700)).toMatchObject([{ token: "ma", source: { start: words[11]!.source.end } }]);
  });
});

it("covers every stretch of speech in passages a listener can hear at once, each sharing its edge with the next", () => {
  const speech = Array.from({ length: 400 }, (_, i) => ({ start: i * .4, end: i * .4 + .3 }));
  // Two minutes a listener, as two files of a minute.
  expect(passagesOver(speech, 160)).toEqual([{ start: 0, end: 81.5 }, { start: 78.5, end: 160 }]);
  const passages = passagesOver(speech, 160, 60);
  expect(passages).toHaveLength(3);
  expect(passages[0]!.start).toBe(0);
  expect(passages.at(-1)!.end).toBe(160);
  passages.forEach((p, i) => {
    expect(p.end - p.start).toBeLessThanOrEqual(60);
    if (i) expect(passages[i - 1]!.end - p.start).toBeCloseTo(3, 1);
  });
  // A stretch with nobody speaking is left out, and so is a word or two.
  expect(passagesOver([...speech.slice(0, 20), { start: 80, end: 80.3 }, ...speech.slice(300, 330)], 160)).toEqual([{ start: 0, end: 9.4 }, { start: 118.5, end: 133.4 }]);
});

describe("the finished edit, written down by ear", () => {
  let app: ScarletApp;
  let directory: string;
  let projectId: string;
  beforeEach(() => {
    vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 2, burst: 0, lowMemory: false });
    directory = mkdtempSync(join(tmpdir(), "scarlet-slips-"));
    app = createApp({ dataDir: directory, env: {}, log: () => {} });
    projectId = app.ctx.repos.projects.insert(createProject("Demo")).id;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await app.ctx.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const said = "The big bomb dropped today for everyone here. All the major labs then put out one joint statement. " +
    "Someone asked when the rest of us would be told. We also have systems to maintain and customers to look after now.";
  const human = { type: "human", name: "Editor" } as const;
  const head = () => resolveTimeline(app.ctx, app.ctx.repos.projects.header(projectId)!);
  const project = () => app.ctx.repos.projects.get(projectId)!;
  const listens = () => app.ctx.repos.tasks.select("kind = 'listen_check'", [], "created_at, rowid");
  const host = () => app.ctx.repos.hosts.put({ id: "mac", name: "Mac", userId: "user", platform: "darwin", online: true, agents: [{ id: "gemini", installed: true }], lastSeenAt: new Date().toISOString() });
  const hear = (task: Task, waitSeconds?: number) => heardSlips(app.ctx, app.ctx.repos.tasks.get(task.id)!, project(), head(), waitSeconds, new AbortController().signal);
  const words = said.split(" ").map((text, i) => ({ text, start: +(i * .5).toFixed(2), end: +(i * .5 + .4).toFixed(2) }));
  const at = (word: string, from = 0) => words.findIndex((w, i) => i >= from && w.text.startsWith(word));

  /** The recording, cut together, with its first cut under way on a model that hears. */
  function pass(kind: TaskKind = "edit", instruction = "/first-cut-dialogue", context?: Task["context"]) {
    const { ctx } = app;
    ctx.repos.projects.putMedia(projectId, { id: "cam", name: "cam", path: "cam.mp4", kind: "video", duration: 60, hasAudio: true, transcriptId: "trs" }, "ready");
    ctx.repos.transcripts.put({ projectId, id: "trs", mediaId: "cam", segments: [{ id: "s", start: 0, end: words.at(-1)!.end, text: said, words }] });
    const mac = host();
    const task = createTask(ctx, { projectId, kind, agent: "gemini", instruction, context, createdBy: human });
    if (kind === "edit") claimTask(ctx, mac, task.id);
    if (!head().tracks.some(t => t.clips.length)) proposeChange(ctx, localUser(ctx), projectId, { taskId: task.id, intent: "requested", description: "Lay in the recording", skipRender: true,
      ops: [{ op: "addClip", trackId: "v1", clip: { id: "raw", kind: "media", mediaId: "cam", timelineIn: 0, sourceIn: 0, sourceOut: 20 } }] });
    return ctx.repos.tasks.get(task.id)!;
  }
  /** A listener's run, from its claim to its answer. */
  function write(text: string, open = listens().filter(t => t.state === "queued")) {
    for (const run of open) {
      const { version, from, to } = run.context.listenCheck!;
      claimTask(app.ctx, host(), run.id);
      appendTaskEvent(app.ctx, app.ctx.repos.tasks.get(run.id)!, { type: "log", text: "", data: { kind: "helper_delivery", version, from, to, audio: true } });
      completeTask(app.ctx, app.ctx.repos.tasks.get(run.id)!, { state: "done", summary: `HEARD\n${text}` });
    }
  }
  const heard = said.replace("All the", "All— the").replace("We also", "Us— We also");

  it("hears the whole edit once, for a model that hears too, and lists each word that breaks off", async () => {
    const task = pass();
    // Nothing starts by itself: the check after a save only lists what was already heard.
    expect(await hear(task)).toEqual({ slips: [] });
    expect(listens()).toHaveLength(0);
    expect(await hear(task, 0)).toEqual({ slips: [], unheard: { passages: 1, reason: expect.stringContaining("Check again") } });
    const [run] = listens();
    expect(run!.context.listenCheck).toMatchObject({ version: head().version, from: 0, verbatim: true });
    // The listener is asked for the words and nothing else: neither the transcript nor what to listen for.
    const prompt = taskPrompt(app.ctx, run!);
    expect(prompt.systemPrompt).toMatch(/^# You are writing down what is said/);
    expect(prompt.systemPrompt).not.toMatch(/dash|breaks? off|transcript/);
    // A second check waits on the same run.
    const waiting = hear(task, 5);
    write(heard);
    const { slips, unheard } = await waiting;
    expect(unheard).toBeUndefined();
    expect(listens()).toHaveLength(1);
    const all = words[at("All")]!, now = words[at("told")]!, we = words[at("We")]!;
    expect(slips).toEqual([
      { id: expect.stringMatching(/^slip-/), at: all.start, end: all.end, heard: "bomb dropped today for everyone here. All— the major labs then put out", mediaId: "cam", source: { start: all.start, end: all.end }, word: at("All"), token: "all" },
      { id: expect.stringMatching(/^slip-/), at: now.end, end: we.start, heard: "rest of us would be told. Us— We also have systems to maintain", mediaId: "cam", source: { start: now.end, end: we.start }, token: "us" },
    ]);
    // Heard already: a later check starts nothing.
    expect((await hear(task, 5)).slips).toEqual(slips);
    expect(listens()).toHaveLength(1);
  });

  it("keeps a slip through later cuts, drops one that was cut out, and hears again only what changed beside it and a line put back", async () => {
    const { ctx } = app, user = localUser(ctx);
    const task = pass();
    // “Someone asked when the rest of us would be told.” is out when the edit is heard.
    const from = words[at("Someone")]!.start, to = words[at("We")]!.start;
    submitDialogueCuts(ctx, user, projectId, { taskId: task.id, fromVersion: head().version, description: "Cut a line", cuts: [{ start: from, end: to, review: false, kind: "coaching", reason: "Off topic." }] });
    await hear(task, 0);
    write(said.replace("Someone asked when the rest of us would be told. ", "").replace("All the", "All— the").replace("customers to", "cus— customers to"));
    const [all, customers] = (await hear(task, 0)).slips;
    expect([all!.at, customers!.at]).toEqual([words[at("All")]!.start, +(words[at("and")]!.end - (to - from)).toFixed(3)]);
    proposeChange(ctx, user, projectId, { taskId: task.id, intent: "requested", description: "Cut the false start", skipRender: true, ops: [{ op: "rippleDelete", start: all!.at, end: all!.at + .5 }] });
    const later = (slip: { at: number; end: number }) => ({ ...slip, at: +(slip.at - .5).toFixed(3), end: +(slip.end - .5).toFixed(3) });
    // Nothing is heard again until the model asks.
    expect((await hear(task)).slips).toEqual([later(customers!)]);
    expect(listens()).toHaveLength(1);
    expect(await hear(task, 0)).toEqual({ slips: [later(customers!)], unheard: { passages: 1, reason: expect.any(String) } });
    expect(listens()).toHaveLength(2);
    const [, repaired] = listens();
    expect(repaired!.context.listenCheck!.from).toBeLessThan(all!.at - 3);
    expect(repaired!.context.listenCheck!.to).toBeGreaterThan(all!.at + 3);
    expect(repaired!.context.listenCheck!.to).toBeLessThan(customers!.at);
    write("bomb dropped today for everyone here. the major labs then put out one joint");
    expect(await hear(task, 5)).toEqual({ slips: [later(customers!)] });
    expect(listens()).toHaveLength(2);
    // The line comes back: only it is heard, on the version that plays it.
    proposeChange(ctx, user, projectId, { taskId: task.id, intent: "requested", description: "Put the line back", skipRender: true,
      ops: [{ op: "addClip", trackId: "v1", ripple: true, clip: { id: "back", kind: "media", mediaId: "cam", sourceIn: from, sourceOut: to, timelineIn: from - .5 } } as never] });
    expect((await hear(task, 0)).unheard).toMatchObject({ passages: 1 });
    expect(listens()).toHaveLength(3);
    const { from: begins, to: ends } = listens()[2]!.context.listenCheck!;
    expect(ends - begins).toBeLessThan(to - from + 4);
  });

  it("drops a false start the transcript tidied away once the words it was heard beside are cut", async () => {
    const { ctx } = app, user = localUser(ctx);
    const task = pass();
    // A line is out, so “All” starts a clip: “All right, so—” is said under the words the transcript stretched over it.
    const here = words[at("here.")]!, all = words[at("All")]!;
    submitDialogueCuts(ctx, user, projectId, { taskId: task.id, fromVersion: head().version, description: "Cut the pause", cuts: [{ start: here.end + .04, end: all.start - .02, review: false, kind: "coaching", reason: "Dead air." }] });
    await hear(task, 0);
    write(said.replace("All the major", "All right, so— All the major"));
    const [slip] = (await hear(task, 0)).slips;
    expect(slip).toMatchObject({ heard: expect.stringContaining("right, so— All the"), source: { start: here.end } });
    expect(slip).not.toHaveProperty("word");
    // The pass cuts it out from its first word on. The quiet in front of the join still plays, with nothing in it.
    const from = slip!.at + .04;
    proposeChange(ctx, user, projectId, { taskId: task.id, intent: "requested", description: "Cut the false start", skipRender: true, ops: [{ op: "rippleDelete", start: from, end: from + .5 }] });
    expect((await hear(task, 0)).slips).toEqual([]);
  });

  it("stops listing a word cut short by an edge once it plays whole, and hears a slip again when a pause beside it is trimmed", async () => {
    const { ctx } = app, user = localUser(ctx);
    const task = pass();
    // One cut stops inside “statement.”; the pause “Us—” is said in runs from “told.” to “We”.
    const statement = words[at("statement.")]!, someone = words[at("Someone")]!, told = words[at("told")]!, we = words[at("We")]!;
    submitDialogueCuts(ctx, user, projectId, { taskId: task.id, fromVersion: head().version, description: "Cut a line", cuts: [{ start: statement.start + .2, end: someone.end + .1, review: false, kind: "coaching", reason: "Off topic." }] });
    await hear(task, 0);
    write(said.replace("statement. Someone", "state—").replace("We also", "Us— We also"));
    const found = await hear(task, 0);
    expect(found.slips.map(s => s.heard.match(/\S+—/)![0])).toEqual(["state—", "Us—"]);
    const [state, us] = found.slips;
    const clips = head().tracks.find(t => t.id === "v1")!.clips.filter(c => c.kind === "media");
    // The word comes back whole.
    proposeChange(ctx, user, projectId, { taskId: task.id, intent: "requested", description: "Give the word back", skipRender: true,
      ops: [{ op: "rippleInsertGap", at: state!.end, duration: .3 }, { op: "updateClip", clipId: clips[0]!.id, patch: { sourceOut: statement.end + .1 } }] as never });
    expect((await hear(task)).slips.map(s => s.id)).toEqual([us!.id]);
    // The pause “Us—” sits in is trimmed on one side of it: whether it still plays is for a listener to say.
    const [shifted] = (await hear(task)).slips;
    proposeChange(ctx, user, projectId, { taskId: task.id, intent: "requested", description: "Trim the pause", skipRender: true, ops: [{ op: "rippleDelete", start: shifted!.at + .06, end: shifted!.at + .1 }] });
    expect((await hear(task, 0)).unheard).toMatchObject({ passages: 1 });
    write("all of the labs then put out one joint statement. asked when the rest of us would be told. Us— We also have systems to maintain and customers to look");
    const again = await hear(task, 5);
    expect(again.unheard).toBeUndefined();
    expect(again.slips).toMatchObject([{ heard: expect.stringContaining("told. Us— We also"), source: { start: told.end } }]);
    expect(we.start - told.end).toBeLessThan(.2);
  });

  it("honors an explicit request without inferring its scope from prior cuts", async () => {
    const task = pass("edit", "Edit the interview");
    expect(await hear(task)).toEqual({ slips: [] });
    expect(listens()).toHaveLength(0);
    expect((await hear(task, 0)).unheard).toMatchObject({ passages: 1 });
    expect(listens()).toHaveLength(1);
  });

  it("keeps a selection local, including when the work is handed off", async () => {
    const lead = pass("edit", "Tighten this", { markedRange: { start: 1, end: 5 } });
    const cutter = createTask(app.ctx, { projectId, kind: "hand_off", agent: "gemini", instruction: "Cut the dialogue", state: "running", createdBy: human,
      context: { checksTaskId: lead.id, handOff: { typeId: "dialogue", name: "Dialogue", brief: "Cut the dialogue" } } });
    for (const task of [lead, cutter]) {
      expect((await hear(task, 0)).unheard).toMatchObject({ passages: 1, reason: expect.stringContaining("selected passage") });
    }
    expect(listens()).toHaveLength(0);
  });

  it("shares a requested check with the dialogue hand-off", async () => {
    const lead = pass("edit", "Edit the interview");
    const cutter = createTask(app.ctx, { projectId, kind: "hand_off", agent: "gemini", instruction: "Cut the dialogue", state: "running", createdBy: human,
      context: { checksTaskId: lead.id, handOff: { typeId: "dialogue", name: "Dialogue", brief: "Cut the dialogue" } } });
    expect((await hear(cutter, 0)).unheard).toMatchObject({ passages: 1 });
    write(heard);
    expect((await hear(lead, 0)).slips).toHaveLength(2);
    expect(listens()).toHaveLength(1);
  });

  it("doesn't count a word cut in two where a listener that takes sound in a tool's result got its next few seconds", async () => {
    const task = pass();
    app.ctx.repos.hosts.put({ ...host(), agents: [{ id: "openrouter", installed: true, loggedIn: true, model: "sample/model-hears", models: ["sample/model-hears"],
      modelOptions: { "sample/model-hears": { efforts: [], speeds: [], inputModalities: ["text", "image", "audio"] } } }] });
    await hear(task, 0);
    const [run] = listens();
    expect(run).toMatchObject({ agent: "openrouter", state: "queued" });
    claimTask(app.ctx, app.ctx.repos.hosts.get("mac")!, run!.id);
    const claimed = app.ctx.repos.tasks.get(run!.id)!, { version, from, to } = claimed.context.listenCheck!;
    // The seams are the prompt's own: where one part it is told to play ends and the next begins.
    const seams = [...taskPrompt(app.ctx, claimed).instruction.matchAll(/`to` ([\d.]+)/g)].map(m => +m[1]!).filter(t => t < to);
    expect(seams[0]).toBe(8);
    const split = words.findIndex(w => w.start <= 8 && w.end >= 8);
    const text = words.map((w, i) => i === split ? `${w.text.slice(0, 1)}— ${w.text}` : w.text).join(" ").replace("All the", "All— the");
    appendTaskEvent(app.ctx, claimed, { type: "log", text: "", data: { kind: "helper_delivery", version, from, to, audio: true } });
    completeTask(app.ctx, app.ctx.repos.tasks.get(run!.id)!, { state: "done", summary: `HEARD\n${text}` });
    // The false start is still listed: only what the parts themselves cut is left out.
    expect((await hear(task, 0)).slips.map(s => s.token)).toEqual(["all"]);
  });

  it("starts nothing when the editor turned listening off", async () => {
    const task = pass();
    app.ctx.repos.settings.update({ listening: "off" });
    expect((await hear(task, 5)).unheard).toEqual({ passages: 1, reason: "The editor turned listening off." });
    expect(listens()).toHaveLength(0);
  });

  it("says why a passage wasn't heard, and tries it once more", async () => {
    const task = pass();
    const fail = () => { for (const run of listens().filter(t => t.state === "queued")) { claimTask(app.ctx, host(), run.id); completeTask(app.ctx, app.ctx.repos.tasks.get(run.id)!, { state: "done", summary: "NOT HEARD\nThe file wouldn't open." }); } };
    await hear(task, 0);
    fail();
    expect((await hear(task, 0)).unheard).toMatchObject({ passages: 1 });
    expect(listens()).toHaveLength(2);
    fail();
    expect(await hear(task, 0)).toEqual({ slips: [], unheard: { passages: 1, reason: "The file wouldn't open." } });
    expect(listens()).toHaveLength(2);
  });
});
