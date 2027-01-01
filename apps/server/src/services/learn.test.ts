import fs, { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StyleGuideColorLook, TaskLearnDraft, UpdateLearnSessionRequest, withOtherWording, type LearnSession, type LearnVideo, type StyleGuideTransition, type User } from "@scarlet/shared";
import { resolveFfmpeg, resolveFfprobe, runCapture } from "@scarlet/render";
import { createApp, type ScarletApp } from "../app.js";
import * as ffmpeg from "../render/ffmpeg.js";
import { editorFirst } from "./editorFirst.js";
import {
  addLearnVideoFromStream,
  addLearnVideoFromUrl,
  applyLearnTaskDraft,
  createLearnSession,
  deleteLearnVideo,
  extractLearnVideoClip,
  extractLearnVideoFrame,
  learnGraphicThumbnail,
  learnPreviewImagePath,
  learnVideoKeyFramePath,
  renderLearnPreview,
  saveLearnSessionToLibrary,
  updateLearnSession,
  waitForLearnPrep,
} from "./learn.js";
import { pictureLane } from "./pictureWork.js";
import { updateSkill } from "./skills.js";
import { createStyleGuide, saveStyleGuideAsset, updateStyleGuide } from "./styleGuides.js";

// Drawing a page needs a real headless Chrome: stand in for it, with a picture that says which page it drew.
const still = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock("@scarlet/render", async importOriginal => ({
  ...await importOriginal<typeof import("@scarlet/render")>(),
  renderGraphicStill: (...args: unknown[]) => still.fn(...args),
}));

const editor = { id: "usr_1", name: "Editor" } as User;

let directory: string;
let workspace: ScarletApp;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-learn-service-"));
  const chrome = join(directory, "chrome");
  writeFileSync(chrome, "");
  workspace = createApp({ dataDir: join(directory, "data"), skillsSeedDir: join(directory, "empty-seed"), env: { SCARLET_CHROME: chrome, YT_DLP_PATH: join(directory, "yt-dlp") }, log: () => {} });
  still.fn.mockReset();
});

afterEach(async () => {
  if (!workspace.ctx.shutdown.aborted) await workspace.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

const ctx = () => workspace.ctx;
const session = (id: string) => ctx().repos.learnSessions.get(id)!;
const style = (s: LearnSession) => ctx().repos.styleGuides.get(s.styleGuideId!)!;
const skill = (s: LearnSession) => ctx().repos.skills.get(s.skillId!)!;
const transition = (id: string, over: Partial<StyleGuideTransition> = {}) =>
  ({ id, name: id, type: "dissolve", duration: 0.3, direction: "left", usageRule: "", isDefault: false, ...over }) as StyleGuideTransition;
const video = (id: string, over: Partial<LearnVideo> = {}): LearnVideo =>
  ({ id, name: `${id}.mp4`, source: "upload", status: "ready", keyFrames: [], createdAt: "2026-12-05T10:00:00.000Z", ...over });

describe("Learn reference frames", () => {
  beforeEach(() => {
    const measurements = vi.spyOn(ffmpeg, "run").mockResolvedValue(Buffer.alloc(0));
    return () => measurements.mockRestore();
  });

  async function prepare(decode: (time: number, signal: AbortSignal) => Promise<Buffer>) {
    const study = createLearnSession(ctx(), editor);
    ctx().render = {
      ...ctx().render,
      probeMedia: async () => ({ kind: "video", duration: 40, hasAudio: false }),
      extractFrame: async (_file, time, opts) => opts.width === 640 ? Buffer.from("poster") : decode(time, opts.signal!),
    };
    await addLearnVideoFromStream(ctx(), study.id, "reference.mp4", Buffer.from("sample"));
    return study.id;
  }

  it("hears a video while its pictures are read, and is ready only once both are done", async () => {
    const study = createLearnSession(ctx(), editor);
    ctx().render = {
      ...ctx().render,
      probeMedia: async () => ({ kind: "video", duration: 40, hasAudio: true }),
      extractFrame: async () => Buffer.from("frame"),
    };
    const heard = Promise.withResolvers<void>(), loudness = Promise.withResolvers<void>(), speech = Promise.withResolvers<void>();
    vi.mocked(ffmpeg.run).mockImplementation(async (_bin, args, opts) => {
      if (args.includes("ebur128=peak=true")) {
        for (const line of ["Summary:", "I: -16.2 LUFS", "LRA: 5.0 LU", "Peak: -1.5 dBFS"]) opts?.onStderrLine?.(line);
        loudness.resolve();
      } else if (args.includes("0:s:0")) {
        heard.resolve();
        await speech.promise;
        return Buffer.from("1\n00:00:01,000 --> 00:00:03,000\nHello there\n\n2\n00:00:05,000 --> 00:00:08,000\nAnd again\n");
      } else if (args.some(arg => arg.includes("showinfo"))) {
        // Finding the cuts ends only once the sound is being read too.
        await Promise.all([heard.promise, loudness.promise]);
        opts?.onStderrLine?.("n: 0 pts: 1 pts_time:12.5");
      }
      return Buffer.alloc(0);
    });
    await addLearnVideoFromStream(ctx(), study.id, "reference.mp4", Buffer.from("sample"));
    await heard.promise;
    expect(session(study.id).videos[0]!.status).toBe("preparing");
    speech.resolve();
    await waitForLearnPrep(ctx(), study.id);
    expect(session(study.id).videos[0]).toMatchObject({ status: "ready", measurements: {
      sceneCount: 1, integratedLufs: -16.2, loudnessRangeLu: 5, truePeakDbfs: -1.5,
      speechGaps: { source: "captions", windows: [{ start: 3, end: 5 }] },
    } });
  });

  it("publishes just the chosen still once, independent of the source video, and refuses other frames", async () => {
    const id = await prepare(async time => Buffer.from(String(time)));
    await waitForLearnPrep(ctx(), id);
    const video = session(id).videos[0]!;
    const frame = video.keyFrames[0]!;
    const draft = (assetId: string) => ({ style: { colorLook: StyleGuideColorLook.parse({
      name: "Studio", references: [{ assetId, label: "Daylight" }], grade: { saturation: 0.9 },
    }) } });
    expect(() => applyLearnTaskDraft(ctx(), id, draft("lf_other"))).toThrow(/key frame/);
    expect(() => applyLearnTaskDraft(ctx(), id, draft(frame.id), ["lv_other"])).toThrow(/key frame/);
    applyLearnTaskDraft(ctx(), id, draft(frame.id), [video.id]);
    expect(ctx().repos.styleGuides.select()).toHaveLength(0);
    const { styleGuide } = await saveLearnSessionToLibrary(ctx(), editor, id, { name: "daylight" });
    expect(styleGuide.assets).toHaveLength(1);
    expect(styleGuide.colorLook).toMatchObject({ references: [{ assetId: frame.id, label: "Daylight" }], grade: { saturation: 0.9 } });
    const asset = styleGuide.assets[0]!;
    const target = join(ctx().paths.styleGuideAssets(styleGuide.id), asset.id, asset.name);
    rmSync(learnVideoKeyFramePath(ctx(), id, video.id, frame.id));
    expect((await saveLearnSessionToLibrary(ctx(), editor, id)).styleGuide.assets).toEqual(styleGuide.assets);
    expect(deleteLearnVideo(ctx(), id, video.id).styleDraft.colorLook?.references).toEqual([]);
    expect(await readFile(target, "utf8")).toBe(String(frame.time));
  });

  it("keeps on the style only the stills its color look names after each save, and every other file", async () => {
    const id = await prepare(async time => Buffer.from(String(time)));
    await waitForLearnPrep(ctx(), id);
    const video = session(id).videos[0]!;
    const choose = (...frames: typeof video.keyFrames) => applyLearnTaskDraft(ctx(), id, { style: { colorLook: StyleGuideColorLook.parse({
      name: "Studio", references: frames.map(f => ({ assetId: f.id, label: "Daylight" })) }) } }, [video.id]);
    const [first, second] = video.keyFrames as [typeof video.keyFrames[0], typeof video.keyFrames[0]];
    choose(first!);
    const { styleGuide } = await saveLearnSessionToLibrary(ctx(), editor, id, { name: "daylight" });
    const { asset: own } = await saveStyleGuideAsset(ctx(), styleGuide.id, "logo.txt", (async function* () { yield Buffer.from("logo"); })());
    const files = () => ({ listed: style(session(id)).assets.map(a => a.id).sort(), onDisk: readdirSync(ctx().paths.styleGuideAssets(styleGuide.id)).sort() });
    const only = (...ids: string[]) => ({ listed: ids.sort(), onDisk: ids.sort() });
    expect(files()).toEqual(only(first!.id, own.id));
    choose(second!);
    await saveLearnSessionToLibrary(ctx(), editor, id);
    expect(files()).toEqual(only(second!.id, own.id));
    // Taking the video out of the study leaves the saved style alone until the editor updates it.
    deleteLearnVideo(ctx(), id, video.id);
    expect(files()).toEqual(only(second!.id, own.id));
    await saveLearnSessionToLibrary(ctx(), editor, id);
    expect(files()).toEqual(only(own.id));
  });

  it("puts a still back in the style though the folder of its earlier copy couldn't be deleted", async () => {
    const id = await prepare(async time => Buffer.from(String(time)));
    await waitForLearnPrep(ctx(), id);
    const video = session(id).videos[0]!, [first, second] = video.keyFrames;
    const save = (frame: typeof first) => {
      applyLearnTaskDraft(ctx(), id, { style: { colorLook: StyleGuideColorLook.parse({ name: "Studio", references: [{ assetId: frame!.id }] }) } }, [video.id]);
      return saveLearnSessionToLibrary(ctx(), editor, id, { name: "daylight" });
    };
    const { styleGuide } = await save(first);
    await save(second);
    // As when another program held the file open, or Scarlet stopped before it got to it.
    const folder = join(ctx().paths.styleGuideAssets(styleGuide.id), first!.id);
    await mkdir(folder);
    await writeFile(join(folder, "left.jpg"), "left behind");
    const { styleGuide: saved } = await save(first);
    expect(saved.assets.map(a => a.id)).toEqual([first!.id]);
    expect(readdirSync(folder)).toEqual([saved.assets[0]!.name]);
    expect(await readFile(join(folder, saved.assets[0]!.name), "utf8")).toBe(String(first!.time));
  });

  it("saves a style though a scanner on Windows holds its still for a moment", async () => {
    const id = await prepare(async time => Buffer.from(String(time)));
    await waitForLearnPrep(ctx(), id);
    const video = session(id).videos[0]!, frame = video.keyFrames[0]!;
    applyLearnTaskDraft(ctx(), id, { style: { colorLook: StyleGuideColorLook.parse({ name: "Studio", references: [{ assetId: frame.id }] }) } }, [video.id]);
    const { platform } = process, { renameSync } = fs;
    let tries = 0;
    Object.defineProperty(process, "platform", { value: "win32" });
    const move = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(from).includes(".learn-") && ++tries === 1) throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
      renameSync(from, to);
    });
    syncBuiltinESMExports();
    try {
      const { styleGuide } = await saveLearnSessionToLibrary(ctx(), editor, id, { name: "daylight" });
      const [asset] = styleGuide.assets;
      expect(await readFile(join(ctx().paths.styleGuideAssets(styleGuide.id), asset!.id, asset!.name), "utf8")).toBe(String(frame.time));
      expect(tries).toBe(2);
    } finally {
      move.mockRestore();
      syncBuiltinESMExports();
      Object.defineProperty(process, "platform", { value: platform });
    }
  });

  it("uses the recording's tagged camera transform for the poster, saved examples and fresh inspections", async () => {
    const study = createLearnSession(ctx(), editor);
    const calls: unknown[] = [];
    ctx().render = {
      ...ctx().render,
      probeMedia: async () => ({ kind: "video", duration: 2, hasAudio: false, color: { log: "S-Log3", gamut: "S-Gamut3.Cine" } }),
      extractFrame: async (_file, _time, opts) => {
        calls.push(opts.log);
        return Buffer.from("picture");
      },
    };
    await addLearnVideoFromStream(ctx(), study.id, "reference.mp4", Buffer.from("sample"));
    await waitForLearnPrep(ctx(), study.id);
    const video = session(study.id).videos[0]!;
    await extractLearnVideoFrame(ctx(), study.id, video.id, 1);
    expect(calls).toHaveLength(video.keyFrames.length + 2);
    for (const log of calls) expect(log).toEqual({ curve: "slog3", gamut: "sgamut3cine" });
  });

  it.each([
    ["phone HDR", "reference.mkv", ["-vf", "format=yuv420p10le,setparams=range=tv:colorspace=bt2020nc:color_primaries=bt2020:color_trc=arib-std-b67",
      "-c:v", "ffv1", "-colorspace", "bt2020nc", "-color_primaries", "bt2020", "-color_trc", "arib-std-b67"]],
    ["camera Log", "reference.mov", ["-vf", "format=yuv420p", "-c:v", "libx264", "-metadata", "com.sony.capture.gamma=s-log3-cine", "-movflags", "use_metadata_tags"]],
    ["ordinary", "reference.mp4", ["-vf", "format=yuv420p", "-c:v", "libx264"]],
  ])("gives a clip of %s footage the levels of its stills, at speed and slowed", async (_kind, name, args) => {
    const study = createLearnSession(ctx(), editor), file = join(directory, name);
    await ffmpeg.ffmpeg(["-f", "lavfi", "-i", "color=c=0xC0C0C0:s=320x180:r=10:d=1", ...args, file]);
    await addLearnVideoFromStream(ctx(), study.id, name, await readFile(file));
    await waitForLearnPrep(ctx(), study.id);
    const { id } = session(study.id).videos[0]!;
    // The picture is grey: a hue would also tell how each reader turns a JPEG into colours. A clip has its clock in the top left corner.
    const level = async (picture: Buffer, of: string) => {
      await writeFile(join(directory, of), picture);
      return [...(await runCapture(resolveFfmpeg(), ["-v", "error", "-i", join(directory, of), "-vf", "crop=iw:ih/2:0:ih/2,scale=1:1:flags=area,format=gray", "-frames:v", "1", "-f", "rawvideo", "pipe:1"])).stdout][0]!;
    };
    const still = await level(await extractLearnVideoFrame(ctx(), study.id, id, 0.5), "still.jpg");
    for (const slow of [1, 2]) {
      const clip = await level(await extractLearnVideoClip(ctx(), study.id, id, 0.5, 1, { slow }), "clip.mp4");
      expect(Math.abs(clip - still), `clip ${clip}, still ${still}`).toBeLessThanOrEqual(3);
    }
  });

  // Each second of the footage has its own grey.
  it.each([
    ["a screen recording that stands still from 3 s to 9 s", "reference.mkv", ["-vf", "select='not(between(t,3.001,8.999))'", "-fps_mode", "passthrough", "-g", "300"], 5.5, [3, 3, 3, 3, 3, 3, 3, 9]],
    ["a camera's stream", "reference.ts", ["-g", "60"], 3, [3, 3, 4, 4, 5, 5, 6, 6]],
    // Four seconds are asked for, and two are left.
    ["the still end of a screen recording", "reference.mkv", ["-vf", "select='lte(t,3)'", "-fps_mode", "passthrough"], 10, [3, 3, 3, 3]],
    ["the end of a camera's stream", "reference.ts", ["-g", "60"], 10, [10, 10, 11, 11]],
  ])("gives a clip of %s what is on screen all through it, with its sound", async (_kind, name, args, from, seconds) => {
    const study = createLearnSession(ctx(), editor), file = join(directory, name), clip = join(directory, "clip.mp4");
    await ffmpeg.ffmpeg(["-f", "lavfi", "-i", "nullsrc=s=96x54:r=30:d=12,geq=lum='40+16*floor(T)':cb=128:cr=128", "-f", "lavfi", "-i", "sine=d=12:r=48000",
      ...args, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", file]);
    await addLearnVideoFromStream(ctx(), study.id, name, await readFile(file));
    await waitForLearnPrep(ctx(), study.id);
    for (const slow of [1, 2]) {
      await writeFile(clip, await extractLearnVideoClip(ctx(), study.id, session(study.id).videos[0]!.id, from, from + 4, { slow }));
      const { stdout } = await runCapture(resolveFfmpeg(), ["-v", "error", "-i", clip, "-an", "-vf", "scale=2:2:flags=area", "-fps_mode", "passthrough", "-pix_fmt", "yuv420p", "-f", "rawvideo", "pipe:1"]);
      const pictures = JSON.parse((await runCapture(resolveFfprobe(), ["-v", "error", "-show_entries", "frame=media_type,pts_time:stream=codec_type,duration", "-of", "json", clip])).stdout.toString()) as
        { frames: { media_type: string; pts_time: string }[]; streams: { codec_type: string; duration: string }[] };
      const times = pictures.frames.filter(frame => frame.media_type === "video").map(frame => Number(frame.pts_time));
      // Read in the lower right corner: the clip's clock is in the upper left one.
      const shown = seconds.map((_, i) => (stdout[6 * times.findLastIndex(time => time <= (i + 0.5) / 2 * slow) + 3]! - 40) / 16);
      expect(shown.map(second => Math.round(second)), `${slow}x`).toEqual(seconds);
      // The sound's last packet can run on for a moment.
      const lengths = pictures.streams.map(stream => [stream.codec_type, Math.round(Number(stream.duration) * 4) / 4]), length = seconds.length / 2;
      expect(lengths).toEqual(slow > 1 ? [["video", length * slow]] : [["video", length], ["audio", length]]);
    }
  });

  it("shows the last picture for a moment past the end", async () => {
    const asked: number[] = [];
    const id = await prepare(async time => { asked.push(time); return Buffer.from("picture"); });
    await waitForLearnPrep(ctx(), id);
    asked.length = 0;
    for (const time of [-1, 12, 40, 99]) await extractLearnVideoFrame(ctx(), id, session(id).videos[0]!.id, time);
    expect(asked).toEqual([0, 12, 40, 40]);
  });

  it("reads two frames at a time and keeps the surviving pictures in order when the first finishes last", async () => {
    const first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>();
    const started: number[] = [];
    const background: boolean[] = [];
    const id = await prepare(async time => {
      const index = started.push(time) - 1;
      background.push(!!editorFirst.current()?.());
      if (index === 0) await first.promise;
      if (index === 1) await second.promise;
      if (index === 2) throw new Error("unreadable frame");
      return Buffer.from(String(time));
    });
    try {
      await vi.waitFor(() => expect(started).toHaveLength(2));
      expect(pictureLane(ctx()).queued).toBe(0);
      second.resolve();
      await vi.waitFor(() => expect(started).toHaveLength(8));
    } finally {
      first.resolve();
      second.resolve();
    }
    await waitForLearnPrep(ctx(), id);
    const video = session(id).videos[0]!;
    expect(video.status).toBe("ready");
    expect(background.every(Boolean)).toBe(true);
    expect(video.keyFrames.map(frame => frame.time)).toEqual(started.filter((_, i) => i !== 2));
    for (const frame of video.keyFrames) {
      expect(await readFile(learnVideoKeyFramePath(ctx(), id, video.id, frame.id), "utf8")).toBe(String(frame.time));
    }
  });

  it("leaves room for the monitor and cancels both running and queued frames on shutdown", async () => {
    const lane = pictureLane(ctx());
    const hold = Promise.withResolvers<void>();
    const otherWork = Array.from({ length: lane.slots - 1 }, () => lane.run(() => hold.promise));
    const decode = vi.fn(async (_time: number, signal: AbortSignal) => {
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      return Buffer.from("too late");
    });
    try {
      await prepare(decode);
      await vi.waitFor(() => expect(lane.queued).toBe(1));
      expect(decode).toHaveBeenCalledTimes(1);
      await expect(lane.run(async () => "picture", { priority: "monitor" })).resolves.toBe("picture");
      await ctx().close();
      expect(lane.queued).toBe(0);
      expect(decode).toHaveBeenCalledTimes(1);
    } finally {
      hold.resolve();
      await Promise.all(otherWork);
    }
  });
});

describe("Adding a link to a Learn study", () => {
  // Stands in for yt-dlp: it says what a page holds, and downloads nothing.
  const STAND_IN = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (!args.includes("-J")) { console.error("ERROR: no network here"); process.exit(1); }
console.log(JSON.stringify({ title: "A made-up episode", webpage_url: args.at(-1), duration: 90 }));
`;

  it.skipIf(process.platform === "win32")("keeps one copy of a link sent again, and tries again one that failed", async () => {
    writeFileSync(join(directory, "yt-dlp"), STAND_IN);
    chmodSync(join(directory, "yt-dlp"), 0o755);
    const { id } = createLearnSession(ctx(), editor);
    const setVideos = (videos: LearnVideo[]) => ctx().repos.learnSessions.put({ ...session(id), videos });
    const add = async (page: string) => {
      const added = await addLearnVideoFromUrl(ctx(), id, `https://93.184.216.34/${page}`, ctx().shutdown);
      await waitForLearnPrep(ctx(), id);
      return added;
    };
    const first = await add("episode-1");
    setVideos([{ ...first.video, status: "ready" }]);

    // The other link in the message failed, so the editor sends both again.
    const again = await add("episode-1");
    expect(again.video.id).toBe(first.video.id);
    expect(again.learnSession.videos.map(v => v.id)).toEqual([first.video.id]);
    expect(session(id).videos).toEqual([{ ...first.video, status: "ready" }]);

    // So is it while the study has room for no more, where a new link is refused.
    const full = [session(id).videos[0]!, ...Array.from({ length: 11 }, (_, i) => video(`lv_${i}`))];
    setVideos(full);
    expect((await add("episode-1")).video.id).toBe(first.video.id);
    await expect(add("episode-2")).rejects.toThrow("Add up to 12 reference videos per study.");
    expect(session(id).videos).toEqual(full);

    setVideos([{ ...first.video, status: "failed", error: "The download stopped." }]);
    const retried = await add("episode-1");
    expect(retried.video.id).not.toBe(first.video.id);
    expect(session(id).videos.map(v => v.id)).toEqual([first.video.id, retried.video.id]);
  });
});

describe("Learn study names", () => {
  it("names an untitled study after its first video, cut to the length a name can have", async () => {
    const { id } = createLearnSession(ctx(), editor);
    ctx().repos.learnSessions.put({
      ...session(id),
      videos: [video("lv_long", { name: "How to edit a two-camera interview in an afternoon with no help - and without losing your mind.mp4" })],
    });
    applyLearnTaskDraft(ctx(), id, { style: { instructions: "Bold lower thirds." } });
    const saved = await saveLearnSessionToLibrary(ctx(), editor, id, {});
    const name = "how-to-edit-a-two-camera-interview-in-an-afternoon-with-no-help";
    expect([saved.learnSession.name, saved.styleGuide.name, saved.skill.name]).toEqual([name, name, name]);
  });

  it("names an untitled study with Scarlet's suggestion, and keeps the editor's name after that", async () => {
    const created = createLearnSession(ctx(), editor, {});
    expect(applyLearnTaskDraft(ctx(), created.id, { name: "punchy-tech" }).name).toBe("punchy-tech");

    updateLearnSession(ctx(), editor, session(created.id), { name: "my-brand" });
    applyLearnTaskDraft(ctx(), created.id, { skill: { instructions: "Cut on the beat." } });
    const first = await saveLearnSessionToLibrary(ctx(), editor, created.id, { name: "my-brand" });
    expect(first.styleGuide.name).toBe("my-brand");

    // A later refinement suggests another name: the study, its saved style and its skill keep the editor's.
    const refined = applyLearnTaskDraft(ctx(), created.id, { name: "punchy-tech", style: { instructions: "Bold lower thirds." } });
    expect(refined.name).toBe("my-brand");
    const again = await saveLearnSessionToLibrary(ctx(), editor, created.id, { name: refined.name });
    expect(again.styleGuide.name).toBe("my-brand");
    expect(again.skill.name).toBe("my-brand");
  });

  it("keeps the names the editor gave the saved style and skill, until the study itself is renamed", async () => {
    const { id } = createLearnSession(ctx(), editor, { name: "my-brand" });
    applyLearnTaskDraft(ctx(), id, { style: { instructions: "Typography: Inter." }, skill: { description: "Fast cuts.", instructions: "Pacing: 14 cuts a minute." } });
    const saved = await saveLearnSessionToLibrary(ctx(), editor, id, { name: "my-brand" });
    expect(saved.skill.content).toContain("Apply the linked @my-brand style");

    // The editor renames both in Settings, where the skill's page writes its name in its header too.
    updateStyleGuide(ctx(), editor, saved.styleGuide, { name: "studio-look" });
    updateSkill(ctx(), editor, saved.skill, { name: "studio-cuts", content: saved.skill.content.replace("name: my-brand", "name: studio-cuts") });
    applyLearnTaskDraft(ctx(), id, { skill: { instructions: "Pacing: 18 cuts a minute, titles as @my-brand has them." } });
    const updated = await saveLearnSessionToLibrary(ctx(), editor, id, { name: "my-brand" });
    expect([updated.learnSession.name, updated.styleGuide.name, updated.skill.name]).toEqual(["my-brand", "studio-look", "studio-cuts"]);
    // What Learn wrote calls the style by the name it has now, and nothing is left for the editor to choose.
    expect(updated.skill.content).toContain("name: studio-cuts\n");
    expect(updated.skill.content).toContain("Pacing: 18 cuts a minute, titles as @studio-look has them.");
    expect(updated.skill.content).not.toContain("@my-brand");
    expect(updated.skill.conflicts).toBeUndefined();
    // Another Update with nothing new changes nothing.
    const again = await saveLearnSessionToLibrary(ctx(), editor, id, { name: "my-brand" });
    expect([again.styleGuide.name, again.skill.name, again.skill.content]).toEqual(["studio-look", "studio-cuts", updated.skill.content]);

    // What the last Update wrote follows the style to another name.
    updateStyleGuide(ctx(), editor, again.styleGuide, { name: "house-look" });
    const moved = await saveLearnSessionToLibrary(ctx(), editor, id, { name: "my-brand" });
    expect(moved.skill.content).toBe(updated.skill.content.replaceAll("@studio-look", "@house-look"));

    // Renaming the study is the editor naming all three, in the skill's text too, their own lines included.
    updateSkill(ctx(), editor, moved.skill, { content: `${moved.skill.content}- Lower thirds from @house-look too.\n` });
    const renamed = await saveLearnSessionToLibrary(ctx(), editor, id, { name: "house-style" });
    expect([renamed.learnSession.name, renamed.styleGuide.name, renamed.skill.name]).toEqual(["house-style", "house-style", "house-style"]);
    expect(renamed.skill.content).toContain("name: house-style\n");
    expect(renamed.skill.content).toContain("titles as @house-style has them.");
    expect(renamed.skill.content).toContain("- Lower thirds from @house-style too.");
    expect(renamed.skill.content).not.toMatch(/@my-brand|@studio-look|@house-look/);
    expect(renamed.skill.conflicts).toBeUndefined();
  });

  it("calls the saved style by its own name in Learn's words once another style has the study's", async () => {
    const { id } = createLearnSession(ctx(), editor, { name: "my-brand" });
    applyLearnTaskDraft(ctx(), id, { style: { instructions: "Typography: Inter." }, skill: { instructions: "Pacing: 14 cuts a minute." } });
    const saved = await saveLearnSessionToLibrary(ctx(), editor, id, { name: "my-brand" });
    updateStyleGuide(ctx(), editor, saved.styleGuide, { name: "studio-look" });
    createStyleGuide(ctx(), editor, { name: "my-brand", instructions: "Typography: Georgia." });

    applyLearnTaskDraft(ctx(), id, { skill: { instructions: "Pacing: 18 cuts a minute." } });
    const updated = await saveLearnSessionToLibrary(ctx(), editor, id, { name: "my-brand" });
    expect([updated.styleGuide.name, updated.skill.name]).toEqual(["studio-look", "my-brand"]);
    expect(updated.skill.content).toContain("Pacing: 18 cuts a minute.\n\nApply the linked @studio-look style for");
    expect(updated.skill.description).toContain("@studio-look look learned from reference videos");
    expect(updated.skill.content).not.toContain("@my-brand");
    expect(updated.skill.conflicts).toBeUndefined();
    const again = await saveLearnSessionToLibrary(ctx(), editor, id, { name: "my-brand" });
    expect([again.styleGuide.name, again.skill.content]).toEqual(["studio-look", updated.skill.content]);

    // Where the study's own text names one, either style may be meant. It stays as written, and Learn's line still calls the study's.
    applyLearnTaskDraft(ctx(), id, { skill: { instructions: "Titles as @my-brand has them." } });
    const either = await saveLearnSessionToLibrary(ctx(), editor, id, { name: "my-brand" });
    expect(either.skill.content).toContain("Titles as @my-brand has them.\n\nApply the linked @studio-look style for");
  });
});

it("holds the largest style Scarlet can save to a study, and lets the editor take parts of it out", async () => {
  const { id } = createLearnSession(ctx(), editor, { name: "full-look" });
  const graphics = Array.from({ length: 64 }, (_, i) => ({ id: `gfx_${i}`, name: `Card ${i}`, kind: "graphic", html: "<div>Card</div>", editableText: true, usageRule: "" }));
  const sounds = Array.from({ length: 64 }, (_, i) => ({ id: `sfx_${i}`, name: `Pop ${i}`, source: "builtin", builtInId: "subtle-pop", volumeDb: -16, usageRule: "" }));
  const full = { description: "d".repeat(1024), instructions: "i".repeat(128 * 1024), graphics, sounds };
  expect(applyLearnTaskDraft(ctx(), id, TaskLearnDraft.parse({ style: full })).styleDraft).toMatchObject(full);
  const fewer = { description: full.description, instructions: full.instructions, graphics: graphics.slice(1), sounds: sounds.slice(1) };
  updateLearnSession(ctx(), editor, session(id), UpdateLearnSessionRequest.parse({ styleDraft: fewer }));
  expect((await saveLearnSessionToLibrary(ctx(), editor, id)).styleGuide).toMatchObject(fewer);
});

describe("Updating a saved Learn study", () => {
  async function savedStudy() {
    const created = createLearnSession(ctx(), editor, { name: "my-brand" });
    applyLearnTaskDraft(ctx(), created.id, {
      style: {
        description: "Dark studio cards.",
        instructions: "Typography: Inter.\nPalette: charcoal and amber.\nMotion: quick eases.",
        captionStyle: { fontFamily: "Inter", color: "#FFFFFF" },
        transitions: [transition("tr_cut"), transition("tr_dip", { type: "dip" })],
        graphics: [
          { id: "gfx_lt", name: "Lower third", kind: "graphic", html: "<div>Lower</div>", editableText: true, usageRule: "" },
          { id: "gfx_old", name: "Old card", kind: "graphic", html: "<div>Old</div>", editableText: false, usageRule: "" },
        ],
        sounds: [
          { id: "sfx_whoosh", name: "Whoosh", source: "builtin", builtInId: "whoosh-soft", volumeDb: -16, usageRule: "" },
          { id: "sfx_pop", name: "Pop", source: "builtin", builtInId: "pop", volumeDb: -18, usageRule: "" },
        ],
        colorLook: { name: "Warm", notes: "", adjustments: { exposure: 0, contrast: 1.1, saturation: 1, warmth: 0.2, tint: 0, shadows: 0, highlights: 0, blacks: 0, whites: 0, gamma: 1 } },
      },
      skill: {
        description: "Fast commentary cuts.",
        instructions: "Pacing: about 14 cuts a minute.\nPauses: cut any over 0.45 s.\nMusic: duck under speech.",
      },
    });
    const saved = await saveLearnSessionToLibrary(ctx(), editor, created.id, {});
    return saved.learnSession;
  }

  it("keeps what the editor changed in the saved style, and brings over what Learn changed since", async () => {
    const study = await savedStudy();
    const before = style(study);

    // The editor works on the saved style in Styles.
    updateStyleGuide(ctx(), editor, before, {
      instructions: "Typography: Inter.\nPalette: charcoal and amber.\nMotion: quick eases, never bouncy.",
      captionStyle: { fontFamily: "Inter", color: "#FFD400" },
      transitions: [...before.transitions, transition("tr_editor", { type: "wipe" })],
      graphics: before.graphics.map(g => g.id === "gfx_old" ? { ...g, usageRule: "The editor's chapter card" } : g),
      sounds: before.sounds.map(s => s.id === "sfx_whoosh" ? { ...s, volumeDb: -10 } : s),
      colorLook: { ...before.colorLook!, name: "Editor warm" },
    });

    // Learn refines its draft: other lines, other caption settings, a changed transition, a new graphic, items taken out.
    applyLearnTaskDraft(ctx(), study.id, {
      style: {
        instructions: "Typography: Inter Tight.\nPalette: charcoal and amber.\nMotion: quick eases.",
        captionStyle: { fontFamily: "Inter Tight", color: "#FFFFFF" },
        transitions: [transition("tr_cut", { duration: 0.2 })],
        graphics: [
          { id: "gfx_lt", name: "Lower third", kind: "graphic", editableText: true, usageRule: "" },
          { id: "gfx_stat", name: "Stat card", kind: "graphic", html: "<div>Stat</div>", editableText: true, usageRule: "" },
        ],
        sounds: [{ id: "sfx_whoosh", name: "Whoosh", source: "builtin", builtInId: "whoosh-soft", volumeDb: -20, usageRule: "" }],
      },
    });
    const updated = await saveLearnSessionToLibrary(ctx(), editor, study.id, {});
    const after = updated.styleGuide;

    expect(after.instructions).toBe("Typography: Inter Tight.\nPalette: charcoal and amber.\nMotion: quick eases, never bouncy.");
    expect(after.captionStyle).toEqual({ fontFamily: "Inter Tight", color: "#FFD400" });
    // Learn's change to a transition lands, the dip it took out goes, and the editor's own transition stays.
    expect(after.transitions.map(t => [t.id, t.duration])).toEqual([["tr_cut", 0.2], ["tr_editor", 0.3]]);
    // A graphic the editor changed stays though Learn took it out, and Learn's new one comes in.
    expect(after.graphics.map(g => g.id)).toEqual(["gfx_lt", "gfx_stat", "gfx_old"]);
    expect(after.graphics.find(g => g.id === "gfx_old")?.usageRule).toBe("The editor's chapter card");
    // Both changed the whoosh: the editor's level stands. The pop nobody else touched goes with Learn.
    expect(after.sounds.map(s => [s.id, s.volumeDb])).toEqual([["sfx_whoosh", -10]]);
    expect(after.colorLook?.name).toBe("Editor warm");

    // Updating again with nothing new from Learn leaves the editor's style as it is.
    const unchanged = await saveLearnSessionToLibrary(ctx(), editor, study.id, {});
    expect(unchanged.styleGuide.transitions).toEqual(after.transitions);
    expect(unchanged.styleGuide.graphics).toEqual(after.graphics);
    expect(unchanged.styleGuide.sounds).toEqual(after.sounds);
    expect(unchanged.styleGuide.captionStyle).toEqual(after.captionStyle);
    expect(unchanged.styleGuide.instructions).toBe(after.instructions);
    expect(unchanged.styleGuide.colorLook).toEqual(after.colorLook);
  });

  it("loses no rule of a saved style when the editor and Learn each added some at one place, and one of them is in both", async () => {
    const study = await savedStudy(), saved = style(study);
    updateStyleGuide(ctx(), editor, saved, { instructions: `${saved.instructions}\nTitles: lower left.\nLogo: last second.` });
    applyLearnTaskDraft(ctx(), study.id, { style: { instructions: `${saved.instructions}\nTitles: lower left.\nMusic: low and warm.` } });
    const { styleGuide } = await saveLearnSessionToLibrary(ctx(), editor, study.id, {});
    // A style has nowhere to ask which of the two is meant.
    for (const rule of ["Titles: lower left.", "Logo: last second.", "Music: low and warm."]) expect(styleGuide.instructions).toContain(rule);
  });

  it("brings over a rule Learn added right under a line of the saved style the editor reworded", async () => {
    const study = await savedStudy(), saved = style(study), reworded = saved.instructions.replace("quick eases", "slow eases");
    expect(reworded).toMatch(/slow eases\.$/);
    updateStyleGuide(ctx(), editor, saved, { instructions: reworded });
    applyLearnTaskDraft(ctx(), study.id, { style: { instructions: `${saved.instructions}\nTitles: lower left.` } });
    expect((await saveLearnSessionToLibrary(ctx(), editor, study.id, {})).styleGuide.instructions).toBe(`${reworded}\nTitles: lower left.`);
  });

  it("keeps a rule the editor added to the saved skill, and offers Learn's wording where both changed the same lines", async () => {
    const study = await savedStudy();
    const saved = skill(study);

    // The editor adds a rule in Skills and rewords the music line.
    const edited = saved.content
      .replace("Music: duck under speech.", "Music: none under jokes.")
      .replace(/\n*$/, "\n- Always keep the first laugh.\n");
    updateSkill(ctx(), editor, saved, { content: edited });

    // Learn rewords the pacing line, and the music line its own way.
    applyLearnTaskDraft(ctx(), study.id, {
      skill: { instructions: "Pacing: about 18 cuts a minute.\nPauses: cut any over 0.45 s.\nMusic: duck 12 dB under speech." },
    });
    const updated = await saveLearnSessionToLibrary(ctx(), editor, study.id, {});
    const content = updated.skill.content;
    expect(content).toContain("Pacing: about 18 cuts a minute.");
    expect(content).toContain("Music: none under jokes.");
    expect(content).not.toContain("duck 12 dB");
    expect(content).toContain("- Always keep the first laugh.");

    // Learn's wording for the music waits on the skill for the editor to choose, as an edit on another computer would.
    const now = skill(study);
    expect(now.conflicts).toHaveLength(1);
    expect(now.conflicts![0]!.learnSessionId).toBe(study.id);
    const other = withOtherWording(now, ctx().repos.skillVersions.list(now.id), now.conflicts![0]!);
    expect(other).toContain("Music: duck 12 dB under speech.");
    expect(other).toContain("Pacing: about 18 cuts a minute.");
    expect(other).toContain("- Always keep the first laugh.");

    // Updating again with nothing new from Learn changes nothing and asks nothing more.
    const again = await saveLearnSessionToLibrary(ctx(), editor, study.id, {});
    expect(again.skill.content).toBe(content);
    expect(skill(study).conflicts).toHaveLength(1);
  });

  it("merges a study saved before Scarlet kept a copy of what it saved", async () => {
    const study = await savedStudy();
    // As a study saved by an earlier Scarlet has it.
    const { lastSave: _dropped, ...legacy } = session(study.id);
    ctx().repos.learnSessions.put(legacy as LearnSession);

    // The skill's history still says what Learn wrote, so the editor's rule stays.
    await new Promise(resolve => setTimeout(resolve, 5));
    const saved = skill(study);
    updateSkill(ctx(), editor, saved, { content: saved.content.replace(/\n*$/, "\n- Always keep the first laugh.\n") });
    applyLearnTaskDraft(ctx(), study.id, {
      skill: { instructions: "Pacing: about 18 cuts a minute.\nPauses: cut any over 0.45 s.\nMusic: duck under speech." },
      style: { transitions: [transition("tr_cut", { duration: 0.2 })] },
    });
    const updated = await saveLearnSessionToLibrary(ctx(), editor, study.id, {});
    expect(updated.skill.content).toContain("Pacing: about 18 cuts a minute.");
    expect(updated.skill.content).toContain("- Always keep the first laugh.");
    // The style nobody touched since takes Learn's changes.
    expect(updated.styleGuide.transitions.map(t => [t.id, t.duration])).toEqual([["tr_cut", 0.2]]);
    expect(updated.learnSession.lastSave).toBeDefined();
  });

  it("keeps a preview the editor rendered for the saved style", async () => {
    const study = await savedStudy();
    const learnPng = learnPreviewImagePath(ctx(), study.id);
    await mkdir(join(learnPng, ".."), { recursive: true });
    await writeFile(learnPng, Buffer.from("learn preview"));
    const first = { updatedAt: "2026-12-05T10:00:00.000Z", width: 1920, height: 1080 };
    ctx().repos.learnSessions.put({ ...session(study.id), styleDraft: { ...session(study.id).styleDraft, preview: first } });
    expect((await saveLearnSessionToLibrary(ctx(), editor, study.id, {})).styleGuide.preview).toEqual(first);

    // The editor renders the style's own preview, then Learn renders a new one.
    const editors = { updatedAt: "2026-12-05T11:00:00.000Z", width: 1920, height: 1080 };
    updateStyleGuide(ctx(), null, style(study), { preview: editors });
    const learns = { updatedAt: "2026-12-05T12:00:00.000Z", width: 1920, height: 1080 };
    ctx().repos.learnSessions.put({ ...session(study.id), styleDraft: { ...session(study.id).styleDraft, preview: learns } });
    expect((await saveLearnSessionToLibrary(ctx(), editor, study.id, {})).styleGuide.preview).toEqual(editors);
  });
});

describe("What a Learn study's transitions use", () => {
  const graphic = (id: string) => ({ id, name: id, kind: "graphic" as const, html: `<div>${id}</div>`, editableText: false, usageRule: "" });
  const sound = (id: string, builtInId: string) => ({ id, name: id, source: "builtin" as const, builtInId, volumeDb: -16, usageRule: "" });
  const logo = graphic("gfx_logo"), card = graphic("gfx_card");
  const whoosh = sound("sfx_whoosh", "soft-whoosh"), pop = sound("sfx_pop", "subtle-pop");
  const sting = transition("tr_sting", { type: "sting", graphicId: "gfx_logo", isDefault: true });
  const push = transition("tr_push", { type: "push", soundId: "sfx_whoosh" });
  const dip = transition("tr_dip", { type: "dip", soundId: "builtin:subtle-pop" });
  const uses = (s: { transitions: StyleGuideTransition[] }) =>
    s.transitions.map(t => [t.id, t.graphicId ?? t.soundId ?? "nothing", ...(t.isDefault ? ["default"] : [])].join(" "));
  type Draft = NonNullable<Parameters<typeof applyLearnTaskDraft>[2]["style"]>;

  function pairedStudy() {
    const { id } = createLearnSession(ctx(), editor, { name: "my-brand" });
    applyLearnTaskDraft(ctx(), id, { style: { transitions: [sting, push, dip], graphics: [logo, card], sounds: [whoosh, pop] } });
    return id;
  }

  /** Saves the study, then the style as the editor changes it. */
  async function savedStudy(edits: Parameters<typeof updateStyleGuide>[3] = {}) {
    const id = pairedStudy();
    const { styleGuide } = await saveLearnSessionToLibrary(ctx(), editor, id, {});
    return { id, styleGuide: updateStyleGuide(ctx(), editor, styleGuide, edits) };
  }

  /** The saved style, updated with what Scarlet drafts next. */
  async function update(id: string, draft: Draft = {}) {
    applyLearnTaskDraft(ctx(), id, { style: draft });
    return (await saveLearnSessionToLibrary(ctx(), editor, id, {})).styleGuide;
  }

  it("goes from them when the editor takes it out of the study, as it does on the style's own page", async () => {
    const id = pairedStudy();
    const remove = (styleDraft: Parameters<typeof updateLearnSession>[3]["styleDraft"]) =>
      uses(updateLearnSession(ctx(), editor, session(id), { styleDraft }).styleDraft);

    // The dip plays a built-in sound of its own, not the study's pop.
    expect(remove({ sounds: [] })).toEqual(["tr_sting gfx_logo default", "tr_push nothing", "tr_dip builtin:subtle-pop"]);
    // A sting is its graphic, and the first transition left takes over as the default.
    expect(remove({ graphics: [card] })).toEqual(["tr_push nothing default", "tr_dip builtin:subtle-pop"]);
    expect(remove({ transitions: session(id).styleDraft.transitions.slice(1) })).toEqual(["tr_dip builtin:subtle-pop default"]);

    expect(uses(await update(id))).toEqual(["tr_dip builtin:subtle-pop default"]);
  });

  it("stays out of the saved style while Scarlet's draft lacks it, and comes back with it", async () => {
    const id = pairedStudy();
    const drafted = uses(session(id).styleDraft);
    // The lists are replaced whole, so a draft can leave one out by mistake. The study keeps what else Scarlet drafted.
    expect(uses(await update(id, { graphics: [card], sounds: [pop] }))).toEqual(["tr_push nothing default", "tr_dip builtin:subtle-pop"]);
    expect(uses(session(id).styleDraft)).toEqual(drafted);

    expect(uses(await update(id, { graphics: [logo, card], sounds: [whoosh, pop] }))).toEqual(drafted);
  });

  it("isn't asked for by the saved style once the editor took it out there, and Learn's later changes still arrive", async () => {
    // What the style's own page saves as the whoosh and then the logo are taken out.
    const { id } = await savedStudy({ graphics: [card], sounds: [pop], transitions: [{ ...push, soundId: undefined, isDefault: true }, dip] });

    const learned = [transition("tr_topic", { type: "wipe", soundId: "sfx_whoosh" }), transition("tr_intro", { type: "sting", graphicId: "gfx_logo" })];
    const updated = await update(id, { transitions: [sting, push, dip, ...learned] });
    expect([...updated.graphics, ...updated.sounds].map(item => item.id)).toEqual(["gfx_card", "sfx_pop"]);
    expect(uses(updated)).toEqual(["tr_push nothing default", "tr_dip builtin:subtle-pop", "tr_topic nothing"]);

    const again = await update(id, { transitions: session(id).styleDraft.transitions.map(t => ({ ...t, duration: 0.6 })) });
    expect(again.transitions.map(t => t.duration)).toEqual([0.6, 0.6, 0.6]);
    expect(uses(again)).toEqual(uses(updated));
  });

  it("stays in the saved style with them when the editor changed it there, though Scarlet's draft leaves it out", async () => {
    const { id, styleGuide } = await savedStudy({ graphics: [{ ...logo, html: "<div>Orange</div>" }, card], sounds: [{ ...whoosh, volumeDb: -20 }, pop] });
    expect(uses(await update(id, { graphics: [card], sounds: [pop] }))).toEqual(uses(styleGuide));

    // They are still Learn's to change.
    const again = await update(id, { transitions: [sting, push, dip].map(t => ({ ...t, duration: 0.6 })) });
    expect(again.transitions.map(t => t.duration)).toEqual([0.6, 0.6, 0.6]);
    expect(uses(again)).toEqual(uses(styleGuide));
  });

  it("stays for the transitions the editor added or changed in the saved style, though Scarlet's draft leaves it out", async () => {
    const own = [{ ...sting, duration: 1 }, push, dip, transition("tr_wipe", { type: "wipe", soundId: "sfx_whoosh" })];
    const { id } = await savedStudy({ transitions: own });
    const updated = await update(id, { graphics: [card], sounds: [pop] });
    expect([...updated.graphics, ...updated.sounds].map(item => item.id)).toEqual(["gfx_logo", "gfx_card", "sfx_whoosh", "sfx_pop"]);
    expect(updated.transitions).toEqual(own);

    // Another Update with nothing new leaves the style as it is.
    expect(await update(id)).toMatchObject({ transitions: own, graphics: updated.graphics, sounds: updated.sounds });
  });

  it("goes when Learn takes it from the default transition the editor chose", async () => {
    const { id } = await savedStudy({ transitions: [{ ...sting, isDefault: false }, { ...push, isDefault: true }, dip] });
    const updated = await update(id, { transitions: [sting, { ...push, soundId: undefined }, dip], sounds: [pop] });
    expect(updated.sounds.map(s => s.id)).toEqual(["sfx_pop"]);
    expect(uses(updated)).toEqual(["tr_sting gfx_logo", "tr_push nothing default", "tr_dip builtin:subtle-pop"]);
  });

  it.each([
    ["changed the transition that takes over", [sting, { ...push, duration: 0.6 }, dip], ["tr_sting gfx_logo default", "tr_push sfx_whoosh", "tr_dip builtin:subtle-pop"]],
    ["chose the default themselves", [{ ...sting, isDefault: false }, { ...push, isDefault: true }, dip], ["tr_sting gfx_logo", "tr_push sfx_whoosh default", "tr_dip builtin:subtle-pop"]],
    ["took the sting out", [{ ...push, isDefault: true }, dip], ["tr_push sfx_whoosh default", "tr_dip builtin:subtle-pop"]],
  ])("goes and comes back with one default transition where the editor %s", async (_, transitions, back) => {
    const { id } = await savedStudy({ transitions });
    expect(uses(await update(id, { graphics: [card] }))).toEqual(["tr_push sfx_whoosh default", "tr_dip builtin:subtle-pop"]);
    expect(uses(await update(id, { graphics: [logo, card] }))).toEqual(back);
  });

  it.each([
    ["gave the default sting a graphic of their own", { graphics: [graphic("gfx_own"), card], transitions: [{ ...sting, graphicId: "gfx_own" }, push, dip] }],
    ["took its graphic out and chose another default", { graphics: [card], transitions: [push, { ...dip, isDefault: true }] }],
  ])("leaves the others for Learn to change after the editor %s", async (_, edits) => {
    const { id, styleGuide } = await savedStudy(edits);
    for (const duration of [0.6, 0.9]) {
      const updated = await update(id, { transitions: [sting, { ...push, duration }, dip] });
      expect(updated.transitions.find(t => t.id === "tr_push")?.duration).toBe(duration);
      expect(uses(updated)).toEqual(uses(styleGuide));
    }
  });

  // Learn's default is the study's to choose, and the style's own stands once the editor has moved it.
  it.each<[string, Parameters<typeof updateStyleGuide>[3], Draft, string | undefined]>([
    ["none when Learn no longer marks one", {}, { transitions: [{ ...sting, isDefault: false }, push, dip] }, undefined],
    ["none when Learn takes out the one it marked", {}, { transitions: [push, dip] }, undefined],
    ["the one Learn takes out, which the editor changed", { transitions: [{ ...sting, duration: 1 }, push, dip] }, { transitions: [push, dip] }, "tr_sting"],
    ["the one Learn moves it to, which the editor changed", { transitions: [sting, { ...push, duration: 0.6 }, dip] }, { transitions: [{ ...sting, isDefault: false }, { ...push, isDefault: true }, dip] }, "tr_push"],
    ["the one that took over as the editor took the logo out", { graphics: [card], transitions: [{ ...push, isDefault: true }, dip] }, { graphics: [card], transitions: [push, dip] }, "tr_push"],
    ["the one the editor chose, though Learn takes it out", { transitions: [{ ...sting, isDefault: false }, { ...push, isDefault: true }, dip] }, { transitions: [sting, dip], sounds: [pop] }, "tr_push"],
    ["the one Learn moves it to, after the style lost its own", { transitions: [push, dip] }, { transitions: [{ ...sting, isDefault: false }, push, { ...dip, isDefault: true }] }, "tr_dip"],
    ["none in a style that lost its own, while Learn still marks that one", { transitions: [push, dip] }, {}, undefined],
    ["its own when Learn moves it to one the editor took out", { transitions: [dip, sting] }, { transitions: [{ ...sting, isDefault: false }, { ...push, isDefault: true }, dip] }, "tr_sting"],
  ])("leaves the saved style's default transition as %s", async (_, edits, draft, expected) => {
    const { id } = await savedStudy(edits);
    expect((await update(id, draft)).transitions.filter(t => t.isDefault).map(t => t.id)).toEqual(expected ? [expected] : []);
  });

  it("is let go on Update by a style an earlier Scarlet saved without it", async () => {
    const id = pairedStudy();
    const { styleGuide, learnSession } = await saveLearnSessionToLibrary(ctx(), editor, id, {});
    // As an earlier Scarlet left the study, what it last saved and the style after the whoosh was taken out. The
    // editor's own wipe names a built-in sound without its prefix.
    const without = { sounds: [pop] };
    const wipe = transition("tr_wipe", { type: "wipe", soundId: "airy-slide" });
    ctx().repos.styleGuides.put({ ...styleGuide, ...without, transitions: [...styleGuide.transitions, wipe] });
    ctx().repos.learnSessions.put({
      ...learnSession,
      styleDraft: { ...learnSession.styleDraft, ...without },
      lastSave: { ...learnSession.lastSave!, style: { ...learnSession.lastSave!.style, ...without } },
    });
    expect(uses(await update(id))).toEqual(["tr_sting gfx_logo default", "tr_push nothing", "tr_dip builtin:subtle-pop", "tr_wipe airy-slide"]);
  });
});

describe("Learn graphic thumbnails", () => {
  it("draws the graphic again when its page or its length changes, even at the same size", async () => {
    let drawn = 0;
    still.fn.mockImplementation(async () => ({ png: Buffer.from(`picture ${++drawn}`), missingFonts: [], installedFonts: [], problems: [] }));
    const created = createLearnSession(ctx(), editor, {});
    const graphic = (html: string, duration?: number) => ({
      id: "gfx_lt", name: "Lower third", kind: "graphic" as const, html, editableText: true, usageRule: "", ...(duration && { duration }),
    });
    applyLearnTaskDraft(ctx(), created.id, { style: { graphics: [graphic("<div style='color:#FF5033'>Name</div>")] } });

    const first = await learnGraphicThumbnail(ctx(), created.id, "gfx_lt");
    expect(String(await learnGraphicThumbnail(ctx(), created.id, "gfx_lt"))).toBe(String(first));
    expect(still.fn).toHaveBeenCalledTimes(1);

    // Same length, another colour.
    applyLearnTaskDraft(ctx(), created.id, { style: { graphics: [graphic("<div style='color:#00AEEF'>Name</div>")] } });
    const recoloured = await learnGraphicThumbnail(ctx(), created.id, "gfx_lt");
    expect(still.fn).toHaveBeenCalledTimes(2);
    expect(String(recoloured)).not.toBe(String(first));

    // The same page, caught at another moment.
    applyLearnTaskDraft(ctx(), created.id, { style: { graphics: [graphic("<div style='color:#00AEEF'>Name</div>", 1)] } });
    await learnGraphicThumbnail(ctx(), created.id, "gfx_lt");
    expect(still.fn).toHaveBeenCalledTimes(3);
    expect(still.fn.mock.calls[2]![0]).toMatchObject({ time: 0.5 });
  });

  it("gives Chrome a phone's photo as a picture it can read, there and in the preview", async () => {
    const created = createLearnSession(ctx(), editor, {});
    const photo = join(ctx().paths.learnDir(created.id), "IMG_0412.HEIC");
    await mkdir(join(photo, ".."), { recursive: true });
    await writeFile(photo, "a photo");
    const png = Buffer.from("89504e470d0a1a0a", "hex");
    ctx().render = { ...ctx().render, extractFrame: async (_file, _time, opts) => opts.format === "png" ? png : Buffer.from("small") };
    const onThePage: Buffer[] = [];
    still.fn.mockImplementation(async ({ htmlFile }: { htmlFile: string }) => {
      const page = await readFile(htmlFile, "utf8");
      onThePage.push(await readFile(join(htmlFile, "..", /src="(linked\/[^"]+)"/.exec(page)![1]!)));
      return { png, missingFonts: [], installedFonts: [], problems: [] };
    });
    const html = `<img src="${photo}">`;
    applyLearnTaskDraft(ctx(), created.id, { style: { graphics: [{ id: "gfx_photo", name: "Photo", kind: "graphic", html, editableText: true, usageRule: "" }] } });
    await learnGraphicThumbnail(ctx(), created.id, "gfx_photo");
    await renderLearnPreview(ctx(), created.id, { html });
    expect(onThePage).toEqual([png, png]);
  });
});
