import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createProject, makeMediaClip, makeTrack, timelineFromKeepRanges } from "@scarlet/timeline";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import { snapshot, type Manifest } from "../devices/projectSnapshot.js";
import { WhisperCppProvider } from "../transcribe/whispercpp.js";
import { UhmDetector } from "../transcribe/uhm.js";
import { measuredLoudness } from "../render/loudness.js";
import { cancelTask, createTask } from "./tasks.js";
import { storeVersion } from "./timeline.js";
import { passRecordings, prefetchDialoguePass, scanAheadOfPasses } from "./dialoguePrefetch.js";
import { audioLane } from "./audioWork.js";
import { backUpProject } from "./projectBackup.js";
import * as copies from "./steadyCopy.js";
import { projectBusy } from "./storage.js";

vi.mock("@scarlet/render", async original => ({
  ...await original<typeof import("@scarlet/render")>(),
  speechActivityOf: async () => [],
}));
vi.mock("../transcribe/wordAlign.js", async original => ({ ...await original<typeof import("../transcribe/wordAlign.js")>(), alignWords: async (_ctx: unknown, _wav: string, segments: unknown) => segments }));
vi.mock("../render/ffmpeg.js", async original => ({
  ...await original<typeof import("../render/ffmpeg.js")>(),
  extractWav: async (_file: string, target: string) => {
    const emptyWav = Buffer.alloc(20);
    emptyWav.write("data", 12);
    await writeFile(target, emptyWav);
  },
}));
vi.mock("../render/loudness.js", () => ({ measuredLoudness: vi.fn() }));

it("reads a claimed first dialogue pass's recordings ahead of its first scan call, and reports them once it asks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-dialogue-prefetch-"));
  const app = createApp({ dataDir: dir, skillsSeedDir: dir, env: {}, log: () => {} });
  let release: (() => void) | undefined;
  try {
    const { ctx } = app;
    const project = ctx.repos.projects.insert(createProject("Read ahead"));
    ctx.paths.ensureProject(project.id);
    const put = (id: string, kind: "audio" | "video", words: boolean) => {
      const media = ctx.repos.projects.putMedia(project.id, { id, name: id, kind, path: `${id}.wav`, duration: 180, hasAudio: true }, "ready");
      ctx.repos.transcripts.put({ id: `trs_${id}`, projectId: project.id, mediaId: id,
        segments: words ? [{ id: "s", start: 1, end: 2, text: "hello", words: [{ text: "hello", start: 1, end: 2 }] }] : [] });
      return ctx.repos.projects.putMedia(project.id, { ...media, transcriptId: `trs_${id}` }, "ready");
    };
    const mic = put("mic", "audio", true);
    put("cam", "video", true);
    put("music", "audio", false);
    for (const id of ["mic", "cam", "music"]) await writeFile(join(ctx.paths.media(project.id), `${id}.wav`), id);
    // The camera's picture plays with its sound off, the mic carries the dialogue, and a music bed plays under it.
    const timeline = timelineFromKeepRanges(project.id, "cam", [{ start: 0, end: 180 }], { audioMediaId: "mic" });
    const bed = makeTrack("audio", "Music");
    bed.clips.push(makeMediaClip("music", 0, 180, 0));
    timeline.tracks.push(bed);
    const version = storeVersion(ctx, project.id, timeline, { parent: null });
    ctx.repos.projects.update(project.id, { head: version.version });
    expect(passRecordings(ctx, project.id).map(m => m.id)).toEqual(["mic"]);

    ctx.repos.settings.update({ transcription: { provider: "whispercpp", whisperCppPath: process.execPath } });
    vi.spyOn(ctx.speakers, "turns").mockResolvedValue([]);
    vi.spyOn(UhmDetector.prototype, "detect").mockResolvedValue([]);
    const result = { language: "en", segments: [] };
    const whisper = vi.spyOn(WhisperCppProvider.prototype, "transcribeWav").mockResolvedValue(result);
    const measured = Promise.withResolvers<void>();
    vi.mocked(measuredLoudness).mockImplementation(async () => {
      measured.resolve();
      return { integratedLufs: -20, loudnessRangeLu: 4, truePeakDbtp: -1 };
    });
    // Hold the second page until the pass asks. Slow file reads must not change which page it joins.
    const holdSecondPage = () => {
      const reading = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
      release = gate.resolve;
      whisper.mockImplementationOnce(async () => result).mockImplementationOnce(async () => {
        reading.resolve();
        await gate.promise;
        return result;
      });
      return reading.promise;
    };
    const create = (context = {}) => createTask(ctx, { projectId: project.id, kind: "edit", agent: "api", instruction: "First cut",
      state: "running", context: { dialogueOperation: "first-cut", ...context }, createdBy: { type: "scarlet", name: "Scarlet" } });

    // A request about one cut, or one that isn't a dialogue pass, reads nothing ahead.
    for (const other of [create({ cutIndex: 0, changeId: "chg_x" }), create({ dialogueOperation: "none" })]) {
      prefetchDialoguePass(ctx, other);
      cancelTask(ctx, other);
    }
    expect(whisper).not.toHaveBeenCalled();
    expect(measuredLoudness).not.toHaveBeenCalled();

    const reading = holdSecondPage();
    const task = create();
    prefetchDialoguePass(ctx, task);
    // The loudness media_profile reads is measured under the key the loudness route uses.
    await Promise.all([measured.promise, reading]);
    expect(measuredLoudness).toHaveBeenCalledTimes(1);
    expect(vi.mocked(measuredLoudness).mock.calls[0]![1]).toBe(await realpath(join(ctx.paths.media(project.id), "mic.wav")));
    expect(whisper).toHaveBeenCalledTimes(2);
    const events = () => ctx.repos.taskEvents.list(task.id).flatMap(e => e.data?.scanPage ? [e.data.scanPage] : []);
    // Nothing is reported read until the pass asks for the recording.
    expect(events()).toEqual([]);
    const scan = await app.app.request(`/api/projects/${project.id}/dialogue-scan`, {
      method: "POST", headers: { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json" },
      body: JSON.stringify({ taskId: task.id, mediaId: mic.id, from: 0, to: 180 }),
    });
    expect(await scan.json()).toEqual([{ start: 0, end: 60 }]);
    // The pass's call joined the scan under way: the page read before it asked is reported now, and the rest as read.
    expect(events()).toEqual([{ mediaId: "mic", from: 0, to: 60, end: 180 }]);
    release!();
    await Promise.all([...ctx.pending]);
    expect(events()).toHaveLength(4);
    expect(whisper).toHaveBeenCalledTimes(4);
    expect(events().map(page => page.from)).toEqual([0, 58, 116, 174]);
    cancelTask(ctx, task);
    await Promise.all([...ctx.pending]);

    // A pass that reads the recording from somewhere else: the read-ahead stops after the page it is on.
    ctx.db.prepare("DELETE FROM dialogue_scan_pages").run();
    whisper.mockClear();
    const nextReading = holdSecondPage();
    const later = create();
    prefetchDialoguePass(ctx, later);
    await nextReading;
    expect(whisper).toHaveBeenCalledTimes(2);
    expect((await app.app.request(`/api/projects/${project.id}/dialogue-scan`, {
      method: "POST", headers: { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json" },
      body: JSON.stringify({ taskId: later.id, mediaId: mic.id, from: 30, to: 180 }),
    })).ok).toBe(true);
    release!();
    await Promise.all([...ctx.pending]);
    expect(ctx.repos.taskEvents.list(later.id).filter(e => e.data?.scanPage?.to)).toHaveLength(3);
    // Its two pages and the pass's three: 0–60 and 58–118, then 30–90, 88–148 and 146–180.
    expect(whisper).toHaveBeenCalledTimes(5);
    cancelTask(ctx, later);
    await Promise.all([...ctx.pending]);
  } finally {
    release?.();
    await app.ctx.close();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});

it("reads a recording's pages before any pass asks, saves them for the pass, and leaves the rest to a pass that starts reading", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-dialogue-ahead-"));
  const app = createApp({ dataDir: dir, skillsSeedDir: dir, env: {}, log: () => {} });
  try {
    const { ctx } = app;
    const project = ctx.repos.projects.insert(createProject("Read ahead of any pass"));
    ctx.paths.ensureProject(project.id);
    const media = ctx.repos.projects.putMedia(project.id, { id: "mic", name: "mic", kind: "audio", path: "mic.wav", duration: 180, hasAudio: true }, "ready");
    ctx.repos.transcripts.put({ id: "trs_mic", projectId: project.id, mediaId: "mic",
      segments: [{ id: "s", start: 1, end: 2, text: "hello", words: [{ text: "hello", start: 1, end: 2 }] }] });
    ctx.repos.projects.putMedia(project.id, { ...media, transcriptId: "trs_mic" }, "ready");
    await writeFile(join(ctx.paths.media(project.id), "mic.wav"), "mic");
    vi.spyOn(ctx.speakers, "turns").mockResolvedValue([]);
    vi.spyOn(UhmDetector.prototype, "detect").mockResolvedValue([]);
    const whisper = vi.spyOn(WhisperCppProvider.prototype, "transcribeWav").mockResolvedValue({ language: "en", segments: [] });
    const pages = () => ctx.db.prepare("SELECT start, end FROM dialogue_scan_pages ORDER BY start").all();

    // A cloud reading is paid for by the minute, so nothing is read ahead with one.
    ctx.repos.settings.update({ transcription: { provider: "openai" } });
    scanAheadOfPasses(ctx, project.id);
    await Promise.all([...ctx.pending]);
    expect(whisper).not.toHaveBeenCalled();

    // No edit yet: the recording with speech is read, on the grid a pass reads.
    ctx.repos.settings.update({ transcription: { provider: "whispercpp", whisperCppPath: process.execPath } });
    scanAheadOfPasses(ctx, project.id);
    await Promise.all([...ctx.pending]);
    expect(pages()).toEqual([{ start: 0, end: 60 }, { start: 58, end: 118 }, { start: 116, end: 176 }, { start: 174, end: 180 }]);
    expect(whisper).toHaveBeenCalledTimes(4);
    // Read again, it finds every page saved.
    scanAheadOfPasses(ctx, project.id);
    await Promise.all([...ctx.pending]);
    expect(whisper).toHaveBeenCalledTimes(4);

    // A pass reading the recording takes over: the read-ahead stops before its next page.
    ctx.db.prepare("DELETE FROM dialogue_scan_pages").run();
    const release = audioLane(ctx).focus("mic");
    scanAheadOfPasses(ctx, project.id);
    await Promise.all([...ctx.pending]);
    release();
    expect(pages()).toEqual([]);

    // Nor does it read while the project's media work is paused.
    ctx.repos.projects.update(project.id, { mediaPaused: true });
    scanAheadOfPasses(ctx, project.id);
    await Promise.all([...ctx.pending]);
    expect(whisper).toHaveBeenCalledTimes(4);

    // Nor when speculative dialogue scanning is disabled in engine options.
    ctx.repos.projects.update(project.id, { mediaPaused: false });
    ctx.options.scanDialogueAhead = false;
    scanAheadOfPasses(ctx, project.id);
    await Promise.all([...ctx.pending]);
    ctx.options.scanDialogueAhead = undefined;
    expect(whisper).toHaveBeenCalledTimes(4);

    // An edit laid while its pages are read, that plays another recording's sound and leaves this one silent, ends it too.
    ctx.repos.projects.update(project.id, { mediaPaused: false });
    ctx.repos.projects.putMedia(project.id, { id: "camera", name: "camera", kind: "video", path: "camera.mov", duration: 180, hasAudio: true }, "ready");
    whisper.mockImplementationOnce(async () => {
      const laid = timelineFromKeepRanges(project.id, "camera", [{ start: 0, end: 180 }]);
      laid.tracks.push({ ...makeTrack("audio", "Mic"), clips: [makeMediaClip("mic", 0, 180, 0, { volume: 0 })] });
      ctx.repos.projects.update(project.id, { head: storeVersion(ctx, project.id, laid, { parent: null }).version });
      return { language: "en", segments: [] };
    });
    scanAheadOfPasses(ctx, project.id);
    await Promise.all([...ctx.pending]);
    expect(pages()).toEqual([{ start: 0, end: 60 }]);
  } finally {
    await app.ctx.close();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});

it("reads the page the read-ahead is on once when a pass claims the recording, and reads it for the pass if the pause stops the read-ahead", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-dialogue-ahead-pass-"));
  const app = createApp({ dataDir: dir, skillsSeedDir: dir, env: {}, log: () => {} });
  let release = () => {};
  try {
    const { ctx } = app;
    const project = ctx.repos.projects.insert(createProject("A pass meets the read-ahead"));
    ctx.paths.ensureProject(project.id);
    const media = ctx.repos.projects.putMedia(project.id, { id: "mic", name: "mic", kind: "audio", path: "mic.wav", duration: 180, hasAudio: true }, "ready");
    ctx.repos.transcripts.put({ id: "trs_mic", projectId: project.id, mediaId: "mic",
      segments: [{ id: "s", start: 1, end: 2, text: "hello", words: [{ text: "hello", start: 1, end: 2 }] }] });
    ctx.repos.projects.putMedia(project.id, { ...media, transcriptId: "trs_mic" }, "ready");
    await writeFile(join(ctx.paths.media(project.id), "mic.wav"), "mic");
    const version = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "mic", [{ start: 0, end: 180 }]), { parent: null });
    ctx.repos.projects.update(project.id, { head: version.version });
    expect(passRecordings(ctx, project.id).map(m => m.id)).toEqual(["mic"]);
    ctx.repos.settings.update({ transcription: { provider: "whispercpp", whisperCppPath: process.execPath } });
    let reading = Promise.withResolvers<void>(), foreground = Promise.withResolvers<void>();
    vi.spyOn(ctx.speakers, "turns").mockImplementation(async (context, id, recording, signal, forPass) => {
      if (context === ctx && id === project.id && recording.id === "mic" && signal === undefined && forPass) foreground.resolve();
      return [];
    });
    vi.spyOn(UhmDetector.prototype, "detect").mockResolvedValue([]);
    // The read-ahead's first page is held until the test lets it go. Like the real program, it stops when its signal does.
    const result = { language: "en", segments: [] };
    let gate = Promise.resolve();
    const whisper = vi.spyOn(WhisperCppProvider.prototype, "transcribeWav").mockImplementation(async (_wav, _tmp, signal) => {
      if (whisper.mock.calls.length === 1) await new Promise<void>((resolve, reject) => {
        reading.resolve();
        void gate.then(resolve);
        signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
      });
      return result;
    });
    const pages = () => ctx.db.prepare("SELECT start, end FROM dialogue_scan_pages ORDER BY start").all();
    const settle = async () => { while (ctx.pending.size) await Promise.allSettled([...ctx.pending]); };
    const create = () => createTask(ctx, { projectId: project.id, kind: "edit", agent: "api", instruction: "First cut",
      state: "running", context: { dialogueOperation: "first-cut" }, createdBy: { type: "scarlet", name: "Scarlet" } });
    /** The read-ahead is on the recording's first page when a pass is claimed, and the pass's scan reaches that page. */
    const claimWhileReadingAhead = async () => {
      gate = new Promise<void>(resolve => { release = resolve; });
      scanAheadOfPasses(ctx, project.id);
      await reading.promise;
      expect(whisper).toHaveBeenCalledTimes(1);
      const pass = create();
      prefetchDialoguePass(ctx, pass);
      // The pass's scan has reached that page, and asked for the recording's speakers as a pass does.
      await foreground.promise;
      return pass;
    };

    // The pass waits for the page the read-ahead is on instead of reading it again: one reading for each page.
    const pass = await claimWhileReadingAhead();
    release();
    await settle();
    expect(pages()).toEqual([{ start: 0, end: 60 }, { start: 58, end: 118 }, { start: 116, end: 176 }, { start: 174, end: 180 }]);
    expect(whisper).toHaveBeenCalledTimes(4);
    cancelTask(ctx, pass);
    await settle();

    // The pause stops the read-ahead's page under the pass, and the pass, which the editor asked for, reads it itself.
    ctx.db.prepare("DELETE FROM dialogue_scan_pages").run();
    whisper.mockClear();
    reading = Promise.withResolvers<void>();
    foreground = Promise.withResolvers<void>();
    const later = await claimWhileReadingAhead();
    const paused = await app.app.request(`/api/projects/${project.id}`, { method: "PATCH",
      headers: { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json" }, body: JSON.stringify({ mediaPaused: true }) });
    expect(paused.ok).toBe(true);
    await settle();
    expect(pages()).toHaveLength(4);
    expect(whisper).toHaveBeenCalledTimes(5);
    cancelTask(ctx, later);
    await settle();
  } finally {
    release();
    await app.ctx.close();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});

/** A recording being read ahead, whose pages wait until `pages` lets each go. */
async function readingAhead(work: (at: { app: ScarletApp; dir: string; id: string; pages: PromiseWithResolvers<void>[]; saved: () => unknown[] }) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-dialogue-ahead-busy-"));
  const app = createApp({ dataDir: join(dir, "library"), skillsSeedDir: dir, env: {}, log: () => {} });
  const pages = Array.from({ length: 4 }, () => Promise.withResolvers<void>());
  try {
    const { ctx } = app;
    const { id } = ctx.repos.projects.insert(createProject("Read ahead"));
    ctx.paths.ensureProject(id);
    ctx.repos.projects.putMedia(id, { id: "mic", name: "mic", kind: "audio", path: "mic.wav", duration: 180, hasAudio: true, transcriptId: "trs_mic" }, "ready");
    ctx.repos.transcripts.put({ id: "trs_mic", projectId: id, mediaId: "mic",
      segments: [{ id: "s", start: 1, end: 2, text: "hello", words: [{ text: "hello", start: 1, end: 2 }] }] });
    await writeFile(join(ctx.paths.media(id), "mic.wav"), "mic");
    ctx.repos.settings.update({ transcription: { provider: "whispercpp", whisperCppPath: process.execPath } });
    vi.spyOn(ctx.speakers, "turns").mockResolvedValue([]);
    vi.spyOn(UhmDetector.prototype, "detect").mockResolvedValue([]);
    const whisper = vi.spyOn(WhisperCppProvider.prototype, "transcribeWav").mockImplementation(async () => {
      await pages[whisper.mock.calls.length - 1]!.promise;
      return { language: "en", segments: [] };
    });
    scanAheadOfPasses(ctx, id);
    await vi.waitFor(() => expect(whisper).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    await work({ app, dir, id, pages, saved: () => ctx.db.prepare("SELECT start, end FROM dialogue_scan_pages ORDER BY start").all() });
  } finally {
    for (const page of pages) page.resolve();
    await app.ctx.close();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
}
const readsFor = (app: ScarletApp, path: string, body: unknown) => app.app.request("/api" + path, { method: "POST",
  headers: { Authorization: `Bearer ${accessToken(app.ctx)}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });

it("backs up a project while a recording is read ahead, with the pages read by then", async () => {
  await readingAhead(async ({ app: { ctx }, dir, id, pages, saved }) => {
    pages[0]!.resolve();
    await vi.waitFor(() => expect(saved()).toEqual([{ start: 0, end: 60 }]), { timeout: 10_000 });
    const begun = Promise.withResolvers<void>(), held = Promise.withResolvers<void>();
    const copy = copies.steadyCopy;
    vi.spyOn(copies, "steadyCopy").mockImplementation(async (...args) => {
      begun.resolve();
      await held.promise;
      return copy(...args);
    });
    const drive = join(dir, "drive");
    await mkdir(drive);
    const saving = backUpProject(ctx, id, drive, false, { copied: 0, total: 0 }, new AbortController().signal);
    await Promise.race([begun.promise, saving]);
    // The rest of the recording is read while its files are copied.
    for (const page of pages) page.resolve();
    await vi.waitFor(() => expect(saved()).toHaveLength(4), { timeout: 10_000 });
    held.resolve();
    const { folder } = await saving;
    const { manifest } = JSON.parse((await readFile(join(folder, "project.scarlet"), "utf8")).slice(65)) as { manifest: Manifest };
    // Only whole pages, as they were when it began. Whoever opens it reads the others again.
    expect(manifest.rows.dialogue_scan_pages!.map(({ start, end }) => ({ start, end }))).toEqual([{ start: 0, end: 60 }]);
  });
});

it("holds a project for a page somebody asks for, and for none that is read ahead", async () => {
  await readingAhead(async ({ app, id, pages, saved }) => {
    const { ctx } = app;
    const clear = async () => (await readsFor(app, "/storage/cleanup", { kind: "cache", projects: [{ id, deletedAt: null }] })).status;
    expect(projectBusy(ctx, id)).toBe(false);
    expect(await clear()).toBe(200);
    // The same page, asked for: the project is busy until it has been read.
    const asked = readsFor(app, `/projects/${id}/dialogue-detections`, { mediaId: "mic", from: 0, to: 60 });
    await vi.waitFor(() => expect(projectBusy(ctx, id)).toBe(true), { timeout: 10_000 });
    for (const purpose of ["backup", "move"] as const) await expect(snapshot(ctx, id, purpose)).rejects.toMatchObject({ code: "project_busy" });
    expect(await clear()).toBe(409);
    pages[0]!.resolve();
    expect((await asked).status).toBe(200);
    expect(saved()).toHaveLength(1);
    expect(projectBusy(ctx, id)).toBe(false);
    // The next page is being read ahead. Whoever empties the Trash gives that a moment to let go of its files (`removeTrashed`).
    ctx.repos.projects.softDelete(id);
    expect([projectBusy(ctx, id), ctx.projectWorkPending(id)]).toEqual([false, true]);
  });
});

it("reads the page the read-ahead is on once when a check for repeats wants it, in a recording it reads by its scan", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scarlet-dialogue-ahead-check-"));
  const app = createApp({ dataDir: dir, skillsSeedDir: dir, env: {}, log: () => {} });
  let release = () => {};
  try {
    const { ctx } = app;
    const project = ctx.repos.projects.insert(createProject("A check meets the read-ahead"));
    ctx.paths.ensureProject(project.id);
    ctx.repos.projects.putMedia(project.id, { id: "mic", name: "mic", kind: "audio", path: "mic.wav", duration: 50, hasAudio: true, transcriptId: "trs_mic" }, "ready");
    ctx.repos.transcripts.put({ id: "trs_mic", projectId: project.id, mediaId: "mic", language: "de",
      segments: [{ id: "s", start: 1, end: 2, text: "hallo", words: [{ text: "hallo", start: 1, end: 2 }] }] });
    await writeFile(join(ctx.paths.media(project.id), "mic.wav"), "mic");
    const { version } = storeVersion(ctx, project.id, timelineFromKeepRanges(project.id, "mic", [{ start: 0, end: 50 }]), { parent: null });
    ctx.repos.projects.update(project.id, { head: version });
    ctx.repos.settings.update({ transcription: { provider: "whispercpp", whisperCppPath: process.execPath } });
    const reading = Promise.withResolvers<void>(), wanted = Promise.withResolvers<void>();
    const gate = new Promise<void>(resolve => { release = resolve; });
    // The check asks for the recording's speakers as it opens a page. The read-ahead asks for them without a pass.
    vi.spyOn(ctx.speakers, "turns").mockImplementation(async (_ctx, _project, _media, _decoded, forPass) => { if (forPass) wanted.resolve(); return []; });
    vi.spyOn(UhmDetector.prototype, "detect").mockResolvedValue([]);
    const whisper = vi.spyOn(WhisperCppProvider.prototype, "transcribeWav").mockImplementation(async () => {
      reading.resolve();
      await gate;
      return { language: "de", segments: [] };
    });
    scanAheadOfPasses(ctx, project.id);
    await reading.promise;
    const made = createTask(ctx, { projectId: project.id, kind: "edit", agent: "api", instruction: "First cut", state: "running", createdBy: { type: "scarlet", name: "Scarlet" } });
    const pass = ctx.repos.tasks.put({ ...made, startedAt: new Date().toISOString() });
    const check = app.app.request(`/api/projects/${project.id}/tasks/${pass.id}/repeat-audit`, { method: "POST",
      headers: { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json" }, body: JSON.stringify({ version, startedAt: pass.startedAt }) });
    await wanted.promise;
    release();
    const found = await (await check).json();
    expect(found).toMatchObject({ version, heard: 0 });
    expect(found.unavailable).toBeUndefined();
    await Promise.all([...ctx.pending]);
    expect(whisper).toHaveBeenCalledTimes(1);
  } finally {
    release();
    await app.ctx.close();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});
