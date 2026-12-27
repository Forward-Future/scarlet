import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createProject, type MediaAsset, type Project } from "@scarlet/timeline";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.js";
import type { Ctx } from "../context.js";
import * as ffmpeg from "../render/ffmpeg.js";
import { crisperWorker } from "../transcribe/crisperWorker.js";
import { SEAM_CONTEXT } from "../transcribe/seams.js";
import { UhmDetector } from "../transcribe/uhm.js";
import { WhisperCppProvider } from "../transcribe/whispercpp.js";
import { pcmWavHeader } from "../transcribe/wordAlign.js";
import { audioLane, pageWhisperLane, whisperLane } from "./audioWork.js";
import { sharedDialogueDetector } from "./dialogueDetections.js";
import { editorFirst } from "./editorFirst.js";
import { createTask } from "./tasks.js";

vi.mock("@scarlet/render", async original => ({ ...await original<typeof import("@scarlet/render")>(), speechActivityOf: async () => [] }));
vi.mock("../transcribe/wordAlign.js", async original => ({ ...await original<typeof import("../transcribe/wordAlign.js")>(), alignWords: async (_ctx: unknown, _wav: string, segments: unknown) => segments }));

/** A busy computer takes longer than a second to get there. */
const waitFor = (check: () => void) => vi.waitFor(check, { timeout: 10_000 });
/** Long enough for a page that shouldn't begin to have begun. */
const aMoment = () => new Promise(resolve => setTimeout(resolve, 150));

// Only a Mac ever has a second worker (secondCrisperFits), and Windows takes no library in a folder with other files in it.
describe.skipIf(process.platform === "win32")("reading pages ahead of any pass with CrisperWhisper", () => {
  const SECONDS = 480, STARTS = [0, 58, 116, 174, 232, 290, 348, 406, 464];
  let dir: string, app: ReturnType<typeof createApp>, ctx: Ctx, project: Project, logged: string[];
  const roomForTwo = crisperWorker.roomForTwo;
  /** The pages CrisperWhisper is reading, by where they start, each until it is let go. `begun`: every one it began, in order. */
  let reading: Map<number, { end(): void; fail(error: Error): void }>, begun: number[], ahead: number[], beside: number[], most: number;
  /** Pages end as soon as they begin. */
  let quick: boolean;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "scarlet-pages-ahead-"));
    const adapter = join(dir, "crisper_cli.py"), base = join(dir, "models", "crisperwhisper");
    const python = join(base, "venv", ...(process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"]));
    for (const file of [adapter, python, join(base, "crisper_cli.py"), join(base, "model", "model.safetensors")]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "fixture", { mode: 0o700 });
    }
    logged = [];
    app = createApp({ dataDir: dir, skillsSeedDir: dir, env: { SCARLET_CRISPER_ADAPTER: adapter }, log: line => logged.push(line) });
    ctx = app.ctx;
    project = ctx.repos.projects.insert(createProject("Pages ahead"));
    ctx.paths.ensureProject(project.id);
    ctx.repos.settings.update({ transcription: { provider: "whispercpp", language: "en" } });
    crisperWorker.roomForTwo = true;
    reading = new Map();
    begun = [];
    ahead = [];
    beside = [];
    most = 0;
    quick = false;
    vi.spyOn(ctx.speakers, "turns").mockResolvedValue([]);
    vi.spyOn(UhmDetector.prototype, "detect").mockResolvedValue([]);
    // Each second of the recording sounds of its own number, so a page's sound says which page it is.
    vi.spyOn(ffmpeg, "extractWav").mockImplementation(async (_file, wav) => {
      const samples = new Int16Array(SECONDS * 16_000);
      for (let second = 0; second < SECONDS; second++) samples.fill(second + 1, second * 16_000, (second + 1) * 16_000);
      writeFileSync(wav, Buffer.concat([pcmWavHeader(samples.byteLength), Buffer.from(samples.buffer)]));
    });
    vi.spyOn(WhisperCppProvider.prototype, "transcribeWav").mockImplementation(async (wav, _tmp, signal, _language, _prompt, _progress, _dictation, _onHold, early) => {
      const from = readFileSync(wav).readInt16LE(44) - 1, start = from ? from + SEAM_CONTEXT : 0;
      begun.push(start);
      if (early === "second") beside.push(start);
      else if (early) ahead.push(start);
      if (!quick) {
        let page!: { end(): void; fail(error: Error): void };
        await new Promise<void>((resolve, reject) => {
          reading.set(start, page = { end: resolve, fail: reject });
          most = Math.max(most, reading.size);
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
          // The page may be another's by now: one the second worker was stopped on is read again.
        }).finally(() => { if (reading.get(start) === page) reading.delete(start); });
      }
      return { language: "en", segments: [{ id: `s${start}`, start: SEAM_CONTEXT + 1, end: SEAM_CONTEXT + 2, text: `page ${start}`, words: [{ text: `page ${start}`, start: SEAM_CONTEXT + 1, end: SEAM_CONTEXT + 2 }] }] };
    });
  });
  afterEach(async () => {
    crisperWorker.roomForTwo = roomForTwo;
    quick = true;
    for (const page of reading.values()) page.end();
    await app.ctx.close();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  function addUnread(id: string, duration = SECONDS): MediaAsset {
    const media = ctx.repos.projects.putMedia(project.id, { id, name: id, kind: "audio", path: `${id}.wav`, duration, hasAudio: true }, "ready");
    writeFileSync(join(ctx.paths.media(project.id), media.path), id);
    return media;
  }
  function add(id: string, duration = SECONDS): MediaAsset {
    const media = addUnread(id, duration);
    ctx.repos.transcripts.put({ id: `trs_${id}`, projectId: project.id, mediaId: id,
      segments: [{ id: "s", start: 1, end: 2, text: "hello", words: [{ text: "hello", start: 1, end: 2 }] }] });
    return ctx.repos.projects.putMedia(project.id, { ...media, transcriptId: `trs_${id}` }, "ready");
  }
  const scan = (media: MediaAsset) => ctx.track(sharedDialogueDetector(ctx).scanAhead(project.id, media), project.id);
  const saved = () => ctx.db.prepare("SELECT media_id, fingerprint, start, end, result FROM dialogue_scan_pages ORDER BY media_id, start").all();
  const underWay = () => [...reading.keys()].sort((a, b) => a - b);

  it("reads two at a time where two workers fit, and saves the same pages under the same names", async () => {
    const media = add("mic");
    quick = true;
    crisperWorker.roomForTwo = false;
    await scan(media);
    expect(begun).toEqual(STARTS);
    expect(ahead).toEqual([]);
    const alone = saved();
    expect(alone).toHaveLength(STARTS.length);
    ctx.db.prepare("DELETE FROM dialogue_scan_pages").run();
    begun = [];

    crisperWorker.roomForTwo = true;
    quick = false;
    const done = scan(media);
    // The second starts further on, so no page comes later while its worker loads.
    await waitFor(() => expect(underWay()).toEqual([0, 174]));
    expect(ahead).toEqual([174]);
    reading.get(0)!.end();
    await waitFor(() => expect(underWay()).toEqual([58, 174]));
    reading.get(174)!.end();
    await waitFor(() => expect(underWay()).toEqual([58, 290]));
    while (begun.length < STARTS.length || reading.size) {
      reading.values().next().value?.end();
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    await done;
    expect(most).toBe(2);
    expect([...begun].sort((a, b) => a - b)).toEqual(STARTS);
    expect(saved()).toEqual(alone);
    expect(logged.filter(line => line.includes("ahead of any pass"))).toEqual(Array(2).fill(`[dialogue-scan] mic: read ${STARTS.length} pages ahead of any pass`));
  });

  it("reads the last two one after the other, as a worker still loading would only bring them later", async () => {
    const done = scan(add("short", 170));
    await waitFor(() => expect(underWay()).toEqual([0]));
    for (const start of [0, 58, 116]) {
      await waitFor(() => expect(underWay()).toEqual([start]));
      await aMoment();
      expect(underWay()).toEqual([start]);
      reading.get(start)!.end();
    }
    await done;
    expect(ahead).toEqual([]);
  });

  it("reads one at a time while the editor is active, and two once they stop", async () => {
    const active = vi.spyOn(editorFirst, "editorActive").mockReturnValue(true);
    const done = scan(add("mic"));
    await waitFor(() => expect(underWay()).toEqual([0]));
    await aMoment();
    expect(underWay()).toEqual([0]);
    active.mockReturnValue(false);
    reading.get(0)!.end();
    await waitFor(() => expect(underWay()).toEqual([58, 232]));
    active.mockReturnValue(true);
    reading.get(232)!.end();
    await aMoment();
    expect(underWay()).toEqual([58]);
    active.mockReturnValue(false);
    quick = true;
    reading.get(58)!.end();
    await done;
    expect(saved()).toHaveLength(STARTS.length);
  });

  it("leaves the second worker to a transcript that is running, waiting or about to go on", async () => {
    const lane = whisperLane(ctx, "crisperwhisper"), other = { mediaId: "other", kind: "transcript" as const };
    let end = Promise.withResolvers<void>();
    const transcript = (more = false) => { end = Promise.withResolvers(); return lane.run(other, undefined, () => end.promise, { more }); };
    const running = transcript(true), done = scan(add("mic"));
    await aMoment();
    expect(begun).toEqual([]);
    end.resolve();
    await running;
    // Its alignment is next, and then it may be read again.
    await aMoment();
    expect(begun).toEqual([]);
    lane.release(other);
    await waitFor(() => expect(underWay()).toEqual([0]));
    reading.get(0)!.end();
    await waitFor(() => expect(underWay()).toEqual([58, 232]));
    const waiting = transcript();
    reading.get(232)!.end();
    await aMoment();
    expect(underWay()).toEqual([58]);
    reading.get(58)!.end();
    await aMoment();
    expect(underWay()).toEqual([]);
    end.resolve();
    await waiting;
    await waitFor(() => expect(underWay()).toEqual([116]));
    quick = true;
    reading.get(116)!.end();
    await done;
    expect(saved()).toHaveLength(STARTS.length);
  });

  it("reads no second page while a pass reads another recording", async () => {
    const release = audioLane(ctx).focus("another"), done = scan(add("mic"));
    await waitFor(() => expect(underWay()).toEqual([0]));
    await aMoment();
    expect(underWay()).toEqual([0]);
    release();
    reading.get(0)!.end();
    await waitFor(() => expect(underWay()).toEqual([58, 232]));
    quick = true;
    for (const page of reading.values()) page.end();
    await done;
  });

  it("never has a pass that starts reading wait for the page read beside, and gives it that page", async () => {
    const media = add("mic"), done = scan(media);
    await waitFor(() => expect(underWay()).toEqual([0, 174]));
    const task = createTask(ctx, { projectId: project.id, kind: "edit", agent: "api", instruction: "First cut", state: "running",
      context: { dialogueOperation: "first-cut" }, createdBy: { type: "scarlet", name: "Scarlet" } });
    await sharedDialogueDetector(ctx).start(project.id, media, 0, SECONDS, task.id);
    for (const start of [0, 58, 116]) {
      await waitFor(() => expect(underWay()).toEqual([start, 174]));
      reading.get(start)!.end();
    }
    // The pass has got to that page, which is still being read.
    await waitFor(() => expect(underWay()).toEqual([174]));
    await aMoment();
    expect(underWay()).toEqual([174]);
    quick = true;
    reading.get(174)!.end();
    await done;
    await Promise.all([...ctx.pending]);
    expect(begun.filter(start => start === 174)).toHaveLength(1);
    expect([...begun].sort((a, b) => a - b)).toEqual(STARTS);
    expect(most).toBe(2);
  });

  it.each([["the page read beside", 174, 0], ["the page it is on", 0, 174]])("stops after the pages it is on when %s fails", async (_which, failing, other) => {
    const done = scan(add("mic"));
    done.catch(() => {});
    await waitFor(() => expect(underWay()).toEqual([0, 174]));
    reading.get(failing)!.fail(new Error("the page couldn't be read"));
    await aMoment();
    expect(underWay()).toEqual([other]);
    reading.get(other)!.end();
    await expect(done).rejects.toThrow("the page couldn't be read");
    expect(begun).toHaveLength(2);
    expect(saved()).toEqual([expect.objectContaining({ start: other })]);
    expect(audioLane(ctx).idle && whisperLane(ctx, "crisperwhisper").idle && pageWhisperLane(ctx, "crisperwhisper").idle).toBe(true);
    // It can be read ahead again.
    quick = true;
    await scan(ctx.repos.projects.getMedia("mic")!);
    expect(saved()).toHaveLength(STARTS.length);
  });

  it("stops both with the project's media work", async () => {
    const done = scan(add("mic"));
    done.catch(() => {});
    await waitFor(() => expect(underWay()).toEqual([0, 174]));
    ctx.repos.projects.update(project.id, { mediaPaused: true });
    ctx.stopMedia(project.id);
    await waitFor(() => expect(underWay()).toEqual([]));
    await expect(done).rejects.toThrow();
    expect(begun).toHaveLength(2);
    expect(saved()).toEqual([]);
  });

  it("has two pages under way at most with two recordings read ahead at once", async () => {
    const both = Promise.all([scan(add("one")), scan(add("two"))]);
    await waitFor(() => expect(reading.size).toBe(2));
    while (begun.length < 2 * STARTS.length || reading.size) {
      reading.values().next().value?.end();
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    await both;
    expect(most).toBe(2);
    expect(saved()).toHaveLength(2 * STARTS.length);
  });

  describe("a pass's first page while its recording's transcript is read", () => {
    /** The transcript has the first worker until `end`. */
    function transcribing(media: MediaAsset) {
      const gate = Promise.withResolvers<void>(), lane = whisperLane(ctx, "crisperwhisper");
      return { end: gate.resolve, done: lane.run({ mediaId: media.id, kind: "transcript" }, undefined, () => gate.promise) };
    }
    function pass(media: MediaAsset) {
      const task = createTask(ctx, { projectId: project.id, kind: "edit", agent: "api", instruction: "First cut", state: "running",
        context: { dialogueOperation: "first-cut" }, createdBy: { type: "scarlet", name: "Scarlet" } });
      return sharedDialogueDetector(ctx).start(project.id, media, 0, media.duration!, task.id);
    }
    const idle = () => audioLane(ctx).idle && whisperLane(ctx, "crisperwhisper").idle && pageWhisperLane(ctx, "crisperwhisper").idle;
    const finished = () => Promise.all([...ctx.pending]);

    it("is read by the second worker, alone, and saved as the first worker saves it", async () => {
      const media = addUnread("mic");
      crisperWorker.roomForTwo = false;
      quick = true;
      await pass(media);
      await finished();
      expect(beside).toEqual([]);
      const alone = saved();
      expect(alone).toHaveLength(STARTS.length);
      ctx.db.prepare("DELETE FROM dialogue_scan_pages").run();
      begun = [];

      crisperWorker.roomForTwo = true;
      quick = false;
      const transcript = transcribing(media);
      await pass(media);
      await waitFor(() => expect(underWay()).toEqual([0]));
      expect(beside).toEqual([0]);
      reading.get(0)!.end();
      await waitFor(() => expect(saved()).toHaveLength(1));
      // The second page waits for the transcript, as it did.
      await aMoment();
      expect(begun).toEqual([0]);
      quick = true;
      transcript.end();
      await transcript.done;
      await finished();
      expect(begun).toEqual(STARTS);
      expect(beside).toEqual([0]);
      expect(saved()).toEqual(alone);
      expect(idle()).toBe(true);
    });

    it("is read in its turn when the second worker fails", async () => {
      const media = addUnread("mic"), transcript = transcribing(media);
      await pass(media);
      await waitFor(() => expect(underWay()).toEqual([0]));
      reading.get(0)!.fail(new Error("the second worker died"));
      await aMoment();
      expect(begun).toEqual([0]);
      transcript.end();
      await waitFor(() => expect(begun).toEqual([0, 0]));
      expect(beside).toEqual([0]);
      quick = true;
      reading.get(0)!.end();
      await finished();
      expect(saved()).toHaveLength(STARTS.length);
      expect(idle()).toBe(true);
    });

    it("isn't waited for once its turn comes: the first worker reads it, and the second stops", async () => {
      const media = addUnread("mic"), transcript = transcribing(media);
      await pass(media);
      await waitFor(() => expect(beside).toEqual([0]));
      transcript.end();
      await waitFor(() => expect(begun).toEqual([0, 0]));
      await waitFor(() => expect(underWay()).toEqual([0]));
      expect(beside).toEqual([0]);
      quick = true;
      reading.get(0)!.end();
      await finished();
      expect(saved()).toHaveLength(STARTS.length);
      expect(idle()).toBe(true);
    });

    it("stops with the project while the second worker reads it", async () => {
      const media = addUnread("mic"), transcript = transcribing(media);
      await pass(media);
      await waitFor(() => expect(underWay()).toEqual([0]));
      ctx.stopMedia(project.id, true);
      await waitFor(() => expect(underWay()).toEqual([]));
      transcript.end();
      await finished();
      expect(begun).toEqual([0]);
      expect(saved()).toEqual([]);
      expect(idle()).toBe(true);
    });

    it("is left to the first worker when the recording is short, as loading a second model would only hold up its words", async () => {
      const media = addUnread("short", 170), transcript = transcribing(media);
      await pass(media);
      await aMoment();
      expect(begun).toEqual([]);
      quick = true;
      transcript.end();
      await finished();
      expect(begun).toEqual([0, 58, 116]);
      expect(beside).toEqual([]);
    });
  });
});
