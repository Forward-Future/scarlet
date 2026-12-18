import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProject } from "@scarlet/timeline";
import { createApp } from "../app.js";
import type { Ctx } from "../context.js";
import { ffmpeg } from "../render/ffmpeg.js";
import { audioWorker, type AudioRequest } from "../transcribe/audioWorker.js";
import { LocalWhisperModel } from "../transcribe/localModel.js";
import { rememberLast } from "../util.js";
import { editorFirst } from "./editorFirst.js";
import { faces, faceSamples } from "./faces.js";
import { pictureReader, readingIdentity, withFrames, type VideoMedia } from "./pictureReading.js";
import { pictureLane, type LanePriority } from "./pictureWork.js";
import * as machine from "./machine.js";
import { fullProxyVariants, previewIdentity } from "./previewPictures.js";
import { screenText } from "./screenText.js";
import { projectBusy } from "./storage.js";

/** How many cores the computer has, when a test says. */
const host = vi.hoisted(() => ({ cores: undefined as number | undefined }));
vi.mock("node:os", async original => {
  const os = await original<typeof import("node:os")>();
  return { ...os, availableParallelism: () => host.cores ?? os.availableParallelism() };
});
// The signal each decode was given, and the saves begun: a test can hold the next one back.
const seen = vi.hoisted(() => ({ decodes: [] as AbortSignal[], saves: [] as Array<Promise<void>>, hold: undefined as Promise<void> | undefined }));
vi.mock("@scarlet/render", async original => {
  const render = await original<typeof import("@scarlet/render")>();
  const screenFrames: typeof render.screenFrames = (file, range, options, onFrame) => { seen.decodes.push(options.signal!); return render.screenFrames(file, range, options, onFrame); };
  return { ...render, screenFrames };
});
vi.mock("../util.js", async original => {
  const util = await original<typeof import("../util.js")>();
  const atomicWriteFile: typeof util.atomicWriteFile = (...args) => {
    const save = Promise.resolve(seen.hold).then(() => util.atomicWriteFile(...args));
    seen.hold = undefined;
    seen.saves.push(save);
    return save;
  };
  return { ...util, atomicWriteFile };
});

let root: string;
let live: AbortController, media: AbortController;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "picture-reading-"));
  mkdirSync(join(root, "media"));
  writeFileSync(join(root, "media", "clip.mp4"), "not a video: the reading under test never decodes it");
  live = new AbortController();
  media = new AbortController();
});
/** What readings go on reading and saving once their answer is in. */
const background: Promise<unknown>[] = [];
afterEach(async () => {
  // A save still under way would put its file in the folder while it is deleted.
  await Promise.allSettled(background.splice(0));
  rmSync(root, { recursive: true, force: true });
});

const ctx = () => ({
  paths: { root, tmp: join(root, "tmp"), waveforms: () => join(root, "waveforms"), media: () => join(root, "media") },
  log: () => {}, track: <T>(p: Promise<T>) => { background.push(p); return p; }, settings: () => ({ render: { hwaccel: "none" } }),
  projectSignal: () => live.signal, mediaSignal: () => media.signal,
}) as unknown as Ctx;
const video = (over: Partial<VideoMedia> = {}): VideoMedia =>
  ({ id: "med_1", projectId: "prj_1", kind: "video", path: "clip.mp4", duration: 150, hash: "h1", ...over }) as VideoMedia;

/** A reading that records each window it reads and answers with the window's bounds. */
function counting(version = 1, fail?: number) {
  const reads: number[] = [];
  const reader = pictureReader<{ start: number; end: number }>({ name: "test-reading", window: 60, identity: m => `${version}:${m.hash}`,
    async read(_ctx, _media, _file, { index, start, end }) {
      reads.push(index);
      if (index === fail) throw new Error("the decoder stopped");
      return { start, end };
    } });
  return { reads, reader };
}

describe("reading a video's picture a window at a time", () => {
  it("reads the windows asked for, then the rest, keeps them, and answers again from what it kept", async () => {
    const { reads, reader } = counting();
    const first = await reader.read(ctx(), video(), { from: 70, to: 100 });
    expect(first).toMatchObject({ from: 70, to: 100, readSeconds: 30, done: true });
    expect(first.ready.map(w => w.value)).toEqual([{ start: 60, end: 120 }]);
    // The rest of the video is read in the background, in order.
    await expect.poll(() => reads, { timeout: 10_000 }).toEqual([1, 0, 2]);
    // Reading the final window and publishing its checkpoint are separate asynchronous steps.
    await expect.poll(() => JSON.parse(readFileSync(join(root, "waveforms", "med_1.test-reading.json"), "utf8")).chunks[2], { timeout: 10_000 })
      .toEqual({ start: 120, end: 150 });
    const whole = await reader.read(ctx(), video(), {});
    expect(whole.all.map(w => [w.index, w.start, w.end])).toEqual([[0, 0, 60], [1, 60, 120], [2, 120, 150]]);
    expect(reads).toEqual([1, 0, 2]);
    // A new engine reads what was kept rather than the video.
    const again = counting();
    expect((await again.reader.read(ctx(), video(), {})).done).toBe(true);
    expect(again.reads).toEqual([]);
  });

  it("leaves the rest of the video unread for a reading that answers from the windows asked for", async () => {
    const reads: number[] = [];
    const reader = pictureReader<{ start: number }>({ name: "asked-only", window: 60, askedOnly: true, identity: m => m.hash!, async read(_ctx, _media, _file, { index, start }) { reads.push(index); return { start }; } });
    const [last, first] = await Promise.all([reader.read(ctx(), video(), { from: 120, to: 150 }), reader.read(ctx(), video(), { from: 0, to: 60 })]);
    expect([last.ready, first.ready].map(r => r.map(w => w.value))).toEqual([[{ start: 120 }], [{ start: 0 }]]);
    expect((await reader.read(ctx(), video(), { from: 130, to: 140 })).done).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(reads.sort()).toEqual([0, 2]);
  });

  it("keeps the original clock, analyzing requested batches first and filling gaps in one decode", async () => {
    const reads: [number, number, boolean][] = [];
    const reader = pictureReader<number[]>({
      name: "samples", window: 10, identity: () => "new",
      group: { windows: 6, previousIdentity: () => "old", slice: (values, start, end) => values.filter(t => t >= start && t < end) },
      async read(_ctx, _media, _file, { start, end, unasked, select }) {
        reads.push([start, end, !!unasked]);
        return Array.from({ length: (end - start) / 10 }, (_, i) => start + i * 10).filter(select ?? (() => true));
      },
    });
    const first = await reader.read(ctx(), video(), { from: 14, to: 46 });
    expect(first.ready.map(w => w.value)).toEqual([[10], [20], [30], [40]]);
    expect(reads[0]).toEqual([0, 60, false]);
    expect(first.all.map(w => w.index)).toEqual([1, 2, 3, 4]);
    const whole = await reader.read(ctx(), video(), {});
    expect(whole.ready.flatMap(w => w.value)).toEqual(Array.from({ length: 15 }, (_, i) => i * 10));
    expect(reads.map(([start, end]) => [start, end])).toEqual([[0, 60], [0, 60], [60, 120], [120, 150]]);
  });

  it("splits matching old readings, including empty batches and the short last window, but ignores stale ones", async () => {
    const path = join(root, "waveforms", "med_1.samples.json");
    mkdirSync(join(root, "waveforms"));
    writeFileSync(path, JSON.stringify({ identity: "old:h1", chunks: { 0: [0, 10, 59], 2: [149] } }));
    media.abort();
    const reader = pictureReader<number[]>({
      name: "samples", window: 10, identity: m => "new:" + m.hash,
      group: { windows: 6, previousIdentity: m => "old:" + m.hash, slice: (values, start, end) => values.filter(t => t >= start && t < end) },
      async read() { return [5]; },
    });
    const kept = await reader.read(ctx(), video(), { from: 0, to: 60 });
    expect(kept.ready.map(w => w.value)).toEqual([[0], [10], [], [], [], [59]]);
    expect(kept.all.slice(6).map(w => [w.index, w.value])).toEqual([[12, []], [13, []], [14, [149]]]);
    const changed = await reader.read(ctx(), video({ hash: "h2" }), { from: 0, to: 10 });
    expect(changed.ready[0]?.value).toEqual([5]);
  });

  it("reads again what was kept under another reading", async () => {
    await counting(1).reader.read(ctx(), video(), {});
    const changed = counting(2);
    await changed.reader.read(ctx(), video(), { to: 10 });
    expect(changed.reads[0]).toBe(0);
  });

  it("reads a recording that stands still again once, since what was kept can begin with the picture after, and no other", async () => {
    for (const [name, frames, again] of [["still.mp4", "select='not(between(t,1.01,2.99))'", [0]], ["steady.mp4", "null", []]] as const) {
      await ffmpeg(["-f", "lavfi", "-i", "color=red:s=64x36:r=30:d=4", "-vf", frames, "-fps_mode", "passthrough", "-c:v", "libx264", "-pix_fmt", "yuv420p", join(root, "media", name)]);
      const recording = video({ id: `med_${name}`, path: name, duration: 4 });
      mkdirSync(join(root, "waveforms"), { recursive: true });
      writeFileSync(join(root, "waveforms", `med_${name}.test-reading.json`), JSON.stringify({ identity: "1:h1", chunks: { 0: "kept" } }));
      const first = counting(), next = counting();
      expect((await first.reader.read(ctx(), recording, {})).ready.map(w => w.value), name).toEqual([again.length ? { start: 0, end: 4 } : "kept"]);
      expect(first.reads, name).toEqual(again);
      await Promise.allSettled(seen.saves);
      expect((await next.reader.read(ctx(), recording, {})).done).toBe(true);
      expect(next.reads, name).toEqual([]);
    }
  });

  it("answers from what the version before kept, and reads that again once, behind what was never read", async () => {
    const path = join(root, "waveforms", "med_1.test-older.json");
    const onDisk = () => JSON.parse(readFileSync(path, "utf8")) as unknown;
    mkdirSync(join(root, "waveforms"));
    writeFileSync(path, JSON.stringify({ identity: "1:h1", chunks: { 0: "older", 1: "older", 3: "older" } }));
    const reads: Array<[number, boolean | undefined]> = [], work: Array<Promise<unknown>> = [];
    const engine = () => pictureReader<string>({ name: "test-older", window: 60, identity: m => `2:${m.hash}`, olderIdentity: m => `1:${m.hash}`,
      async read(_ctx, _media, _file, { index, unasked }) {
        reads.push([index, unasked?.()]);
        if (index === 1) media.abort();
        return "new";
      } });
    const clip = video({ duration: 240 }), first = engine();
    /** What a question about the second window is answered, once the reading it started has stopped. */
    const ask = async (reader: typeof first) => {
      const { done, ready } = await reader.read({ ...ctx(), track: <T>(p: Promise<T>) => { work.push(p); return p; } } as Ctx, clip, { from: 70, to: 80 }, { waitMs: 0 });
      await Promise.all(work);
      return [done, ...ready.map(w => w.value)];
    };
    // A pause holds the second reading, and what was kept goes on answering.
    media.abort();
    expect(await ask(first)).toEqual([true, "older"]);
    expect(reads).toEqual([]);
    media = new AbortController();
    expect(await ask(first)).toEqual([true, "older"]);
    expect(onDisk()).toEqual({ identity: "2:h1", chunks: { 0: "older", 1: "new", 2: "new", 3: "older" }, older: [0, 3] });
    // An engine started later carries on from there.
    media = new AbortController();
    const next = engine();
    expect(await ask(next)).toEqual([true, "new"]);
    expect(onDisk()).toEqual({ identity: "2:h1", chunks: { 0: "new", 1: "new", 2: "new", 3: "new" }, older: [] });
    expect(await ask(next)).toEqual([true, "new"]);
    expect(reads).toEqual([[2, true], [1, true], [0, true], [3, true]]);
    // Another recording under the same name has nothing to answer from.
    media.abort();
    expect(await engine().read(ctx(), { ...clip, hash: "h2" }, { from: 0, to: 10 })).toMatchObject({ done: true, ready: [{ value: "new" }] });
  });

  it("answers with what is ready when it can't wait, and says why reading stopped", async () => {
    const { reader } = counting(1, 1);
    const partial = await reader.read(ctx(), video(), {}, { waitMs: 0 });
    expect(partial.done).toBe(false);
    // Asked again, the window is read again, and the answer waits for it to stop.
    expect(await reader.read(ctx(), video(), { from: 60, to: 120 }, { waitMs: 5000 })).toMatchObject({ done: false, readSeconds: 0, error: "the decoder stopped" });
  });

  it("holds what nobody asked for while the project's media work is paused", async () => {
    media.abort();
    const { reads, reader } = counting();
    expect((await reader.read(ctx(), video(), { to: 30 })).done).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(reads).toEqual([0]);
  });

  it("keeps a backup, a move and a cleanup waiting while somebody waits for windows, never for a reading that goes on by itself", async () => {
    const { ctx } = createApp({ dataDir: join(root, "library"), env: {}, log: () => {} });
    const windows = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
    try {
      const projectId = ctx.repos.projects.insert(createProject("Reading")).id;
      ctx.paths.ensureProject(projectId);
      writeFileSync(join(ctx.paths.media(projectId), "clip.mp4"), "never decoded");
      const reader = pictureReader<string>({ name: "test-held", window: 60, identity: () => "1",
        read: async (_ctx, _media, _file, { index }) => { await windows[index]!.promise; return "read"; } });
      const ask = (from: number, waitMs = 60_000) => reader.read(ctx, video({ projectId }), { from, to: from + 10 }, { waitMs });
      const first = ask(70);
      await vi.waitFor(() => expect(projectBusy(ctx, projectId)).toBe(true));
      windows[1]!.resolve();
      expect((await first).done).toBe(true);
      expect(projectBusy(ctx, projectId)).toBe(false);
      // Removing the project for good still waits for the rest, which has the recording open.
      expect(ctx.projectWorkPending(projectId)).toBe(true);
      // A window being read unasked holds the project once somebody waits for it.
      const next = ask(0);
      await vi.waitFor(() => expect(projectBusy(ctx, projectId)).toBe(true));
      windows[0]!.resolve();
      expect((await next).done).toBe(true);
      expect(projectBusy(ctx, projectId)).toBe(false);
      // One that isn't read in time is read all the same. While memory is low that can take for as long as it stays low.
      expect((await ask(130, 20)).done).toBe(false);
      expect(projectBusy(ctx, projectId)).toBe(false);
      expect(ctx.projectWorkPending(projectId)).toBe(true);
      windows[2]!.resolve();
      await vi.waitFor(() => expect(ctx.projectWorkPending(projectId)).toBe(false));
    } finally {
      for (const { resolve } of windows) resolve();
      await ctx.close();
    }
  });

  it("tells a reading which windows nobody asked for", async () => {
    const seen: Array<[number, boolean | undefined]> = [];
    const reader = pictureReader<number>({ name: "test-asked", window: 60, identity: m => String(m.hash),
      async read(_ctx, _media, _file, { index, unasked }) { seen.push([index, unasked?.()]); return index; } });
    await reader.read(ctx(), video(), { from: 70, to: 100 });
    await expect.poll(() => seen, { timeout: 10_000 }).toEqual([[1, undefined], [0, true], [2, true]]);
  });

  /** Each step waits for a file to reach the drive, which can take a while when the computer is busy. */
  const soon = (check: () => void) => vi.waitFor(check, { timeout: 20_000 });

  /** A reading whose windows finish when the test says, with how many of each kind were read at once. */
  function gated(windows: number, fail?: number) {
    const open = new Map<number, () => void>(), started: number[] = [], most = { asked: 0, unasked: 0 };
    const running = { asked: new Set<number>(), unasked: new Set<number>() };
    const reader = pictureReader<string>({ name: "test-gated", window: 60, identity: m => String(m.hash),
      async read(_ctx, _media, _file, { index, unasked }, signal) {
        const kind = unasked ? "unasked" : "asked";
        started.push(index);
        running[kind].add(index);
        most[kind] = Math.max(most[kind], running[kind].size);
        await new Promise<void>((resolve, reject) => { open.set(index, resolve); signal.addEventListener("abort", () => reject(signal.reason)); });
        running[kind].delete(index);
        if (index === fail) throw new Error("the decoder stopped");
        return `window ${index}`;
      } });
    const finish = async (index: number) => { await soon(() => expect(open.has(index)).toBe(true)); open.get(index)!(); };
    return { reader, started, most, finish, clip: video({ duration: windows * 60 }) };
  }
  const keptWindows = (name = "test-gated") => Object.keys(JSON.parse(readFileSync(join(root, "waveforms", `med_1.${name}.json`), "utf8")).chunks).map(Number);

  it("reads windows asked for several at once, as many as the picture lane has slots, and the rest one at a time", async () => {
    const { reader, started, most, finish, clip } = gated(9);
    const slots = pictureLane(ctx()).slots;
    const asked = reader.read(ctx(), clip, { from: 60, to: 420 });
    await soon(() => expect(started).toEqual([1, 2, 3, 4, 5, 6].slice(0, slots)));
    for (const index of [2, 1, 4, 3]) await finish(index);
    await soon(() => expect(keptWindows()).toEqual([1, 2, 3, 4]));
    // Whichever is done first, each is kept. The save of window 6 is slow: one of window 5 begun beside it would land first, and be lost under it.
    let land!: () => void;
    seen.hold = new Promise(resolve => { land = resolve; });
    await finish(6);
    await vi.waitFor(() => expect(seen.hold).toBeUndefined());
    const begun = seen.saves.length;
    await finish(5);
    await new Promise(resolve => setTimeout(resolve, 20));
    await Promise.all(seen.saves.slice(begun));
    land();
    expect((await asked).ready.map(w => w.value)).toEqual([1, 2, 3, 4, 5, 6].map(i => `window ${i}`));
    await soon(() => expect(keptWindows()).toEqual([1, 2, 3, 4, 5, 6]));
    for (const index of [0, 7, 8]) await finish(index);
    await soon(() => expect(keptWindows()).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]));
    expect(started).toEqual([1, 2, 3, 4, 5, 6, 0, 7, 8]);
    expect(most).toEqual({ asked: slots, unasked: 1 });
  });

  it("starts what is asked for next without waiting for the window being read unasked", async () => {
    const { reader, started, finish, clip } = gated(4);
    const first = reader.read(ctx(), clip, { from: 0, to: 60 });
    await finish(0);
    await first;
    await soon(() => expect(started).toEqual([0, 1]));
    const next = reader.read(ctx(), clip, { from: 180, to: 240 });
    await finish(3);
    expect((await next).ready.map(w => w.value)).toEqual(["window 3"]);
    expect(started).toEqual([0, 1, 3]);
    for (const index of [1, 2]) await finish(index);
    await soon(() => expect(keptWindows()).toEqual([0, 1, 2, 3]));
  });

  it.each([
    ["goes on with what was asked for", 2],
    ["reads that window again first when it has been asked for since", 1],
  ])("when a pause stops the window being read unasked, %s", async (_, from) => {
    const slots = pictureLane(ctx()).slots, windows = slots + 3, { reader, started, finish, clip } = gated(windows);
    const first = reader.read(ctx(), clip, { to: 60 });
    await finish(0);
    await first;
    await soon(() => expect(started).toEqual([0, 1]));
    // More than there are slots for. Window 1 is one of them once it is asked for.
    const asked = reader.read(ctx(), clip, { from: from * 60 });
    const atOnce = [0, ...Array.from({ length: slots + (from === 1 ? 0 : 1) }, (_, i) => i + 1)];
    await soon(() => expect(started).toEqual(atOnce));
    media.abort();
    // None of those being read has finished.
    if (from === 1) await soon(() => expect(started).toEqual([...atOnce, 1]));
    for (let index = from; index < windows; index++) await finish(index);
    expect((await asked).done).toBe(true);
    expect(started.filter(index => index === 1)).toHaveLength(from === 1 ? 2 : 1);
  });

  it("reads ahead of any request only what it is told to, one window at a time", async () => {
    const { reader, started, most, finish, clip } = gated(5);
    // It waits for all of it, however long a request would.
    const ahead = reader.read(ctx(), clip, { from: 60, to: 240 }, { ahead: true, waitMs: 1 });
    for (const index of [1, 2, 3]) await finish(index);
    expect((await ahead).ready.map(w => w.value)).toEqual([1, 2, 3].map(i => `window ${i}`));
    await soon(() => expect(keptWindows()).toEqual([1, 2, 3]));
    // Asked for afterwards, they are there, and the rest is read as ever.
    expect((await reader.read(ctx(), clip, { from: 60, to: 240 })).done).toBe(true);
    for (const index of [0, 4]) await finish(index);
    await soon(() => expect(keptWindows()).toEqual([0, 1, 2, 3, 4]));
    expect(started).toEqual([1, 2, 3, 0, 4]);
    expect(most).toEqual({ asked: 0, unasked: 1 });
  });

  it("puts what a request asks for before what is read ahead, and reads no window twice", async () => {
    const { reader, started, finish, clip } = gated(4);
    const ahead = reader.read(ctx(), clip, {}, { ahead: true });
    await soon(() => expect(started).toEqual([0]));
    const asked = reader.read(ctx(), clip, { from: 120, to: 240 });
    await soon(() => expect(started).toEqual([0, 2, 3]));
    for (const index of [2, 3]) await finish(index);
    expect((await asked).ready.map(w => w.value)).toEqual(["window 2", "window 3"]);
    for (const index of [0, 1]) await finish(index);
    expect((await ahead).done).toBe(true);
    expect(started).toEqual([0, 2, 3, 1]);
  });

  it("reads as many windows asked for at once beside one being read ahead as without it", async () => {
    const slots = pictureLane(ctx()).slots, { reader, started, most, finish, clip } = gated(slots + 2);
    const ahead = reader.read(ctx(), clip, { to: 60 }, { ahead: true });
    await soon(() => expect(started).toEqual([0]));
    const asked = reader.read(ctx(), clip, { from: 60 });
    await soon(() => expect(started).toHaveLength(slots + 1));
    for (let index = 1; index < slots + 2; index++) await finish(index);
    expect((await asked).done).toBe(true);
    await finish(0);
    await ahead;
    expect(most).toEqual({ asked: slots, unasked: 1 });
  });

  it("moves a window waiting for its turn up as soon as a request asks for it", async () => {
    const lane = pictureLane(ctx()), started: string[] = [];
    let unasked: (() => boolean) | undefined, release!: () => void;
    const reader = pictureReader<string>({ name: "test-promoted", window: 60, identity: m => String(m.hash),
      read: (_ctx, _media, _file, window) => {
        unasked ??= window.unasked;
        return lane.run(async () => { started.push(`window ${window.index}`); return `window ${window.index}`; }, { priority: () => window.unasked?.() ? "background" : false });
      } });
    const held = new Promise<void>(resolve => { release = resolve; });
    const taken = Array.from({ length: lane.slots }, () => lane.run(() => held));
    const ahead = reader.read(ctx(), video(), { to: 60 }, { ahead: true });
    await soon(() => expect(lane.queued).toBe(1));
    const asked = reader.read(ctx(), video(), { to: 60 });
    await soon(() => expect(unasked?.()).toBe(false));
    const frame = lane.run(async () => { started.push("frame"); });
    release();
    await Promise.all([...taken, ahead, asked, frame]);
    expect(started.slice(0, 2)).toEqual(["window 0", "frame"]);
  });

  it("stops reading ahead when the project's media work is paused", async () => {
    const { reader, started, clip } = gated(3);
    const ahead = reader.read(ctx(), clip, {}, { ahead: true });
    await soon(() => expect(started).toEqual([0]));
    media.abort();
    expect(await ahead).toMatchObject({ done: false, readSeconds: 0 });
    expect(started).toEqual([0]);
  });

  it("answers one told to stop reading ahead once the window under way has ended, and starts no other", async () => {
    const stop = new AbortController(), ended: number[] = [], started: number[] = [];
    const reader = pictureReader<string>({ name: "test-stopped", window: 60, identity: m => String(m.hash),
      async read(_ctx, _media, _file, { index }, signal) {
        started.push(index);
        // A decoder takes a moment to close the file.
        await new Promise<void>(resolve => signal.addEventListener("abort", () => setTimeout(resolve, 20)));
        ended.push(index);
        throw signal.reason;
      } });
    const ahead = reader.read(ctx(), video(), {}, { ahead: true, signal: stop.signal });
    await soon(() => expect(started).toEqual([0]));
    stop.abort();
    expect(await ahead).toMatchObject({ done: false, readSeconds: 0 });
    expect(ended).toEqual([0]);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(started).toEqual([0]);
  });

  it("begins nothing when it is told to stop while it looks up the recording", async () => {
    const { reader, started, clip } = gated(3), stop = new AbortController();
    const ahead = reader.read(ctx(), clip, {}, { ahead: true, signal: stop.signal });
    stop.abort();
    expect(await ahead).toMatchObject({ done: false, readSeconds: 0 });
    expect(started).toEqual([]);
  });

  it("goes on with what a request asked for when reading ahead is told to stop", async () => {
    const { reader, started, finish, clip } = gated(4), stop = new AbortController();
    const ahead = reader.read(ctx(), clip, {}, { ahead: true, signal: stop.signal });
    await soon(() => expect(started).toEqual([0]));
    const asked = [reader.read(ctx(), clip, { to: 60 }), reader.read(ctx(), clip, { from: 120, to: 180 })];
    await soon(() => expect(started).toEqual([0, 2]));
    stop.abort();
    expect((await ahead).done).toBe(false);
    for (const index of [0, 2]) await finish(index);
    expect((await Promise.all(asked)).map(answer => answer.done)).toEqual([true, true]);
    await soon(() => expect(keptWindows()).toEqual([0, 2]));
    expect(started).toEqual([0, 2]);
  });

  it("lets the editor go ahead of a window nobody asked for, until a request does", async () => {
    const background = new Map<number, (() => boolean) | undefined>(), open = new Map<number, () => void>();
    const reader = pictureReader<string>({ name: "test-yields", window: 60, identity: m => String(m.hash),
      async read(_ctx, _media, _file, { index }) {
        background.set(index, editorFirst.current());
        await new Promise<void>(resolve => open.set(index, resolve));
        return `window ${index}`;
      } });
    const clip = video();
    // Started by background work, as an import's reading ahead is. What a request asks for is not that work.
    const ahead = editorFirst.run(() => true, () => reader.read(ctx(), clip, { to: 60 }, { ahead: true }));
    await soon(() => expect(open.has(0)).toBe(true));
    expect(background.get(0)?.()).toBe(true);
    const asked = reader.read(ctx(), clip, { to: 120 });
    await soon(() => expect(open.has(1)).toBe(true));
    expect(background.get(0)?.()).toBe(false);
    expect(background.get(1)).toBeUndefined();
    for (const index of [0, 1]) open.get(index)!();
    expect((await asked).done).toBe(true);
    await ahead;
    await soon(() => expect(open.has(2)).toBe(true));
    expect(background.get(2)?.()).toBe(true);
    open.get(2)!();
    await soon(() => expect(keptWindows("test-yields")).toEqual([0, 1, 2]));
  });

  it("keeps what was read beside a window that failed, reads nothing more, and says why", async () => {
    const { reader, started, finish, clip } = gated(9, 1);
    const asked = reader.read(ctx(), clip, {});
    await finish(1);
    await finish(0);
    const slots = pictureLane(ctx()).slots;
    for (let index = 2; index < slots; index++) await finish(index);
    expect(await asked).toMatchObject({ done: false, error: "the decoder stopped" });
    expect(started).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8].slice(0, slots));
    expect(keptWindows()).toEqual(started.filter(i => i !== 1));
  });

  it("forgets what a request asked for once its reading has failed, so reading that ahead later is nobody's request", async () => {
    const read: string[] = [];
    const reader = pictureReader<string>({ name: "test-reading", window: 60, identity: () => "v1", async read(_ctx, _media, _file, { index, unasked }) {
      read.push(`${index} ${unasked?.() ? "unasked" : "asked"}`);
      if (read.length === 1) throw new Error("the decoder stopped");
      return "read";
    } });
    expect((await reader.read(ctx(), video(), { from: 0, to: 60 })).error).toBe("the decoder stopped");
    expect((await reader.read(ctx(), video(), { from: 0, to: 60 }, { ahead: true })).done).toBe(true);
    expect(read).toEqual(["0 asked", "0 unasked"]);
  });

  it("refuses what has no picture to read, or no file", async () => {
    const { reader } = counting();
    await expect(reader.read(ctx(), video({ kind: "audio" } as Partial<VideoMedia>), {})).rejects.toThrow("Only a video has a picture to read.");
    await expect(reader.read(ctx(), video({ duration: 0 }), {})).rejects.toThrow("still being prepared");
    await expect(reader.read(ctx(), video({ path: "gone.mp4" }), {})).rejects.toThrow("file is missing");
    await expect(reader.read(ctx(), video(), { from: 200 })).rejects.toThrow("Choose a range inside the recording's 150.00 s.");
  });
});

describe("reading faces across detector batches", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  // Only stand in for inference. A white frame stands for a sighting, so the decoder,
  // sample clock, saved windows and tracker all work from the pictures in the file.
  async function recording(filter: string) {
    media.abort(); // Keep unrequested batches unread until the test asks for them.
    await ffmpeg(["-f", "lavfi", "-i", "color=black:s=64x36:r=4:d=13", "-vf", filter,
      "-fps_mode", "vfr", "-c:v", "libx264", "-y", join(root, "media", "clip.mp4")]);
    vi.spyOn(LocalWhisperModel.prototype, "get").mockResolvedValue("model");
    const worker = vi.spyOn(audioWorker, "request").mockImplementation(async message => {
      if (message.kind !== "faces") throw new Error("Expected face detection");
      const rgb = readFileSync(message.frames), size = message.width * message.height * 3;
      const face = { box: [0.2, 0.2, 0.4, 0.6], score: 0.9, yaw: 0, eyes: [0.3, 0.3] };
      return Array.from({ length: rgb.length / size }, (_, i) => rgb[i * size]! > 128 ? [face] : []);
    });
    return { clip: video({ duration: 13 }), worker };
  }

  it("keeps a short sync query on the same clock as a full read when its batch starts in a picture gap", async () => {
    // A separate seek to 10 s would hand over the white picture at 12 s as frame zero.
    const { clip, worker } = await recording("drawbox=c=white:t=fill:enable='eq(t,12)',select='lt(t,10)+gte(t,12)'");
    const short = await faceSamples(ctx(), clip, { from: 10, to: 13 });
    expect(short.done).toBe(true);
    expect(short.samples.filter(s => s.faces.length).map(s => s.at)).toEqual([12]);
    expect(worker).toHaveBeenCalledTimes(1);
    const whole = await faceSamples(ctx(), { ...clip, id: "other" }, { from: 0, to: 13 });
    expect(whole.done).toBe(true);
    expect(whole.samples.filter(s => s.at >= 10)).toEqual(short.samples);
  });

  it("waits for the neighboring batch to confirm a face even when the requested samples are cached", async () => {
    // The earlier pair would give a plausible but incomplete track on its own.
    const { clip, worker } = await recording("drawbox=c=white:t=fill:enable='eq(t,4)+eq(t,4.5)+eq(t,9.5)+eq(t,10)'");
    const range = { from: 4, to: 10 };
    const short = await faceSamples(ctx(), clip, range);
    expect(short.samples.filter(s => s.faces.length).map(s => s.at)).toEqual([4, 4.5, 9.5]);
    worker.mockRejectedValueOnce(new Error("neighbor unavailable"));
    expect(await faces(ctx(), clip, range)).toMatchObject({
      done: false, readSeconds: 0, tracks: [], spans: [], error: "neighbor unavailable",
    });
    const result = await faces(ctx(), clip, range);
    expect(result).toMatchObject({ done: true, readSeconds: 6, spans: [{ start: 4, end: 4.75 }, { start: 9.5, end: 10.25 }] });
    expect(result.tracks).toHaveLength(1);
    expect(worker).toHaveBeenCalledTimes(3);
  });
});

describe("a recording read ahead beside requests", () => {
  afterEach(() => { host.cores = undefined; vi.restoreAllMocks(); });
  const readers = [["faces", faceSamples], ["on-screen text", screenText]] as const;

  /** A made-up recording, read from its picture by a helper that answers once the test says. */
  async function helper(seconds: number) {
    await ffmpeg(["-f", "lavfi", "-i", `testsrc2=size=64x36:rate=4:duration=${seconds}`, "-c:v", "libx264", "-y", join(root, "media", "clip.mp4")]);
    vi.spyOn(LocalWhisperModel.prototype, "get").mockResolvedValue("model");
    const sent: Array<{ message: AudioRequest; unasked?: () => boolean; answer(): void }> = [];
    let answering = false;
    vi.spyOn(audioWorker, "request").mockImplementation((message, options) => new Promise(resolve => {
      const job = { message, unasked: options?.unasked, answer: () => resolve([] as never) };
      sent.push(job);
      if (answering) job.answer();
    }));
    const turns = vi.spyOn(pictureLane(ctx()), "run");
    return {
      clip: video({ duration: seconds, width: 64, height: 36 }), sent,
      /** Where each decode stands in the picture lane now, and whether each job of the helper lets the others go first. */
      ranks: () => turns.mock.calls.map(([, options]) => (options!.priority as () => LanePriority)()),
      behind: () => sent.map(job => job.unasked?.() ?? false),
      answer: () => { answering = true; for (const job of sent) job.answer(); },
    };
  }
  const soon = (check: () => void) => vi.waitFor(check, { timeout: 20_000 });

  it.each(readers)("puts %s behind every request, in the picture lane and in the helper, until one asks for it", async (_, read) => {
    const { clip, sent, ranks, behind, answer } = await helper(20);
    const ahead = read(ctx(), clip, { from: 0, to: 20 }, { ahead: true });
    await soon(() => expect(sent).toHaveLength(2));
    expect(ranks()).toEqual(["background"]);
    expect(behind()).toEqual([true, true]);
    const asked = read(ctx(), clip, { from: 0, to: 20 });
    await soon(() => expect(behind()).toEqual([false, false]));
    expect(ranks()).toEqual([false]);
    answer();
    expect(await Promise.all([ahead, asked])).toEqual([expect.objectContaining({ done: true }), expect.objectContaining({ done: true })]);
  });

  it("lets a batch of on-screen text be read by as many readers as suit the moment it is sent, not the one it joined the line", async () => {
    const { clip, sent, answer } = await helper(20);
    host.cores = 28;
    vi.spyOn(machine, "availableMemory").mockReturnValue(60 * 1024 ** 3);
    const editor = vi.spyOn(editorFirst, "editorActive").mockReturnValue(false);
    const reading = screenText(ctx(), clip, { from: 0, to: 20 });
    await soon(() => expect(sent).toHaveLength(2));
    const readers = () => sent.map(({ message }) => (message as { readers?: number }).readers);
    // On Windows the graphics card reads them, one batch at a time.
    const most = process.platform === "win32" ? 1 : 4;
    expect(readers()).toEqual([most, most]);
    editor.mockReturnValue(true);
    expect(readers()).toEqual([1, 1]);
    answer();
    await reading;
  });

  it.each(readers)("sends the %s a request asks for on at once, whatever is still to be read ahead", async (_, read) => {
    const { clip, sent, behind, answer } = await helper(70);
    const ahead = read(ctx(), clip, { from: 0, to: 60 }, { ahead: true });
    await soon(() => expect(sent).toHaveLength(6));
    const asked = read(ctx(), clip, { from: 60, to: 70 });
    await soon(() => expect(behind()).toEqual([...Array(6).fill(true), false]));
    sent.at(-1)!.answer();
    expect((await asked).done).toBe(true);
    answer();
    expect((await ahead).done).toBe(true);
  });
});

describe("decoding frames for a reading", () => {
  it("interrupts a background scan mid-batch without handing over the same frames twice", async () => {
    const clip = join(root, "media", "bars.mp4");
    await ffmpeg(["-f", "lavfi", "-i", "testsrc2=size=160x90:rate=8:duration=2", "-threads", "1", "-c:v", "libx264", "-y", clip]);
    const context = ctx(), lane = pictureLane(context);
    const healthy = { concurrency: 3, burst: 1, lowMemory: false };
    const low = { concurrency: 1, burst: 0, lowMemory: true, criticalMemory: true };
    const limits = vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue(healthy);
    const seen: number[] = [];
    const read = withFrames(context, video({ path: "bars.mp4" }), clip, "test-frames",
      { start: 0, end: 2, fps: 4, width: 160, height: 90, signal: live.signal, batch: 3, unasked: () => true },
      at => {
        seen.push(at);
        if (seen.length === 5) {
          limits.mockReturnValue(low);
          lane.memoryChanged(low);
        }
        return true;
      }, async (_, times) => times);
    try {
      await vi.waitFor(() => expect(lane.queued).toBe(1), { timeout: 20_000 });
      expect(seen).toHaveLength(5);
    } finally {
      limits.mockReturnValue(healthy);
      lane.memoryChanged(healthy);
      limits.mockRestore();
    }
    expect((await read).flat()).toEqual([0, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75]);
    expect(seen).toHaveLength(8);
    expect(readdirSync(join(root, "tmp"))).toEqual([]);
  });

  it("decodes a range in one pass and hands its frames over a batch at a time, with their seconds, then removes them", async () => {
    const clip = join(root, "media", "bars.mp4");
    await ffmpeg(["-f", "lavfi", "-i", "testsrc=size=320x180:rate=25:duration=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "250", "-y", clip]);
    const handed: Array<{ times: number[]; bytes: number }> = [];
    const results = await withFrames(ctx(), video({ path: "bars.mp4" }), clip, "test-frames",
      { start: 0.5, end: 3, fps: 4, width: 160, height: 90, signal: live.signal, batch: 4 },
      at => at !== 1.5, async (path, times) => {
        handed.push({ times, bytes: statSync(path).size });
        return times.length;
      });
    expect(handed.map(h => h.times)).toEqual([[0.5, 0.75, 1, 1.25], [1.75, 2, 2.25, 2.5], [2.75]]);
    expect(handed.map(h => h.bytes)).toEqual([4, 4, 1].map(n => n * 160 * 90 * 3));
    expect(results).toEqual([4, 4, 1]);
    expect(existsSync(join(root, "tmp")) ? readdirSync(join(root, "tmp")) : []).toEqual([]);
  });
});

describe("decoding several windows of a reading at once", () => {
  /** Frames numbered by their grey, four a second. */
  async function numbered(seconds: number, filter = "null") {
    const clip = join(root, "media", "numbered.mp4");
    await ffmpeg(["-f", "lavfi", "-i", `color=black:s=64x36:r=4:d=${seconds}`, "-vf", `geq=lum='16+N*4':cb=128:cr=128,${filter}`, "-fps_mode", "vfr", "-c:v", "libx264", "-g", "8", "-y", clip]);
    return clip;
  }
  const size = { fps: 4, width: 64, height: 36 };

  it("hands a window's frames on only once the windows before it have been read", async () => {
    const clip = await numbered(3), handed: string[] = [];
    let done!: () => void;
    const earlier = new Promise<void>(resolve => { done = resolve; });
    let decoded = false;
    const later = withFrames(ctx(), video(), clip, "test-later", { start: 1, end: 3, ...size, signal: live.signal, batch: 4,
      turn: { behind: () => false, decoded: () => { decoded = true; }, earlier } }, () => true, async (_, times) => { handed.push(`later ${times[0]}`); return times; });
    await vi.waitFor(() => expect(decoded).toBe(true), 10_000);
    expect(handed).toEqual([]);
    handed.push("the first is read");
    done();
    expect(await later).toEqual([[1, 1.25, 1.5, 1.75], [2, 2.25, 2.5, 2.75]]);
    expect(handed).toEqual(["the first is read", "later 1", "later 2"]);
  });

  it("stops decoding after the last frame wanted, with the same frames as a whole decode, across a gap in the picture too", async () => {
    // No picture from 5 s to 9 s: the frame before the gap stands for each moment in it.
    for (const filter of ["null", "select='lt(t,5)+gte(t,9)'"]) {
      const clip = await numbered(40, filter);
      const read = async (until?: number) => {
        const frames: Array<[number, number]> = [];
        await withFrames(ctx(), video(), clip, "test-until", { start: 0, end: 40, ...size, signal: live.signal, until }, (at, rgb) => { frames.push([at, rgb[0]!]); return false; }, async () => {});
        return { frames, stopped: seen.decodes.at(-1)!.aborted };
      };
      const whole = await read();
      expect(whole.frames).toHaveLength(160);
      expect(whole.stopped).toBe(false);
      expect(await read(7)).toEqual({ frames: whole.frames.filter(([at]) => at < 7), stopped: true });
      expect(await read(40)).toEqual(whole);
    }
  });
});

describe("reading small frames from a recording's preview copy", () => {
  /** A red original and its preview copy, which is blue so a frame says which file it came from. */
  async function redWithBlueCopy(copy: "blue" | "broken" | "short" = "blue") {
    const clip = join(root, "media", "red.mp4");
    const encode = (color: string, out: string, seconds = 2) =>
      ffmpeg(["-f", "lavfi", "-i", `color=c=${color}:size=320x180:rate=25:duration=${seconds}`, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", out]);
    await encode("red", clip);
    // No steady picture clock is recorded for it, as for a screen recorder's file: the copy is found all the same.
    const asset = video({ path: "red.mp4", duration: 2, fps: 25, width: 320, height: 180, hasAlpha: false });
    const { local } = await previewIdentity(join(root, "media"), asset);
    const file = fullProxyVariants(join(root, "proxies"), [local], asset.height)[0]!.file;
    mkdirSync(join(root, "proxies"));
    if (copy === "broken") writeFileSync(file, "not a video");
    else await encode("blue", file, copy === "short" ? 1 : 2);
    return { clip, asset };
  }
  const firstPixel = async (asset: VideoMedia, clip: string, frames: { height: number; fromCopy?: boolean }) => {
    let pixel: number[] = [];
    await withFrames(ctx(), asset, clip, "test-copy", { start: 0, end: 1, fps: 1, width: frames.height * 16 / 9, signal: live.signal, ...frames },
      (_at, rgb) => { if (!pixel.length) pixel = [...rgb.subarray(0, 3)]; return false; }, async () => undefined);
    return pixel[0]! > pixel[2]! ? "original" : "copy";
  };

  it("reads frames no taller than the copy from it, and anything else from the original", async () => {
    const { clip, asset } = await redWithBlueCopy();
    expect(await firstPixel(asset, clip, { height: 90, fromCopy: true })).toBe("copy");
    // A reading that didn't ask for the copy, and one whose frames are taller than it, see the original.
    expect(await firstPixel(asset, clip, { height: 90 })).toBe("original");
    expect(await firstPixel(asset, clip, { height: 360, fromCopy: true })).toBe("original");
  });

  it("reads the original when the copy isn't a whole copy of it", async () => {
    // A file that isn't a video, and a copy half as long as the recording.
    const broken = await redWithBlueCopy("broken");
    expect(await firstPixel(broken.asset, broken.clip, { height: 90, fromCopy: true })).toBe("original");
    rmSync(join(root, "proxies"), { recursive: true });
    const { clip, asset } = await redWithBlueCopy("short");
    expect(await firstPixel(asset, clip, { height: 90, fromCopy: true })).toBe("original");
  });
});

describe("what a reader keeps in memory", () => {
  it("keeps the 32 recordings asked about last, and reads one let go back from what it saved", async () => {
    const { reads, reader } = counting();
    for (let i = 0; i < 40; i++) await reader.read(ctx(), video({ id: `med_${i}`, duration: 30 }), {});
    expect(reader.kept()).toBe(32);
    expect(reads).toHaveLength(40);
    // The first was let go, and comes back from disk without reading its picture again.
    expect((await reader.read(ctx(), video({ id: "med_0", duration: 30 }), {})).done).toBe(true);
    expect(reads).toHaveLength(40);
    expect(reader.kept()).toBe(32);
  });

  it("lets go of the least recently used entry first, and never one in use", () => {
    const map = new Map<string, { busy: boolean }>();
    for (const key of ["a", "b", "c"]) rememberLast(map, key, { busy: key === "a" }, 3, v => v.busy);
    rememberLast(map, "b", map.get("b")!, 3);
    rememberLast(map, "d", { busy: false }, 3, v => v.busy);
    // "a" is in use, so "c", now the least recently used of the rest, goes.
    expect([...map.keys()]).toEqual(["a", "b", "d"]);
  });
});

describe("naming what a kept reading depends on", () => {
  it("hashes the reading's version, the recording and its settings as each reading always has, so kept readings stay valid", () => {
    const media = { hash: "abc", path: "a.mp4", duration: 12.5 } as VideoMedia;
    const hashed = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
    expect(readingIdentity(2, media, 4, 384, [1, 2])).toBe(hashed([2, "abc", 12.5, 4, 384, [1, 2]]));
    expect(readingIdentity(1, { ...media, hash: undefined }, 1.5)).toBe(hashed([1, "a.mp4", 12.5, 1.5]));
    const hlg = readingIdentity(1, { ...media, color: { hdr: "hlg" } });
    expect(hlg).not.toBe(readingIdentity(1, media));
    expect(hlg).not.toBe(readingIdentity(1, { ...media, color: { hdr: "hlg", sdrLook: "samsung" } }));
    expect(readingIdentity(1, { ...media, color: { hdr: "pq" } })).toBe(readingIdentity(1, media));
    // Windows of a file without an index began with its next key picture, so those are read again.
    for (const path of ["a.ts", "00012.MTS", "tape.mpg"]) expect(readingIdentity(1, { ...media, path })).not.toBe(readingIdentity(1, media));
    for (const path of ["a.mkv", "a.mov"]) expect(readingIdentity(1, { ...media, path })).toBe(readingIdentity(1, media));
  });
});
