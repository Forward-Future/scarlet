import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject, type MediaAsset } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import * as computerKind from "../devices/computerKind.js";
import * as computerLoad from "./computerLoad.js";
import * as machine from "./machine.js";
import { editorToken } from "../auth.js";
import { audioWorker } from "../transcribe/audioWorker.js";
import { OpenAIProvider } from "../transcribe/openai.js";
import { editorFirst } from "./editorFirst.js";
import * as facesModule from "./faces.js";
import * as lipSyncModule from "./lipSync.js";
import { readPicturesAhead, stopReadingAhead } from "./pictureAhead.js";
import * as pictureCutsModule from "./pictureCuts.js";
import * as previewPictures from "./previewPictures.js";
import * as screenTextModule from "./screenText.js";
import * as showAreaModule from "./showArea.js";
import { cancelTask, createTask } from "./tasks.js";
import { startTranscription } from "./transcription.js";

let dir: string, app: ScarletApp, projectId: string, logged: string[];
/** What was read, in order: the reading, the recording and, for a long one, the seconds. */
let read: string[];
/** The recordings with a preview copy to read from. */
let copies: Set<string>;
/** Runs in place of the reading named, before it answers. `signal` stops it. */
let during: Map<string, (signal: AbortSignal) => void | Promise<void>>;
let closed: Promise<void> | undefined;
const close = () => closed ??= app.ctx.close();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "scarlet-picture-ahead-"));
  read = []; logged = []; copies = new Set(); during = new Map(); closed = undefined;
  app = createApp({ dataDir: dir, skillsSeedDir: dir, env: {}, log: line => logged.push(line), prepareSourceProxies: true, readPicturesAhead: true });
  projectId = newProject();
  vi.spyOn(audioWorker, "screenApart", "get").mockReturnValue(true);
  vi.spyOn(computerKind, "onBattery").mockResolvedValue(false);
  vi.spyOn(previewPictures, "previewCopyByTime").mockImplementation(async (_root, media) => copies.has(media.id) ? { file: "copy.mp4", start: 0 } : undefined);
  const note = async (name: string, opts: { ahead?: boolean; signal?: AbortSignal } | undefined) => {
    expect(opts?.ahead).toBe(true);
    // What it starts gives way to the editor.
    expect(editorFirst.current()?.()).toBe(true);
    read.push(name);
    await during.get(name)?.(opts!.signal!);
  };
  const stretch = (range: { from?: number; to?: number }) => `${range.from}-${range.to}`;
  vi.spyOn(pictureCutsModule, "pictureCuts").mockImplementation(async (_ctx, media, _range, opts) => { await note(`cuts ${media.id}`, opts); return { done: true } as never; });
  vi.spyOn(showAreaModule, "readEdgesAhead").mockImplementation(async (_ctx, media, signal) => note(`edges ${media.id}`, { ahead: true, signal }));
  // One of its stretches couldn't be measured, which it says in its answer and doesn't keep.
  vi.spyOn(lipSyncModule, "lipSync").mockImplementation(async (_ctx, media, _range, opts) => { await note(`lips ${media.id}`, opts); return { done: true, stretches: [{ from: 0, to: 30, unmeasured: "Couldn't measure: broken" }] } as never; });
  vi.spyOn(screenTextModule, "screenText").mockImplementation(async (_ctx, media, range, opts) => { await note(`text ${media.id} ${stretch(range)}`, opts); return { done: true } as never; });
  vi.spyOn(facesModule, "faceSamples").mockImplementation(async (_ctx, media, range, opts) => { await note(`faces ${media.id} ${stretch(range)}`, opts); return { done: true, samples: [] }; });
});
afterEach(async () => {
  await close();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

function newProject() {
  const { id } = app.ctx.repos.projects.insert(createProject("Ahead"));
  app.ctx.paths.ensureProject(id);
  return id;
}

/** A recording that has just been imported. `words`: whether anyone speaks in it, once its transcript is finished. */
function put(id: string, { words, project = projectId, aligning, ...media }: Partial<MediaAsset> & { words?: boolean; project?: string; aligning?: { through: number } } = {}) {
  const { ctx } = app;
  const asset = { id, name: id, kind: "video", path: `${id}.mp4`, duration: 90, fps: 30, width: 1920, height: 1080, hasAudio: true, ...media } as MediaAsset;
  ctx.repos.projects.putMedia(project, asset, "ready");
  if (words === undefined) return;
  ctx.repos.transcripts.put({ id: `trs_${id}`, projectId: project, mediaId: id, ...(aligning && { aligning }),
    segments: words ? [{ id: "s", start: 1, end: 2, text: "hello", words: [{ text: "hello", start: 1, end: 2 }] }] : [] } as never);
  ctx.repos.projects.putMedia(project, { ...asset, transcriptId: `trs_${id}` }, "ready");
}

/** Until nothing is being read. */
const settled = async () => { do await Promise.all([...app.ctx.pending]); while (app.ctx.pending.size); };
/** Asks the engine as the editor's window does. */
const api = (method: string, path: string, body: unknown) => app.app.request(`/api${path}`, { method, body: JSON.stringify(body),
  headers: { Authorization: `Bearer ${editorToken(app.ctx)}`, "Content-Type": "application/json" } });
/** `run` with the clock in the test's hands: what is looked at again later, how long ago the editor played. */
async function withClock(run: (pass: (ms: number) => Promise<void>) => Promise<void>) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try { await run(async ms => { await vi.advanceTimersByTimeAsync(ms); await settled(); }); }
  finally { vi.useRealTimers(); }
}
const running = () => createTask(app.ctx, { projectId, kind: "edit", agent: "api", instruction: "Cut it", state: "running", createdBy: { type: "scarlet", name: "Scarlet" } });

it("defers speculative read-ahead while the computer is crowded or low on memory", async () => {
  const crowded = vi.spyOn(computerLoad, "computerCrowded").mockReturnValue(true);
  put("cam", { words: true, duration: 30 });
  put("screen", { words: false, duration: 30 });
  copies = new Set(["cam", "screen"]);
  await withClock(async pass => {
    readPicturesAhead(app.ctx, projectId);
    await settled();
    expect(read).toEqual([]);
    crowded.mockReturnValue(false);
    const avail = vi.spyOn(machine, "availableMemory").mockReturnValue(1024 ** 3);
    const mem = vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 2, burst: 0, lowMemory: true });
    await pass(15_000);
    expect(read).toEqual([]);
    avail.mockRestore();
    mem.mockRestore();
    await pass(15_000);
    expect(read).toEqual(["cuts screen", "edges screen", "lips cam", "faces cam 0-30"]);
  });
});

it("reads what a first request asks for: the quick readings of every recording, then the long ones", async () => {
  put("cam", { words: true });
  put("screen", { words: false });
  put("silent", { hasAudio: false, duration: 45 });
  copies = new Set(["cam", "screen", "silent"]);
  readPicturesAhead(app.ctx, projectId);
  await settled();
  expect(read).toEqual(["cuts screen", "cuts silent", "edges screen", "edges silent", "lips cam",
    // A clip of under a minute isn't read for text.
    "text screen 0-60", "text screen 60-90", "faces cam 0-60", "faces cam 60-90"]);
});

it("reads cuts and edges once the recording's preview copy is there, and not the original", async () => {
  put("screen", { words: false, duration: 30 });
  readPicturesAhead(app.ctx, projectId);
  await settled();
  expect(read).toEqual([]);
  copies.add("screen");
  app.ctx.bus.publish({ type: "media.previewReady", projectId, mediaId: "screen" });
  await settled();
  expect(read).toEqual(["cuts screen", "edges screen"]);
});

it("leaves out what no request is likely to ask for", async () => {
  // Still being transcribed, from the web, a sound, and a recording of last month.
  put("aligning", { words: true, aligning: { through: 1 } });
  put("unheard");
  put("web", { words: true, source: { url: "https://example.com/clip" } as never });
  put("music", { kind: "audio", words: false });
  put("old", { words: true });
  app.ctx.db.prepare("UPDATE media SET created_at = ? WHERE id = 'old'").run(new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString());
  copies = new Set(["aligning", "unheard", "web", "old"]);
  readPicturesAhead(app.ctx, projectId);
  await settled();
  // A clip from the web is laid over the picture, where a save looks for its cuts.
  expect(read).toEqual(["cuts web"]);
});

it("reads nothing in a paused project until it goes on", async () => {
  const { ctx } = app;
  put("cam", { words: true, duration: 30 });
  ctx.repos.projects.update(projectId, { mediaPaused: true });
  readPicturesAhead(ctx, projectId);
  await settled();
  expect(read).toEqual([]);
  ctx.repos.projects.update(projectId, { mediaPaused: false });
  readPicturesAhead(ctx, projectId);
  await settled();
  expect(read).toEqual(["lips cam", "faces cam 0-30"]);
});

it("begins once a recording's transcript is finished", async () => {
  const { ctx } = app;
  ctx.env.openaiKey = "unused-fixture";
  ctx.repos.settings.update({ transcription: { provider: "openai" } });
  vi.spyOn(OpenAIProvider.prototype, "transcribe").mockResolvedValue({ segments: [] });
  put("screen", { duration: 30 });
  copies = new Set(["screen"]);
  await startTranscription(ctx, projectId, ctx.repos.projects.getMedia("screen")!).done;
  await settled();
  expect(read).toEqual(["cuts screen", "edges screen"]);
});

it("begins again when media work is resumed, and for the project worked on last when Scarlet starts", async () => {
  put("cam", { words: true, duration: 30 });
  const pause = (mediaPaused: boolean) => api("PATCH", `/projects/${projectId}`, { mediaPaused });
  expect((await pause(true)).status).toBe(200);
  await settled();
  expect(read).toEqual([]);
  expect((await pause(false)).status).toBe(200);
  await settled();
  expect(read).toEqual(["lips cam", "faces cam 0-30"]);

  await close();
  closed = undefined;
  read = [];
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  try {
    app = createApp({ dataDir: dir, skillsSeedDir: dir, env: {}, log: line => logged.push(line), prepareSourceProxies: true, readPicturesAhead: true });
    vi.advanceTimersByTime(30_000);
  } finally { vi.useRealTimers(); }
  await settled();
  expect(read).toEqual(["lips cam", "faces cam 0-30"]);
});

it("holds the long readings while a request, a transcript, a preview copy or a render is under way", async () => {
  const { ctx } = app;
  put("cam", { words: true, duration: 150 });
  put("screen", { words: false, duration: 30 });
  copies.add("screen");
  const task = running();
  readPicturesAhead(ctx, projectId);
  await settled();
  // Only what takes seconds goes on beside it.
  expect(read).toEqual(["cuts screen", "edges screen"]);
  read = [];
  // Another starts as the first window is read.
  let next: ReturnType<typeof running> | undefined;
  during.set("faces cam 0-60", () => { next = running(); });
  cancelTask(ctx, task);
  await vi.waitFor(() => expect(next).toBeDefined());
  await settled();
  expect(read).toEqual(["lips cam", "faces cam 0-60"]);
  ctx.db.prepare("INSERT INTO source_cache_requests (media_id, worker_pid) VALUES ('cam', ?)").run(process.pid);
  cancelTask(ctx, next!);
  await settled();
  expect(read).toHaveLength(2);
  ctx.db.prepare("DELETE FROM source_cache_requests").run();
  ctx.bus.renderFinished({ renderId: "rnd_1", projectId, state: "done" });
  await settled();
  expect(read).toEqual(["lips cam", "faces cam 0-60", "faces cam 60-120", "faces cam 120-150"]);
});

it("is known to have a project's file open, without keeping the project busy", async () => {
  const { ctx } = app, known: boolean[] = [];
  put("screen", { words: false, duration: 30 });
  copies.add("screen");
  during.set("edges screen", () => { known.push(ctx.projectWorkPending(projectId), ctx.projectWorkPending(projectId, ["work", "backup"])); });
  readPicturesAhead(ctx, projectId);
  await settled();
  expect(known).toEqual([true, false]);
  expect(ctx.projectWorkPending(projectId)).toBe(false);
});

it("doesn't begin a recording that was removed while it asked whether the computer is plugged in", async () => {
  put("cam", { words: true, duration: 30 });
  let answer: ((battery: boolean) => void) | undefined;
  vi.mocked(computerKind.onBattery).mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
  readPicturesAhead(app.ctx, projectId);
  await vi.waitFor(() => expect(answer).toBeDefined());
  await stopReadingAhead(app.ctx, "cam");
  answer!(false);
  await settled();
  expect(read).toEqual([]);
});

it("doesn't hold up a quit while it asks whether the computer is plugged in", async () => {
  put("cam", { words: true, duration: 30 });
  let asked = false;
  vi.mocked(computerKind.onBattery).mockImplementationOnce(quit => new Promise(resolve => {
    asked = true;
    quit?.addEventListener("abort", () => resolve(false));
  }));
  readPicturesAhead(app.ctx, projectId);
  await vi.waitFor(() => expect(asked).toBe(true));
  await close();
  expect(read).toEqual([]);
});

it("isn't held for good by the mark a killed engine left on the preview copy it was making", async () => {
  put("cam", { words: true, duration: 30 });
  app.ctx.db.prepare("INSERT INTO source_cache_requests (media_id, worker_pid) VALUES ('cam', ?)").run(spawnSync(process.execPath, ["-e", ""]).pid);
  readPicturesAhead(app.ctx, projectId);
  await settled();
  expect(read).toEqual(["lips cam", "faces cam 0-30"]);
});

it("finds a render under way without reading every finished one, and without the index too", async () => {
  const { ctx } = app, asked = vi.spyOn(ctx.db, "indexed");
  put("cam", { words: true, duration: 30 });
  readPicturesAhead(ctx, projectId);
  await settled();
  expect(read).toHaveLength(2);
  const query = asked.mock.calls.map(([sql]) => sql).find(sql => sql.includes("FROM renders") && !sql.includes("project_id"))!;
  expect((ctx.db.prepare("EXPLAIN QUERY PLAN " + query).all() as { detail: string }[]).map(step => step.detail).join()).toContain("INDEX renders_pending (state=?)");
  ctx.db.exec("DROP INDEX renders_pending");
  ctx.db.prepare("INSERT INTO renders VALUES ('rnd_1',?,'key','v1','playback','running','{}','2026-12-17')").run(projectId);
  put("another", { words: true, duration: 30 });
  readPicturesAhead(ctx, projectId);
  await settled();
  expect(read).toHaveLength(2);
  expect(logged.join()).not.toContain("reading ahead stopped");
});

it("puts new footage, in any project, before the rest of a long reading, its quick readings first", async () => {
  const other = newProject();
  put("cam", { words: true, duration: 120 });
  during.set("faces cam 0-60", () => {
    put("take", { project: other, words: true, duration: 30 });
    put("demo", { project: other, words: false, duration: 30 });
    copies.add("demo");
    readPicturesAhead(app.ctx, other);
  });
  readPicturesAhead(app.ctx, projectId);
  await settled();
  expect(read).toEqual(["lips cam", "faces cam 0-60", "cuts demo", "edges demo", "lips take", "faces take 0-30", "faces cam 60-120"]);
});

it("goes on with the next reading after one that fails, says so, and leaves that one to a request", async () => {
  put("broken", { words: true, duration: 30 });
  put("cam", { words: true, duration: 30 });
  during.set("lips broken", () => { throw new Error("The recording's file is missing."); });
  readPicturesAhead(app.ctx, projectId);
  await settled();
  expect(read).toEqual(["lips broken", "lips cam", "faces broken 0-30", "faces cam 0-30"]);
  readPicturesAhead(app.ctx, projectId);
  await settled();
  expect(read).toHaveLength(4);
  expect(logged.filter(line => line.includes("read_ahead_failed"))).toEqual([expect.stringMatching(/^\[media\] read_ahead_failed kind=lip-sync .*The recording's file is missing\.$/)]);
});

it("goes through a recording once, whatever came of it, and again once it has another file", async () => {
  const prepares = vi.spyOn(app.ctx.db, "prepare"), looked = () => prepares.mock.calls.filter(([sql]) => sql.includes("json_each(t.json")).length;
  put("cam", { words: true, duration: 150, hash: "first" });
  // Locate gives it another file, which is heard of once that is ready.
  during.set("faces cam 0-60", () => put("cam", { words: true, duration: 150, hash: "second" }));
  readPicturesAhead(app.ctx, projectId);
  await settled();
  expect(read).toEqual(["lips cam", "faces cam 0-60"]);
  during.clear();
  put("take", { words: true, duration: 30 });
  for (let heard = 0; heard < 3; heard++) { readPicturesAhead(app.ctx, projectId); await settled(); }
  expect(read.slice(2)).toEqual(["lips cam", "lips take", "faces cam 0-60", "faces cam 60-120", "faces cam 120-150", "faces take 0-30"]);
  // To see whether anyone speaks, a whole transcript is read, which holds up everything else the engine does.
  expect(looked()).toBe(2);
});

it("goes on where a pause stopped it", async () => {
  const { ctx } = app;
  put("cam", { words: true, duration: 180 });
  during.set("faces cam 60-120", signal => new Promise<void>(resolve => {
    signal.addEventListener("abort", () => resolve());
    ctx.repos.projects.update(projectId, { mediaPaused: true });
    ctx.stopMedia(projectId);
  }));
  readPicturesAhead(ctx, projectId);
  await settled();
  expect(read).toEqual(["lips cam", "faces cam 0-60", "faces cam 60-120"]);
  during.clear();
  ctx.repos.projects.update(projectId, { mediaPaused: false });
  readPicturesAhead(ctx, projectId);
  await settled();
  expect(read.slice(3)).toEqual(["faces cam 60-120", "faces cam 120-180"]);
});

it("reads two hours of a project's footage, its longest recordings first", async () => {
  put("short", { words: true, duration: 600 });
  put("podcast", { words: true, duration: 7140 });
  put("another", { words: true, duration: 500 });
  put("web", { source: { url: "https://example.com/clip" } as never });
  copies.add("web");
  readPicturesAhead(app.ctx, projectId);
  await settled();
  // The minute that is left goes to the next longest.
  expect(read.filter(r => !r.includes("podcast"))).toEqual(["cuts web", "lips short", "faces short 0-60"]);
  expect(read.filter(r => r.startsWith("faces podcast"))).toHaveLength(119);
});

it("leaves the long readings of a computer on its battery until it is plugged in", () => withClock(async pass => {
  const battery = vi.mocked(computerKind.onBattery).mockResolvedValue(true);
  put("cam", { words: true, duration: 150 });
  readPicturesAhead(app.ctx, projectId);
  await settled();
  battery.mockResolvedValue(false);
  // Asking is a program to start, and nothing says when the computer is plugged in: it is asked once a minute at most, and every few when nothing happens.
  app.ctx.bus.renderFinished({ renderId: "rnd_1", projectId, state: "done" });
  await pass(4 * 60_000);
  expect(read).toEqual([]);
  expect(battery).toHaveBeenCalledTimes(1);
  await pass(60_000);
  expect(read).toEqual(["lips cam", "faces cam 0-60", "faces cam 60-120", "faces cam 120-150"]);
  expect(battery).toHaveBeenCalledTimes(2);
}));

it("reads new footage heard of while it looks whether the computer is plugged in", async () => {
  put("cam", { words: true, duration: 30 });
  copies.add("demo");
  vi.mocked(computerKind.onBattery).mockImplementationOnce(async () => {
    put("demo", { words: false, duration: 20 });
    readPicturesAhead(app.ctx, projectId);
    return true;
  });
  readPicturesAhead(app.ctx, projectId);
  await settled();
  expect(read).toEqual(["cuts demo", "edges demo"]);
});

it("looks again by itself while something that ends without a word holds the long readings", () => withClock(async pass => {
  const { ctx } = app;
  put("cam", { words: true, duration: 30 });
  // The note that a preview copy is being made goes only after the copy has been announced.
  ctx.db.prepare("INSERT INTO source_cache_requests (media_id, worker_pid) VALUES ('cam', ?)").run(process.pid);
  ctx.bus.publish({ type: "media.previewReady", projectId, mediaId: "cam" });
  await settled();
  expect(read).toEqual([]);
  ctx.db.prepare("DELETE FROM source_cache_requests").run();
  await pass(15_000);
  expect(read).toEqual(["lips cam", "faces cam 0-30"]);
  // With nothing left to read it stops looking.
  expect(vi.getTimerCount()).toBe(0);
}));

it.each([["are lowered", true, ["cuts demo", "edges demo"]], ["can't be lowered", false, []]] as const)(
  "starts no long reading while the editor plays, and none at all where its processes %s", (_, lowers, beside) => withClock(async pass => {
    let playing = true;
    vi.spyOn(editorFirst, "editorActive").mockImplementation(() => playing);
    vi.spyOn(editorFirst, "lowers", "get").mockReturnValue(lowers);
    put("cam", { words: true, duration: 90 });
    put("demo", { words: false, duration: 30 });
    copies.add("demo");
    readPicturesAhead(app.ctx, projectId);
    await settled();
    await pass(60_000);
    expect(read).toEqual(beside);
    playing = false;
    await pass(15_000);
    expect(read).toEqual(["cuts demo", "edges demo", "lips cam", "faces cam 0-60", "faces cam 60-90"]);
  }));

it("lets go of a recording that is removed, goes on with the others, and with it once it is put back", async () => {
  const { ctx } = app;
  put("wrong", { words: true, duration: 90 });
  put("cam", { words: true, duration: 30 });
  const organize = async (action: string) => (await api("POST", `/projects/${projectId}/media/wrong/organize`, { action, name: "wrong" })).status;
  let removed: Promise<number> | undefined;
  during.set("faces wrong 0-60", signal => new Promise<void>(resolve => {
    signal.addEventListener("abort", () => resolve());
    removed = organize("remove");
  }));
  readPicturesAhead(ctx, projectId);
  await vi.waitFor(() => expect(removed).toBeDefined());
  expect(await removed).toBe(200);
  await settled();
  expect(read).toEqual(["lips wrong", "lips cam", "faces wrong 0-60", "faces cam 0-30"]);
  during.clear();
  expect(await organize("restore")).toBe(200);
  readPicturesAhead(ctx, projectId);
  await settled();
  expect(read.slice(4)).toEqual(["faces wrong 0-60", "faces wrong 60-90"]);
});

it("lets go of a video before it is deleted, and reads no more of it", async () => {
  const file = join(app.ctx.paths.media(projectId), "wrong.mp4");
  writeFileSync(file, "footage");
  put("wrong", { words: true, duration: 180 });
  let removed: Promise<Response> | undefined, there: boolean | undefined;
  // Windows refuses to delete a file a decoder still has open.
  during.set("faces wrong 0-60", signal => new Promise<void>(resolve => {
    signal.addEventListener("abort", () => setTimeout(() => { there = existsSync(file); resolve(); }, 20));
    removed = Promise.resolve(api("DELETE", `/projects/${projectId}/library-videos/wrong`, { name: "wrong", storage: "library" }));
  }));
  readPicturesAhead(app.ctx, projectId);
  await vi.waitFor(() => expect(removed).toBeDefined());
  expect((await removed!).status).toBe(200);
  await settled();
  expect(there).toBe(true);
  expect(existsSync(file)).toBe(false);
  expect(read).toEqual(["lips wrong", "faces wrong 0-60"]);
});

it("reads nothing more of a project that is put away until it is taken out again", async () => {
  put("cam", { words: true, duration: 150 });
  const archive = async (archived: boolean) => expect((await api("PATCH", `/projects/${projectId}`, { archived })).status).toBe(200);
  during.set("faces cam 0-60", () => archive(true));
  readPicturesAhead(app.ctx, projectId);
  await settled();
  expect(read).toEqual(["lips cam", "faces cam 0-60"]);
  await archive(false);
  await settled();
  expect(read.slice(2)).toEqual(["faces cam 60-120", "faces cam 120-150"]);
});

it("stops with the engine", async () => {
  put("cam", { words: true, duration: 180 });
  during.set("faces cam 0-60", () => { void close(); });
  readPicturesAhead(app.ctx, projectId);
  await vi.waitFor(() => expect(read).toContain("faces cam 0-60"));
  await settled();
  expect(read).toEqual(["lips cam", "faces cam 0-60"]);
});

it("reads no text where the screen reader would share the helper speech needs", async () => {
  vi.spyOn(audioWorker, "screenApart", "get").mockReturnValue(false);
  put("screen", { words: false });
  readPicturesAhead(app.ctx, projectId);
  await settled();
  expect(read).toEqual([]);
});

it("reads nothing ahead in an engine that wasn't told to, whatever it prepares", async () => {
  await close();
  closed = undefined;
  app = createApp({ dataDir: dir, skillsSeedDir: dir, env: {}, log: () => {}, prepareSourceProxies: true });
  put("take", { words: true });
  readPicturesAhead(app.ctx, projectId);
  await settled();
  expect(read).toEqual([]);
});
